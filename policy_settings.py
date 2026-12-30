"""File-backed Headscale policy and node-route settings for the package UI."""

import contextlib
from decimal import Decimal, InvalidOperation
import difflib
import fcntl
import hashlib
import http.client
import ipaddress
import json
import math
import os
import re
import select
from pathlib import Path
import signal
import stat
import subprocess
import tempfile
import time
import unicodedata
import urllib.error

import yaml

MAX_POLICY_BYTES = 1024 * 1024
EDITABLE_SECTIONS = frozenset(("groups", "acls", "grants", "ssh", "nodeAttrs"))
# Where a rule can name a device by its address. SSH rules, groups and owners cannot.
ADDRESS_FIELDS = {"acls": ("src", "dst"), "grants": ("src", "dst"), "nodeAttrs": ("target",)}
EXIT_ROUTES = frozenset(("0.0.0.0/0", "::/0"))
RESTART_TIMEOUT = 30.0
RECOVERY_TIMEOUT = 30.0
START_STATE = Path("/run/headscale/start-state")
MAX_REASON_LENGTH = 400
MAX_NAME_LENGTH = 80
REJECTION_HINTS = (
    ("group not defined in policy", "Create this group first, or remove it from the rule."),
    (r"tag not found|tag \S+ not found", 'Add this tag to the policy\'s "tagOwners" section first; this page cannot edit that section.'),
    ("host not defined in policy", "Use a name from the policy's \"hosts\" section, an IP address, or a user name ending with @."),
    (r"port range \"", "Use ports from 1 to 65535, or * for every port."),
    (r"test\(s\) failed", 'The policy\'s "tests" section lists access that must stay allowed or denied. '
                           "Change the rules so that every test passes."),
)


class SettingsError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _canonical(value):
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    except (ValueError, TypeError, UnicodeEncodeError):
        raise SettingsError(400, "Invalid policy document") from None


def _pretty(value):
    try:
        return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    except (ValueError, TypeError, UnicodeEncodeError):
        raise SettingsError(400, "Invalid policy document") from None


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result



def _safe_int(number):
    value = int(number)
    if abs(value) > 2**53 - 1 or (value == 0 and number.startswith("-")):
        raise SettingsError(400, "Policy contains a number that cannot be edited without precision loss")
    return value


def _safe_float(number):
    try:
        value = float(number)
        decimal_value = Decimal(number)
        if (not math.isfinite(value) or Decimal(str(value)) != decimal_value or
                (decimal_value.is_zero() and decimal_value.is_signed())):
            raise ValueError
        return value
    except (ValueError, InvalidOperation, OverflowError):
        raise SettingsError(400, "Policy contains a number that cannot be edited without precision loss") from None


def safe_json_loads(raw):
    return json.loads(raw, object_pairs_hook=_unique_pairs, parse_int=_safe_int, parse_float=_safe_float,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))


def _name_fold(name):
    # Go JSON v2 ignores dashes/underscores and uses Unicode simple case folding;
    # reject expanded case folds so e.g. ß is not confused with two letters.
    compact = name.replace("-", "").replace("_", "")
    folded = compact.casefold()
    return folded if len(folded) == len(compact) else None


def _contains_metadata(value):
    if isinstance(value, dict):
        return any(key.startswith("#") or _contains_metadata(item) for key, item in value.items())
    if isinstance(value, list):
        return any(_contains_metadata(item) for item in value)
    return False


def _normalize_names(value, names, context):
    if not isinstance(value, dict):
        return value
    lookup = {_name_fold(name): name for name in names}
    result = {}
    for key, item in value.items():
        canonical = lookup.get(_name_fold(key), key)
        if canonical in result:
            raise SettingsError(400, "Policy has ambiguous duplicate field names")
        # Headscale strips # members under a case-variant of app but leaves
        # those inside an exact app opaque; normalizing would change meaning.
        if context == "grant" and canonical == "app" and key != "app" and _contains_metadata(item):
            raise SettingsError(400, "Policy app metadata requires manual review before editing")
        result[canonical] = item
    return result


