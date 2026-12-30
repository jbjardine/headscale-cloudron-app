"""Embedded DERP relay settings behind Cloudron's authenticated UI."""

import ipaddress
import json
import os
from pathlib import Path
import signal
import stat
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
DOWNLOAD_TIMEOUT = 10
# Values Headscale needs before it can run the relay, for older or shortened files.
SERVER_DEFAULTS = {"region_id": 999, "region_code": "headscale", "region_name": "Headscale Embedded DERP",
                   "stun_listen_addr": "0.0.0.0:3478", "private_key_path": "/app/data/derp_server_private.key"}


def _address(value, version):
    if not isinstance(value, str):
        raise SettingsError(400, "Enter the public addresses as text")
    value = value.strip()
    if not value:
        return ""
    try:
        address = ipaddress.ip_address(value)
        if (address.version != version or "%" in value or address.is_unspecified or address.is_loopback or
                address.is_link_local or address.is_multicast or getattr(address, "ipv4_mapped", None)):
            raise ValueError
    except ValueError:
        raise SettingsError(400, f"Enter a valid public IPv{version} address, or leave it empty") from None
    return str(address)


def fetch_map(url):
    """Download a relay map the way Headscale does at startup."""
    with urllib.request.urlopen(url, timeout=DOWNLOAD_TIMEOUT) as response:
        document = json.loads(response.read(MAX_MAP_BYTES + 1))
    if not isinstance(document, dict) or not document.get("Regions"):
        raise ValueError("no relay regions")


class ConfigManager(PolicyManager):
    """Change Headscale's configuration file and restart it, or put it back.

    The process handling and the lock are the policy editor's, so that a policy
    change and a configuration change can never overlap.
    """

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
            except (OSError, ValueError, TypeError):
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
                "stunPort": port or None}

    def public(self):
        with _locked(self.lock_path):
            try:
                raw, _, server, urls, paths = self._load()
            except SettingsError as error:
                return {"editable": False, "reason": str(error)}
            return self._state(raw, server, urls, paths)

    def save(self, payload):
        if not isinstance(payload, dict) or set(payload) != {"revision", "enabled", "ipv4", "ipv6", "publicRelays"}:
            raise SettingsError(400, "Invalid relay settings")
        if not isinstance(payload["enabled"], bool) or not isinstance(payload["publicRelays"], bool):
            raise SettingsError(400, "Relay choices must be on or off")
        enabled = payload["enabled"]
        addresses = {"ipv4": _address(payload["ipv4"], 4), "ipv6": _address(payload["ipv6"], 6)}
        with _locked(self.lock_path):
            if self.pending_path.exists():
                raise SettingsError(503, "A policy change was interrupted; restart the app in Cloudron first")
            raw, text, server, urls, paths = self._load()
            if payload["revision"] != _revision(raw):
                raise SettingsError(409, "The configuration changed; reload before applying")
            others = [url for url in urls if url != PUBLIC_RELAYS]
            if not enabled and not payload["publicRelays"] and not others and not [p for p in paths if p != self.map_path]:
                raise SettingsError(400, "Keep at least one relay: Headscale does not start without any")
            changes = {}

            def change(path, current, value):
                if current != value:
                    changes[path] = value
            change(("derp", "server", "enabled"), server.get("enabled", False), enabled)
            for name, value in addresses.items():
                change(("derp", "server", name), server.get(name) or "", value)
            if enabled:
                change(("derp", "server", "verify_clients"), server.get("verify_clients", True), True)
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
                # Headscale downloads these maps on every start and exits when one
                # fails. Check first, or this restart would take the server down.
                for url in yaml.safe_load(updated)["derp"].get("urls") or []:
                    if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
                        raise SettingsError(503, "A relay map address in config.yaml is not an HTTP(S) address")
                    try:
                        self.fetch(url)
                    except (OSError, ValueError):
                        raise SettingsError(503, "Nothing was changed: the relay map at " + urllib.parse.urlsplit(url).netloc +
                                                 " cannot be downloaded, and Headscale does not restart without it") from None
                self._apply(raw, candidate, (self.map_path, runtime_map.encode("utf-8")) if runtime_map else None)
            raw, _, server, urls, paths = self._load()
            return {**self._state(raw, server, urls, paths), "layoutKept": kept and kept_map}
