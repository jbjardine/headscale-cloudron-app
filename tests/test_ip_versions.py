import contextlib
import ipaddress
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import ip_versions  # noqa: E402
from ip_versions import IpVersionManager, Offline, PolicyReader, allocate, assign  # noqa: E402
from policy_settings import SettingsError  # noqa: E402

PREFIX = "fd7a:115c:a1e0::/48"
CONFIG = """# Operator notes stay here.
listen_addr: 127.0.0.1:1
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48  # both
database:
  type: sqlite
  sqlite:
    path: db.sqlite
policy:
  mode: file
  path: acl.hujson
"""


def six(number):
    return "fd7a:115c:a1e0::" + number


class Server:
    """Runs the package's start step, then loads the addresses like Headscale."""

    def __init__(self, directory):
        self.directory, self.process, self.starts = directory, None, 0
        self.lock = threading.Lock()
        self.fail_after_change = self.move_ipv4 = False
        self.on_start = lambda: None
        self.nodes = []

    def sql(self, *statement):
        with contextlib.closing(sqlite3.connect(self.directory / "db.sqlite", isolation_level=None)) as database:
            return database.execute(*statement).fetchall()

    def config(self):
        return yaml.safe_load((self.directory / "config.yaml").read_text())

    def start(self):
        self.starts += 1
        try:
            Offline(self.directory / "ip-versions", self.directory / "config.yaml").run()
        except FileNotFoundError:
            pass  # No change was ever made.
        self.on_start()
        self.nodes = self.sql("SELECT id, machine_key, ipv4, ipv6 FROM nodes ORDER BY id")
        self.process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])

    def pidfd(self):
        with self.lock:
            if self.process is None or self.process.poll() is not None:
                self.start()
            return os.pidfd_open(self.process.pid)

    def api(self, method, path, payload=None, timeout=30):
        changed = not self.config()["prefixes"].get("v6")
        if self.fail_after_change and changed:
            raise OSError("not listening")
        if path == "/health":
            return {"status": "pass"}
        if path == "/api/v1/policy":
            return {"policy": (self.directory / "acl.hujson").read_text()}
        return {"nodes": [{"id": str(number), "givenName": "pc%d" % number, "machineKey": key, "approvedRoutes": [],
                           "ipAddresses": [value for value in ("100.64.0.99" if self.move_ipv4 and changed else v4, v6) if value]}
                          for number, key, v4, v6 in self.nodes]}

    def reload(self):
        self.stop()
        os.close(self.pidfd())

    def stop(self):
        if self.process is not None:
            self.process.kill()
            self.process.wait()


class ManagerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        (self.path / "config.yaml").write_text(CONFIG)
        (self.path / "acl.hujson").write_text("{}")
        self.server = Server(self.path)
        self.addCleanup(self.server.stop)
        self.server.sql("CREATE TABLE nodes (id integer PRIMARY KEY AUTOINCREMENT, machine_key text, ipv4 text, ipv6 text)")
        for number in (1, 3, 4):  # Device 2 was deleted.
            self.add(number)
        self.server.start()
        self.gateway = {}
        self.manager = IpVersionManager(self.server.api, "http://127.0.0.1:1", lambda: self.gateway, str(self.path / "ip-versions"),
                                        lambda path: True, config_path=str(self.path / "config.yaml"),
                                        policy_path=str(self.path / "acl.hujson"), hujson_binary="cat", pidfd_factory=self.server.pidfd)
        timeout = ip_versions.CHANGE_TIMEOUT
        ip_versions.CHANGE_TIMEOUT = 6
        self.addCleanup(setattr, ip_versions, "CHANGE_TIMEOUT", timeout)

    def add(self, number, v6=True):
        self.server.sql("INSERT INTO nodes VALUES (?, ?, ?, ?)", (number, "mkey:%d" % number, "100.64.0.%d" % number,
                                                                 six(str(number)) if v6 else None))

    def addresses(self):
        return {number: (v4, v6) for number, v4, v6 in self.server.sql("SELECT id, ipv4, ipv6 FROM nodes")}

    def save(self, on):
        return self.manager.save({"revision": self.manager.public()["revision"], "ipv6": on})

    def policy(self, document):
        (self.path / "acl.hujson").write_text(json.dumps(document))

    def test_off_and_on_with_devices_added_and_removed_meanwhile(self):
        before = self.addresses()
        state = self.save(False)
        self.assertFalse(state["ipv6"])
        self.assertEqual(state["saved"]["devices"], 3)
        self.assertEqual(self.addresses(), {number: (v4, None) for number, (v4, _) in before.items()})
        self.assertIn("# Operator notes stay here.", (self.path / "config.yaml").read_text())
        self.assertEqual(self.server.starts, 2)
        folder = self.path / "ip-versions"
        self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
        for name in ("db.sqlite.backup", "config.yaml.backup", "saved.json"):
            self.assertEqual((folder / name).stat().st_mode & 0o777, 0o600)
        with contextlib.closing(sqlite3.connect(folder / "db.sqlite.backup")) as backup:
            self.assertEqual(backup.execute("SELECT count(ipv6) FROM nodes").fetchone(), (3,))
        self.assertFalse((folder / "pending.json").exists())

        self.server.sql("DELETE FROM nodes WHERE id = 3")
        self.add(5, v6=False)
        self.server.reload()
        state = self.save(True)
        self.assertTrue(state["ipv6"])
        # ::3 was device 3's address, ::1 and ::4 return, ::2 is free.
        self.assertEqual({key: value[1] for key, value in self.addresses().items()}, {1: six("1"), 4: six("4"), 5: six("2")})
        # A backup whose database is older than its files.
        returned = self.addresses()
        self.server.stop()
        self.server.sql("UPDATE nodes SET ipv6 = NULL")
        self.server.reload()
        self.assertEqual(self.addresses(), returned)
        self.assertTrue((folder / "saved.json").exists())

    def test_an_address_named_by_a_rule_is_never_given_to_another_device(self):
        self.save(False)
        self.server.sql("DELETE FROM nodes WHERE id = 3")
        self.policy({"grants": [{"src": ["100.64.0.1", six("3")], "dst": ["100.64.0.4", six("4")], "ip": ["*"]}]})
        self.server.reload()
        state = self.manager.public()
        self.assertEqual(len(state["blocking"]), 1)
        self.assertIn("Grant 1 names " + six("3"), state["blocking"][0])
        with self.assertRaises(SettingsError) as caught:
            self.save(True)
        self.assertEqual(caught.exception.status, 409)
        self.policy({"grants": [{"src": ["100.64.0.1", six("0") + "/126"], "dst": ["100.64.0.4"], "ip": ["*"]}]})
        self.add(5, v6=False)
        self.server.reload()
        self.save(True)
        self.assertEqual(self.addresses()[5][1], six("5"))  # Outside the range of the rule.

    def test_the_name_of_a_rule_does_not_change_what_it_allows(self):
        self.policy({"grants": [{"src": ["100.64.0.1"], "dst": ["100.64.0.4"], "ip": ["*"], "#name": "Four"},
                                {"src": [six("1")], "dst": [six("4")], "ip": ["*"], "#name": six("2")}]})
        self.server.reload()
        self.assertEqual(self.manager.public()["blocking"], [])
        self.policy({"grants": [{"src": [six("1")], "dst": [six("4")], "ip": ["*"], "#name": "Six"}]})
        self.server.reload()
        self.assertTrue(self.manager.public()["blocking"][0].startswith("Grant “Six” "), self.manager.public()["blocking"])

    def test_a_bracketed_range_in_a_destination_names_an_address(self):
        self.save(False)
        self.server.sql("INSERT INTO nodes VALUES (5, 'mkey:5', '100.64.0.5', NULL)")
        self.server.reload()
        for target in ("[%s]/128:22", "[%s]:22", "%s:22", "%s/128:22"):
            self.policy({"acls": [{"action": "accept", "src": ["*"], "dst": [target % six("2")]}]})
            with self.subTest(target=target), self.assertRaisesRegex(SettingsError, "a new device could receive it"):
                self.save(True)

    def test_windows_line_endings(self):
        (self.path / "config.yaml").write_bytes(CONFIG.replace("\n", "\r\n").encode())
        self.assertFalse(self.save(False)["ipv6"])
        self.assertTrue(self.save(True)["ipv6"])

    def test_unreachable_relay_map_is_noticed_before_the_stop(self):
        def fail(derp):
            raise SettingsError(503, "Nothing was changed: the relay map")
        self.manager.check_maps = fail
        with self.assertRaisesRegex(SettingsError, "relay map"):
            self.save(False)
        self.assertEqual(self.server.starts, 1)

    def test_network_without_devices(self):
        self.server.sql("DELETE FROM nodes")
        self.server.reload()
        self.assertFalse(self.save(False)["ipv6"])
        self.assertTrue(self.save(True)["ipv6"])

    def test_failed_start_and_changed_ipv4_are_rolled_back(self):
        before = self.addresses()
        for fault in ("fail_after_change", "move_ipv4"):
            with self.subTest(fault=fault):
                setattr(self.server, fault, True)
                with self.assertRaises(SettingsError) as caught:
                    self.save(False)
                setattr(self.server, fault, False)
                self.assertIn("previous setting and addresses are back", str(caught.exception))
                self.assertEqual(self.addresses(), before)
                self.assertEqual((self.path / "config.yaml").read_text(), CONFIG)
                state = self.manager.public()
                self.assertTrue(state["ipv6"])
                self.assertIn("did not complete", state["notice"])
                self.assertNotIn("before", json.loads((self.path / "ip-versions" / "pending.json").read_text()))

    def test_refused_when_the_backup_fails(self):
        self.manager.public()
        (self.path / "ip-versions").mkdir()
        (self.path / "ip-versions" / "db.sqlite.backup").mkdir()
        with self.assertRaises(SettingsError) as caught:
            self.save(False)
        self.assertIn("Nothing was changed", str(caught.exception))
        self.assertEqual((self.path / "config.yaml").read_text(), CONFIG)
        self.assertEqual(self.addresses()[3][1], six("3"))

    def test_interruption_at_every_write_returns_to_the_previous_state(self):
        class Killed(BaseException):
            pass
        for on in (False, True):
            if on:
                self.save(False)
                self.add(9, v6=False)
                self.server.reload()
            text, before = (self.path / "config.yaml").read_text(), self.addresses()
            state, raw, candidate, prefix, database, reserved = self.manager._prepare({"revision": self.manager.public()["revision"], "ipv6": on})
            for point in range(1, 8):
                (self.path / "ip-versions").mkdir(exist_ok=True)
                offline = Offline(self.path / "ip-versions", self.path / "config.yaml")
                ip_versions._write_json(offline.journal_path, {
                    "stage": "requested", "action": "on" if on else "off", "prefix": prefix, "reserved": reserved, "database": str(database),
                    "before": text, "after": candidate.decode(), "ipv4": {}, "nodes": []})
                calls = [0]

                def counted(function):
                    def call(*args, **options):
                        calls[0] += 1
                        if calls[0] == point:
                            raise Killed
                        return function(*args, **options)
                    return call
                for name in ("_backup", "_stage", "_update", "_config"):
                    setattr(offline, name, counted(getattr(offline, name)))
                try:
                    offline.run()
                except Killed:
                    pass
                with self.subTest(on=on, point=point):
                    second = Offline(self.path / "ip-versions", self.path / "config.yaml")
                    if json.loads(offline.journal_path.read_text())["stage"] != "requested":
                        self.assertTrue(second.run())
                        self.assertEqual(json.loads(offline.journal_path.read_text())["stage"], "rolled-back")
                    self.assertEqual(yaml.safe_load((self.path / "config.yaml").read_text()), yaml.safe_load(text))
                    self.assertEqual(self.addresses(), before)
                    (self.path / "config.yaml").write_text(text)
                    offline.journal_path.unlink()

    def test_config_edited_by_the_app_start_is_kept_in_a_rollback(self):
        self.manager._change = lambda journal: self.captured.update(journal)
        self.captured = {}
        self.save(False)
        offline = self.manager.offline
        ip_versions._write_json(offline.journal_path, self.captured)
        offline.run()
        path = self.path / "config.yaml"
        path.write_text(path.read_text() + "added: true\n")
        offline.run()
        self.assertEqual(yaml.safe_load(path.read_text()), {**yaml.safe_load(CONFIG), "added": True})
        self.assertEqual(self.addresses()[3][1], six("3"))

    def test_console_stopped_before_confirming(self):
        change = self.manager._confirm
        self.manager._confirm = lambda journal: (_ for _ in ()).throw(KeyboardInterrupt())
        with self.assertRaises(KeyboardInterrupt):
            self.save(False)
        self.manager._confirm = change
        self.assertFalse(self.manager.public()["ipv6"])  # Checked now, and confirmed.
        self.assertFalse((self.path / "ip-versions" / "pending.json").exists())

    def test_stale_page_and_refused_input(self):
        revision = self.manager.public()["revision"]
        self.policy({"groups": {}})
        for payload, status in (({"revision": revision, "ipv6": False}, 409), ({"ipv6": False}, 400), ({"revision": revision, "ipv6": "no"}, 400)):
            with self.assertRaises(SettingsError) as caught:
                self.manager.save(payload)
            self.assertEqual(caught.exception.status, status)

    def test_configurations_that_are_left_alone(self):
        for old, new, reason in (("type: sqlite", "type: postgres", "PostgreSQL"), ("  v4: 100.64.0.0/10\n", "", "no usable IPv4 range"),
                                 ("  v6:", "  V6:", "capitals"), ("prefixes:\n", "prefixes.v6: ''\nprefixes:\n", "capitals")):
            (self.path / "config.yaml").write_text(CONFIG.replace(old, new))
            state = self.manager.public()
            self.assertFalse(state["editable"], new)
            self.assertIn(reason, state["reason"])

    def test_gateway_dns_and_missing_ipv4(self):
        self.gateway = {"rules": [{"nodeId": "3", "targetIp": six("3"), "listenPort": 2222}, {"nodeId": "1", "targetIp": "100.64.0.1", "listenPort": 2223}]}
        self.server.sql("UPDATE nodes SET ipv4 = NULL WHERE id = 4")
        self.server.reload()
        (self.path / "config.yaml").write_text(CONFIG + "dns:\n  extra_records:\n    - {name: nas, type: AAAA, value: '%s'}\n" % six("3"))
        state = self.manager.public()
        self.assertEqual(state["blocking"], ["pc4 has no IPv4 address", "The gateway service on port 2222 reaches pc3 by IPv6"])
        self.assertEqual(state["mentions"], ["DNS record nas"])


