import configparser
import copy
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest.mock import Mock, patch

from ip_versions import CHANGE_TIMEOUT
from policy_settings import PolicyManager, RouteManager, SettingsError, _checked_pidfd, safe_json_loads

ROOT = Path(__file__).resolve().parents[1]
INITIAL = b'''{
  // Retain comments and trailing commas in the exact backup.
  "groups": {"group:family": ["alice@"]},
  "autoApprovers": {"routes": {"192.0.2.0/24": ["tag:router"]}},
  "tests": [{"src": "alice@", "accept": ["192.0.2.3:443"]}],
}
'''
INITIAL_OBJECT = {
    "groups": {"group:family": ["alice@"]},
    "autoApprovers": {"routes": {"192.0.2.0/24": ["tag:router"]}},
    "tests": [{"src": "alice@", "accept": ["192.0.2.3:443"]}],
}


class FakeHeadscale:
    def __init__(self, path):
        self.path = path
        self.checked = []
        self.reject = None
        self.nodes = [{"id": "1", "name": "router", "availableRoutes": ["192.0.2.0/24", "0.0.0.0/0", "::/0"],
                       "approvedRoutes": ["198.51.100.0/24"], "subnetRoutes": []},
                      {"id": "2", "name": "other", "approvedRoutes": ["203.0.113.0/24"]}]
        self.posts = []
        self.calls = []

    def __call__(self, method, path, payload=None, timeout=30):
        self.calls.append((method, path))
        if (method, path) == ("GET", "/health"):
            return {"status": "pass"}
        if (method, path) == ("GET", "/api/v1/policy"):
            return {"policy": self.path.read_text()}
        if (method, path) == ("POST", "/api/v1/policy/check"):
            self.checked.append(payload["policy"])
            if self.reject and self.reject in payload["policy"]:
                raise urllib.error.HTTPError(path, 400, "invalid", {}, None)
            return {}
        if (method, path) == ("GET", "/api/v1/node"):
            return {"nodes": copy.deepcopy(self.nodes)}
        if method == "POST" and path.startswith("/api/v1/node/"):
            self.posts.append((path, copy.deepcopy(payload)))
            node_id = path.split("/")[4]
            routes = set(payload["routes"])
            if routes & {"0.0.0.0/0", "::/0"}:
                routes.update(("0.0.0.0/0", "::/0"))
            next(node for node in self.nodes if node["id"] == node_id)["approvedRoutes"] = sorted(routes)
            return {}
        raise AssertionError((method, path))


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.path = self.directory / "acl.hujson"
        self.config = self.directory / "config.yaml"
        self.path.write_bytes(INITIAL)
        self.config.write_text('policy:\n  mode: file\n  path: acl.hujson\n')
        self.api = FakeHeadscale(self.path)
        self.manager = PolicyManager(self.api, str(self.config), str(self.path),
                                     pidfd_factory=lambda: os.open(os.devnull, os.O_RDONLY))
        # The real Go HuJSON binary is compiled in the container; this test
        # fixture models its standardized output for the commented input.
        self.parse = patch.object(self.manager, "_parse", side_effect=self.parse_fixture)
        self.parse.start()
        self.addCleanup(self.parse.stop)
        self.wait_exit = patch.object(self.manager, "_wait_exit", side_effect=lambda fd, timeout: timeout > 0)
        self.wait_exit.start()
        self.addCleanup(self.wait_exit.stop)
        self.signal = patch.object(signal, "pidfd_send_signal", create=True)
        self.send_signal = self.signal.start()
        self.addCleanup(self.signal.stop)

    @staticmethod
    def parse_fixture(raw):
        if raw == INITIAL:
            return copy.deepcopy(INITIAL_OBJECT)
        return json.loads(raw)

    def changed(self):
        result = copy.deepcopy(INITIAL_OBJECT)
        result["grants"] = [{"src": ["group:family"], "dst": ["192.0.2.3"], "ip": ["tcp:443"]}]
        return result

    def test_preview_validates_without_mutation_and_exposes_open_transition(self):
        snapshot = self.manager.public()
        preview = self.manager.preview({"revision": snapshot["revision"], "document": self.changed()})
        self.assertTrue(snapshot["implicitAllowAll"])
        self.assertTrue(preview["implicitAllowAllBefore"])
        self.assertFalse(preview["implicitAllowAllAfter"])
        self.assertIn('+  "grants":', preview["diff"])
        self.assertIn("-  // Retain comments", preview["diff"])
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertEqual(len(self.api.checked), 1)
        self.assertFalse(self.manager.backup_path.exists())
        self.send_signal.assert_not_called()

    def test_apply_and_restore_keep_exact_original_and_swap_backup(self):
        revision = self.manager.public()["revision"]
        saved = self.manager.save({"revision": revision, "document": self.changed()})
        self.assertEqual(self.manager.backup_path.read_bytes(), INITIAL)
        self.assertTrue(saved["rollbackAvailable"])
        self.assertTrue(self.manager.marker_path.exists())
        self.assertFalse(self.manager.pending_path.exists())
        self.assertEqual(saved["document"]["autoApprovers"], INITIAL_OBJECT["autoApprovers"])
        self.assertEqual(len(self.api.checked), 3)
        self.assertIn(("GET", "/health"), self.api.calls)
        new_bytes = self.path.read_bytes()
        restored = self.manager.restore({"revision": saved["revision"]})
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertEqual(self.manager.backup_path.read_bytes(), new_bytes)
        self.assertEqual(restored["document"], INITIAL_OBJECT)
        self.assertEqual(self.send_signal.call_count, 2)
        self.assertEqual(len(self.api.checked), 6)

    def test_validation_failure_never_changes_policy_or_backup(self):
        revision = self.manager.public()["revision"]
        self.api.reject = 'tcp:443'
        with self.assertRaises(SettingsError) as error:
            self.manager.save({"revision": revision, "document": self.changed()})
        self.assertEqual(error.exception.status, 400)
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertFalse(self.manager.backup_path.exists())
        self.assertFalse(self.manager.marker_path.exists())
        self.send_signal.assert_not_called()

    def test_uneditable_sections_cannot_be_removed_or_modified(self):
        revision = self.manager.public()["revision"]
        for change in (lambda d: d.pop("autoApprovers"),
                       lambda d: d["tests"].clear(),
                       lambda d: d.update({"hosts": {"nas": "192.0.2.2"}})):
            candidate = self.changed()
            change(candidate)
            with self.assertRaises(SettingsError) as error:
                self.manager.preview({"revision": revision, "document": candidate})
            self.assertEqual(error.exception.status, 400)
        self.assertEqual(self.api.checked, [])

    def test_case_variants_are_visible_and_do_not_create_implicit_allow_all(self):
        raw = {"A_C-LS": [{"Action": "accept", "SRC": ["*"], "d_s-t": ["*:*"]}],
               "GrAnTs": [{"Src": ["*"], "DST": ["*"], "IP": ["tcp:443"], "Via": ["tag:router"],
                           "App": {"example/capability": [{"value": 1}]}}],
               "SSH": [{"ACTION": "accept", "SRC": ["alice@"], "DST": ["tag:server"],
                        "USERS": ["alice"], "check-period": "12h", "accept_env": ["LANG"]}],
               "GRoups": {"group:Family": ["alice@"]}, "hosts": {"nas": "192.0.2.3"}}
        self.path.write_text(json.dumps(raw))
        state = self.manager.public()
        self.assertFalse(state["implicitAllowAll"])
        self.assertEqual(state["document"]["acls"][0], {"action": "accept", "src": ["*"], "dst": ["*:*"]})
        self.assertEqual(state["document"]["grants"][0]["app"], raw["GrAnTs"][0]["App"])
        self.assertEqual(state["document"]["ssh"][0]["checkPeriod"], "12h")
        self.assertEqual(state["document"]["ssh"][0]["acceptEnv"], ["LANG"])
        self.assertIn("group:Family", state["document"]["groups"])
        self.assertEqual(state["document"]["hosts"], raw["hosts"])
        candidate = copy.deepcopy(state["document"])
        candidate["groups"]["group:Family"].append("bob@")
        preview = self.manager.preview({"revision": state["revision"], "document": candidate})
        self.assertFalse(preview["implicitAllowAllBefore"])
        self.assertIn('"A_C-LS"', preview["diff"])

    def test_node_attributes_are_editable_and_unrelated_entries_are_kept(self):
        kept = [{"target": ["tag:router"], "attr": ["randomize-client-port"]},
                {"#note": "keep", "target": ["*"], "attr": ["nextdns:abc123", "disable-ipv4"]}]
        self.path.write_text(json.dumps({"NodeAttrs": [{"TARGET": kept[0]["target"], "Attr": kept[0]["attr"]}, kept[1]],
                                         "hosts": {"nas": "192.0.2.3"}}))
        state = self.manager.public()
        self.assertEqual(state["document"]["nodeAttrs"], kept)
        candidate = copy.deepcopy(state["document"])
        candidate["nodeAttrs"].append({"target": ["100.64.0.1"], "attr": ["disable-ipv4"]})
        saved = self.manager.save({"revision": state["revision"], "document": candidate})
        self.assertEqual(json.loads(self.path.read_text())["nodeAttrs"], candidate["nodeAttrs"])
        self.assertEqual(saved["document"]["hosts"], {"nas": "192.0.2.3"})
        self.assertTrue(saved["implicitAllowAll"], "Node attributes do not create access rules")

    def test_case_and_delimiter_collisions_are_rejected(self):
        for document in ({"ACLs": [], "a_c-l_s": []},
                         {"nodeAttrs": [], "node-attrs": []},
                         {"nodeAttrs": [{"attr": ["a"], "Attr": ["b"]}]},
                         {"SSH": [{"src": ["a"], "S-R-C": ["b"]}]}):
            with self.subTest(document=document):
                self.path.write_text(json.dumps(document))
                with self.assertRaises(SettingsError) as error:
                    self.manager.public()
                self.assertEqual(error.exception.status, 400)
                self.assertIn("ambiguous", str(error.exception))

    def test_case_variant_app_with_metadata_is_not_normalized_silently(self):
        self.path.write_text(json.dumps({"grants": [{"App": {"cap": [{"#meta": "x"}]}}]}))
        with self.assertRaises(SettingsError) as error:
            self.manager.public()
        self.assertIn("manual review", str(error.exception))
        self.path.write_text(json.dumps({"grants": [{"app": {"cap": [{"#meta": "x"}]}}]}))
        self.assertEqual(self.manager.public()["document"]["grants"][0]["app"]["cap"][0]["#meta"], "x")

    def test_unsafe_json_numbers_are_rejected_without_rounding(self):
        self.assertEqual(safe_json_loads('{"n":9007199254740991,"f":0.125}')['n'], 9007199254740991)
        for value in ("9007199254740992", "-9007199254740992", "0.1234567890123456789", "1e400", "1e-400", "-0", "-0.0", "-0e10"):
            with self.subTest(value=value):
                with self.assertRaises(SettingsError) as error:
                    safe_json_loads('{"grants":[{"app":{"data":[' + value + ']}}]}')
                self.assertIn("precision loss", str(error.exception))

    def test_restart_timeout_restores_old_files_and_reports_health(self):
        old_backup = b'{"grants": []}\n'
        self.manager.backup_path.write_bytes(old_backup)
        self.manager.marker_path.write_bytes(b'old marker\n')
        with patch.object(self.manager, "_wait_exit", return_value=False), \
             patch.object(self.manager, "_recover", return_value=False):
            with self.assertRaises(SettingsError) as error:
                self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
        self.assertIn("health could not be confirmed", str(error.exception))
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertEqual(self.manager.backup_path.read_bytes(), old_backup)
        self.assertEqual(self.manager.marker_path.read_bytes(), b'old marker\n')
        self.send_signal.assert_called_once()
        self.assertEqual(self.send_signal.call_args.args[1], signal.SIGTERM)
        self.assertNotIn(("GET", "/health"), self.api.calls)
        self.assertTrue(self.manager.pending_path.exists())

    def test_failed_post_restart_validation_recovers_previous_policy(self):
        validate = self.manager._validate
        def fail_candidate_after_restart(raw, timeout=30):
            if timeout < 30 and b'tcp:443' in raw:
                raise SettingsError(400, "candidate failed revalidation")
            return validate(raw, timeout=timeout)
        with patch.object(self.manager, "_validate", side_effect=fail_candidate_after_restart):
            with self.assertRaises(SettingsError) as error:
                self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
        self.assertIn("previous policy restored and Headscale is healthy", str(error.exception))
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertFalse(self.manager.backup_path.exists())
        self.assertFalse(self.manager.marker_path.exists())
        self.assertFalse(self.manager.pending_path.exists())
        self.assertEqual(self.send_signal.call_count, 2)

    def test_dead_process_when_signal_fails_keeps_pending_if_recovery_fails(self):
        self.send_signal.side_effect = OSError("process exited")
        with patch.object(self.manager, "_wait_exit", return_value=True), \
             patch.object(self.manager, "_recover", return_value=False) as recover:
            with self.assertRaises(SettingsError) as error:
                self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
        self.assertIn("health could not be confirmed", str(error.exception))
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertTrue(self.manager.pending_path.exists())
        recover.assert_called_once()

    def test_interrupted_operation_blocks_the_editor_until_app_restart(self):
        self.manager.pending_path.write_bytes(b"pending\n")
        with self.assertRaises(SettingsError) as error:
            self.manager.public()
        self.assertEqual(error.exception.status, 503)
        self.assertIn("restart the app in Cloudron", str(error.exception))
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.send_signal.assert_not_called()

    def test_pending_marker_exists_until_restart_is_confirmed(self):
        ready = self.manager._wait_ready
        def assert_pending(raw, deadline):
            self.assertTrue(self.manager.pending_path.exists())
            return ready(raw, deadline)
        with patch.object(self.manager, "_wait_ready", side_effect=assert_pending):
            self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
        self.assertFalse(self.manager.pending_path.exists())

    def test_malformed_upstream_responses_are_service_errors(self):
        self.manager.api = lambda *args, **kwargs: (_ for _ in ()).throw(ValueError("invalid json"))
        with self.assertRaises(SettingsError) as current:
            self.manager.public()
        self.assertEqual(current.exception.status, 503)
        with self.assertRaises(SettingsError) as validation:
            self.manager._validate(b"{}")
        self.assertEqual(validation.exception.status, 503)
        with self.assertRaises(SettingsError) as health:
            self.manager._wait_ready(INITIAL, time.monotonic() + 0.01)
        self.assertEqual(health.exception.status, 503)

    def test_unsafe_numbers_in_an_existing_file_are_refused(self):
        raw = b'{"grants":[{"app":{"example":[9007199254740992]}}]}'
        self.path.write_bytes(raw)
        self.parse.stop()
        with patch("policy_settings.subprocess.run", return_value=Mock(stdout=raw)):
            with self.assertRaises(SettingsError) as error:
                self.manager.public()
        self.assertEqual(error.exception.status, 400)
        self.assertIn("precision loss", str(error.exception))
        self.assertEqual(self.path.read_bytes(), raw)

    def test_conflict_after_external_edit(self):
        revision = self.manager.public()["revision"]
        self.path.write_text('{"acls": []}\n')
        with self.assertRaises(SettingsError) as error:
            self.manager.save({"revision": revision, "document": self.changed()})
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(self.path.read_text(), '{"acls": []}\n')
        self.send_signal.assert_not_called()

    def test_signal_failure_restores_old_backup_and_marker_state(self):
        for existing in (False, True):
            with self.subTest(existing=existing):
                if existing:
                    self.manager.backup_path.write_bytes(b'{"grants": []}\n')
                    self.manager.marker_path.write_bytes(b'old marker\n')
                else:
                    self.manager.backup_path.unlink(missing_ok=True)
                    self.manager.marker_path.unlink(missing_ok=True)
                self.send_signal.side_effect = OSError("signal failed")
                with self.assertRaises(SettingsError) as error:
                    self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
                self.assertEqual(error.exception.status, 503)
                self.assertEqual(self.path.read_bytes(), INITIAL)
                self.assertEqual(self.manager.backup_path.exists(), existing)
                self.assertEqual(self.manager.marker_path.exists(), existing)
                if existing:
                    self.assertEqual(self.manager.backup_path.read_bytes(), b'{"grants": []}\n')
                    self.assertEqual(self.manager.marker_path.read_bytes(), b'old marker\n')

    def test_database_mode_and_mismatched_runtime_policy_are_refused(self):
        self.config.write_text('policy:\n  mode: database\n  path: acl.hujson\n')
        with self.assertRaises(SettingsError) as error:
            self.manager.public()
        self.assertEqual(error.exception.status, 503)
        self.config.write_text('policy:\n  mode: file\n  path: acl.hujson\n')
        self.manager.api = lambda *args, **kwargs: {"policy": "{}"}
        with self.assertRaises(SettingsError) as error:
            self.manager.public()
        self.assertEqual(error.exception.status, 503)

    def test_concurrent_same_revision_only_one_save_wins(self):
        revision = self.manager.public()["revision"]
        outcomes = []
        start = threading.Barrier(2)
        def save(value):
            candidate = self.changed()
            candidate["groups"]["group:family"].append(value)
            start.wait()
            try:
                self.manager.save({"revision": revision, "document": candidate})
                outcomes.append(200)
            except SettingsError as error:
                outcomes.append(error.status)
        threads = [threading.Thread(target=save, args=(value,)) for value in ("bob@", "carol@")]
        for thread in threads: thread.start()
        for thread in threads: thread.join()
        self.assertCountEqual(outcomes, [200, 409])

    def test_restore_can_recover_when_current_policy_is_no_longer_valid(self):
        saved = self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
        self.api.reject = 'tcp:443'
        self.manager.restore({"revision": saved["revision"]})
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertEqual(self.manager.backup_path.read_bytes(), INITIAL)

    def test_revalidation_of_restore_can_refuse_a_now_invalid_backup(self):
        saved = self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
        self.api.reject = 'Retain comments'
        with self.assertRaises(SettingsError) as error:
            self.manager.restore({"revision": saved["revision"]})
        self.assertEqual(error.exception.status, 400)
        self.assertEqual(self.path.read_bytes().decode(), self.api.checked[0])
        self.assertEqual(self.manager.backup_path.read_bytes(), INITIAL)


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.api = FakeHeadscale(Path(self.temp.name) / "acl.hujson")
        self.manager = RouteManager(self.api, str(Path(self.temp.name) / "lock"))

    def test_routes_update_only_selected_node_and_reports_observed_result(self):
        nodes = self.manager.public()["nodes"]
        changed = self.manager.save({"nodeId": "1", "revision": nodes[0]["revision"],
                                     "approvedRoutes": ["198.51.100.0/24", "192.0.2.0/24"]})["nodes"]
        self.assertEqual(self.api.posts, [("/api/v1/node/1/approve_routes", {"routes": ["198.51.100.0/24", "192.0.2.0/24"]})])
        self.assertEqual(set(changed[0]["approvedRoutes"]), {"198.51.100.0/24", "192.0.2.0/24"})
        self.assertEqual(changed[1]["approvedRoutes"], ["203.0.113.0/24"])
        with self.assertRaises(SettingsError) as error:
            self.manager.save({"nodeId": "1", "revision": nodes[0]["revision"], "approvedRoutes": []})
        self.assertEqual(error.exception.status, 409)

    def test_cannot_approve_unannounced_route_or_implicit_exit_pair(self):
        self.api.nodes[0]["availableRoutes"].remove("::/0")
        revision = self.manager.public()["nodes"][0]["revision"]
        for routes in (["10.0.0.0/8"], ["0.0.0.0/0"]):
            with self.assertRaises(SettingsError) as error:
                self.manager.save({"nodeId": "1", "revision": revision, "approvedRoutes": routes})
            self.assertEqual(error.exception.status, 400)
        self.assertEqual(self.api.posts, [])

    def test_exit_pair_and_unannounced_previously_approved_routes(self):
        revision = self.manager.public()["nodes"][0]["revision"]
        nodes = self.manager.save({"nodeId": "1", "revision": revision,
                                   "approvedRoutes": ["0.0.0.0/0", "198.51.100.0/24"]})["nodes"]
        self.assertEqual(set(nodes[0]["approvedRoutes"]), {"0.0.0.0/0", "::/0", "198.51.100.0/24"})

    def test_refuses_to_claim_success_if_headscale_reports_different_routes(self):
        original = self.api.__call__
        def api(method, path, payload=None, timeout=30):
            result = original(method, path, payload, timeout)
            if method == "POST":
                self.api.nodes[0]["approvedRoutes"] = ["203.0.113.0/24"]
            return result
        self.manager.api = api
        revision = self.manager.public()["nodes"][0]["revision"]
        with self.assertRaises(SettingsError) as error:
            self.manager.save({"nodeId": "1", "revision": revision, "approvedRoutes": []})
        self.assertEqual(error.exception.status, 409)


