"""Which Headscale devices may open Cloudron apps that require a VPN.

This is an optional way in, next to Cloudron's own VPN, which it does not replace.

A node of this app joins the private network. Headscale sends devices to it to
resolve the chosen app names (dns.nameservers.split in config.yaml). It gives a
device with access its own address, then passes the connection on to Cloudron's
reverse proxy from inside this container. Every other device gets the usual
address. See gateway/apps.go.
"""

import contextlib
import copy
import datetime as dt
import ipaddress
import json
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.parse

import yaml

import derp_config
from derp_settings import ConfigManager, listener_problem
from gateway_settings import GatewayManager, numeric_id, private_write
from policy_settings import SettingsError, _canonical, _implicit_allow_all, _locked, _normalize_document

DEFAULTS = {"enabled": False, "headscaleUserId": "", "domains": [], "resolver": "", "users": {}, "groups": {},
            "devices": {}, "nodeAddress": "", "former": {}, "published": {"domains": [], "address": "", "rule": None}}
SETUP = ("enabled", "headscaleUserId", "domains", "resolver")
LIMITS = {"maxConnections": 1024, "idleTimeoutSeconds": 3600}
MAX_DOMAINS = 256
# The same names as hostName in gateway/apps.go.
HOST_NAME = re.compile(r"([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])\Z")
PORTS = (53, 80, 443)
RULE_NAME = "Cloudron apps access"
NODE_TIMEOUT = 45
REFRESH_SECONDS = 4
# Devices keep asking the node for a removed app until Headscale, which has just
# restarted, reaches them again.
FORMER_SECONDS = 180
SPLIT = ("dns", "nameservers", "split")


def user_label(user):
    return user.get("displayName") or user.get("name") or user.get("email") or "User " + str(user["id"])


def node_label(node):
    return node.get("givenName") or node.get("name") or "Machine " + str(node["id"])


