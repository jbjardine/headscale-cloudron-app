import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

import yaml

import derp_config
import derp_settings
from derp_settings import PUBLIC_RELAYS, RelayManager
from policy_settings import SettingsError

CONFIG = """# Operator notes stay here.
server_url: https://headscale.example.org
listen_addr: 127.0.0.1:1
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
        self.accepts = Mock(return_value=True)
        self.manager = self.make({"CLOUDRON": "1", "DERP_PORT": "3479"})

    def make(self, environment):
        manager = RelayManager(self.server.api, "http://127.0.0.1:1", environment, str(self.map), self.fetch,
                               accepts=self.accepts, config_path=str(self.path), policy_path=str(self.path.with_name("acl.hujson")),
                               pidfd_factory=self.server.pidfd)
        manager._running = lambda timeout=2: self.server.running
        return manager

    def save(self, manager=None, **changes):
        manager = manager or self.manager
        state = manager.public()
        payload = {key: state[key] for key in ("revision", "enabled", "ipv4", "ipv6", "publicRelays", "verifyClients")}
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

    def test_unusable_listener_is_refused_before_the_restart(self):
        for name, line in (("listen_addr", "listen_addr: 127.0.0.1:8080"), ("listen_addr", "listen_addr: nonsense"),
                           ("metrics_listen_addr", "metrics_listen_addr: 127.0.0.1:8080"),
                           ("grpc_listen_addr", "metrics_listen_addr: :9090\ngrpc_listen_addr: :9090")):
            text = CONFIG if name == "listen_addr" else CONFIG + line + "\n"
            if name == "listen_addr":
                text = CONFIG.replace("listen_addr: 127.0.0.1:1", line, 1)
            self.path.write_text(text)
            with self.subTest(line=line):
                self.refused(503, "Nothing was changed: " + name, enabled=True)
        self.path.write_text(CONFIG.replace("0.0.0.0:3478", "0.0.0.0:99999"))
        self.refused(503, "Nothing was changed: stun_listen_addr", enabled=True)

    def test_usual_listeners_are_accepted(self):
        self.path.write_text(CONFIG + 'metrics_listen_addr: ""\ngrpc_listen_addr: "[::1]:50443"\n')
        self.assertTrue(self.save(enabled=True)["running"])

    def test_leftover_check_file_is_removed_at_start(self):
        leftover = self.path.with_name(".config-check-abc.yaml")
        leftover.write_text("oidc: {client_secret: example}")
        self.make({"CLOUDRON": "1"})
        self.assertFalse(leftover.exists())
        self.assertTrue(self.path.exists())

    def test_port_switched_off_in_cloudron(self):
        manager = self.make({"CLOUDRON": "1"})
        self.assertIsNone(self.save(manager, enabled=True)["stunPort"])
        self.assertEqual(yaml.safe_load(self.map.read_text())["regions"][999]["nodes"][0]["stunport"], -1)

    def test_state_names_the_port_the_region_and_a_listener_cloudron_misses(self):
        state = self.manager.public()
        self.assertEqual((state["stunPort"], state["regionId"], state["stunUnreached"]), (3479, 999, None))
        self.path.write_text(CONFIG.replace("0.0.0.0:3478", "0.0.0.0:3479"))
        self.assertEqual(self.manager.public()["stunUnreached"], "0.0.0.0:3479")
        self.assertEqual(self.make({"CLOUDRON": "1", "DERP_PORT": "4500"}).public()["stunPort"], 4500)

    def test_only_relay_and_back(self):
        self.save(enabled=True, publicRelays=False)
        self.assertEqual(self.config()["derp"]["urls"], [])
        self.refused(400, "at least one relay", enabled=False)
        self.save(enabled=False, publicRelays=True)
        self.assertEqual(self.config()["derp"]["urls"], [PUBLIC_RELAYS])

    def test_other_maps_are_kept_and_counted(self):
        config = self.config()
        config["derp"]["urls"].insert(0, "https://relays.example.org/map")
        config["derp"]["paths"] = ["mine.yaml"]
        self.path.write_text(yaml.safe_dump(config))
        self.refused(503, "mine.yaml cannot be read", enabled=True)
        self.path.with_name("mine.yaml").write_text("regions: {}\n")
        state = self.save(enabled=True, publicRelays=False)
        self.assertEqual(state["otherMaps"], 2)
        self.assertEqual(self.config()["derp"]["urls"], ["https://relays.example.org/map"])
        self.assertEqual(self.config()["derp"]["paths"], ["mine.yaml", str(self.map)])

    def test_enabling_adds_required_values(self):
        config = self.config()
        config["derp"]["server"] = {"enabled": False}
        self.path.write_text(yaml.safe_dump(config))
        self.save(enabled=True)
        server = self.config()["derp"]["server"]
        self.assertEqual((server["stun_listen_addr"], server["region_id"]), ("0.0.0.0:3478", 999))
        self.assertNotIn("verify_clients", server)  # Headscale verifies by default.

    def test_an_open_relay_is_only_closed_on_request(self):
        config = self.config()
        config["derp"]["server"].update(enabled=True, verify_clients=False)
        self.path.write_text(yaml.safe_dump(config))
        self.assertFalse(self.manager.public()["verifyClients"])
        self.assertFalse(self.save(ipv4="9.9.9.9")["verifyClients"])
        self.assertIs(self.config()["derp"]["server"]["verify_clients"], False)
        self.assertTrue(self.save(verifyClients=True)["verifyClients"])
        self.assertIs(self.config()["derp"]["server"]["verify_clients"], True)
        self.refused(400, "cannot be opened", verifyClients=False)

    def test_headscale_must_accept_both_files_before_it_stops(self):
        self.path.chmod(0o640)
        seen = []

        def accepts(path):
            seen.append((Path(path).suffix, Path(path).parent, Path(path).stat().st_mode & 0o777,
                         yaml.safe_load(Path(path).read_text())["derp"]["server"]["enabled"]))
            return len(seen) not in refusing
        self.accepts.side_effect = accepts
        for refusing, text in (({1}, "would not start again with the current config.yaml"), ({2}, "does not accept this change")):
            seen.clear()
            self.refused(503, "Nothing was changed: Headscale " + text, enabled=True)
        self.assertEqual(seen, [(".yaml", self.path.parent, 0o640, False), (".yaml", self.path.parent, 0o600, True)])
        self.assertEqual([path.name for path in self.path.parent.glob(".config-check-*")], [])

    def test_slow_checks_leave_the_other_pages_free_and_notice_a_change(self):
        def fetch(url, deadline):
            self.assertFalse(self.manager.public()["enabled"])  # Would wait forever for a held lock.
            self.path.write_text(CONFIG + "# changed meanwhile\n")
        self.fetch.side_effect = fetch
        starts = self.server.starts
        with self.assertRaises(SettingsError) as caught:
            self.save(enabled=True)
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(self.server.starts, starts)
        self.assertEqual(self.path.read_text(), CONFIG + "# changed meanwhile\n")

    def test_credentials_in_a_map_address_are_not_shown(self):
        config = self.config()
        config["derp"]["urls"] = ["https://operator:s3cret@relays.example.org:8443/map?key=t0ken"]
        self.path.write_text(yaml.safe_dump(config))
        self.fetch.side_effect = ValueError("https://operator:s3cret@")
        with self.assertRaises(SettingsError) as caught:
            self.save(enabled=True)
        self.assertIn("relay map at relays.example.org cannot", str(caught.exception))
        self.assertNotRegex(str(caught.exception), "s3cret|operator|t0ken")

    def test_addresses_are_checked_without_a_restart(self):
        starts = self.server.starts
        errors = self.manager.check({"ipv4": "192.168.1.10", "ipv6": ""})["errors"]
        self.assertEqual(list(errors), ["ipv4"])
        self.assertIn("192.168.1.10 is not a public address", errors["ipv4"])
        self.assertEqual(self.manager.check({"ipv4": "9.9.9.9", "ipv6": "2620:fe::fe"}), {"errors": {}})
        with self.assertRaises(SettingsError):
            self.manager.check({"ipv4": ""})
        self.assertEqual(self.server.starts, starts)

    def test_an_address_set_by_hand_does_not_block_other_changes(self):
        self.path.write_text(CONFIG.replace("enabled: false", "enabled: false\n    ipv4: 10.0.0.5"))
        self.assertEqual(self.save(enabled=True)["ipv4"], "10.0.0.5")
        self.refused(400, "not a public address", ipv4="10.0.0.6")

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
        self.fetch.side_effect = ValueError("unreachable")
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
                        {"ipv6": "fe80::1%eth0"}, {"ipv6": "::ffff:9.9.9.9"}, {"ipv4": 1}, {"ipv4": "100.64.0.1"}, {"ipv6": "fd00::1"},
                        {"ipv4": "224.0.1.1"}):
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
                             (CONFIG.replace("paths: []", "paths: 3"), "unexpected format"),
                             (CONFIG.replace("  server:", "  server:\n    Verify_Clients: false"), "capitals"),
                             (CONFIG + "derp.server.verify_clients: false\n", "capitals")):
            self.path.write_text(text)
            state = self.manager.public()
            self.assertFalse(state["editable"])
            self.assertIn(reason, state["reason"])
            with self.assertRaises(SettingsError):
                self.manager.save({"revision": "", "enabled": True, "ipv4": "", "ipv6": "", "publicRelays": True,
                                   "verifyClients": True})
            self.assertEqual(self.path.read_text(), text)


class DownloadTests(unittest.TestCase):
    MAP = b'{"regions": {"1": {}}}'

    def setUp(self):
        test = self
        self.seen = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                test.seen.append((self.path, self.headers.get("Authorization")))
                if self.path == "/garbage":
                    self.wfile.write(b"not http at all\r\n\r\n")
                    return
                if self.path == "/headers":
                    try:
                        self.wfile.write(b"HTTP/1.1 200 OK\r\n")
                        for _ in range(60):
                            self.wfile.write(b"X-Slow: 1\r\n")
                            time.sleep(.05)
                    except OSError:
                        pass
                    return
                self.send_response(200)
                self.end_headers()
                try:
                    if self.path == "/slow":
                        for byte in test.MAP:
                            self.wfile.write(bytes([byte]))
                            time.sleep(.05)
                    else:
                        self.wfile.write({"/empty": b'{"Regions": {}}', "/deep": b"[" * 100000}.get(self.path, test.MAP))
                except OSError:
                    pass

            def log_message(self, *args):
                pass
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def fetch(self, path, user="", seconds=5):
        derp_settings.fetch_map(f"http://{user}127.0.0.1:{self.server.server_port}{path}", time.monotonic() + seconds)

    def test_region_names_in_any_case_and_credentials(self):
        self.fetch("/map")
        self.fetch("/map", "relay:p%40ss@")
        self.assertEqual(self.seen, [("/map", None), ("/map", "Basic " + base64.b64encode(b"relay:p@ss").decode())])

    def test_unusable_answers(self):
        for path in ("/empty", "/deep", "/garbage"):
            with self.subTest(path), self.assertRaises(ValueError):
                self.fetch(path)
        for url in ("file:///etc/passwd", "http://127.0.0.1:bad/", "http://[::1/", "http://127.0.0.1:1/"):
            with self.subTest(url), self.assertRaises(ValueError):
                derp_settings.fetch_map(url, time.monotonic() + 5)

    def test_one_deadline_covers_slow_headers_and_slow_bodies(self):
        for path in ("/headers", "/slow"):
            start = time.monotonic()
            with self.subTest(path), self.assertRaises(ValueError):
                self.fetch(path, seconds=.3)
            self.assertLess(time.monotonic() - start, .8)


if __name__ == "__main__":
    unittest.main()
