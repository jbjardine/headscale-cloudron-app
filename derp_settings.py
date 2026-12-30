"""Embedded DERP relay settings behind Cloudron's authenticated UI."""

import base64
import http.client
import ipaddress
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import yaml

import derp_config
from policy_settings import (PolicyManager, RESTART_TIMEOUT, SettingsError, _atomic_write, _locked, _revision)

PUBLIC_RELAYS = "https://controlplane.tailscale.com/derpmap/default"
MAX_CONFIG_BYTES = 1024 * 1024
MAX_MAP_BYTES = 8 * 1024 * 1024
DOWNLOAD_TIMEOUT = 30  # For all relay maps together.
CHECK_TIMEOUT = 45  # Headscale gives an OIDC provider 30 seconds to answer.
# Values Headscale needs before it can run the relay, for older or shortened files.
SERVER_DEFAULTS = {"region_id": 999, "region_code": "headscale", "region_name": "Headscale Embedded DERP",
                   "stun_listen_addr": "0.0.0.0:3478", "private_key_path": "/app/data/derp_server_private.key"}


def _address(value, version, current=""):
    if not isinstance(value, str):
        raise SettingsError(400, "Enter the public addresses as text")
    value = value.strip()
    if not value or value == current:
        return value  # An address set by hand stays until it is edited.
    try:
        address = ipaddress.ip_address(value)
        if address.version != version or "%" in value or address.is_multicast or getattr(address, "ipv4_mapped", None):
            raise ValueError
    except ValueError:
        raise SettingsError(400, f"Enter a valid public IPv{version} address, or leave it empty") from None
    if not address.is_global:
        raise SettingsError(400, f"{address} is not a public address: devices outside its network cannot reach it. "
                                 "Leave this empty to use the server name")
    return str(address)


def _host(url):
    """The part of a relay map address that is safe to show: it may hold a password."""
    try:
        return urllib.parse.urlsplit(url).hostname or "an unnamed server"
    except ValueError:
        return "an invalid address"


def _download(url, deadline):
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https"):
        raise ValueError("not an HTTP(S) address")
    credentials, _, server = parts.netloc.rpartition("@")
    request = urllib.request.Request(parts._replace(netloc=server, fragment="").geturl())
    if credentials:  # Headscale sends these as basic authentication.
        user, _, password = credentials.partition(":")
        token = (urllib.parse.unquote(user) + ":" + urllib.parse.unquote(password)).encode("utf-8")
        request.add_unredirected_header("Authorization", "Basic " + base64.b64encode(token).decode("ascii"))
    body = b""
    with urllib.request.urlopen(request, timeout=max(.1, min(10, deadline - time.monotonic()))) as response:
        while chunk := response.read1(65536):
            body += chunk
            if len(body) > MAX_MAP_BYTES or time.monotonic() > deadline:
                raise ValueError("too large or too slow")
    document = json.loads(body)
    # Go matches JSON field names in any case.
    if not isinstance(document, dict) or not any(key.lower() == "regions" and value for key, value in document.items()):
        raise ValueError("no relay regions")


def fetch_map(url, deadline):
    """Check that Headscale can download a relay map. Raises ValueError otherwise."""
    outcome = []

    def run():
        try:
            _download(url, deadline)
            outcome.append(True)
        except (OSError, ValueError, http.client.HTTPException, RecursionError):
            pass
    # Socket timeouts restart with every byte, so the wait itself is bounded.
    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(max(0, deadline - time.monotonic()))
    if not outcome:
        raise ValueError("relay map unavailable")


def headscale_accepts(path, binary="/usr/local/bin/headscale"):
    """Run Headscale's own startup checks on a file, next to the running server.

    configtest opens the database like any start of the same version does. The
    schema is already current, so it only refreshes the stored version's date.
    """
    try:
        return subprocess.run([binary, "configtest", "--config", str(path)], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=CHECK_TIMEOUT).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


# Caddy, the UI API proxy, the console relay and Caddy's private console port.
PACKAGE_PORTS = frozenset((8080, 8090, 8091, 8092))


def _port(value):
    host, separator, port = str(value).rpartition(":")
    if not separator or not (port.isascii() and port.isdigit()) or int(port) > 65535 or (":" in host and host[:1] != "["):
        raise ValueError("invalid listener address")
    return int(port)


