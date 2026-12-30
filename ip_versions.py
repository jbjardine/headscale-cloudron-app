#!/usr/bin/env python3
"""Turn IPv6 off or on for the whole Headscale network.

Headscale drops the IPv6 addresses of a network without its IPv6 range, but
gives them out again in device order when the range returns: a rule that names
an address could then admit another device. So the package keeps the address of
each device and writes it back itself, and never lets Headscale refill them.

The change is a journal, pending.json, with these stages:
  requested    written by the console, just before it stops Headscale
  writing      the plan and the backups are complete; database, then config.yaml
  applied      Headscale may start on the new settings; the console checks them
  rollback     the console asks for the previous settings
  rolled-back, refused   finished without the change
headscale-start.sh runs this file before each Headscale start. "requested" goes
forward once. Any other unfinished stage means that nobody confirmed the change
(a crash, a failed start, an app restart), and the previous settings return.

saved.json stays after IPv6 returned. A restored backup can pair an older
database with it: devices without their address get it back at the next start,
before Headscale could give it to another device.
"""

import contextlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import time
import urllib.error
import urllib.parse

import yaml

import derp_config
from derp_settings import ConfigManager, headscale_accepts, listener_problem
from policy_settings import SettingsError, _atomic_write, _canonical, _locked, _name_fold, _revision, rule_label

DIRECTORY = "/app/data/ip-versions"
DEFAULT_PREFIX = "fd7a:115c:a1e0::/48"
SERVICE_ADDRESS = ipaddress.ip_address("fd7a:115c:a1e0::53")  # Tailscale's own DNS address.
CHANGE_TIMEOUT = 60.0
FINISHED = ("rolled-back", "refused")
SECTIONS = {"acls": "ACL", "grants": "Grant", "ssh": "SSH rule", "nodeAttrs": "Node attribute"}


def _write_json(path, value):
    _atomic_write(path, (json.dumps(value, indent=1) + "\n").encode("utf-8"))


def _read_json(path):
    try:
        return json.loads(Path(path).read_bytes())
    except FileNotFoundError:
        return None


def allocate(prefix, used, reserved):
    """The first free address of prefix outside every reserved range."""
    candidate = prefix.network_address + 1
    while candidate in prefix:
        blocker = next((network for network in reserved if candidate in network), None)
        if blocker is not None:
            candidate = blocker.broadcast_address + 1
        elif candidate in used or candidate == SERVICE_ADDRESS:
            candidate += 1
        else:
            return candidate
    raise ValueError("no free IPv6 address")


def assign(nodes, prefix, saved, reserved):
    """Give every device its present, saved or a free address, in that order.

    nodes are (id, machine key, ipv6) and saved maps (id, machine key) to an
    address. Saved addresses of deleted devices are not given to others.
    """
    prefix = ipaddress.ip_network(prefix)
    reserved = [ipaddress.ip_network(item) for item in reserved]
    used = {ipaddress.ip_address(value) for value in saved.values()}
    used |= {ipaddress.ip_address(address) for _, _, address in nodes if address}
    result, holders = {}, set()
    for number, key, address in nodes:
        for value in (address, saved.get((number, key))):
            value = ipaddress.ip_address(value) if value else None
            if value is not None and value in prefix and value not in holders:
                result[number] = str(value)
                holders.add(value)
                break
    for number, _, _ in nodes:
        if number not in result:
            value = allocate(prefix, used | holders, reserved)
            result[number] = str(value)
            holders.add(value)
    return result


