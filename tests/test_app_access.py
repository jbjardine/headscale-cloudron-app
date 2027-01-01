import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import yaml

from app_access import AppAccessManager, AppNode, access_rule, rule_missing
from policy_settings import SettingsError

CONFIG = """server_url: https://headscale.example.com
listen_addr: 127.0.0.1:8081
policy:
  mode: file
  path: {policy}
dns:
  magic_dns: false  # kept
  nameservers:
    global: []
"""
NODE = ["100.64.0.9", "fd7a:115c:a1e0::9"]


def stamp(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%S.123456789Z", time.gmtime(seconds))


class RuleTests(unittest.TestCase):
    def test_finds_out_whether_every_device_can_ask_the_node(self):
        def acl(**changes):
            return {"acls": [{"action": "accept", "src": ["*"], "dst": ["100.64.0.9:53,80,443"], **changes}]}

        def grant(**changes):
            return {"grants": [{"src": ["*"], "dst": ["100.64.0.9"], "ip": ["udp:53", "tcp:53", "tcp:80", "tcp:443"], **changes}]}
        for document, missing in (({}, False), ({"acls": None}, False), ({"acls": []}, True), (acl(), False), (grant(), False),
                                  (acl(dst=["*:*"]), False), (acl(dst=["100.64.0.0/10:1-1000"]), False), (grant(ip=["*"]), False),
                                  (acl(src=["alice@"]), True), (acl(proto="tcp"), True), (acl(dst=["100.64.0.9:443"]), True),
                                  (acl(dst=["100.64.0.8:*"]), True), (acl(dst=["web:x-y"]), True), (grant(ip=["tcp:*"]), True),
                                  (grant(via=["tag:x"]), True)):
            with self.subTest(document=document):
                self.assertEqual(rule_missing(document, NODE[0]), missing)

    def test_the_added_rule_is_enough(self):
        for document in ({"acls": []}, {"grants": []}):
            section, rule = access_rule(document, NODE)
            self.assertIn(section, document)
            for address in NODE:
                self.assertFalse(rule_missing({section: [rule]}, address), address)


class AppAccessTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.config, self.policy_file = self.root / "config.yaml", self.root / "acl.hujson"
        self.config.write_text(CONFIG.format(policy=self.policy_file))
        self.policy_file.write_text("{}")
        past = time.time() - 1000
        self.users = [{"id": "1", "name": "alice", "createdAt": stamp(past)}, {"id": "2", "name": "bob", "email": "bob@example.com", "createdAt": stamp(past)}]
        self.nodes = [self.device(1, 0, past), self.device(2, 1, past), self.device(3, 1, past), self.device(4, 1, past, tags=["tag:server"])]
        self.node = AppNode(self.api, "https://headscale.example.com", self.root / "apps")
        self.node.tick = self.connect
        self.connects = True
        policy = Mock()
        policy.policy_path, policy.lock_path = self.policy_file, self.root / "acl.hujson.lock"
        policy._read = lambda path: Path(path).read_bytes()
        policy._parse = json.loads
        policy._encode = lambda document: json.dumps(document).encode()
        policy._current = lambda: (self.policy_file.read_bytes(), json.loads(self.policy_file.read_text()))
        policy._replace = lambda raw, candidate: self.policy_file.write_bytes(candidate)
        self.policy = policy
        self.manager = self.make({"CLOUDRON_PROXY_IP": "172.18.0.1"})

    def make(self, environment):
        manager = AppAccessManager(self.api, "http://127.0.0.1:8081", self.node, self.policy, environment=environment,
                                   accepts=Mock(return_value=True), config_path=str(self.config), policy_path=str(self.policy_file))
        manager._apply = Mock(side_effect=lambda raw, candidate: self.config.write_bytes(candidate))
        return manager

    def device(self, number, owner, created, **more):
        return {"id": str(number), "givenName": "d%d" % number, "user": self.users[owner], "machineKey": "mkey:%d" % number,
                "createdAt": stamp(created), "ipAddresses": ["100.64.0.%d" % number], **more}

    def api(self, method, path, payload=None, timeout=None):
        return {"users": self.users} if path.endswith("/user") else {"nodes": self.nodes}

    def connect(self):
        """What the node does once it is started."""
        if self.connects and self.node.settings()["enabled"]:
            self.node.process = self.node.process or Mock(poll=lambda: None)
            (self.node.directory / "status.json").write_text(json.dumps({"state": "running", "message": "", "headscaleIps": NODE}))
            if not any(item["id"] == "9" for item in self.nodes):
                self.nodes.append({**self.device(9, 0, time.time()), "ipAddresses": NODE})

    def turn_on(self, *domains, **changes):
        return self.manager.save({"enabled": True, "headscaleUserId": "1", "domains": list(domains) or ["kuma.example.com"], "resolver": "", **changes})

    def turn_off(self):
        return self.manager.save({"enabled": False, "headscaleUserId": "1", "domains": ["kuma.example.com"], "resolver": ""})

    def choose(self, kind, number, access):
        return self.manager.set_access({"kind": kind, "id": number, "access": access})

    def allowed(self):
        self.manager.refresh()
        return self.node.settings()["allowedNodeIds"]

    def split(self):
        return yaml.safe_load(self.config.read_text())["dns"]["nameservers"].get("split")

    def test_nothing_runs_and_nobody_has_access_by_default(self):
        self.manager.refresh()
        self.assertFalse(self.node.directory.exists())
        state = self.manager.public()
        self.assertEqual(state["status"]["state"], "disabled")
        self.assertFalse(any(item["access"] for item in state["devices"]))
        self.turn_on()
        self.assertEqual(self.allowed(), [])

    def test_user_group_and_device_choices(self):
        self.policy_file.write_text(json.dumps({"groups": {"group:team": ["bob@example.com", "nobody@"]}}))
        self.turn_on()
        self.choose("user", "1", "allow")
        self.assertEqual(self.allowed(), ["1"])
        self.choose("group", "group:team", "allow")
        self.assertEqual(self.allowed(), ["1", "2", "3"])  # Not the tagged device.
        self.choose("device", "3", "deny")
        self.choose("device", "4", "allow")
        self.assertEqual(self.allowed(), ["1", "2", "4"])
        self.policy_file.write_text(json.dumps({"groups": {"group:team": []}}))
        self.assertEqual(self.allowed(), ["1", "4"])
        self.choose("user", "1", "auto")
        self.assertEqual(self.allowed(), ["4"])
        for kind, number, access in (("user", "1", "deny"), ("user", "7", "allow"), ("device", "7", "allow"), ("group", "group:x", "allow"), ("other", "1", "allow")):
            with self.subTest(kind=kind, number=number), self.assertRaises(SettingsError):
                self.choose(kind, number, access)

    def test_a_device_added_later_waits_for_its_own_choice(self):
        self.turn_on()
        self.choose("user", "2", "allow")
        self.nodes.append(self.device(5, 1, time.time() + 5))
        self.nodes.append({**self.device(6, 1, 0), "createdAt": None})
        self.assertEqual(self.allowed(), ["2", "3"])
        self.assertEqual([item["id"] for item in self.manager.public()["devices"] if item["waiting"]], ["5", "6"])
        self.choose("device", "5", "allow")
        self.assertEqual(self.allowed(), ["2", "3", "5"])

    def test_a_reused_number_does_not_inherit_access(self):
        self.turn_on()
        self.choose("device", "2", "allow")
        self.choose("user", "1", "allow")
        self.nodes[1] = {**self.nodes[1], "machineKey": "mkey:other"}
        self.users[0]["createdAt"] = stamp(time.time())
        self.assertEqual(self.allowed(), [])

    def test_access_stays_as_it_was_while_the_policy_is_unreadable(self):
        self.policy_file.write_text(json.dumps({"groups": {"group:team": ["bob@"]}}))
        self.turn_on()
        self.choose("group", "group:team", "allow")
        self.policy._parse = Mock(side_effect=SettingsError(400, "unreadable"))
        self.assertEqual(self.allowed(), ["2", "3"])
        self.assertEqual([item["id"] for item in self.manager.public()["devices"] if item["access"]], ["2", "3"])

    def test_access_can_be_taken_away_while_the_policy_is_unreadable(self):
        self.policy_file.write_text(json.dumps({"groups": {"group:team": ["bob@"]}}))
        self.turn_on()
        self.choose("group", "group:team", "allow")
        self.choose("user", "1", "allow")
        self.choose("device", "4", "allow")
        self.assertEqual(self.allowed(), ["1", "2", "3", "4"])
        self.policy._parse = Mock(side_effect=SettingsError(400, "unreadable"))
        for kind, number, access, left in (("device", "2", "deny", ["1", "3", "4"]), ("device", "4", "auto", ["1", "3"]),
                                           ("user", "1", "auto", ["3"]), ("group", "group:team", "auto", [])):
            with self.subTest(kind=kind, number=number):
                self.choose(kind, number, access)
                self.assertEqual(self.node.settings()["allowedNodeIds"], left)
        self.choose("device", "4", "allow")
        self.turn_off()
        self.assertEqual(self.node.settings()["allowedNodeIds"], [])

    def test_turning_on_and_off_restores_the_configuration(self):
        before, rules = self.config.read_text(), {"acls": [{"action": "accept", "src": ["alice@"], "dst": ["bob@:22"]}]}
        self.policy_file.write_text(json.dumps(rules))
        self.assertTrue(self.manager.public()["ruleNeeded"])
        state = self.turn_on("https://Kuma.example.com/login", "kuma.example.com")
        self.assertEqual((state["problem"], state["layoutKept"], state["settings"]["domains"]), ("", True, ["kuma.example.com"]))
        self.assertEqual(self.split(), {"kuma.example.com": [NODE[0]]})
        self.assertIn("magic_dns: false  # kept", self.config.read_text())
        self.assertEqual(len(json.loads(self.policy_file.read_text())["acls"]), 2)
        self.assertNotIn("9", [item["id"] for item in state["devices"]])
        self.turn_off()
        self.assertEqual(self.split(), {})
        self.assertEqual(yaml.safe_load(before)["server_url"], yaml.safe_load(self.config.read_text())["server_url"])
        self.assertEqual(json.loads(self.policy_file.read_text()), rules)
        # Devices can still ask for a moment; the node answers, without access.
        self.assertEqual({name: self.node.settings()[name] for name in ("enabled", "domains", "formerDomains", "allowedNodeIds")},
                         {"enabled": True, "domains": [], "formerDomains": ["kuma.example.com"], "allowedNodeIds": []})
        with patch("app_access.time.time", return_value=time.time() + 1000):
            self.manager.refresh()
        self.assertFalse(self.node.settings()["enabled"])

    def test_access_changes_do_not_restart_headscale(self):
        self.turn_on()
        self.manager._apply.reset_mock()
        self.choose("user", "1", "allow")
        self.turn_on(resolver="192.0.2.53")
        self.manager._apply.assert_not_called()
        self.assertEqual(self.node.settings()["resolver"], "192.0.2.53")

    def test_dns_settings_written_by_hand_are_kept(self):
        self.config.write_text(self.config.read_text() + "    split:\n      lan.example.com:\n        - 192.0.2.1\n")
        with self.assertRaisesRegex(SettingsError, "already names a DNS server"):
            self.turn_on("lan.example.com")
        self.assertFalse(self.manager.public()["settings"]["enabled"])
        self.turn_on()
        self.assertEqual(self.split(), {"lan.example.com": ["192.0.2.1"], "kuma.example.com": [NODE[0]]})
        self.turn_off()
        self.assertEqual(self.split(), {"lan.example.com": ["192.0.2.1"]})

    def test_a_failed_start_leaves_devices_and_settings_alone(self):
        before = self.config.read_text()
        self.policy_file.write_text('{"acls": []}')
        self.connects = False
        with patch("app_access.NODE_TIMEOUT", .1), self.assertRaisesRegex(SettingsError, "did not connect"):
            self.turn_on()
        self.connects = True
        self.manager._apply = Mock(side_effect=SettingsError(503, "Headscale did not start"))
        with self.assertRaisesRegex(SettingsError, "did not start"):
            self.turn_on()
        self.assertEqual(self.config.read_text(), before)
        self.assertEqual(json.loads(self.policy_file.read_text()), {"acls": []})
        self.assertFalse(self.manager.public()["settings"]["enabled"])

    def test_a_failed_change_of_node_can_be_repaired_by_saving_again(self):
        self.policy_file.write_text('{"acls": []}')
        self.turn_on()
        before, state, rules = self.config.read_text(), self.manager._settings(), json.loads(self.policy_file.read_text())
        moved, apply = ["100.64.0.10"], self.manager._apply
        self.nodes.append({**self.device(10, 1, time.time()), "ipAddresses": moved})
        self.manager._apply = Mock(side_effect=SettingsError(503, "Headscale did not start"))
        with patch.object(self.manager, "_node_addresses", return_value=moved):
            with self.assertRaisesRegex(SettingsError, "did not start"):
                self.turn_on(headscaleUserId="2")
            self.assertEqual(self.config.read_text(), before)
            self.assertEqual(self.manager._settings(), state)
            self.assertEqual(json.loads(self.policy_file.read_text()), rules)
            self.manager._apply = apply
            self.turn_on(headscaleUserId="2")
        self.assertEqual(self.split(), {"kuma.example.com": moved})
        self.assertIn(moved[0], self.policy_file.read_text())
        self.assertNotIn(NODE[0] + ":", self.policy_file.read_text())

    def test_a_node_deleted_in_headscale_is_reported_and_enrolled_again(self):
        self.turn_on()
        identity = self.node.directory / "headscale-1"
        identity.mkdir()
        self.nodes = [item for item in self.nodes if item["id"] != "9"]
        self.assertIn("no longer registered", self.manager.public()["problem"])
        self.assertEqual(self.turn_on()["problem"], "")
        self.assertFalse(identity.exists())

    def test_refuses_unsafe_settings(self):
        for changes in ({"domains": ["headscale.example.com"]}, {"domains": ["example.com"]}, {"domains": ["*.example.com"]}, {"domains": []},
                        {"domains": ["192.0.2.1"]}, {"domains": "kuma.example.com"}, {"headscaleUserId": ""}, {"headscaleUserId": "../x"},
                        {"headscaleUserId": "7"}, {"resolver": "dns.example.com"}, {"resolver": "0.0.0.0"}, {"enabled": 1}, {"extra": 1}):
            with self.subTest(changes=changes), self.assertRaises(SettingsError):
                self.manager.save({"enabled": True, "headscaleUserId": "1", "domains": ["kuma.example.com"], "resolver": "", **changes})
        self.assertIsNone(self.split())
        with self.assertRaisesRegex(SettingsError, "reverse proxy"):
            self.manager = self.make({})
            self.turn_on()


if __name__ == "__main__":
    unittest.main()