def _normalize_document(document):
    if not isinstance(document, dict):
        raise SettingsError(400, "Policy must be a JSON object")
    document = _normalize_names(document, EDITABLE_SECTIONS | {"hosts"}, "policy")
    fields = {"acls": ("action", "proto", "src", "dst"),
              "grants": ("src", "dst", "ip", "app", "via"),
              "ssh": ("action", "src", "dst", "users", "checkPeriod", "acceptEnv"),
              "nodeAttrs": ("target", "attr", "ipPool")}
    for section, names in fields.items():
        if isinstance(document.get(section), list):
            document[section] = [_normalize_names(rule, names, "grant" if section == "grants" else section)
                                 for rule in document[section]]
    return document

def _revision(raw):
    return hashlib.sha256(raw).hexdigest()


def rule_label(title, index, rule):
    """What the console calls a rule: its own name, or its position from 1.

    Headscale ignores members that start with "#", so the name is kept in the rule.
    """
    name = rule.get("#name") if isinstance(rule, dict) else None
    if isinstance(name, str):
        name = re.sub(r"[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+", " ", name).strip()[:MAX_NAME_LENGTH].strip()
        if name:
            return "%s “%s”" % (title, name)
    return "%s %d" % (title, index + 1)


def _rule_position(match, document):
    parts = match.group(1).split("/")
    title = {"acls": "ACL", "grants": "Grant", "ssh": "SSH rule"}.get(parts[0])
    if title and len(parts) > 1 and parts[1].isdecimal():
        index, rules = int(parts[1]), document.get(parts[0])
        rule = rules[index] if isinstance(rules, list) and index < len(rules) else None
        return rule_label(title, index, rule) + ": "
    return parts[0] + ": "


def _rejection_message(error, document):
    """Explain a policy refusal on one line, using Headscale's own reason."""
    fallback = "Headscale rejected the policy; check its rules and tests"
    try:
        body = error.read(MAX_POLICY_BYTES + 1)
        reason = json.loads(body)["message"] if len(body) <= MAX_POLICY_BYTES else None
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, RecursionError):
        reason = None
    if not isinstance(reason, str) or re.search(r"\bgoroutine \d+|\bpanic:|Traceback \(", reason):
        return fallback
    text = ""
    for line in reason.splitlines():
        line = " ".join("".join(" " if char.isspace() else char for char in line
                                if char.isspace() or unicodedata.category(char)[0] != "C").split())
        if line:
            text += (" " if text.endswith(":") else "; " if text else "") + line
    text = re.sub(r"^(?:parsing policy: )?(?:parsing policy from bytes: )?", "", text)
    text = re.sub(r'json: cannot unmarshal JSON \w+ into Go \S+ within "/([^"]*)": ',
                  lambda match: _rule_position(match, document), text)
    text = re.sub(r"\bhskey-[\w-]+|\bBearer [^\s\"'),;]+", "[hidden]", text)
    text = re.sub(r"(?<![\w./-])/(?:app|data|etc|home|opt|proc|root|run|srv|tmp|usr|var)/[^\s\"':;,]*", "[file]", text)
    if not text:
        return fallback
    hints = [hint for pattern, hint in REJECTION_HINTS if re.search(pattern, text)]
    if len(text) > MAX_REASON_LENGTH:
        text = text[:MAX_REASON_LENGTH].rstrip() + "…"
    elif text[-1] not in ".!?":
        text += "."
    return " ".join(["Headscale rejected the policy: " + text] + hints)


def _implicit_allow_all(document):
    # Headscale's policy manager checks nil slices, including JSON null.
    return document.get("acls") is None and document.get("grants") is None


def _single_address(text):
    """The address a policy selector stands for; None for a range or a name."""
    try:
        network = ipaddress.ip_network(text.strip().replace("[", "").replace("]", ""))
    except ValueError:
        return None
    return network.network_address if network.prefixlen == network.max_prefixlen else None


