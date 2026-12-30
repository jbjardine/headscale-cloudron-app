import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

import yaml

import derp_config
import derp_settings
from derp_settings import PUBLIC_RELAYS, RelayManager
from policy_settings import SettingsError

CONFIG = """# Operator notes stay here.
server_url: https://headscale.example.org
derp:
  server:
    enabled: false   # relay
    region_id: 999
    region_code: "headscale"
    region_name: "Headscale Embedded DERP"
    verify_clients: true
    stun_listen_addr: "0.0.0.0:3478"
    private_key_path: /app/data/derp_server_private.key
    automatically_add_embedded_derp_region: true
  urls:
    # Tailscale
    - https://controlplane.tailscale.com/derpmap/default
  paths: []
  update_frequency: "3h"
log:
  level: info  # quiet
"""


class EditTests(unittest.TestCase):
    def check(self, text, changes, kept=True):
        result, layout = derp_config.edit(text, changes)
        self.assertEqual(layout, kept, result)
        return result

    def test_targeted_edits_keep_comments_and_unrelated_text(self):
        result = self.check(CONFIG, {("derp", "server", "enabled"): True, ("derp", "server", "ipv4"): "9.9.9.9"})
        self.assertEqual(result, CONFIG.replace("enabled: false ", "enabled: true ")
                         .replace("    enabled:", '    ipv4: "9.9.9.9"\n    enabled:'))

    def test_block_list_entries_are_added_and_removed_in_place(self):
        text = "a:\n  - one  # first\n  # about two\n  - two\nb: 1\n"
        self.assertEqual(self.check(text, {("a",): ["one", "two", "three"]}),
                         'a:\n  - one  # first\n  # about two\n  - two\n  - "three"\nb: 1\n')
        self.assertEqual(self.check(text, {("a",): ["one", "three"]}),
                         'a:\n  - one  # first\n  - "three"\n  # about two\nb: 1\n')
        self.assertEqual(self.check("a:\n  - one\nb: 1\n", {("a",): []}), "a: []\nb: 1\n")
        self.assertEqual(self.check("a: [one, two]\n", {("a",): ["two"]}), 'a: ["two"]\n')

    def test_empty_value_and_missing_final_newline(self):
        self.assertEqual(yaml.safe_load(self.check("a:\nb: 2", {("a",): ["x"], ("b",): 3})), {"a": ["x"], "b": 3})

    def test_unusual_layouts_are_rewritten_with_the_right_values(self):
        for text in ("derp: {server: {enabled: false}}\n",
                     "base: &base {enabled: false}\nderp:\n  server: *base\n"):
            result = self.check(text, {("derp", "server", "ipv4"): "9.9.9.9"}, kept=False)
            self.assertEqual(yaml.safe_load(result)["derp"]["server"], {"enabled": False, "ipv4": "9.9.9.9"})


class StunPortTests(unittest.TestCase):
    def test_port_disabled_in_cloudron_is_not_advertised(self):
        self.assertEqual(derp_config.public_stun_port({"CLOUDRON": "1"}), "0")
        self.assertEqual(derp_config.public_stun_port({"CLOUDRON": "1", "DERP_PORT": "3479"}), "3479")
        self.assertIsNone(derp_config.public_stun_port({}))


class FakeServer:
    """A supervised process that loads config.yaml whenever it (re)starts."""

    def __init__(self, path):
        self.path, self.broken, self.starts = path, False, 0
        self.running = False
        self.process = None
        self.lock = threading.Lock()
        self.start()

    def start(self):
        self.starts += 1
        self.running = yaml.safe_load(self.path.read_text())["derp"]["server"]["enabled"]
        self.process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])

    def pidfd(self):
        with self.lock:
            if self.process.poll() is not None:
                self.start()
            return os.pidfd_open(self.process.pid)

    def api(self, method, path, payload=None, timeout=30):
        if self.broken and self.running:
            raise OSError("not listening")
        return {"status": "pass"}

    def stop(self):
        self.process.kill()
        self.process.wait()


class RelayManagerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        directory = Path(self.temp.name)
        self.path, self.map = directory / "config.yaml", directory / "run" / "map.yaml"
        self.path.write_text(CONFIG)
        self.path.chmod(0o640)
        self.server = FakeServer(self.path)
        self.addCleanup(self.server.stop)
        self.fetch = Mock()
        self.manager = self.make({"CLOUDRON": "1", "DERP_PORT": "3479"})

    def make(self, environment):
        manager = RelayManager(self.server.api, "http://127.0.0.1:1", environment, str(self.map), self.fetch,
                               config_path=str(self.path), policy_path=str(self.path.with_name("acl.hujson")),
                               pidfd_factory=self.server.pidfd)
        manager._running = lambda timeout=2: self.server.running
        return manager

    def save(self, manager=None, **changes):
        manager = manager or self.manager
        state = manager.public()
        payload = {key: state[key] for key in ("revision", "enabled", "ipv4", "ipv6", "publicRelays")}
        return manager.save({**payload, **changes})

    def config(self):
        return yaml.safe_load(self.path.read_text())

    def refused(self, status, text, manager=None, **changes):
        before, starts = self.path.read_bytes(), self.server.starts
        with self.assertRaises(SettingsError) as caught:
            self.save(manager, **changes)
        self.assertEqual(caught.exception.status, status)
        self.assertIn(text, str(caught.exception))
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.server.starts, starts)

    def test_enable_then_disable(self):
        state = self.save(enabled=True, ipv4=" 9.9.9.9 ", ipv6="2620:FE::fe")
        self.assertTrue(state["enabled"] and state["running"] and state["layoutKept"])
        self.assertEqual((state["ipv4"], state["ipv6"], state["stunPort"]), ("9.9.9.9", "2620:fe::fe", 3479))
        node = yaml.safe_load(self.map.read_text())["regions"][999]["nodes"][0]
        self.assertEqual((node["ipv4"], node["ipv6"], node["stunport"]), ("9.9.9.9", "2620:fe::fe", 3479))
        self.assertEqual(self.config()["derp"]["paths"], [str(self.map)])
        self.assertIn("# Operator notes stay here.", self.path.read_text())
        self.assertIn("# quiet", self.path.read_text())
        self.assertEqual(self.path.with_name("config.yaml.previous").read_text(), CONFIG)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o640)
        state = self.save(enabled=False)
        self.assertFalse(state["enabled"] or state["running"])
        self.assertEqual(self.config()["derp"]["paths"], [])
        self.assertTrue(self.config()["derp"]["server"]["automatically_add_embedded_derp_region"])

    def test_port_switched_off_in_cloudron(self):
        manager = self.make({"CLOUDRON": "1"})
        self.assertIsNone(self.save(manager, enabled=True)["stunPort"])
        self.assertEqual(yaml.safe_load(self.map.read_text())["regions"][999]["nodes"][0]["stunport"], -1)

    def test_only_relay_and_back(self):
        self.save(enabled=True, publicRelays=False)
        self.assertEqual(self.config()["derp"]["urls"], [])
        self.refused(400, "at least one relay", enabled=False)
        self.save(enabled=False, publicRelays=True)
        self.assertEqual(self.config()["derp"]["urls"], [PUBLIC_RELAYS])

    def test_other_maps_are_kept_and_counted(self):
        config = self.config()
        config["derp"]["urls"].insert(0, "https://relays.example.org/map")
        config["derp"]["paths"] = ["/app/data/mine.yaml"]
        self.path.write_text(yaml.safe_dump(config))
        state = self.save(enabled=True, publicRelays=False)
        self.assertEqual(state["otherMaps"], 2)
        self.assertEqual(self.config()["derp"]["urls"], ["https://relays.example.org/map"])
        self.assertEqual(self.config()["derp"]["paths"], ["/app/data/mine.yaml", str(self.map)])

    def test_enabling_restores_client_verification_and_required_values(self):
        config = self.config()
        config["derp"]["server"] = {"enabled": False, "verify_clients": False}
        self.path.write_text(yaml.safe_dump(config))
        self.assertFalse(self.manager.public()["verifyClients"])
        self.save(enabled=True)
        server = self.config()["derp"]["server"]
        self.assertTrue(server["verify_clients"])
        self.assertEqual(server["stun_listen_addr"], "0.0.0.0:3478")
        self.assertEqual(server["region_id"], 999)

    def test_no_restart_when_nothing_changes(self):
        starts = self.server.starts
        self.save()
        self.assertEqual(self.server.starts, starts)
        self.fetch.assert_not_called()

    def test_saved_but_inactive_setting_can_be_applied(self):
        self.path.write_text(CONFIG.replace("enabled: false", "enabled: true"))
        self.assertEqual((self.manager.public()["enabled"], self.manager.public()["running"]), (True, False))
        self.assertTrue(self.save()["running"])

    def test_unreachable_public_map_leaves_the_running_server_alone(self):
        self.fetch.side_effect = OSError("unreachable")
        self.refused(503, "Nothing was changed", enabled=True)
        self.save(enabled=True, publicRelays=False)

    def test_failed_start_restores_the_file_and_the_server(self):
        self.server.broken = True
        with patch.object(derp_settings, "RESTART_TIMEOUT", 1), self.assertRaises(SettingsError) as caught:
            self.save(enabled=True)
        self.assertIn("previous configuration is back and Headscale is running", str(caught.exception))
        self.assertEqual(self.path.read_text(), CONFIG)
        self.assertFalse(self.server.running)

    def test_refused_input(self):
        for changes in ({"ipv4": "2620:fe::fe"}, {"ipv4": "127.0.0.1"}, {"ipv4": "x"}, {"ipv6": "9.9.9.9"},
                        {"ipv6": "fe80::1%eth0"}, {"ipv6": "::ffff:9.9.9.9"}, {"ipv4": 1}):
            self.refused(400, "address", enabled=True, **changes)
        self.refused(400, "on or off", enabled="yes")
        self.refused(400, "Invalid relay settings", extra=1)
        self.refused(409, "reload", revision="stale")

    def test_interrupted_policy_change_blocks_the_restart(self):
        self.path.with_name("acl.hujson.pending").write_text("pending\n")
        self.refused(503, "policy change was interrupted", enabled=True)

    def test_unsafe_configurations_are_read_only(self):
        custom = yaml.safe_load(CONFIG)
        custom["derp"]["server"]["automatically_add_embedded_derp_region"] = False
        custom["derp"]["paths"] = ["/app/data/mine.yaml"]
        for text, reason in ((yaml.safe_dump(custom), "own DERP map"), ("derp: [", "valid YAML"), ("a: 1\n", "derp.server"),
                             (CONFIG.replace("paths: []", "paths: 3"), "unexpected format")):
            self.path.write_text(text)
            state = self.manager.public()
            self.assertFalse(state["editable"])
            self.assertIn(reason, state["reason"])
            with self.assertRaises(SettingsError):
                self.manager.save({"revision": "", "enabled": True, "ipv4": "", "ipv6": "", "publicRelays": True})
            self.assertEqual(self.path.read_text(), text)


if __name__ == "__main__":
    unittest.main()