def listener_problem(config, api_port):
    """Name a listener that would stop Headscale when it starts.

    configtest does not open the listeners, so it accepts these addresses.
    """
    used = set(PACKAGE_PORTS)
    for name in ("listen_addr", "metrics_listen_addr", "grpc_listen_addr"):
        value = config.get(name)
        if value in (None, "") and name != "listen_addr":
            continue  # Disabled, or Headscale's own default.
        try:
            port = _port(value)
        except ValueError:
            return name
        if port in used or (name == "listen_addr" and port != api_port):
            return name
        used.add(port)
    server = (config.get("derp") or {}).get("server") or {}
    if server.get("enabled"):
        try:
            _port(server.get("stun_listen_addr"))
        except ValueError:
            return "stun_listen_addr"
    return None


class ConfigManager(PolicyManager):
    """Change Headscale's configuration file and restart it, or put it back.

    The process handling and the lock are the policy editor's, so that a policy
    change and a configuration change can never overlap.
    """

    def __init__(self, api, accepts=headscale_accepts, **options):
        super().__init__(api, **options)
        self.accepts = accepts
        # Left behind when the app stops during a check. They hold every secret
        # of config.yaml.
        for leftover in self.config_path.parent.glob(".config-check-*.yaml"):
            leftover.unlink(missing_ok=True)

    def _listeners(self, document):
        """Return the name of a listener setting that Headscale could not use."""

    def _check(self, raw, candidate):
        """Refuse a restart that Headscale would not survive, before stopping it."""
        for content in (raw, candidate):
            name = self._listeners(yaml.safe_load(content))
            if name:
                raise SettingsError(503, "Nothing was changed: " + name + " in config.yaml is not usable or is taken by "
                                         "another part of this app, so Headscale would not start again. Correct it in "
                                         "the app's terminal")
        # Rolling back to a file that is already broken would leave no server.
        if not self.accepts(self.config_path):
            raise SettingsError(503, "Nothing was changed: Headscale would not start again with the current config.yaml. "
                                     "Run this in the app's terminal to see why: headscale configtest --config " +
                                     str(self.config_path))
        if candidate == raw:
            return
        # Same directory, because relative paths start there.
        fd, name = tempfile.mkstemp(prefix=".config-check-", suffix=".yaml", dir=self.config_path.parent)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(candidate)
            if not self.accepts(name):
                raise SettingsError(503, "Nothing was changed: Headscale does not accept this change")
        finally:
            os.unlink(name)

    def _ready(self, expected, timeout):
        """Raise OSError while the running server does not match the file yet."""

    def _wait_ready(self, expected, deadline):
        while time.monotonic() < deadline:
            fd = self._wait_process(deadline)
            try:
                remaining = max(.1, deadline - time.monotonic())
                health = self.api("GET", "/health", timeout=min(2, remaining))
                if not isinstance(health, dict) or health.get("status") != "pass":
                    raise OSError("not healthy")
                self._ready(expected, min(2, remaining))
                if self.config_path.read_bytes() != expected:
                    raise SettingsError(409, "The configuration changed during the Headscale restart")
                if self._wait_exit(fd, 0):
                    raise OSError("Headscale exited during verification")
                return
            except (OSError, ValueError, TypeError, http.client.HTTPException):
                pass
            finally:
                os.close(fd)
            time.sleep(min(.2, max(0, deadline - time.monotonic())))
        raise SettingsError(503, "Headscale health was not confirmed before the timeout")

    def _apply(self, raw, candidate, companion=None):
        """Write candidate, restart and verify. companion is (path, new bytes)."""
        fd = self.pidfd_factory()
        signalled = False
        previous = None
        target = self.config_path.resolve()
        mode = stat.S_IMODE(target.stat().st_mode)
        try:
            if companion:
                path = Path(companion[0])
                previous = path.read_bytes() if path.is_file() else None
            _atomic_write(self.config_path.with_name(self.config_path.name + ".previous"), raw)
            try:
                if companion:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    _atomic_write(path, companion[1], 0o644)
                if target.read_bytes() != raw:
                    raise SettingsError(409, "The configuration changed; reload before applying")
                _atomic_write(target, candidate, mode)
                deadline = time.monotonic() + RESTART_TIMEOUT
                signal.pidfd_send_signal(fd, signal.SIGTERM)
                signalled = True
                if not self._wait_exit(fd, max(0, deadline - time.monotonic())):
                    raise SettingsError(503, "Headscale did not stop before the timeout")
                self._wait_ready(candidate, deadline)
            except Exception as error:
                try:
                    current = target.read_bytes()
                    if current == candidate:
                        _atomic_write(target, raw, mode)
                    elif current != raw:
                        raise OSError("configuration changed externally")
                    if companion and previous is not None:
                        _atomic_write(path, previous, 0o644)
                except OSError:
                    raise SettingsError(503, "The change failed; check config.yaml and config.yaml.previous") from None
                if signalled:
                    if not self._recover(fd, raw):
                        raise SettingsError(503, "The change failed. The previous configuration is back, but Headscale "
                                                 "did not confirm that it restarted; check the app logs") from None
                    raise SettingsError(503, "Headscale did not start with this change. The previous configuration is "
                                             "back and Headscale is running") from None
                if isinstance(error, SettingsError):
                    raise
                raise SettingsError(503, "The configuration could not be written; nothing was changed") from None
        finally:
            os.close(fd)


