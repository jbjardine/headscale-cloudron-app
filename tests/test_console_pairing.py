import json
import os
import socket
import sys
import tempfile
import threading
import unittest
import urllib.parse
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import console_pairing
from console_pairing import ConsolePairing, PairingError, relay

MAIN, CONSOLE = "https://headscale.example.test", "https://console.example.test"
MAIN_ID, CONSOLE_ID = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"


def query(url):
    return {key: value[0] for key, value in urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).items()}


class PairingTests(unittest.TestCase):
    def setUp(self):
        self.directories = [tempfile.TemporaryDirectory() for _ in range(2)]
        self.main = ConsolePairing(MAIN, self.directories[0].name, MAIN_ID)
        self.console = ConsolePairing(CONSOLE, self.directories[1].name, CONSOLE_ID)
        # The main app's real relay, reached under its app ID like on Cloudron.
        self.server = relay.RelayServer(("127.0.0.1", 0), relay.RelayHandler)
        self.server.role = "coordination"
        self.server.config = lambda: {"admin_origin": self.main.admin_origin(), "secret": self.main.secret.read_text().strip()}
        self.server.local_target = ("127.0.0.1", 1)
        self.addresses = []
        real = HTTPConnection

        def connect(host, port=None, **options):
            self.addresses.append((host, port))
            return real("127.0.0.1", self.server.server_port, **options)

        self.patches = [patch.object(relay.RelayHandler, "pairing", lambda _: self.main),
                        patch.object(console_pairing.http.client, "HTTPConnection", connect)]
        for item in self.patches:
            item.start()
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        for item in self.patches:
            item.stop()
        self.server.shutdown()
        self.server.server_close()
        for directory in self.directories:
            directory.cleanup()

    def approve(self):
        request = query(self.console.start({"coordinationOrigin": "headscale.example.test/web/"}, False)["url"])
        state, console = request["request"].split(".", 1)
        return query(self.main.authorize({"state": state, "console": console})["url"])

    def pair(self):
        self.console.complete(self.approve())()

    def post(self, path, value, headers=None):
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        connection.request("POST", path, json.dumps(value), headers or {})
        response = connection.getresponse()
        return response.status, response.read().decode()

    def test_complete_flow_keeps_the_old_console_until_confirmed(self):
        self.pair()
        self.assertIn((MAIN_ID, 8091), self.addresses)
        self.assertEqual(self.main.state(), "pending")
        self.assertEqual(self.main.allowed_origins(), {MAIN, CONSOLE})
        self.assertEqual(self.main.secret.read_text(), self.console.secret.read_text())
        self.assertEqual(json.loads(self.console.console.read_text()), {"coordinationAppId": MAIN_ID})
        for path in (self.main.secret, self.console.secret):
            self.assertEqual(relay.read_secret(str(path)), path.read_text().strip())
        with self.assertRaises(PairingError):
            self.main.finish(False)
        self.assertEqual(self.main.state(), "pending")
        self.main.finish(True)
        self.assertEqual((self.main.state(), self.main.admin_origin()), ("separated", CONSOLE))
        self.assertEqual(self.main.allowed_origins(), {CONSOLE})
        self.main.undo()
        self.assertEqual((self.main.state(), self.main.allowed_origins()), ("single", {MAIN}))
        self.assertFalse(self.main.secret.exists())

    def test_role_changes_only_after_the_browser_has_its_answer(self):
        activate = self.console.complete(self.approve())
        self.assertFalse(self.console.console.exists())
        activate()
        self.assertTrue(self.console.console.exists())

    def test_code_is_single_use_and_bound_to_the_approved_console(self):
        code = self.approve()["code"]
        offer = {"code": code, "console": CONSOLE, "secret": "s" * 43}
        for changed in ({"console": "https://other.example.test"}, {"code": "x" * 43}, {"secret": "short"}, {"code": None}):
            self.assertEqual(self.post("/pair", {**offer, **changed})[0], 403, changed)
        self.assertEqual(self.main.state(), "single")
        self.assertEqual(self.post("/pair", offer)[0], 200)
        self.assertEqual(self.post("/pair", {**offer, "secret": "t" * 43})[0], 403)
        self.assertEqual(self.main.secret.read_text(), "s" * 43 + "\n")

    def test_no_offer_or_expired_offer_is_refused(self):
        offer = {"code": "c" * 43, "console": CONSOLE, "secret": "s" * 43}
        self.assertEqual(self.post("/pair", offer)[0], 403)
        with patch.object(console_pairing, "LIFETIME", -1):
            state = "s" * 43
            offer["code"] = query(self.main.authorize({"console": CONSOLE, "state": state})["url"])["code"]
        self.assertEqual(self.post("/pair", offer)[0], 403)
        self.assertNotIn(offer["code"], self.main.offer.read_text())

    def test_callback_needs_the_state_this_app_created(self):
        answer = self.approve()
        for changed in ({"state": "x" * 43}, {"state": None}, {"app": "example.test"}, {"app": MAIN_ID + "/"}, {"code": "short"}):
            with self.assertRaises(PairingError):
                self.console.complete({**answer, **changed})
        self.assertEqual(self.addresses, [])
        self.assertFalse(self.console.console.exists())

    def test_another_app_cannot_answer_for_the_chosen_headscale(self):
        self.main.app_origin = "https://unexpected.example.test"
        with self.assertRaises(PairingError):
            self.console.complete(self.approve())
        self.assertFalse(self.console.console.exists())

    def test_start_refuses_unsuitable_apps_and_addresses(self):
        for value in (CONSOLE, "", None, "http://headscale.example.test", "https://user@headscale.example.test", "ftp://x"):
            with self.subTest(value=value), self.assertRaises(PairingError):
                self.console.start({"coordinationOrigin": value}, False)
        with self.assertRaises(PairingError):
            self.console.start({"coordinationOrigin": MAIN}, True)
        self.console.check_identity(CONSOLE_ID, "admin")
        for app_id, user in ((None, "admin"), (MAIN_ID, "admin"), (CONSOLE_ID, None), (CONSOLE_ID, " ")):
            with self.assertRaises(PairingError):
                self.console.check_identity(app_id, user)

    def test_separated_headscale_refuses_a_second_console(self):
        self.pair()
        self.main.finish(True)
        with self.assertRaises(PairingError):
            self.main.authorize({"console": "https://other.example.test", "state": "s" * 43})
        for value in (MAIN, "javascript:alert(1)", None):
            with self.assertRaises(PairingError):
                self.main.authorize({"console": value, "state": "s" * 43})

    def test_broken_configuration_stays_closed(self):
        self.main.split.write_text("{invalid")
        self.assertEqual((self.main.state(), self.main.admin_origin(), self.main.allowed_origins()), ("separated", None, set()))
        self.main.split.unlink()
        self.main.split.symlink_to("missing")
        self.assertEqual(self.main.state(), "separated")

    def test_console_can_change_address_or_leave_with_its_secret_only(self):
        self.pair()
        self.main.finish(True)
        moved = {"adminOrigin": "https://moved.example.test"}
        for path in ("/console-origin", "/release"):
            self.assertEqual(self.post(path, moved)[0], 403)
        proof = {relay.SECRET_HEADER: self.main.secret.read_text().strip()}
        self.assertEqual(self.post("/console-origin", {"adminOrigin": MAIN}, proof)[0], 400)
        self.assertEqual(self.main.admin_origin(), CONSOLE)
        self.assertEqual(self.post("/console-origin", moved, proof)[0], 200)
        self.assertEqual(self.main.admin_origin(), "https://moved.example.test")
        self.assertEqual(self.post("/release", {}, proof)[0], 200)
        self.assertEqual(self.main.state(), "single")

    def test_release_answers_again_after_the_console_was_already_released(self):
        self.pair()
        self.main.undo()
        self.assertEqual(self.post("/release", {})[0], 200)

    def test_plain_http_install_keeps_its_console_but_cannot_pair(self):
        direct = ConsolePairing("http://192.0.2.10:8080/", self.directories[0].name, MAIN_ID)
        self.assertEqual((direct.state(), direct.allowed_origins()), ("single", {"http://192.0.2.10:8080"}))
        with self.assertRaises(PairingError):
            direct.start({"coordinationOrigin": MAIN}, False)
        with self.assertRaises(PairingError):
            direct.authorize({"console": CONSOLE, "state": "s" * 43})

    def test_callers_cannot_exhaust_the_relay(self):
        address = ("127.0.0.1", self.server.server_port)
        with patch.object(relay, "HEADER_DEADLINE", 1):
            idle = [socket.create_connection(address, timeout=5) for _ in range(relay.MAX_CONNECTIONS + 5)]
            for connection in idle:
                self.assertEqual(connection.recv(1), b"")
                connection.close()
        with socket.create_connection(address, timeout=5) as connection:
            connection.sendall(b"POST /pair HTTP/1.0\r\n" + b"X-Fill: " + b"a" * 60000 + b"\r\nX-More: " + b"a" * 6000 + b"\r\n\r\n")
            self.assertIn(b" 431 ", connection.recv(200))
        self.assertEqual(self.post("/pair", {})[0], 403)


if __name__ == "__main__":
    unittest.main()