def _without_addresses(document, addresses):
    """A copy of the policy without the entries that mean exactly these addresses.

    A rule goes with its last source or destination. A section that becomes
    empty stays as an empty list: without any section, everything is allowed.
    """
    result = dict(document)
    hosts = document.get("hosts")
    aliases = {name for name, value in hosts.items() if isinstance(value, str) and
               _single_address(value) in addresses} if isinstance(hosts, dict) else set()
    if aliases:
        result["hosts"] = {name: value for name, value in hosts.items() if name not in aliases}

    def matches(item, ports):
        if not isinstance(item, str):
            return False
        name = item.rpartition(":")[0] if ports else item
        address = _single_address(name)
        return name in aliases if address is None else address in addresses

    for section, fields in ADDRESS_FIELDS.items():
        if not isinstance(document.get(section), list):
            continue
        result[section] = []
        for rule in document[section]:
            emptied = False
            for field in fields:
                values = rule.get(field) if isinstance(rule, dict) else None
                if not isinstance(values, list):
                    continue
                kept = [item for item in values if not matches(item, section == "acls" and field == "dst")]
                if len(kept) != len(values):
                    rule = {**rule, field: kept}
                    emptied = emptied or not kept
            if not emptied:
                result[section].append(rule)
    return result


def _atomic_write(path, data, mode=0o600):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix="." + path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), mode)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        dirfd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dirfd)
        finally:
            os.close(dirfd)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