class Offline:
    """The part that runs while Headscale is stopped."""

    def __init__(self, directory=DIRECTORY, config_path="/app/data/config.yaml"):
        self.directory = Path(directory)
        self.config_path = Path(config_path)
        self.journal_path = self.directory / "pending.json"
        self.saved_path = self.directory / "saved.json"

    def _stage(self, journal, stage, **values):
        journal.update(stage=stage, **values)
        if stage in FINISHED:
            # config.yaml may hold an OIDC client secret.
            for name in ("before", "after"):
                journal.pop(name, None)
        _write_json(self.journal_path, journal)

    def _open(self, journal):
        path = Path(journal["database"])
        if not path.is_file():
            raise OSError("the database file is missing")
        return sqlite3.connect(path, timeout=10, isolation_level=None)

    @staticmethod
    def _rows(database):
        return [(int(number), key or "", address or None) for number, key, address in
                database.execute("SELECT id, machine_key, ipv6 FROM nodes ORDER BY id")]

    def _backup(self, database):
        target = self.directory / "db.sqlite.backup"
        temporary = self.directory / ".db.sqlite.new"
        temporary.unlink(missing_ok=True)
        os.close(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
        copy = sqlite3.connect(temporary)
        try:
            database.backup(copy)
            if copy.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise OSError("the database backup is damaged")
        finally:
            copy.close()
        with open(temporary, "rb+") as handle:
            os.fsync(handle.fileno())
        os.replace(temporary, target)

    def _update(self, database, addresses):
        database.execute("BEGIN IMMEDIATE")
        try:
            for number, key, address in addresses:
                database.execute("UPDATE nodes SET ipv6 = ? WHERE id = ? AND machine_key = ?", (address, number, key))
            database.execute("COMMIT")
        except BaseException:
            database.execute("ROLLBACK")
            raise

    def _config(self, text):
        target = self.config_path.resolve()
        _atomic_write(target, text.encode("utf-8"), stat.S_IMODE(target.stat().st_mode))

    def run(self):
        """Returns False when the previous settings could not be put back yet."""
        with _locked(self.directory / "lock"):
            journal = _read_json(self.journal_path)
            if not journal or journal["stage"] in FINISHED:
                self._refill()
                return True
            if journal["stage"] == "requested":
                return self._forward(journal)
            return self._backward(journal)

    def _refill(self):
        saved = _read_json(self.saved_path)
        if not saved:
            return
        config = yaml.safe_load(self.config_path.read_bytes())
        prefix = (config.get("prefixes") or {}).get("v6")
        source = config.get("database") or {}
        path = self.config_path.parent / str((source.get("sqlite") or {}).get("path") or "")
        if prefix != saved["prefix"] or source.get("type") not in ("sqlite", "sqlite3") or not path.is_file():
            return
        with contextlib.closing(self._open({"database": path})) as database:
            rows = self._rows(database)
            if all(address for _, _, address in rows):
                return
            addresses = assign(rows, prefix, {(item["id"], item["machineKey"]): item["ipv6"] for item in saved["devices"]},
                               saved.get("reserved") or [])
            self._update(database, [(number, key, addresses[number]) for number, key, address in rows if not address])

    def _forward(self, journal):
        database = None
        try:
            if self.config_path.read_bytes().decode("utf-8") != journal["before"]:
                raise OSError("config.yaml changed")
            database = self._open(journal)
            rows = self._rows(database)
            self._backup(database)
            _atomic_write(self.directory / "config.yaml.backup", journal["before"].encode("utf-8"))
            if journal["action"] == "off":
                after = {number: None for number, _, _ in rows}
                _write_json(self.saved_path, {"prefix": journal["prefix"], "savedAt": int(time.time()), "reserved": journal["reserved"], "devices": [
                    {"id": number, "machineKey": key, "ipv6": address} for number, key, address in rows if address]})
            else:
                saved = _read_json(self.saved_path) or {"devices": []}
                known = {(item["id"], item["machineKey"]): item["ipv6"] for item in saved["devices"]}
                after = assign(rows, journal["prefix"], known, journal["reserved"])
                known.update({(number, key): after[number] for number, key, _ in rows})
                _write_json(self.saved_path, {"prefix": journal["prefix"], "savedAt": saved.get("savedAt") or int(time.time()),
                                              "reserved": journal["reserved"], "devices": [
                    {"id": number, "machineKey": key, "ipv6": address} for (number, key), address in known.items()]})
            self._stage(journal, "writing", nodes=[{"id": number, "machineKey": key, "before": address, "after": after[number]}
                                                   for number, key, address in rows])
            self._update(database, [(item["id"], item["machineKey"], item["after"]) for item in journal["nodes"]])
            self._config(journal["after"])
            self._stage(journal, "applied")
            return True
        except (OSError, ValueError, KeyError, sqlite3.Error) as error:
            if database is not None:
                database.close()
                database = None
            if journal["stage"] == "requested":
                self._stage(journal, "refused", reason=str(error))
                return True
            return self._backward(journal)
        finally:
            if database is not None:
                database.close()

    def _backward(self, journal):
        """Either half alone is harmless: Headscale never refills addresses by itself."""
        database = self._open(journal)
        try:
            known = {item["id"]: item for item in journal["nodes"]}
            rows = self._rows(database)
            if journal["action"] == "off":
                # A device enrolled during the change has no address to return to.
                saved = {(item["id"], item["machineKey"]): item["before"] for item in journal["nodes"] if item["before"]}
                fresh = assign(rows, journal["prefix"], saved, journal["reserved"])
                back = {number: known[number]["before"] if number in known else fresh[number] for number, _, _ in rows}
            else:
                back = {number: known[number]["before"] if number in known else None for number, _, _ in rows}
            self._update(database, [(number, key, back[number]) for number, key, _ in rows])
        finally:
            database.close()
        text = self.config_path.read_bytes().decode("utf-8")
        if text == journal["after"]:
            self._config(journal["before"])
        elif text != journal["before"]:
            # The app start may have edited another section since.
            self._config(derp_config.edit(text, {("prefixes", "v6"): journal["prefix"] if journal["action"] == "off" else ""})[0])
        self._stage(journal, "rolled-back")
        return True


def _networks(value, hosts, ports):
    """The network a policy selector stands for, and its port."""
    port = ""
    if ports:
        value, _, port = value.rpartition(":")
    name = value
    if isinstance(hosts.get(value), str):
        value = hosts[value]
    try:
        # Headscale also reads [address]/bits.
        return ipaddress.ip_network(value.replace("[", "").replace("]", ""), strict=False), name, port
    except ValueError:
        return None, name, port


def _section(document, name):
    return next((value for key, value in document.items() if _name_fold(key) == name.lower()), None)


def _strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


class PolicyReader:
    """What a policy says about single addresses, by device."""

    def __init__(self, document, nodes, v4, v6):
        self.document = document
        hosts = _section(document, "hosts")
        self.hosts = hosts if isinstance(hosts, dict) else {}
        self.nodes, self.ranges = nodes, {4: v4, 6: v6}
        self.owner = {ipaddress.ip_address(node[name]): node for node in nodes for name in ("ipv4", "ipv6") if node[name]}

    def rules(self):
        for section, label in SECTIONS.items():
            rules = self.document.get(section)
            for index, rule in enumerate(rules if isinstance(rules, list) else []):
                if isinstance(rule, dict):
                    yield section, rule_label(label, index, rule), {key: value for key, value in rule.items() if not key.startswith("#")}

    def _tests(self):
        for section, label in (("tests", "Policy test"), ("sshTests", "SSH test")):
            tests = _section(self.document, section)
            for index, test in enumerate(tests if isinstance(tests, list) else []):
                if isinstance(test, dict):
                    yield "%s %d" % (label, index + 1), test

    def named(self):
        """(place, network) for every IPv6 address or range in the policy."""
        found = []

        def add(place, values, ports=False):
            for value in _strings(values):
                network = _networks(value, {}, ports)[0]
                if network is not None and network.version == 6 and (place, network) not in found:
                    found.append((place, network))
        for name, value in self.hosts.items():
            add("Host alias " + str(name), value)
        for section, label, rule in self.rules():
            for field, value in rule.items():
                add(label, value, section == "acls" and field == "dst")
        for label, test in self._tests():
            for field, value in test.items():
                add(label, value, _name_fold(field) in ("accept", "deny"))
        return found

    def _side(self, values, ports):
        """(IP versions, comparable key, description) for each selector."""
        result = []
        for value in _strings(values):
            network, name, port = _networks(value, self.hosts, ports)
            if network is None:
                result.append(((4, 6), (name, port), name))
                continue
            version, whole = (network.version,), self.ranges[network.version]
            if network.prefixlen == network.max_prefixlen:
                node = self.owner.get(network.network_address)
                result.append((version, ("device", node["id"], port) if node else (str(network), port),
                               node["name"] if node else str(network.network_address)))
            elif network.prefixlen == 0:
                result.append((version, ("everything", port), str(network)))
            elif whole is not None and whole.subnet_of(network):
                result.append((version, ("all devices", port), "all devices"))
            else:
                inside = [node for address, node in self.owner.items() if address.version == network.version and address in network]
                result += [(version, ("device", node["id"], port), node["name"]) for node in inside]
                if not inside:
                    result.append((version, (str(network), port), str(network)))
        return result

    def only_ipv6(self):
        """Rules whose IPv6 access exists for no IPv4 address."""
        rules, allowed = [], {}
        for section, label, rule in self.rules():
            ends = ("target",) if section == "nodeAttrs" else ("src", "dst")
            sides = [self._side(rule.get(end), section == "acls" and end == "dst") for end in ends]
            if len(sides) == 1:
                sides.append([((4, 6), "", "")])
            rest = _canonical([section, {key: value for key, value in rule.items() if key not in ends}])
            pairs = {version: {(source[1], target[1]): (source, target) for source in sides[0] if version in source[0]
                               for target in sides[1] if version in target[0]} for version in (4, 6)}
            rules.append((label, rest, pairs[6]))
            allowed.setdefault(rest, set()).update(pairs[4])
        problems = []
        for label, rest, pairs in rules:
            names = []
            for key, ends in pairs.items():
                if key not in allowed[rest]:
                    names += [end[2] for end in ends if end[0] == (6,) and end[2] not in names]
            if names:
                problems.append(label + " covers " + ", ".join(names[:5]) + (" and others" if len(names) > 5 else "") + " only by IPv6")
        return problems

    def test_problems(self):
        places = dict.fromkeys(place for place, _ in self.named())
        return [label + " names an IPv6 address" for label, _ in self._tests() if label in places]

    def without_ipv4(self):
        return [label + " already turns IPv4 off for some devices; they would have no address left"
                for section, label, rule in self.rules() if section == "nodeAttrs" and "disable-ipv4" in _strings(rule.get("attr"))]


class IpVersionManager(ConfigManager):
    def __init__(self, api, api_url, gateway=None, directory=DIRECTORY, accepts=headscale_accepts, check_maps=None,
                 **options):
        super().__init__(api, accepts, **options)
        self.api_url = api_url
        self.gateway = gateway or (lambda: {})
        self.check_maps = check_maps or (lambda derp: None)
        self.offline = Offline(directory, self.config_path)
        self.checking = None

    def _listeners(self, document):
        return listener_problem(document, urllib.parse.urlsplit(self.api_url).port)

    def _load(self):
        raw = self.config_path.read_bytes()
        try:
            text = raw.decode("utf-8")
            config = yaml.safe_load(text)
        except (UnicodeError, yaml.YAMLError):
            raise SettingsError(503, "config.yaml is not valid YAML; correct it in the app's terminal") from None
        if not isinstance(config, dict):
            raise SettingsError(503, "config.yaml is empty; correct it in the app's terminal")
        prefixes, database = config.get("prefixes"), config.get("database")
        names = [name for name in config if str(name).lower().split(".")[0] in ("prefixes", "database")]
        names += [name for part in (prefixes, database) if isinstance(part, dict) for name in part]
        if any(name != str(name).lower() or "." in name for name in names):
            raise SettingsError(503, "The prefixes or database section of config.yaml has names in capitals or with dots; "
                                     "write them like v6 or type in the app's terminal")
        sqlite = (database.get("sqlite") or {}) if isinstance(database, dict) else {}
        if not isinstance(database, dict) or database.get("type") not in ("sqlite", "sqlite3") or not isinstance(sqlite.get("path"), str):
            raise SettingsError(503, "This works only with the app's SQLite database. With PostgreSQL, change prefixes.v6 by hand")
        try:
            v4 = ipaddress.ip_network(prefixes.get("v4"), strict=False)
            v6 = ipaddress.ip_network(prefixes["v6"], strict=False) if prefixes.get("v6") else None
            if v4.version != 4 or (v6 is not None and v6.version != 6):
                raise ValueError
        except (ValueError, TypeError, AttributeError):
            raise SettingsError(503, "This network has no usable IPv4 range in config.yaml (prefixes.v4), so IPv6 must stay") from None
        return raw, text, config, v4, v6, (self.config_path.parent / sqlite["path"])

    def _nodes(self):
        try:
            answer = self.api("GET", "/api/v1/node")
            result = []
            for node in answer.get("nodes") or []:
                addresses = {ipaddress.ip_address(value).version: value for value in node.get("ipAddresses") or []}
                result.append({"id": int(node["id"]), "name": node.get("givenName") or node.get("name") or str(node["id"]),
                               "machineKey": node.get("machineKey") or "", "ipv4": addresses.get(4), "ipv6": addresses.get(6),
                               "routes": node.get("approvedRoutes") or []})
            return result
        except (ValueError, TypeError, KeyError, AttributeError):
            raise SettingsError(503, "Headscale returned an unreadable device list") from None

    def _examine(self):
        raw, text, config, v4, v6, database = self._load()
        policy_raw, document = self._current()
        nodes = self._nodes()
        saved = _read_json(self.offline.saved_path)
        prefix = v6 or ipaddress.ip_network((saved or {}).get("prefix") or DEFAULT_PREFIX)
        reader = PolicyReader(document, nodes, v4, prefix)
        named = reader.named()
        blocking = []
        if v6 is not None:
            blocking += [node["name"] + " has no IPv4 address" for node in nodes if not node["ipv4"]]
            blocking += reader.only_ipv6() + reader.test_problems() + reader.without_ipv4()
            names = {str(node["id"]): node["name"] for node in nodes}
            for rule in (self.gateway() or {}).get("rules") or []:
                if ":" in str(rule.get("targetIp")):
                    blocking.append("The gateway service on port %s reaches %s by IPv6" %
                                    (rule.get("listenPort"), names.get(str(rule.get("nodeId")), rule["targetIp"])))
        else:
            known = {(item["id"], item["machineKey"]): item["ipv6"] for item in (saved or {}).get("devices", [])}
            held = {ipaddress.ip_address(value) for node in nodes
                    for value in (node["ipv6"] or known.get((node["id"], node["machineKey"])),) if value}
            blocking += [place + " names " + str(network.network_address) + ", which no present device had: a new device could receive it"
                         for place, network in named if network.prefixlen == 128 and network.network_address in prefix
                         and network.network_address not in held]
        dns = config.get("dns") if isinstance(config.get("dns"), dict) else {}
        mentions = list(dict.fromkeys(place for place, _ in named))
        mentions += ["DNS record " + str(record.get("name")) for record in dns.get("extra_records") or []
                     if isinstance(record, dict) and str(record.get("type")).upper() == "AAAA"]
        mentions += ["IPv6 route " + route + " of " + node["name"] for node in nodes for route in node["routes"]
                     if ":" in route and route != "::/0"]
        reserved = sorted({str(network) for _, network in named if network.subnet_of(prefix) and network != prefix})
        state = {"editable": True, "revision": _revision(raw + b"\0" + policy_raw), "ipv6": v6 is not None, "prefix": str(prefix),
                 "devices": len(nodes), "leftover": len([node for node in nodes if node["ipv6"]]) if v6 is None else 0,
                 "blocking": blocking, "mentions": mentions,
                 "saved": {"at": saved["savedAt"], "devices": len(saved["devices"])} if saved and v6 is None else None}
        return state, raw, text, prefix, database, reserved

    def _journal(self):
        try:
            return _read_json(self.offline.journal_path)
        except ValueError:
            raise SettingsError(503, "An IP version change was interrupted; restart the app in Cloudron") from None

    def public(self):
        with _locked(self.lock_path):
            notice = None
            try:
                journal = self._journal()
                if journal and journal["stage"] == "applied":
                    # The console stopped before it could confirm the change.
                    self.checking = (journal, "after")
                    try:
                        self._ready(None, 5)
                        self._confirm(journal)
                        journal = None
                    except (OSError, ValueError):
                        pass
                if journal and journal["stage"] not in FINISHED:
                    raise SettingsError(503, "An IP version change was interrupted. Restart the app in Cloudron: the previous setting comes back")
                if journal:
                    notice = "The last change did not complete. The previous setting is in place."
                return {**self._examine()[0], "notice": notice}
            except SettingsError as error:
                return {"editable": False, "reason": str(error)}

    def _ready(self, expected, timeout):
        """Compare the running server with the journal."""
        journal, side = self.checking
        answer = self.api("GET", "/api/v1/node", timeout=timeout)
        nodes = {}
        for node in answer.get("nodes") or []:
            addresses = {ipaddress.ip_address(value).version: ipaddress.ip_address(value) for value in node.get("ipAddresses") or []}
            nodes[int(node["id"])] = addresses
        for number, address in journal["ipv4"].items():
            if int(number) in nodes and nodes[int(number)].get(4) != (ipaddress.ip_address(address) if address else None):
                raise OSError("an IPv4 address changed")
        for item in journal["nodes"]:
            wanted = ipaddress.ip_address(item[side]) if item[side] else None
            if item["id"] in nodes and nodes[item["id"]].get(6) != wanted:
                raise OSError("an IPv6 address is not as planned")
        if journal["action"] == "off" and side == "after" and any(6 in item for item in nodes.values()):
            raise OSError("an IPv6 address is left")

    def _confirm(self, journal):
        with _locked(self.offline.directory / "lock"):
            self.offline.journal_path.unlink(missing_ok=True)

    def save(self, payload):
        if not isinstance(payload, dict) or set(payload) != {"revision", "ipv6"} or not isinstance(payload["ipv6"], bool):
            raise SettingsError(400, "Invalid IP version setting")
        with _locked(self.lock_path):
            raw, candidate = self._prepare(payload)[1:3]
        if candidate is None:
            return self.public()
        # These can be slow, so they run before the lock like the relay's.
        self.check_maps(yaml.safe_load(candidate).get("derp") or {})
        self._check(raw, candidate)
        with _locked(self.lock_path):
            state, raw, candidate, prefix, database, reserved = self._prepare(payload)
            journal = {"stage": "requested", "action": "on" if payload["ipv6"] else "off", "prefix": prefix, "reserved": reserved,
                       "database": str(database), "before": raw.decode("utf-8"), "after": candidate.decode("utf-8"),
                       "ipv4": {str(node["id"]): node["ipv4"] for node in self._nodes()}, "nodes": []}
            self._change(journal)
        return self.public()

    def _prepare(self, payload):
        journal = self._journal()
        if journal and journal["stage"] not in FINISHED:
            raise SettingsError(503, "An IP version change was interrupted; restart the app in Cloudron first")
        state, raw, text, prefix, database, reserved = self._examine()
        if payload["revision"] != state["revision"]:
            raise SettingsError(409, "The configuration or the access policy changed; reload before applying")
        if payload["ipv6"] == state["ipv6"]:
            return state, raw, None, None, None, None
        if state["blocking"]:
            raise SettingsError(409, "Nothing was changed. First correct: " + "; ".join(state["blocking"][:10]))
        try:
            candidate = derp_config.edit(text, {("prefixes", "v6"): str(prefix) if payload["ipv6"] else ""})[0].encode("utf-8")
            directory = self.offline.directory
            directory.mkdir(mode=0o700, exist_ok=True)
            size = sum(path.stat().st_size for path in (database, Path(str(database) + "-wal")) if path.exists())
            if not database.is_file() or shutil.disk_usage(directory).free < 2 * size + 16 * 1024 * 1024:
                raise SettingsError(503, "Nothing was changed: there is not enough free space to back up the database")
        except (OSError, ValueError, yaml.YAMLError):
            raise SettingsError(503, "Nothing was changed: the backup cannot be prepared") from None
        return state, raw, candidate, str(prefix), database, reserved

    def _change(self, journal):
        path, lock = self.offline.journal_path, self.offline.directory / "lock"
        fd = self.pidfd_factory()
        try:
            with _locked(lock):
                _write_json(path, journal)
            deadline = time.monotonic() + CHANGE_TIMEOUT
            try:
                self._terminate(fd)
                if not self._wait_exit(fd, max(0, deadline - time.monotonic())):
                    raise SettingsError(503, "Headscale did not stop before the timeout")
                self._watch(journal["after"], "after", deadline)
            except Exception:
                self._undo(fd, journal)
            self._confirm(journal)
        finally:
            os.close(fd)

    def _watch(self, text, side, deadline):
        """Wait for the restarted server, then compare its devices with the journal."""
        os.close(self._wait_process(deadline))
        journal = self._journal()
        if journal["stage"] != ("applied" if side == "after" else "rolled-back"):
            raise SettingsError(503, "The change was not applied")
        self.checking = (journal, side)
        self._wait_ready(text.encode("utf-8"), deadline)

    def _undo(self, old, journal):
        """Always raises: says what happened to the change."""
        deadline = time.monotonic() + CHANGE_TIMEOUT
        with _locked(self.offline.directory / "lock"):
            current = self._journal()
            stage = current["stage"]
            if stage == "requested":
                self.offline._stage(current, "refused", reason="Headscale did not stop")
            elif stage in ("writing", "applied"):
                self.offline._stage(current, "rollback")
        if stage in ("requested", "refused"):
            raise SettingsError(503, "Nothing was changed: " + (current.get("reason") or "the change could not start")) from None
        try:
            if stage in ("writing", "applied"):
                # A server that keeps failing restarts by itself, through the rollback.
                try:
                    fd = self._wait_process(min(deadline, time.monotonic() + 5))
                except SettingsError:
                    fd = None
                if fd is not None:
                    try:
                        self._terminate(fd)
                        self._wait_exit(fd, max(0, deadline - time.monotonic()))
                    finally:
                        os.close(fd)
            self._watch(journal["before"], "before", deadline)
        except (SettingsError, OSError, ValueError, TypeError, http.client.HTTPException, urllib.error.URLError):
            raise SettingsError(503, "The change failed, and the return to the previous setting was not confirmed. Restart the app "
                                     "in Cloudron, then check the app logs") from None
        raise SettingsError(503, "The change failed. The previous setting and addresses are back and Headscale is running") from None


if __name__ == "__main__":
    try:
        sys.exit(0 if Offline().run() else 1)
    except Exception as failure:  # Headscale starts in any case.
        print("IP version change:", type(failure).__name__, file=sys.stderr)
        sys.exit(1)
