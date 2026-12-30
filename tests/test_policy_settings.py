import copy
import http.client
import io
import ipaddress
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

import policy_settings
from policy_settings import PolicyManager, RouteManager, SettingsError, _checked_pidfd, _without_addresses, safe_json_loads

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
        self.reason = b""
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
                raise urllib.error.HTTPError(path, 400, "invalid", {}, io.BytesIO(self.reason))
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
                                     pidfd_factory=lambda: os.open(os.devnull, os.O_RDONLY),
                                     saved_ipv6_path=str(self.directory / "saved.json"))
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

    def rejection(self, body, code=400, policy=b"{}"):
        """The message shown when Headscale answers a policy check with this body."""
        if isinstance(body, str):
            body = json.dumps({"code": 3, "message": body, "details": []}).encode()
        def refuse(*args, **kwargs):
            raise urllib.error.HTTPError("/api/v1/policy/check", code, "invalid", {}, io.BytesIO(body))
        with patch.object(self.manager, "api", refuse), self.assertRaises(SettingsError) as error:
            self.manager._validate(policy)
        self.assertIsNone(error.exception.__cause__)
        return error.exception.status, str(error.exception)

    def test_headscale_reason_and_hint_are_shown(self):
        # Messages returned by Headscale 0.29.9.
        within = 'parsing policy: parsing policy from bytes: json: cannot unmarshal JSON string into Go v2.'
        for reason, shown, hint in (
                ('parsing policy: group not defined in policy: "group:family"',
                 'group not defined in policy: "group:family". ', "Create this group first"),
                ('parsing policy: tag not found: "tag:nas"', 'tag not found: "tag:nas". ', '"tagOwners"'),
                ('parsing policy: tag "tag:nas" not found', 'tag "tag:nas" not found. ', '"tagOwners"'),
                ('parsing policy: host not defined in policy: "nas"',
                 'host not defined in policy: "nas". ', "user name ending with @"),
                ("test(s) failed:\nalice@ -> nas:443: expected ALLOWED, got DENIED\nbob@ -> nas:80: expected DENIED, got ALLOWED",
                 "test(s) failed: alice@ -> nas:443: expected ALLOWED, got DENIED; bob@ -> nas:80: expected DENIED, got ALLOWED. ",
                 "every test passes"),
                (within + 'ProtocolPort within "/grants/1/ip/0": port range "99999": port number out of range',
                 'Grant 2: port range "99999": port number out of range. ', "1 to 65535"),
                (within + 'AliasWithPorts within "/acls/0/dst/0": dst="*:http": port range "http": invalid first integer',
                 'ACL 1: dst="*:http": port range "http": invalid first integer. ', "1 to 65535")):
            with self.subTest(reason=reason):
                status, message = self.rejection(reason)
                self.assertEqual(status, 400)
                self.assertTrue(message.startswith("Headscale rejected the policy: " + shown), message)
                self.assertIn(hint, message)
        self.assertEqual(self.rejection('parsing policy: unknown field: "foo"')[1],
                         'Headscale rejected the policy: unknown field: "foo".')
        self.assertEqual(self.rejection('parsing policy: multiple errors:\n\tunknown a\n\tunknown b')[1],
                         "Headscale rejected the policy: multiple errors: unknown a; unknown b.")

    def test_named_rule_is_called_by_its_name(self):
        reason = ('parsing policy: parsing policy from bytes: json: cannot unmarshal JSON string into Go v2.'
                  'ProtocolPort within "/grants/1/ip/0": port range "99999": port number out of range')
        for name, shown in (("Accès  Proxmox\n", "Grant “Accès Proxmox”: "), ("x" * 90, "Grant “" + "x" * 80 + "”: "),
                            (" \u202e", "Grant 2: "), ({"name": "web"}, "Grant 2: "), (None, "Grant 2: ")):
            with self.subTest(name=name):
                policy = json.dumps({"grants": [{"#name": "Other"}, {"#name": name}]}).encode()
                message = self.rejection(reason, policy=policy)[1]
                self.assertTrue(message.startswith("Headscale rejected the policy: " + shown + "port range"), message)
        self.assertIn(": Grant 2: ", self.rejection(reason, policy=b'{"grants": {}}')[1])

    def test_names_stay_with_their_rules_through_save_restore_and_device_removal(self):
        document = self.changed()
        document["grants"] = [{"#name": "NAS", "src": ["192.0.2.9", "192.0.2.8"], "dst": ["192.0.2.3"], "ip": ["tcp:443"]},
                              {"#name": "Accès Proxmox", "src": ["192.0.2.8"], "dst": ["192.0.2.4"], "ip": ["tcp:8006"]}]
        saved = self.manager.save({"revision": self.manager.public()["revision"], "document": document})
        self.assertEqual(saved["document"]["grants"], document["grants"])
        document["grants"].reverse()
        moved = self.manager.save({"revision": saved["revision"], "document": document})
        self.assertEqual([rule["#name"] for rule in moved["document"]["grants"]], ["Accès Proxmox", "NAS"])
        restored = self.manager.restore({"revision": moved["revision"]})
        self.assertEqual(restored["document"], saved["document"])
        remaining = _without_addresses(restored["document"], {ipaddress.ip_address("192.0.2.9")})
        self.assertEqual([(rule["#name"], rule["src"]) for rule in remaining["grants"]],
                         [("NAS", ["192.0.2.8"]), ("Accès Proxmox", ["192.0.2.8"])])

    def test_unusable_reason_falls_back_to_the_general_message(self):
        general = (400, "Headscale rejected the policy; check its rules and tests")
        for body in (b"", b"Bad Request", b"<html>no</html>", b"\xff\xfe", b"[]", b"null", b"{}", b'{"message":null}',
                     b'{"message":["x"]}', b'{"message":""}', b'{"message":" \\n\\u0000 "}', b"[" * 200000,
                     json.dumps({"message": "x" * (1024 * 1024)}).encode(),
                     json.dumps({"message": "panic: oops\n\ngoroutine 1 [running]:\nmain.main()"}).encode()):
            with self.subTest(body=body[:40]):
                self.assertEqual(self.rejection(body), general)
        for failure in (OSError("reset"), http.client.IncompleteRead(b"")):
            with self.subTest(failure=failure):
                body = Mock(read=Mock(side_effect=failure))
                error = urllib.error.HTTPError("/", 400, "invalid", {}, body)
                with patch.object(self.manager, "api", side_effect=error), self.assertRaises(SettingsError) as raised:
                    self.manager._validate(b"{}")
                self.assertEqual((raised.exception.status, str(raised.exception)), general)
        for code in (401, 403, 404, 500):
            self.assertEqual(self.rejection("private detail", code),
                             (503, "Headscale policy validation is unavailable"))

    def test_reason_is_short_printable_and_free_of_private_details(self):
        message = self.rejection("bad\x00 \x1b[31mred\u202e\u200b\r\n\n\u2028tail\tend")[1]
        self.assertEqual(message, "Headscale rejected the policy: bad [31mred; tail end.")
        message = self.rejection("cannot use hskey-api-abc_DEF-123 (Bearer secret.token) from /app/data/ui_apikey: "
                                 '"/app/data/acl.hujson" and "192.0.2.0/24"')[1]
        self.assertEqual(message, "Headscale rejected the policy: cannot use [hidden] ([hidden]) from [file]: "
                                  '"[file]" and "192.0.2.0/24".')
        message = self.rejection('parsing policy: group not defined in policy: "group:' + "x" * 5000 + '"')[1]
        self.assertLess(len(message), 520)
        self.assertIn("x… Create this group first", message)

    def test_refused_candidate_reports_its_reason_from_preview_and_save(self):
        candidate = {"revision": self.manager.public()["revision"], "document": self.changed()}
        self.api.reject, self.api.reason = 'tcp:443', b'{"message":"parsing policy: unknown field: \\"foo\\""}'
        for operation in (self.manager.preview, self.manager.save):
            with self.assertRaises(SettingsError) as error:
                operation(candidate)
            self.assertEqual(str(error.exception), 'Headscale rejected the policy: unknown field: "foo".')
        self.assertEqual(self.path.read_bytes(), INITIAL)

    def test_refused_active_policy_is_not_reported_as_a_fault_in_the_draft(self):
        self.api.reject, self.api.reason = 'Retain comments', b'{"message":"test(s) failed:\\nbob@: no IP"}'
        with self.assertRaises(SettingsError) as error:
            self.manager.save({"revision": self.manager.public()["revision"], "document": self.changed()})
        self.assertEqual(error.exception.status, 400)
        self.assertTrue(str(error.exception).startswith("The policy now in use no longer passes this check"))
        self.assertIn("test(s) failed: bob@: no IP.", str(error.exception))
        self.assertEqual(self.path.read_bytes(), INITIAL)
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
        self.assertIn("previous policy restored and Headscale is healthy. candidate failed revalidation", str(error.exception))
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
        self.api.reject, self.api.reason = 'Retain comments', b'{"message":"parsing policy: tag not found: \\"tag:router\\""}'
        with self.assertRaises(SettingsError) as error:
            self.manager.restore({"revision": saved["revision"]})
        self.assertEqual(error.exception.status, 400)
        self.assertIn('rejected the policy: tag not found: "tag:router". Add this tag', str(error.exception))
        self.assertEqual(self.path.read_bytes().decode(), self.api.checked[0])
        self.assertEqual(self.manager.backup_path.read_bytes(), INITIAL)

    def add_devices(self):
        self.api.nodes = [{"id": "2", "machineKey": "mkey:2", "ipAddresses": ["100.64.0.2", "fd7a:115c:a1e0::2"]},
                          {"id": "3", "machineKey": "mkey:3", "ipAddresses": ["100.64.0.3", "fd7a:115c:a1e0::3"]}]

    def remove(self, document, number="2"):
        self.path.write_text(json.dumps(document))
        result = self.manager.remove_device({"nodeId": number})
        return result["changed"], json.loads(self.path.read_text())

    def test_every_spelling_of_the_device_goes_and_nothing_else(self):
        self.add_devices()
        kept = {
            "groups": {"group:family": ["alice@"]}, "tagOwners": {"tag:nas": ["alice@"]},
            "hosts": {"lan": "100.64.0.0/24", "other": "100.64.0.3", "100.64.0.3": "192.0.2.1"},
            "acls": [{"action": "accept", "src": ["alice@", "tag:nas", "*"], "dst": ["100.64.0.3:443", "100.64.0.0/24:22", "lan:22", "*:80"]},
                     {"action": "accept", "src": ["100.64.0.20", "fd7a:115c:a1e0::/64"], "dst": ["[fd7a:115c:a1e0::20]:2"]}],
            "grants": [{"src": ["100.64.0.2/31"], "dst": ["other"], "ip": ["*"], "app": {"example.test/cap": [{"ip": "100.64.0.2"}]}}],
            "nodeAttrs": [{"target": ["100.64.0.3"], "attr": ["disable-ipv4"]}],
            "tests": [{"src": "100.64.0.2", "deny": ["100.64.0.3:22"]}]}
        document = copy.deepcopy(kept)
        document["hosts"].update(nas="100.64.0.2/32", nas6="FD7A:115C:A1E0:0::2")
        document["acls"][0]["src"][1:1] = ["100.64.0.2", "nas"]
        document["acls"][0]["dst"] += ["100.64.0.2:443", "100.64.0.2/32:1-9", "[fd7a:115c:a1e0::2]:443", "[fd7a:115c:a1e0::2]/128:443",
                                       "fd7a:115c:a1e0:0::2:443", "nas:80,443"]
        document["acls"].insert(1, {"action": "accept", "src": ["*"], "dst": ["100.64.0.2:22", "nas6:22"]})
        document["acls"].append({"action": "accept", "src": ["fd7a:115c:a1e0:0::2/128"], "dst": ["*:*"]})
        document["grants"] += [{"src": ["*"], "dst": ["nas6"], "ip": ["*"]}, {"src": ["nas"], "dst": ["*"], "ip": ["*"]}]
        document["nodeAttrs"][0]["target"].append("100.64.0.2")
        document["nodeAttrs"].append({"target": ["fd7a:115c:a1e0::2"], "attr": ["disable-ipv4"]})
        changed, result = self.remove(document)
        self.assertTrue(changed)
        self.assertEqual(result, kept)
        self.assertEqual(json.loads(self.manager.backup_path.read_text()), document)
        self.assertTrue(self.manager.marker_path.exists(), "The next app start would take an emptied policy for an old default")

    def test_emptied_sections_stay_so_that_nothing_becomes_open(self):
        self.add_devices()
        rule = {"src": ["*"], "dst": ["100.64.0.2"], "ip": ["*"]}
        acl = {"action": "accept", "src": ["100.64.0.2"], "dst": ["*:*"]}
        for document, expected in (({"grants": [rule]}, {"grants": []}), ({"acls": [acl]}, {"acls": []}),
                                   ({"A-CLS": [acl], "grants": [rule], "Hosts": {"nas": "100.64.0.2"}},
                                    {"acls": [], "grants": [], "hosts": {}})):
            with self.subTest(document=document):
                self.assertEqual(self.remove(document), (True, expected))
                self.assertFalse(self.manager.public()["implicitAllowAll"])

    def test_policy_without_the_device_is_not_rewritten(self):
        self.add_devices()
        self.assertEqual(self.manager.remove_device({"nodeId": "2"}), {"changed": False})
        self.assertEqual(self.path.read_bytes(), INITIAL)
        self.assertFalse(self.manager.marker_path.exists())
        self.assertFalse(self.manager.backup_path.exists())
        self.assertEqual(self.api.checked, [])
        self.send_signal.assert_not_called()
        document = {"grants": [{"src": ["*"], "dst": ["100.64.0.2"], "ip": ["*"]}]}
        self.assertEqual(self.remove(document, "3"), (False, document))

    def test_refused_policy_is_left_as_it_was_with_the_reason(self):
        self.add_devices()
        document = {"hosts": {"nas": "100.64.0.2"}, "acls": [], "tests": [{"src": "alice@", "deny": ["nas:22"]}]}
        self.api.reject, self.api.reason = '"hosts": {}', b'{"message":"test(s) failed:\\nerror resolving host: \\"nas\\""}'
        with self.assertRaises(SettingsError) as error:
            self.remove(document)
        self.assertEqual(error.exception.status, 400)
        self.assertIn('error resolving host: "nas"', str(error.exception))
        self.assertEqual(json.loads(self.path.read_text()), document)
        self.send_signal.assert_not_called()

    def test_ipv6_address_saved_while_ipv6_is_off_belongs_to_the_device(self):
        self.add_devices()
        document = {"grants": [{"src": ["*"], "dst": ["fd7a:115c:a1e0::2", "fd7a:115c:a1e0::3"], "ip": ["*"]}]}
        saved = self.directory / "saved.json"
        saved.write_text(json.dumps({"devices": [{"id": number, "machineKey": "mkey:%d" % number, "ipv6": "fd7a:115c:a1e0::%d" % number}
                                                 for number in (2, 3)]}))
        self.api.nodes[0]["ipAddresses"] = ["100.64.0.2"]
        self.assertEqual(self.remove(document), (True, {"grants": [{**document["grants"][0], "dst": ["fd7a:115c:a1e0::3"]}]}))
        self.assertEqual(self.manager.public()["savedIpv6"][0], {"id": "2", "machineKey": "mkey:2", "ipv6": "fd7a:115c:a1e0::2"})
        # An older device with this number, or one that has IPv6 again.
        self.api.nodes[0]["machineKey"] = "mkey:other"
        self.assertEqual(self.remove(document), (False, document))
        self.api.nodes[0].update(machineKey="mkey:2", ipAddresses=["100.64.0.2", "fd7a:115c:a1e0::9"])
        self.assertEqual(self.remove(document), (False, document))
        # Unreadable addresses stop the removal but not the policy page.
        saved.write_text("{")
        self.api.nodes[0]["ipAddresses"] = ["100.64.0.2"]
        with self.assertRaises(SettingsError) as error:
            self.manager.remove_device({"nodeId": "2"})
        self.assertEqual(error.exception.status, 503)
        self.assertEqual(self.manager.public()["savedIpv6"], [])

    def test_unknown_or_invalid_device_changes_nothing(self):
        self.add_devices()
        for payload, status in (({"nodeId": "9"}, 409), ({"nodeId": 2}, 400), ({"nodeId": "2/x"}, 400), ({}, 400), ([], 400),
                                ({"nodeId": "2", "document": {}}, 400)):
            with self.subTest(payload=payload), self.assertRaises(SettingsError) as error:
                self.manager.remove_device(payload)
            self.assertEqual(error.exception.status, status)
        self.assertEqual(self.path.read_bytes(), INITIAL)

    def test_unusual_rules_are_kept(self):
        document = {"hosts": None, "acls": None, "grants": ["text", {"src": "100.64.0.2", "dst": [{"x": 1}]}, {"src": [], "dst": ["*"]}]}
        self.assertEqual(_without_addresses(document, {policy_settings.ipaddress.ip_address("100.64.0.2")}), document)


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
    def test_requested_restart_is_not_counted_as_an_early_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "start-state"
            state.write_text("1 5\n")
            seen = []
            with patch.object(policy_settings, "START_STATE", state), \
                    patch.object(signal, "pidfd_send_signal", create=True,
                                 side_effect=lambda fd, number: seen.append((number, state.exists()))):
                PolicyManager._terminate(7)
                PolicyManager._terminate(7)
            self.assertEqual(seen, [(signal.SIGTERM, False)] * 2)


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