class RelayManager(ConfigManager):
    def __init__(self, api, api_url, environment=None, map_path=derp_config.MANAGED_MAP, fetch=fetch_map, **options):
        super().__init__(api, **options)
        self.api_url = api_url.rstrip("/")
        self.stun_port = derp_config.public_stun_port(os.environ if environment is None else environment)
        self.map_path = map_path
        self.fetch = fetch

    def _listeners(self, document):
        return listener_problem(document, urllib.parse.urlsplit(self.api_url).port)

    def _running(self, timeout=2):
        """Whether the running server has a relay, whatever the file says."""
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(self.api_url + "/derp/probe", timeout=timeout) as response:
                return response.status == 200
        except urllib.error.HTTPError as error:
            error.close()
            if error.code == 404:
                return False
            raise
        except http.client.HTTPException as error:
            raise OSError("unreadable answer") from error

    def _ready(self, expected, timeout):
        if self._running(timeout) != (yaml.safe_load(expected)["derp"]["server"].get("enabled") is True):
            raise OSError("relay state not applied yet")

    def _load(self):
        raw = self.config_path.read_bytes()
        if len(raw) > MAX_CONFIG_BYTES:
            raise SettingsError(503, "config.yaml is too large to edit here")
        try:
            text = raw.decode("utf-8")
            config = yaml.safe_load(text)
        except (UnicodeError, yaml.YAMLError):
            raise SettingsError(503, "config.yaml is not valid YAML; correct it in the app's terminal") from None
        derp = config.get("derp") if isinstance(config, dict) else None
        server = derp.get("server") if isinstance(derp, dict) else None
        # Headscale also reads Verify_Clients or "derp.server.enabled", which the
        # edits below would miss.
        names = [name for section in (derp, server) if isinstance(section, dict) for name in section]
        if isinstance(config, dict):
            names += [name for name in config if str(name).lower().split(".")[0] in ("derp", "server_url")]
        if any(name != str(name).lower() or "." in name for name in names):
            raise SettingsError(503, "The derp section of config.yaml has names in capitals or with dots; "
                                     "write them like enabled or verify_clients in the app's terminal")
        if not isinstance(server, dict):
            raise SettingsError(503, "config.yaml has no usable derp.server section; add it in the app's terminal")
        urls, paths = derp.get("urls") or [], derp.get("paths") or []
        lists = all(isinstance(items, list) and all(isinstance(item, str) for item in items) for items in (urls, paths))
        flags = all(isinstance(server.get(name, False), bool) for name in
                    ("enabled", "verify_clients", "automatically_add_embedded_derp_region"))
        addresses = all(isinstance(server.get(name) or "", str) for name in ("ipv4", "ipv6"))
        if not lists or not flags or not addresses:
            raise SettingsError(503, "The derp section of config.yaml has an unexpected format; edit it in the app's terminal")
        if not server.get("automatically_add_embedded_derp_region", True) and self.map_path not in paths:
            raise SettingsError(503, "This server uses its own DERP map. Edit it in config.yaml; nothing is changed from here")
        return raw, text, server, urls, paths

    def _state(self, raw, server, urls, paths):
        try:
            running = self._running()
        except (OSError, ValueError):
            running = None
        port = self.stun_port
        if port is None:
            port = str(server.get("stun_listen_addr") or "0.0.0.0:3478").rsplit(":", 1)[-1]
        port = int(port) if str(port).isdigit() else 0
        return {"editable": True, "revision": _revision(raw), "enabled": server.get("enabled") is True,
                "running": running, "ipv4": server.get("ipv4") or "", "ipv6": server.get("ipv6") or "",
                "publicRelays": PUBLIC_RELAYS in urls, "verifyClients": server.get("verify_clients", True),
                "otherMaps": len([url for url in urls if url != PUBLIC_RELAYS]) +
                             len([path for path in paths if path != self.map_path]),
                "stunPort": port or None, "regionId": server.get("region_id") or SERVER_DEFAULTS["region_id"],
                "stunUnreached": derp_config.unreached_listener(server, self.stun_port)}

    def public(self):
        with _locked(self.lock_path):
            try:
                raw, _, server, urls, paths = self._load()
            except SettingsError as error:
                return {"editable": False, "reason": str(error)}
            return self._state(raw, server, urls, paths)

    def check(self, payload):
        """Say what is wrong with each address, before the user confirms a restart."""
        if not isinstance(payload, dict) or set(payload) != {"ipv4", "ipv6"}:
            raise SettingsError(400, "Invalid relay addresses")
        with _locked(self.lock_path):
            server = self._load()[2]
        errors = {}
        for name, version in (("ipv4", 4), ("ipv6", 6)):
            try:
                _address(payload[name], version, server.get(name) or "")
            except SettingsError as error:
                errors[name] = str(error)
        return {"errors": errors}

    def _current_config(self, payload):
        if self.pending_path.exists():
            raise SettingsError(503, "A policy change was interrupted; restart the app in Cloudron first")
        loaded = self._load()
        if payload["revision"] != _revision(loaded[0]):
            raise SettingsError(409, "The configuration changed; reload before applying")
        return loaded

    def check_maps(self, derp):
        """Headscale loads every relay map when it starts, and exits if one fails."""
        deadline = time.monotonic() + DOWNLOAD_TIMEOUT
        for url in derp.get("urls") or []:
            try:
                self.fetch(url, deadline)
            except ValueError:
                raise SettingsError(503, "Nothing was changed: the relay map at " + _host(url) + " cannot be downloaded, "
                                         "and Headscale does not start without it") from None
        for path in derp.get("paths") or []:
            if path == self.map_path:
                continue
            try:
                document = yaml.safe_load((self.config_path.parent / path).read_bytes())
                if document is not None and not isinstance(document, dict):
                    raise ValueError
            except (OSError, ValueError, yaml.YAMLError):
                raise SettingsError(503, "Nothing was changed: the relay map file " + path + " cannot be read, "
                                         "and Headscale does not start without it") from None

    def save(self, payload):
        if not isinstance(payload, dict) or set(payload) != {"revision", "enabled", "ipv4", "ipv6", "publicRelays",
                                                             "verifyClients"}:
            raise SettingsError(400, "Invalid relay settings")
        if not all(isinstance(payload[name], bool) for name in ("enabled", "publicRelays", "verifyClients")):
            raise SettingsError(400, "Relay choices must be on or off")
        enabled = payload["enabled"]
        # The slow checks run before the lock, which the policy and route pages
        # also need. The revision is compared again once it is held.
        with _locked(self.lock_path):
            raw, text, server, urls, paths = self._current_config(payload)
        addresses = {"ipv4": _address(payload["ipv4"], 4, server.get("ipv4") or ""),
                     "ipv6": _address(payload["ipv6"], 6, server.get("ipv6") or "")}
        others = [url for url in urls if url != PUBLIC_RELAYS]
        if not enabled and not payload["publicRelays"] and not others and not [p for p in paths if p != self.map_path]:
            raise SettingsError(400, "Keep at least one relay: Headscale does not start without any")
        verified = server.get("verify_clients", True)
        if verified and not payload["verifyClients"]:
            raise SettingsError(400, "The relay cannot be opened to unknown devices from here")
        changes = {}

        def change(path, current, value):
            if current != value:
                changes[path] = value
        change(("derp", "server", "enabled"), server.get("enabled", False), enabled)
        change(("derp", "server", "verify_clients"), verified, payload["verifyClients"])
        for name, value in addresses.items():
            change(("derp", "server", name), server.get(name) or "", value)
        if enabled:
            for name, value in SERVER_DEFAULTS.items():
                if server.get(name) in (None, ""):
                    changes["derp", "server", name] = value
        if payload["publicRelays"] != (PUBLIC_RELAYS in urls):
            changes["derp", "urls"] = urls + [PUBLIC_RELAYS] if payload["publicRelays"] else others
        try:
            updated, kept = derp_config.edit(text, changes)
            updated, runtime_map, kept_map = derp_config.plan(updated, self.stun_port, self.map_path)
        except (ValueError, KeyError, TypeError, AttributeError, yaml.YAMLError):
            raise SettingsError(503, "The relay cannot use this configuration; check server_url and the derp section") from None
        candidate = updated.encode("utf-8")
        if candidate != raw or self._running() != enabled:
            self.check_maps(yaml.safe_load(updated)["derp"])
            self._check(raw, candidate)
            with _locked(self.lock_path):
                self._current_config(payload)
                self._apply(raw, candidate, (self.map_path, runtime_map.encode("utf-8")) if runtime_map else None)
        with _locked(self.lock_path):
            raw, _, server, urls, paths = self._load()
            return {**self._state(raw, server, urls, paths), "layoutKept": kept and kept_map}