class PolicyReaderTests(unittest.TestCase):
    NODES = [{"id": number, "name": "pc%d" % number, "ipv4": "100.64.0.%d" % number, "ipv6": six(str(number))} for number in (1, 2, 3)]

    def reader(self, document):
        return PolicyReader(document, self.NODES, ipaddress.ip_network("100.64.0.0/10"), ipaddress.ip_network(PREFIX))

    def test_rules_that_also_cover_ipv4(self):
        for document in (
                {}, {"grants": [{"src": ["alice@"], "dst": ["tag:web"], "ip": ["*"]}]},
                {"grants": [{"src": ["100.64.0.1", six("1")], "dst": ["100.64.0.2", six("2")], "ip": ["22"]}]},
                # Kept apart, one rule for each IP version.
                {"grants": [{"src": ["100.64.0.1"], "dst": ["100.64.0.2"], "ip": ["22"]}, {"src": [six("1")], "dst": [six("2")], "ip": ["22"]}]},
                {"hosts": {"a4": "100.64.0.2", "a6": six("2") + "/128"},
                 "acls": [{"action": "accept", "src": ["*"], "dst": ["a4:22", "a6:22"]}]},
                {"acls": [{"action": "accept", "src": ["*"], "dst": ["100.64.0.2:22", "[" + six("2") + "]:22"]}]},
                {"grants": [{"src": ["100.64.0.0/10", PREFIX], "dst": ["*"], "ip": ["*"]}]},
                {"grants": [{"src": ["100.64.0.0/29", six("0") + "/125"], "dst": ["*"], "ip": ["*"]}]}):
            with self.subTest(document=document):
                self.assertEqual(self.reader(document).only_ipv6(), [])

    def test_rules_that_only_cover_ipv6(self):
        for document, name in (
                ({"grants": [{"src": ["alice@"], "dst": [six("2")], "ip": ["*"]}]}, "Grant 1 covers pc2 only by IPv6"),
                ({"acls": [{"action": "accept", "src": ["*"], "dst": ["100.64.0.2:80", six("2") + ":22"]}]}, "ACL 1 covers pc2 only by IPv6"),
                # The IPv4 rule allows another port.
                ({"grants": [{"src": ["*"], "dst": ["100.64.0.2"], "ip": ["80"]}, {"src": ["*"], "dst": [six("2")], "ip": ["22"]}]}, "Grant 2"),
                ({"hosts": {"nas": six("3")}, "grants": [{"src": ["nas"], "dst": ["*"], "ip": ["*"]}]}, "pc3"),
                ({"grants": [{"src": ["*"], "dst": ["2001:db8::/32"], "ip": ["*"]}]}, "2001:db8::/32"),
                ({"grants": [{"src": ["*"], "dst": ["::/0", "100.64.0.0/10"], "ip": ["*"]}]}, "::/0"),
                ({"nodeAttrs": [{"target": [six("1")], "attr": ["funnel"]}]}, "Node attribute 1 covers pc1")):
            with self.subTest(document=document):
                problems = self.reader(document).only_ipv6()
                self.assertEqual(len(problems), 1)
                self.assertIn(name, problems[0])

    def test_tests_and_devices_without_ipv4(self):
        reader = self.reader({"tests": [{"src": "alice@", "accept": ["[" + six("2") + "]:22"]}, {"src": "alice@", "accept": ["100.64.0.2:22"]}],
                              "nodeAttrs": [{"target": ["*"], "attr": ["disable-ipv4"]}]})
        self.assertEqual(reader.test_problems(), ["Policy test 1 names an IPv6 address"])
        self.assertEqual(len(reader.without_ipv4()), 1)

    def test_ports_are_not_part_of_a_named_address(self):
        named = self.reader({"acls": [{"action": "accept", "src": [six("1")], "dst": [six("2") + ":22"]}]}).named()
        self.assertEqual([str(network) for _, network in named], [six("1") + "/128", six("2") + "/128"])


class AddressTests(unittest.TestCase):
    def test_free_address_skips_used_reserved_and_service_addresses(self):
        prefix = ipaddress.ip_network(PREFIX)
        self.assertEqual(allocate(prefix, {prefix[1]}, [ipaddress.ip_network(six("2") + "/127")]), prefix[4])
        self.assertEqual(allocate(prefix, {prefix[value] for value in range(1, 0x53)}, []), prefix[0x54])

    def test_saved_address_needs_the_same_machine_key(self):
        result = assign([(1, "new", None), (2, "b", None)], PREFIX, {(1, "old"): six("1"), (2, "b"): six("2")}, [])
        self.assertEqual(result, {1: six("3"), 2: six("2")})

    def test_custom_range_replaces_addresses_outside_it(self):
        self.assertEqual(assign([(1, "a", six("1"))], "fd7a:115c:a1e0:1::/64", {}, []), {1: "fd7a:115c:a1e0:1::1"})


if __name__ == "__main__":
    unittest.main()