@contextlib.contextmanager
def _locked(path):
    # A new open description per request makes flock serialize threads as well
    # as other cooperating package processes; never lock the file being renamed.
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _supervised_rosetta_child(entry, proc, pidfile, supervisor_uid=0):
    """Rosetta owns /proc/exe, so also require the trusted Supervisor parent."""
    try:
        pidfile = Path(pidfile)
        info = pidfile.stat()
        if info.st_uid != supervisor_uid or stat.S_IMODE(info.st_mode) & 0o022:
            return False
        supervisor_pid = pidfile.read_text(encoding="ascii").strip()
        if not supervisor_pid.isdecimal():
            return False
        status = (entry / "status").read_text(encoding="ascii")
        parent = next(line.split(":", 1)[1].strip() for line in status.splitlines()
                      if line.startswith("PPid:"))
        if parent != supervisor_pid:
            return False
        supervisor = Path(proc) / supervisor_pid
        if supervisor.stat().st_uid != supervisor_uid:
            return False
        argv = (supervisor / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
        return argv in ([b"/usr/bin/python3", b"/usr/bin/supervisord", b"-c", b"/app/code/supervisord.conf"],
                        [b"/usr/bin/supervisord", b"-c", b"/app/code/supervisord.conf"],
                        [b"/run/rosetta/rosetta", b"/usr/bin/python3", b"/usr/bin/python3",
                         b"/usr/bin/supervisord", b"-c", b"/app/code/supervisord.conf"])
    except (OSError, ValueError, UnicodeError, StopIteration):
        return False


def _checked_pidfd(config_path, executable="/usr/local/bin/headscale", proc="/proc",
                   supervisor_pidfile="/run/supervisord.pid", supervisor_uid=0):
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise SettingsError(503, "Headscale reload is unavailable")
    matches = []
    for entry in Path(proc).iterdir():
        if not entry.name.isdecimal():
            continue
        fd = None
        try:
            fd = os.pidfd_open(int(entry.name), 0)
            if entry.stat().st_uid != os.geteuid():
                continue
            argv = (entry / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
            if argv != [os.fsencode(executable), b"serve", b"--config", os.fsencode(config_path)]:
                continue
            actual_exe = os.readlink(entry / "exe")
            if actual_exe != executable and not (
                    actual_exe == "/run/rosetta/rosetta" and
                    _supervised_rosetta_child(entry, proc, supervisor_pidfile, supervisor_uid)):
                continue
            matches.append(fd)
            fd = None
        except (OSError, ValueError):
            continue
        finally:
            if fd is not None:
                os.close(fd)
    if len(matches) != 1:
        for fd in matches:
            os.close(fd)
        raise SettingsError(503, "Could not identify the Headscale server for reload")
    return matches[0]


class PolicyManager:
    def __init__(self, api, config_path="/app/data/config.yaml", policy_path="/app/data/acl.hujson",
                 hujson_binary="/usr/local/bin/headscale-hujson", pidfd_factory=None,
                 saved_ipv6_path="/app/data/ip-versions/saved.json"):
        self.api = api
        self.config_path = Path(config_path)
        self.policy_path = Path(policy_path)
        self.backup_path = self.policy_path.with_name(self.policy_path.name + ".previous")
        self.marker_path = self.policy_path.with_name(self.policy_path.name + ".managed")
        self.pending_path = self.policy_path.with_name(self.policy_path.name + ".pending")
        self.lock_path = self.policy_path.with_name(self.policy_path.name + ".lock")
        self.saved_ipv6_path = Path(saved_ipv6_path)
        self.hujson_binary = hujson_binary
        self.pidfd_factory = pidfd_factory or (lambda: _checked_pidfd(str(self.config_path)))

    def _mode(self):
        try:
            with self.config_path.open(encoding="utf-8") as handle:
                config = yaml.safe_load(handle)
            policy = config.get("policy")
            path = policy.get("path")
            if policy.get("mode") != "file" or not isinstance(path, str) or not path:
                raise ValueError
            resolved = Path(path)
            if not resolved.is_absolute():
                resolved = self.config_path.parent / resolved
            if resolved.resolve() != self.policy_path.resolve():
                raise ValueError
        except (OSError, ValueError, TypeError, AttributeError, yaml.YAMLError):
            raise SettingsError(503, "Headscale is not configured for the package policy file") from None

    def _read(self, path):
        with open(path, "rb") as handle:
            raw = handle.read(MAX_POLICY_BYTES + 1)
        if len(raw) > MAX_POLICY_BYTES:
            raise SettingsError(413, "Policy file is too large")
        return raw

    def _parse(self, raw):
        if not raw.strip():
            return {}
        try:
            process = subprocess.run([self.hujson_binary], input=raw, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, timeout=10, check=True)
            document = safe_json_loads(process.stdout)
            if not isinstance(document, dict):
                raise ValueError
            return document
        except (OSError, ValueError, UnicodeError, subprocess.SubprocessError):
            raise SettingsError(400, "The policy file is not a valid HuJSON object") from None

    def _current(self):
        if self.pending_path.exists():
            raise SettingsError(503, "Policy operation interrupted; restart the app in Cloudron to reload the file")
        self._mode()
        raw = self._read(self.policy_path)
        # In file mode Headscale's native endpoint returns the configured file.
        # A mismatch indicates the server and package are not using the same file.
        try:
            response = self.api("GET", "/api/v1/policy")
        except (ValueError, TypeError):
            raise SettingsError(503, "Headscale policy response is invalid") from None
        policy_text = response.get("policy", "") if isinstance(response, dict) else None
        if not isinstance(policy_text, str) or policy_text.encode("utf-8") != raw:
            raise SettingsError(503, "The Headscale policy file does not match the running server")
        return raw, _normalize_document(self._parse(raw))

    def _saved_ipv6(self):
        """The IPv6 addresses kept for devices while IPv6 is off (see ip_versions.py)."""
        try:
            devices = json.loads(self.saved_ipv6_path.read_bytes())["devices"]
            return [{"id": str(item["id"]), "machineKey": item["machineKey"], "ipv6": item["ipv6"]} for item in devices]
        except FileNotFoundError:
            return []
        except (OSError, ValueError, TypeError, KeyError):
            raise SettingsError(503, "The saved IPv6 addresses of the devices could not be read") from None

    def _device_addresses(self, number):
        try:
            nodes = self.api("GET", "/api/v1/node").get("nodes") or []
            node = next((item for item in nodes if str(item["id"]) == number), None)
            if node is None:
                raise SettingsError(409, "This machine no longer exists. Refresh the list.")
            addresses = {ipaddress.ip_address(value) for value in node.get("ipAddresses") or []}
            if all(address.version == 4 for address in addresses):
                addresses |= {ipaddress.ip_address(item["ipv6"]) for item in self._saved_ipv6()
                              if (item["id"], item["machineKey"]) == (number, node.get("machineKey"))}
            return addresses
        except (ValueError, TypeError, KeyError, AttributeError):
            raise SettingsError(503, "Headscale returned an unreadable device list") from None

    def _snapshot(self, raw, document):
        try:
            saved_ipv6 = self._saved_ipv6()
        except SettingsError:
            saved_ipv6 = []
        return {"document": document, "revision": _revision(raw), "savedIpv6": saved_ipv6,
                "rollbackAvailable": self.backup_path.is_file(),
                "implicitAllowAll": _implicit_allow_all(document)}

    def _candidate(self, payload, current, raw):
        if not isinstance(payload, dict) or set(payload) != {"revision", "document"}:
            raise SettingsError(400, "A revision and policy document are required")
        if payload["revision"] != _revision(raw):
            raise SettingsError(409, "Policy changed; refresh before applying")
        document = _normalize_document(payload["document"])
        before = {k: v for k, v in current.items() if k not in EDITABLE_SECTIONS}
        after = {k: v for k, v in document.items() if k not in EDITABLE_SECTIONS}
        if _canonical(before) != _canonical(after):
            raise SettingsError(400, "Sections outside this editor must remain unchanged")
        return document, self._encode(document)

    @staticmethod
    def _encode(document):
        try:
            candidate = _pretty(document).encode("utf-8")
        except UnicodeEncodeError:
            raise SettingsError(400, "Invalid policy document") from None
        if len(candidate) > MAX_POLICY_BYTES:
            raise SettingsError(413, "Policy file is too large")
        return candidate

    def _validate(self, raw, timeout=30):
        try:
            self.api("POST", "/api/v1/policy/check", {"policy": raw.decode("utf-8")}, timeout=timeout)
        except urllib.error.HTTPError as error:
            if 400 <= error.code < 500 and error.code not in (401, 403, 404):
                try:
                    document = self._parse(raw)
                except SettingsError:
                    document = {}
                raise SettingsError(400, _rejection_message(error, document)) from None
            raise SettingsError(503, "Headscale policy validation is unavailable") from None
        except (OSError, UnicodeError, ValueError, TypeError):
            raise SettingsError(503, "Headscale policy validation is unavailable") from None

    def public(self):
        with _locked(self.lock_path):
            raw, document = self._current()
            return self._snapshot(raw, document)

    def preview(self, payload):
        with _locked(self.lock_path):
            raw, current = self._current()
            document, candidate = self._candidate(payload, current, raw)
            self._validate(candidate)
            diff = "".join(difflib.unified_diff(raw.decode("utf-8").splitlines(keepends=True),
                                                candidate.decode("utf-8").splitlines(keepends=True),
                                                fromfile="current", tofile="candidate"))
            return {"diff": diff, "implicitAllowAllBefore": _implicit_allow_all(current),
                    "implicitAllowAllAfter": _implicit_allow_all(document)}

    @staticmethod
    def _wait_exit(fd, timeout):
        poller = select.poll()
        poller.register(fd, select.POLLIN)
        return bool(poller.poll(max(0, int(timeout * 1000))))

    @staticmethod
    def _terminate(fd):
        # headscale-start.sh pauses after an early stop; this one is requested.
        with contextlib.suppress(OSError):
            START_STATE.unlink(missing_ok=True)
        signal.pidfd_send_signal(fd, signal.SIGTERM)

    def _wait_process(self, deadline):
        while time.monotonic() < deadline:
            try:
                fd = self.pidfd_factory()
                if not self._wait_exit(fd, 0):
                    return fd
                os.close(fd)
            except SettingsError:
                pass
            time.sleep(min(0.2, max(0, deadline - time.monotonic())))
        raise SettingsError(503, "Headscale did not restart before the timeout")

    def _wait_ready(self, expected, deadline):
        while time.monotonic() < deadline:
            fd = self._wait_process(deadline)
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                health = self.api("GET", "/health", timeout=min(2, remaining))
                if not isinstance(health, dict) or health.get("status") != "pass":
                    raise OSError("not healthy")
                if self._read(self.policy_path) != expected:
                    raise SettingsError(409, "Policy changed during the Headscale restart")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._validate(expected, timeout=min(5, remaining))
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                live = self.api("GET", "/api/v1/policy", timeout=min(2, remaining))
                live_policy = live.get("policy", "") if isinstance(live, dict) else None
                if not isinstance(live_policy, str) or live_policy.encode("utf-8") != expected:
                    raise SettingsError(503, "The restarted server has a different policy file")
                if self._read(self.policy_path) != expected:
                    raise SettingsError(409, "Policy changed during the Headscale restart")
                if self._wait_exit(fd, 0):
                    raise OSError("Headscale exited during verification")
                return
            except SettingsError as error:
                if error.status != 503:
                    raise
            except (OSError, urllib.error.URLError, ValueError, TypeError):
                pass
            finally:
                os.close(fd)
            time.sleep(min(0.2, max(0, deadline - time.monotonic())))
        raise SettingsError(503, "Headscale health was not confirmed before the timeout")

    def _recover(self, old_fd, raw):
        # The candidate might have been read before rollback. Terminate the
        # first supervised generation after the original process exits; the
        # following one can only read the restored file.
        deadline = time.monotonic() + RECOVERY_TIMEOUT
        try:
            if not self._wait_exit(old_fd, max(0, deadline - time.monotonic())):
                return False
            fd = self._wait_process(deadline)
            try:
                self._terminate(fd)
                if not self._wait_exit(fd, max(0, deadline - time.monotonic())):
                    return False
            finally:
                os.close(fd)
            self._wait_ready(raw, deadline)
            return True
        except (SettingsError, OSError, urllib.error.URLError, ValueError, TypeError):
            return False

    def _clear_pending(self):
        self.pending_path.unlink(missing_ok=True)
        directory = os.open(self.pending_path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def _replace(self, raw, candidate, allow_invalid_current=False):
        # Validate both the new candidate and the exact recovery copy against
        # live state. Abort if another editor changed the source in the meantime.
        self._validate(candidate)
        backup_current = True
        try:
            self._validate(raw)
        except SettingsError as error:
            if error.status != 400:
                raise
            if not allow_invalid_current:
                raise SettingsError(400, "The policy now in use no longer passes this check, so it cannot be kept "
                                         "as a backup and nothing was changed. " + str(error)) from None
            backup_current = False
        if self._read(self.policy_path) != raw:
            raise SettingsError(409, "Policy changed; refresh before applying")
        fd = self.pidfd_factory()
        try:
            mode = stat.S_IMODE(self.policy_path.stat().st_mode)
            try:
                previous_backup = self._read(self.backup_path)
                previous_backup_mode = stat.S_IMODE(self.backup_path.stat().st_mode)
            except FileNotFoundError:
                previous_backup = None
                previous_backup_mode = 0o600
            marker_existed = self.marker_path.exists()
            backup_touched = False
            pending_touched = False
            signal_sent = False
            try:
                if not marker_existed:
                    _atomic_write(self.marker_path, b"managed\n")
                if backup_current:
                    backup_touched = True
                    _atomic_write(self.backup_path, raw)
                if self._read(self.policy_path) != raw:
                    raise SettingsError(409, "Policy changed; refresh before applying")
                if self.pending_path.exists():
                    raise SettingsError(503, "Policy operation interrupted; restart the app in Cloudron to reload the file")
                pending_touched = True
                _atomic_write(self.pending_path, b"pending\n")
                _atomic_write(self.policy_path, candidate, mode)
                deadline = time.monotonic() + RESTART_TIMEOUT
                self._terminate(fd)
                signal_sent = True
                if not self._wait_exit(fd, max(0, deadline - time.monotonic())):
                    raise SettingsError(503, "Headscale did not stop before the timeout")
                self._wait_ready(candidate, deadline)
            except Exception as error:
                try:
                    # Do not overwrite an external modification during rollback.
                    current = self._read(self.policy_path)
                    if current == candidate:
                        _atomic_write(self.policy_path, raw, mode)
                    elif current != raw:
                        raise OSError("policy changed externally")
                    if backup_touched:
                        if previous_backup is None:
                            self.backup_path.unlink(missing_ok=True)
                        else:
                            _atomic_write(self.backup_path, previous_backup, previous_backup_mode)
                    if not marker_existed:
                        self.marker_path.unlink(missing_ok=True)
                except OSError:
                    raise SettingsError(503, "Policy update failed; inspect the policy and backup files") from None
                if signal_sent:
                    healthy = self._recover(fd, raw)
                elif pending_touched:
                    try:
                        if self._wait_exit(fd, 0):
                            # The old process died before the signal; a replacement
                            # might already have loaded the candidate.
                            healthy = self._recover(fd, raw)
                        else:
                            self._wait_ready(raw, time.monotonic() + RECOVERY_TIMEOUT)
                            healthy = not self._wait_exit(fd, 0) or self._recover(fd, raw)
                    except (SettingsError, OSError, ValueError, TypeError):
                        healthy = False
                else:
                    healthy = True
                if not healthy:
                    raise SettingsError(503, "Previous policy file restored; Headscale health could not be confirmed") from None
                if pending_touched:
                    try:
                        self._clear_pending()
                    except OSError:
                        raise SettingsError(503, "Policy operation interrupted; restart the app in Cloudron to reload the file") from None
                if signal_sent:
                    reason = ". " + str(error) if isinstance(error, SettingsError) and error.status == 400 else ""
                    raise SettingsError(503, "Policy update failed; previous policy restored and Headscale is healthy" + reason) from None
                if isinstance(error, SettingsError):
                    raise
                raise SettingsError(503, "Headscale restart failed; the policy file was restored") from None
            else:
                try:
                    self._clear_pending()
                except OSError:
                    raise SettingsError(503, "Policy operation interrupted; restart the app in Cloudron to reload the file") from None
        finally:
            os.close(fd)

    def save(self, payload):
        with _locked(self.lock_path):
            raw, current = self._current()
            document, candidate = self._candidate(payload, current, raw)
            if _canonical(current) == _canonical(document):
                return self._snapshot(raw, current)
            self._replace(raw, candidate)
            return self._snapshot(candidate, document)

    def remove_device(self, payload):
        """Take a device out of the policy, by its addresses, before it is deleted."""
        number = payload.get("nodeId") if isinstance(payload, dict) and set(payload) == {"nodeId"} else None
        if not isinstance(number, str) or not re.fullmatch(r"[0-9]{1,20}", number):
            raise SettingsError(400, "A machine ID is required")
        with _locked(self.lock_path):
            raw, current = self._current()
            document = _without_addresses(current, self._device_addresses(number))
            changed = _canonical(current) != _canonical(document)
            if changed:
                self._replace(raw, self._encode(document))
            return {"changed": changed}

    def restore(self, payload):
        with _locked(self.lock_path):
            raw, current = self._current()
            if not isinstance(payload, dict) or set(payload) != {"revision"}:
                raise SettingsError(400, "A revision is required")
            if payload["revision"] != _revision(raw):
                raise SettingsError(409, "Policy changed; refresh before restoring")
            try:
                previous = self._read(self.backup_path)
            except FileNotFoundError:
                raise SettingsError(409, "No previous policy is available") from None
            document = _normalize_document(self._parse(previous))
            if previous != raw:
                self._replace(raw, previous, allow_invalid_current=True)
            return self._snapshot(previous, document)


class RouteManager:
    def __init__(self, api, lock_path="/app/data/acl.hujson.lock"):
        self.api = api
        self.lock_path = Path(lock_path)

    def _nodes(self):
        try:
            result = self.api("GET", "/api/v1/node")
        except (ValueError, TypeError):
            raise SettingsError(503, "Headscale routes are unavailable") from None
        raw_nodes = result.get("nodes") if isinstance(result, dict) else None
        if not isinstance(result, dict) or (raw_nodes is not None and not isinstance(raw_nodes, list)):
            raise SettingsError(503, "Headscale routes are unavailable")
        nodes = []
        for node in raw_nodes or []:
            if not isinstance(node, dict):
                raise SettingsError(503, "Headscale routes are unavailable")
            node_id = str(node.get("id", ""))
            if not node_id.isdecimal() or not 0 < int(node_id) < 2**64:
                raise SettingsError(503, "Headscale routes are unavailable")
            item = {"id": node_id, "name": node.get("givenName") or node.get("name") or node_id}
            for field in ("availableRoutes", "approvedRoutes", "subnetRoutes"):
                value = node.get(field) or []
                if not isinstance(value, list) or not all(isinstance(route, str) for route in value):
                    raise SettingsError(503, "Headscale routes are unavailable")
                item[field] = value
            revision_data = {key: sorted(item[key]) for key in ("availableRoutes", "approvedRoutes", "subnetRoutes")}
            revision_data["id"] = node_id
            item["revision"] = _revision(_canonical(revision_data).encode("utf-8"))
            nodes.append(item)
        return nodes

    def public(self):
        with _locked(self.lock_path):
            return {"nodes": self._nodes()}

    def save(self, payload):
        if not isinstance(payload, dict) or set(payload) != {"nodeId", "revision", "approvedRoutes"}:
            raise SettingsError(400, "A node, revision and route list are required")
        node_id = payload["nodeId"]
        if isinstance(node_id, bool) or not str(node_id).isdecimal() or not 0 < int(node_id) < 2**64:
            raise SettingsError(400, "Invalid node ID")
        node_id = str(node_id)
        routes = payload["approvedRoutes"]
        if not isinstance(routes, list) or len(routes) > 1024 or not all(isinstance(route, str) for route in routes):
            raise SettingsError(400, "Invalid route list")
        if len(set(routes)) != len(routes):
            raise SettingsError(400, "Route list contains duplicates")
        with _locked(self.lock_path):
            nodes = self._nodes()
            node = next((node for node in nodes if node["id"] == node_id), None)
            if node is None or payload["revision"] != node["revision"]:
                raise SettingsError(409, "Node routes changed; refresh before applying")
            allowed = set(node["availableRoutes"]) | set(node["approvedRoutes"])
            expected = set(routes)
            if expected & EXIT_ROUTES:
                expected |= EXIT_ROUTES  # Headscale automatically adds the other IP family.
            if not expected <= allowed:
                raise SettingsError(400, "Only announced or already approved routes may be approved")
            try:
                self.api("POST", "/api/v1/node/" + node_id + "/approve_routes", {"routes": routes})
            except (ValueError, TypeError):
                raise SettingsError(503, "Headscale routes response is invalid; refresh and review") from None
            nodes = self._nodes()
            actual = next((node for node in nodes if node["id"] == node_id), None)
            if actual is None or set(actual["approvedRoutes"]) != expected:
                raise SettingsError(409, "Headscale returned different approved routes; refresh and review")
            return {"nodes": nodes}