class PidSelectionTests(unittest.TestCase):
    def test_only_exact_server_is_signalled_and_ambiguity_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Path(directory)
            for pid, command in (("100", b"/usr/local/bin/headscale\0serve\0--config\0/app/data/config.yaml\0"),
                                 ("200", b"/usr/local/bin/headscale\0version\0")):
                path = proc / pid
                path.mkdir()
                (path / "exe").symlink_to("/usr/local/bin/headscale")
                (path / "cmdline").write_bytes(command)
            with patch.object(os, "pidfd_open", create=True,
                              side_effect=lambda *args: os.open(os.devnull, os.O_RDONLY)), \
                    patch.object(signal, "pidfd_send_signal", create=True):
                fd = _checked_pidfd("/app/data/config.yaml", proc=proc)
                os.close(fd)
                (proc / "200" / "cmdline").write_bytes((proc / "100" / "cmdline").read_bytes())
                with self.assertRaises(SettingsError) as error:
                    _checked_pidfd("/app/data/config.yaml", proc=proc)
                self.assertEqual(error.exception.status, 503)


    def test_rosetta_requires_trusted_supervisor_and_exact_server_arguments(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Path(directory)
            pidfile = proc / "supervisord.pid"
            pidfile.write_text("99\n")
            pidfile.chmod(0o644)
            supervisor = proc / "99"
            supervisor.mkdir()
            (supervisor / "cmdline").write_bytes(b"/run/rosetta/rosetta\0/usr/bin/python3\0/usr/bin/python3\0/usr/bin/supervisord\0-c\0/app/code/supervisord.conf\0")
            server = proc / "100"
            server.mkdir()
            (server / "exe").symlink_to("/run/rosetta/rosetta")
            (server / "status").write_text("Name: headscale\nPPid: 99\n")
            command = b"/usr/local/bin/headscale\0serve\0--config\0/app/data/config.yaml\0"
            (server / "cmdline").write_bytes(command)
            with patch.object(os, "pidfd_open", create=True,
                              side_effect=lambda *args: os.open(os.devnull, os.O_RDONLY)), \
                    patch.object(signal, "pidfd_send_signal", create=True):
                def find():
                    return _checked_pidfd("/app/data/config.yaml", proc=proc, supervisor_pidfile=pidfile,
                                          supervisor_uid=os.geteuid())
                os.close(find())
                pidfile.chmod(0o666)
                with self.assertRaises(SettingsError): find()
                pidfile.chmod(0o644)
                (server / "status").write_text("PPid: 42\n")
                with self.assertRaises(SettingsError): find()
                (server / "status").write_text("PPid: 99\n")
                (server / "cmdline").write_bytes(command.replace(b"/usr/local/bin/headscale", b"/tmp/fake"))
                with self.assertRaises(SettingsError): find()
                (server / "cmdline").write_bytes(command)
                (supervisor / "cmdline").write_bytes(b"/tmp/fake-supervisor\0")
                with self.assertRaises(SettingsError): find()


class SupervisorTests(unittest.TestCase):
    def test_headscale_retry_backoff_exceeds_both_recovery_windows(self):
        config = configparser.ConfigParser(interpolation=None)
        config.read(ROOT / "supervisord.conf")
        retries = config.getint("program:headscale", "startretries")
        self.assertEqual(config.get("program:headscale", "autorestart"), "true")
        self.assertGreater(sum(range(1, retries + 1)), 2 * CHANGE_TIMEOUT)


class LegacyMigrationTests(unittest.TestCase):
    def test_both_legacy_defaults_are_migrated_only_without_managed_marker(self):
        script = (ROOT / "start.sh").read_text()
        functions = script[script.index('write_default_acl()'):script.index('migrate_trusted_proxies()')]
        branch = script[script.index('if [ ! -f "${ACL_PATH}" ]; then'):script.index('if [ ! -f "${DB_PATH}" ]; then')]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'acl.hujson'
            marker = Path(str(path) + '.managed')
            for acl in ('{"acls": []}', '{"acls":[{"action":"accept","src":["*"],"dst":["*:*"]}]}'):
                for managed in (True, False):
                    with self.subTest(acl=acl, managed=managed):
                        path.write_text(acl)
                        marker.unlink(missing_ok=True)
                        if managed: marker.write_text('managed\n')
                        subprocess.run(['/bin/sh', '-c', functions + '\n' + branch],
                                       env={**os.environ, 'ACL_PATH': str(path)}, check=True)
                        self.assertEqual(path.read_text().strip(), acl if managed else '{}')

    def test_full_start_clears_interrupted_marker_before_headscale_launch(self):
        script = (ROOT / "start.sh").read_text()
        functions = script[script.index('write_default_acl()'):script.index('migrate_trusted_proxies()')]
        branch = script[script.index('if [ ! -f "${ACL_PATH}" ]; then'):script.index('if [ ! -f "${DB_PATH}" ]; then')]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'acl.hujson'
            path.write_text('{}\n')
            pending = Path(str(path) + '.pending')
            pending.write_text('pending\n')
            subprocess.run(['/bin/sh', '-c', functions + '\n' + branch],
                           env={**os.environ, 'ACL_PATH': str(path)}, check=True)
            self.assertFalse(pending.exists())
            self.assertEqual(path.read_text(), '{}\n')


if __name__ == '__main__':
    unittest.main()