def _moment(value):
    """Seconds since 1970; a date Headscale does not give counts as the latest."""
    try:
        # Python reads at most six decimals.
        return dt.datetime.fromisoformat(re.sub(r"(\.\d{6})\d+", r"\1", value).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return float("inf")


def group_member(reference, users):
    """The user a group member stands for, the way Headscale resolves it."""
    if not isinstance(reference, str):
        return None
    name = reference.removesuffix("@")
    matches = []
    for user in users:
        if user.get("providerId") and user["providerId"] == name:
            return user
        if name and name in (user.get("email"), user.get("name")):
            matches.append(user)
    return matches[0] if len(matches) == 1 else None


def _port_ranges(text):
    if text == "*":
        return [(0, 65535)]
    return [(int(low), int(high or low)) for low, _, high in (part.strip().partition("-") for part in text.split(","))]


def _covers(ranges):
    return all(any(low <= port <= high for low, high in ranges) for port in PORTS)


def _names_address(text, address):
    try:
        return text == "*" or address in ipaddress.ip_network(text.strip("[]"), strict=False)
    except ValueError:
        return False


def rule_missing(document, address):
    """Whether the access rules keep some devices from asking this node."""
    if _implicit_allow_all(document):
        return False
    address = ipaddress.ip_address(address)
    for rule in document.get("acls") or []:
        if not isinstance(rule, dict) or "*" not in (rule.get("src") or []) or rule.get("proto"):
            continue
        ranges = []
        for target in rule.get("dst") or []:
            host, _, ports = str(target).rpartition(":")
            if _names_address(host, address):
                try:
                    ranges += _port_ranges(ports)
                except ValueError:
                    continue
        if _covers(ranges):
            return False
    for rule in document.get("grants") or []:
        if not isinstance(rule, dict) or "*" not in (rule.get("src") or []) or rule.get("via") or \
                not any(_names_address(str(target), address) for target in rule.get("dst") or []):
            continue
        allowed = {"tcp": [], "udp": []}
        for item in rule.get("ip") or []:
            protocol, _, ports = str(item).rpartition(":")
            try:
                for name in allowed:
                    if protocol in ("", "*", name):
                        allowed[name] += _port_ranges(ports)
            except ValueError:
                continue
        if _covers(allowed["tcp"]) and any(low <= 53 <= high for low, high in allowed["udp"]):
            return False
    return True


def access_rule(document, addresses):
    """(section, rule) that lets every device ask the node; it decides itself who gets further."""
    if isinstance(document.get("acls"), list):
        ports = ":" + ",".join(map(str, PORTS))
        return "acls", {"#name": RULE_NAME, "action": "accept", "src": ["*"],
                        "dst": [("[%s]" % ip if ":" in ip else ip) + ports for ip in addresses]}
    return "grants", {"#name": RULE_NAME, "src": ["*"], "dst": list(addresses),
                      "ip": ["udp:53"] + ["tcp:%d" % port for port in PORTS]}


def _unnamed(rule):
    return {name: value for name, value in rule.items() if name != "#name"}


def _has_address(nodes, address):
    return any(address in (node.get("ipAddresses") or []) for node in nodes)


class AppNode(GatewayManager):
    OFF, CONNECTING = "App access is off", "Connecting the app access node"
    STOPPED = "The app access node stopped; it is being restarted"
    FAILED = "The app access node could not start; check its user and the app logs"

    def __init__(self, api, origin, directory="/app/data/apps", **options):
        super().__init__(api, origin, directory=directory, **options)

    def settings(self):
        try:
            return json.loads((self.directory / "settings.json").read_text())
        except FileNotFoundError:
            return {"enabled": False, "headscaleUserId": ""}

    def command(self):
        return [self.binary, "--apps-config", str(self.directory / "settings.json"), "--state-dir", str(self.directory),
                "--headscale-url", self.origin]

    def apply(self, settings):
        """The running node reads a change of apps or access by itself."""
        with self.lock:
            before = self.settings()
            if before == settings:
                return
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            self.directory.chmod(0o700)
            private_write(self.directory / "settings.json", json.dumps(settings))
            if any(before.get(name) != settings[name] for name in ("enabled", "headscaleUserId", *LIMITS)):
                self.stop_process()
                (self.directory / "status.json").unlink(missing_ok=True)
                self.message = self.CONNECTING if settings["enabled"] else self.OFF
                self.start_error = False
                self.retry_at = 0

    def forget_identity(self, user):
        with self.lock:
            self.stop_process()
            shutil.rmtree(self.directory / ("headscale-" + user), ignore_errors=True)
            self.retry_at = 0


class AppAccessManager(ConfigManager):
    def __init__(self, api, api_url, node, policy, check_maps=None, environment=None, **options):
        super().__init__(api, **options)
        self.api_url = api_url
        self.node, self.policy = node, policy
        self.check_maps = check_maps or (lambda derp: None)
        self.proxy_ip = (os.environ if environment is None else environment).get("CLOUDRON_PROXY_IP", "")
        self.path = node.directory / "access.json"
        # Settings are read and written in several steps; a change that restarts
        # Headscale is long, and switches must keep working meanwhile.
        self.file_lock = threading.RLock()
        self.setup_lock = threading.Lock()
        self.stop_event = threading.Event()
        self.last_groups = {}

    # Settings

    def _settings(self):
        try:
            return {**copy.deepcopy(DEFAULTS), **json.loads(self.path.read_text())}
        except FileNotFoundError:
            return copy.deepcopy(DEFAULTS)

    def _store(self, settings):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        private_write(self.path, json.dumps(settings))

    def _update(self, **changes):
        with self.file_lock:
            settings = {**self._settings(), **changes}
            self._store(settings)
            return settings

    def _listeners(self, document):
        return listener_problem(document, urllib.parse.urlsplit(self.api_url).port)

    def _objects(self):
        try:
            users = self.api("GET", "/api/v1/user").get("users") or []
            nodes = self.api("GET", "/api/v1/node").get("nodes") or []
            for item in users + nodes:
                if not numeric_id(item["id"]):
                    raise ValueError
            return users, nodes
        except (ValueError, TypeError, KeyError, AttributeError):
            raise SettingsError(503, "Headscale returned an unreadable list of users or devices") from None

    def _policy(self):
        """The access policy, or None when it cannot be read."""
        try:
            self.policy._mode()
            return _normalize_document(self.policy._parse(self.policy._read(self.policy.policy_path)))
        except (OSError, SettingsError):
            return None

    def _groups(self):
        document = self._policy()
        if document is None:
            return None
        groups = document.get("groups")
        self.last_groups = {name: members for name, members in groups.items() if isinstance(members, list)} \
            if isinstance(groups, dict) else {}
        return self.last_groups

    # Access

    @staticmethod
    def _current_entries(settings, users, nodes):
        """Drop what was deleted: Headscale can give its number to another one."""
        born = {str(user["id"]): user.get("createdAt") for user in users}
        keys = {str(node["id"]): node.get("machineKey") for node in nodes}
        return {number: entry for number, entry in settings["users"].items() if born.get(number) == entry["createdAt"]}, \
               {number: entry for number, entry in settings["devices"].items() if keys.get(number) == entry["machineKey"]}

    @staticmethod
    def _describe(settings, groups, users, nodes):
        """Each device with its access, and why.

        Everything starts without access. A user or group gives it to the
        devices known at that moment; one added later waits for its own choice.
        """
        members = {name: {str(user["id"]) for user in (group_member(item, users) for item in (groups or {}).get(name, [])) if user}
                   for name in settings["groups"]}
        result = []
        for node in nodes:
            if _has_address([node], settings["nodeAddress"]):
                continue
            number, owner = str(node["id"]), node.get("user") or {}
            # Headscale puts tagged devices under no user.
            tagged = bool(node.get("tags"))
            choice = settings["devices"].get(number, {}).get("access", "auto")
            given = []
            if not tagged and owner.get("id"):
                own = settings["users"].get(str(owner["id"]))
                given = [own["since"]] if own else []
                given += [settings["groups"][name] for name, ids in members.items() if str(owner["id"]) in ids]
            inherited = any(_moment(node.get("createdAt")) <= since for since in given)
            result.append({"id": number, "name": node_label(node), "user": user_label(owner) if owner.get("id") and not tagged else "",
                           "userId": "" if tagged else str(owner.get("id") or ""), "tagged": tagged, "choice": choice,
                           "inherited": inherited, "waiting": bool(given) and not inherited and choice == "auto",
                           "access": choice == "allow" or choice == "auto" and inherited, "online": node.get("online") is True})
        return result

    def refresh(self):
        """Give the node the devices and users that have access right now."""
        with self.file_lock:
            if not self._settings()["enabled"] and not self.node.settings()["enabled"]:
                return
        users, nodes = self._objects()
        groups = self._groups() if self._settings()["groups"] else {}
        if groups is None:
            # The policy is being replaced, or is unreadable. Groups stay as they
            # were last read, and access taken away by hand still goes at once.
            groups = self.last_groups
        with self.file_lock:
            settings = self._settings()
            own, devices = self._current_entries(settings, users, nodes)
            if (own, devices) != (settings["users"], settings["devices"]):
                settings = self._update(users=own, devices=devices)
            on = settings["enabled"]
            domains = settings["domains"] if on else []
            former = sorted(name for name, until in settings["former"].items() if until > time.time() and name not in domains)
            self.node.apply({
                "enabled": on or bool(former), "headscaleUserId": settings["headscaleUserId"],
                "domains": domains, "formerDomains": former,
                "allowedNodeIds": sorted((item["id"] for item in self._describe(settings, groups, users, nodes) if on and item["access"]), key=int),
                "resolver": settings["resolver"], **LIMITS})

    def set_access(self, payload):
        if not isinstance(payload, dict) or set(payload) != {"kind", "id", "access"} or not isinstance(payload["id"], str):
            raise SettingsError(400, "Invalid access choice")
        kind, number, access = payload["kind"], payload["id"], payload["access"]
        if access not in (("auto", "allow", "deny") if kind == "device" else ("auto", "allow")):
            raise SettingsError(400, "Invalid access choice")
        users, nodes = self._objects()
        with self.file_lock:
            settings = self._settings()
            own, devices = self._current_entries(settings, users, nodes)
            chosen = dict(settings["groups"])
            if kind == "group":
                if access == "allow" and number not in (self._groups() or {}):
                    raise SettingsError(409, "This group no longer exists. Refresh the page.")
                chosen.pop(number, None)
                if access == "allow":
                    chosen[number] = time.time()
            elif kind in ("user", "device"):
                item = next((item for item in (users if kind == "user" else nodes) if str(item["id"]) == number), None)
                if item is None:
                    raise SettingsError(409, "This user or device no longer exists. Refresh the page.")
                entries = own if kind == "user" else devices
                entries.pop(number, None)
                if access != "auto":
                    entries[number] = {"createdAt": item.get("createdAt"), "since": time.time()} if kind == "user" else \
                        {"access": access, "machineKey": item.get("machineKey")}
            else:
                raise SettingsError(400, "Invalid access choice")
            self._update(users=own, devices=devices, groups=chosen)
        self.refresh()
        return self.public()

    # Headscale's configuration and rules

    def _load(self):
        raw = self.config_path.read_bytes()
        try:
            text = raw.decode("utf-8")
            config = yaml.safe_load(text)
        except (UnicodeError, yaml.YAMLError):
            raise SettingsError(503, "config.yaml is not valid YAML; correct it in the app's terminal") from None
        dns = config.get("dns") if isinstance(config, dict) else None
        servers = dns.get("nameservers") if isinstance(dns, dict) else None
        split = servers.get("split") if isinstance(servers, dict) else None
        names = [name for part in (dns, servers) if isinstance(part, dict) for name in part]
        names += [name for name in config or {} if str(name).lower().split(".")[0] == "dns"]
        if not isinstance(servers, dict) or any(name != str(name).lower() or "." in name for name in names) or \
                not (split is None or isinstance(split, dict)):
            raise SettingsError(503, "The dns section of config.yaml has an unexpected format. It needs nameservers, with "
                                     "names in small letters; correct it in the app's terminal")
        return raw, text, split or {}

    def _publish(self, domains, address):
        """Send devices to the node for these names; the other names stay as they are."""
        published = self._settings()["published"]
        with _locked(self.lock_path):
            if self.pending_path.exists():
                raise SettingsError(503, "A policy change was interrupted; restart the app in Cloudron first")
            raw, text, split = self._load()
        mine = set(published["domains"]) if published["address"] else set()
        kept = {name: servers for name, servers in split.items()
                if name not in mine or servers != [published["address"]]}
        taken = sorted(name for name in domains if name in kept)
        if taken:
            raise SettingsError(409, "config.yaml already names a DNS server for " + taken[0] + ". Remove it there, or remove this app")
        wanted = {**kept, **{name: [address] for name in domains}}
        layout = True
        if wanted != split:
            updated, layout = derp_config.edit(text, {SPLIT: wanted})
            candidate = updated.encode("utf-8")
            self.check_maps(yaml.safe_load(updated).get("derp") or {})
            self._check(raw, candidate)
            with _locked(self.lock_path):
                if self._load()[0] != raw:
                    raise SettingsError(409, "The configuration changed; reload before applying")
                # Before the change: names of an interrupted one must be found again.
                self._update(published={**published, "domains": sorted(mine | set(domains)), "address": address or published["address"]})
                try:
                    self._apply(raw, candidate)
                except Exception:
                    # Back to the previous file: its names must be found again too.
                    with contextlib.suppress(OSError, SettingsError):
                        if self._load()[0] == raw:
                            self._update(published=published)
                    raise
        settings = self._settings()
        former = {name: until for name, until in settings["former"].items() if until > time.time()}
        former.update((name, time.time() + FORMER_SECONDS) for name in mine - set(domains))
        self._update(former=former, published={**settings["published"], "domains": list(domains), "address": address})
        return layout

    def _set_rule(self, addresses):
        """Add the rule the node needs, or take it out again without addresses."""
        published = self._settings()["published"]
        rule = published["rule"]
        with _locked(self.policy.lock_path):
            raw, current = self.policy._current()
            document = copy.deepcopy(current)
            if rule and rule["addresses"] != addresses:
                items = document.get(rule["section"])
                if isinstance(items, list):
                    document[rule["section"]] = [item for item in items if not isinstance(item, dict) or
                                                 _unnamed(item) != _unnamed(rule["rule"])]
                rule = None
            if addresses and rule_missing(document, addresses[0]):
                section, added = access_rule(document, addresses)
                document[section] = (document.get(section) or []) + [added]
                rule = {"section": section, "rule": added, "addresses": addresses}
            if _canonical(current) != _canonical(document):
                self.policy._replace(raw, self.policy._encode(document))
        self._update(published={**published, "rule": rule})

    def _validated(self, payload):
        if not isinstance(payload, dict) or set(payload) != set(SETUP) or not isinstance(payload["enabled"], bool):
            raise SettingsError(400, "Invalid app access settings")
        domains, resolver, user = payload["domains"], payload["resolver"], payload["headscaleUserId"]
        if not isinstance(domains, list) or len(domains) > MAX_DOMAINS or not all(isinstance(name, str) for name in domains):
            raise SettingsError(400, "Enter at most 256 app addresses")
        cleaned = []
        for value in domains:
            name = value.strip().lower()
            if "://" in name:
                name = urllib.parse.urlsplit(name).hostname or ""
            name = name.rstrip("/.")
            if not HOST_NAME.fullmatch(name) or len(name) > 253:
                raise SettingsError(400, "“" + value.strip()[:80] + "” is not an app address. Enter it like cloud.example.com")
            host = urllib.parse.urlsplit(self.node.origin).hostname or ""
            if host == name or host.endswith("." + name):
                raise SettingsError(400, "“" + name + "” also covers this Headscale server, which devices must always reach "
                                         "directly. Remove it")
            if name not in cleaned:
                cleaned.append(name)
        if not isinstance(resolver, str):
            raise SettingsError(400, "Enter the DNS server as an IP address")
        if resolver.strip():
            try:
                resolver = ipaddress.ip_address(resolver.strip())
                if resolver.is_multicast or resolver.is_unspecified or getattr(resolver, "scope_id", None):
                    raise ValueError
                resolver = str(resolver)
            except ValueError:
                raise SettingsError(400, "Enter the DNS server as an IP address") from None
        if user != "" and not numeric_id(user):
            raise SettingsError(400, "Choose a Headscale user")
        if payload["enabled"]:
            if not self.proxy_ip:
                raise SettingsError(503, "This server does not give the address of Cloudron's reverse proxy")
            if not user:
                raise SettingsError(400, "Choose a Headscale user")
            if not cleaned:
                raise SettingsError(400, "Add at least one app address")
        return {"enabled": payload["enabled"], "headscaleUserId": str(user), "domains": cleaned, "resolver": resolver.strip()}

    def _node_addresses(self):
        deadline = time.monotonic() + NODE_TIMEOUT
        while time.monotonic() < deadline:
            self.node.tick()
            state = self.node.status(self.node.settings())
            if state["state"] == "running" and state.get("headscaleIps"):
                return sorted(state["headscaleIps"], key=lambda ip: ipaddress.ip_address(ip).version)
            time.sleep(.3)
        raise SettingsError(503, "The app access node did not connect to Headscale in time. Nothing changed for your devices; "
                                 "check the app logs, then try again")

    def save(self, payload):
        setup = self._validated(payload)
        if not self.setup_lock.acquire(blocking=False):
            raise SettingsError(409, "Another change of app access is still running. Wait for it, then refresh the page")
        try:
            layout = self._turn_on(setup) if setup["enabled"] else self._turn_off(setup)
        finally:
            self.setup_lock.release()
        return {**self.public(), "layoutKept": layout}

    def _turn_off(self, setup):
        # Devices must stop asking the node before it goes.
        layout = self._publish([], "") if self._settings()["published"]["domains"] else True
        self._update(**setup)
        self.refresh()
        if self._settings()["published"]["rule"]:
            self._set_rule([])
        return layout

    def _turn_on(self, setup):
        before = self._settings()
        users, nodes = self._objects()
        if not any(str(user["id"]) == setup["headscaleUserId"] for user in users):
            raise SettingsError(409, "This user or device no longer exists. Refresh the page.")
        if before["nodeAddress"] and not _has_address(nodes, before["nodeAddress"]):
            self.node.forget_identity(setup["headscaleUserId"])
        try:
            # New names are served before devices are sent here, and old ones
            # until devices stop asking here.
            self._update(**{**setup, "domains": sorted({*setup["domains"], *before["published"]["domains"]})})
            self.refresh()
            addresses = self._node_addresses()
            self._update(nodeAddress=addresses[0])
            if self._rule_state(addresses[0]) is not False or before["published"]["rule"]:
                self._set_rule(addresses)
            layout = self._publish(setup["domains"], addresses[0])
        except Exception:
            self._update(**{name: before[name] for name in SETUP})
            self.refresh()
            published, rule = self._settings()["published"], before["published"]["rule"]
            with contextlib.suppress(OSError, SettingsError):
                if not before["enabled"]:
                    if published["rule"]:
                        self._set_rule([])
                elif published["address"] == before["published"]["address"] and _has_address(nodes, before["nodeAddress"]):
                    # Devices still ask the previous node, which comes back.
                    self._update(nodeAddress=before["nodeAddress"])
                    if published["rule"] != rule:
                        self._set_rule(rule["addresses"] if rule else [])
            raise
        self._update(**setup)
        self.refresh()
        return layout

    def _rule_state(self, address):
        """True when a rule is missing, False when not, None when the rules cannot be read."""
        document = self._policy()
        return None if document is None else rule_missing(document, address)

    # What the page shows

    def public(self):
        users, nodes = self._objects()
        groups = self._groups()
        settings = self._settings()
        own, devices = self._current_entries(settings, users, nodes)
        settings = {**settings, "users": own, "devices": devices}
        published = settings["published"]
        shown = self._describe(settings, self.last_groups if groups is None else groups, users, nodes)
        names = set(groups or {}) | set(settings["groups"])
        status = self.node.status({"enabled": True}) if settings["enabled"] else {"state": "disabled", "message": AppNode.OFF}
        problem = ""
        if not self.proxy_ip:
            problem = "This server does not give the address of Cloudron's reverse proxy"
        elif settings["enabled"] and not self.setup_lock.locked():
            address = published["address"]
            if not _has_address(nodes, address):
                problem = "The app access node is no longer registered in Headscale, so these apps cannot be found by your devices. Save again to repair it"
            elif status["state"] == "running" and address not in (status.get("headscaleIps") or []):
                problem = "The address of the app access node changed. Save again to repair it"
            elif self._rule_state(address):
                problem = "Your access rules no longer let every device ask this node, so these apps cannot be found by some devices. Save again to add the rule"
        # Before the first start, no rule can name the node by its address yet.
        return {"available": bool(self.proxy_ip), "settings": {name: settings[name] for name in SETUP}, "status": status,
                "problem": problem, "ruleNeeded": self._rule_state(settings["nodeAddress"] or "100.64.0.0"), "groupsReadable": groups is not None,
                "groups": [{"id": name, "name": name.removeprefix("group:"), "on": name in settings["groups"],
                            "exists": name in (groups or {}),
                            "members": [user_label(user) for user in (group_member(item, users) for item in (groups or {}).get(name, [])) if user]}
                           for name in sorted(names)],
                "users": [{"id": str(user["id"]), "name": user_label(user), "on": str(user["id"]) in own,
                           "devices": sum(item["userId"] == str(user["id"]) for item in shown)} for user in users],
                "devices": sorted(shown, key=lambda item: (item["user"].lower(), item["name"].lower()))}

    # Background work

    def start(self):
        self.node.start()

        def run():
            while not self.stop_event.is_set():
                try:
                    self.refresh()
                except (OSError, ValueError, SettingsError, urllib.error.URLError):
                    pass  # Headscale is starting; the node keeps its last list.
                self.stop_event.wait(REFRESH_SECONDS)
        threading.Thread(target=run, daemon=True, name="app-access").start()

    def close(self):
        self.stop_event.set()
        self.node.close()
