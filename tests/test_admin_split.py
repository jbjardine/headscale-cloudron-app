import http.client
import importlib.util
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


relay = load("admin_relay", ROOT / "admin/relay.py")
api = load("ui_api_proxy_split", ROOT / "ui-api-proxy.py")
ADMIN = "https://console.example.test"
COORD = "https://coord.example.test"
APP_ID = "00000000-0000-4000-8000-000000000001"
SECRET = "synthetic_" + "a" * 43


class Headscale(BaseHTTPRequestHandler):
    mutations = []
    def log_message(self, *args): pass
    def send_data(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer synthetic-server-api-key":
            self.send_data(401, {})
        else:
            self.send_data(200, {"users": [{"id": "1", "name": "fixture"}]})
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.mutations.append(self.path)
        self.send_data(200, {"ok": True})


class QuietApi(api.HeadscaleUiProxyHandler):
    def log_message(self, *args): pass


class LocalWeb(BaseHTTPRequestHandler):
    """Simulate the private Caddy UI routes; the real Caddy is tested separately."""
    def log_message(self, *args): pass
    def do_GET(self): self.forward()
    def do_POST(self): self.forward()
    def forward(self):
        if not self.path.startswith("/web/api/"):
            data = b"synthetic UI"
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        conn = http.client.HTTPConnection("127.0.0.1", self.server.api_port, timeout=3)
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items() if k.lower() not in ("content-length", "host")}
        conn.request(self.command, self.path[len("/web"):], body=body, headers=headers)
        response = conn.getresponse()
        data = response.read()
        self.send_response(response.status)
        for key, value in response.getheaders():
            if key.lower() not in ("content-length", "server", "date", "connection"):
                self.send_header(key, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        conn.close()


class SplitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        key_file = Path(cls.tmp.name) / "ui-key"
        key_file.write_text("synthetic-server-api-key")
        cls.old = api.API_KEY_FILE, api.HEADSCALE_API_URL, api.APP_ORIGIN, api.DATA_DIRECTORY, api.CONFIG_PATH
        api.API_KEY_FILE = str(key_file)
        api.APP_ORIGIN, api.DATA_DIRECTORY = COORD, cls.tmp.name
        (Path(cls.tmp.name) / "admin-split.json").write_text(json.dumps({"adminOrigin": ADMIN}))
        config_file = Path(cls.tmp.name) / "config.yaml"
        config_file.write_text(json.dumps({"server_url": COORD}))
        api.CONFIG_PATH = str(config_file)
        cls.headscale = ThreadingHTTPServer(("127.0.0.1", 0), Headscale)
        api.HEADSCALE_API_URL = "http://127.0.0.1:%s" % cls.headscale.server_port
        cls.api = ThreadingHTTPServer(("127.0.0.1", 0), QuietApi)
        cls.local = ThreadingHTTPServer(("127.0.0.1", 0), LocalWeb)
        cls.local.api_port = cls.api.server_port
        cls.coord = relay.RelayServer(("127.0.0.1", 0), relay.RelayHandler)
        cls.coord.role = "coordination"
        cls.coord.local_target = ("127.0.0.1", cls.local.server_port)
        cls.coord.config = lambda: {"admin_origin": ADMIN, "secret": SECRET}
        cls.admin = relay.RelayServer(("127.0.0.1", 0), relay.RelayHandler)
        cls.admin.role = "admin"
        cls.admin_settings = {"admin_origin": ADMIN, "secret": SECRET, "proxy_ip": "127.0.0.1",
                              "app_id": APP_ID, "upstream_host": "127.0.0.1", "upstream_port": cls.coord.server_port}
        cls.admin.config = lambda: cls.admin_settings
        cls.servers = [cls.headscale, cls.api, cls.local, cls.coord, cls.admin]
        for server in cls.servers:
            threading.Thread(target=server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        for server in cls.servers:
            server.shutdown()
            server.server_close()
        api.API_KEY_FILE, api.HEADSCALE_API_URL, api.APP_ORIGIN, api.DATA_DIRECTORY, api.CONFIG_PATH = cls.old
        cls.tmp.cleanup()

    def setUp(self):
        Headscale.mutations = []
        self.admin_settings["proxy_ip"] = "127.0.0.1"

    def request(self, server, path, method="GET", headers=None, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        result = response.status, dict(response.getheaders()), response.read().decode()
        conn.close()
        return result

    def auth(self, **extra):
        headers = {"Host": "console.example.test", "X-App-ID": APP_ID, "X-Remote-User": "fixture-admin"}
        headers.update(extra)
        return headers

    def test_authenticated_ui_uses_server_key_and_reports_coordination_origin(self):
        status, _, text = self.request(self.admin, "/web/api/v1/user", headers=self.auth())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(text)["users"][0]["name"], "fixture")
        self.assertNotIn(SECRET, text)
        self.assertNotIn("synthetic-server-api-key", text)
        status, _, text = self.request(self.admin, "/web/api/v1/package/info", headers=self.auth())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(text)["coordinationOrigin"], COORD)
        self.assertEqual(self.request(self.admin, "/web/", headers=self.auth())[2], "synthetic UI")

    def test_untrusted_peer_and_missing_identity_cannot_relay(self):
        self.admin_settings["proxy_ip"] = "192.0.2.1"
        self.assertEqual(self.request(self.admin, "/web/api/v1/user", headers=self.auth())[0], 403)
        self.admin_settings["proxy_ip"] = "127.0.0.1"
        self.assertEqual(self.request(self.admin, "/web/api/v1/user", headers={"Host": "console.example.test"})[0], 403)
        self.assertEqual(self.request(self.admin, "/web/api/v1/user", headers=self.auth(Host="other.example"))[0], 403)
        self.assertEqual(self.request(self.admin, "/health")[0], 200)

    def test_private_relay_requires_secret_and_only_web_routes(self):
        headers = {"Host": "console.example.test"}
        self.assertEqual(self.request(self.coord, "/web/api/v1/user", headers=headers)[0], 403)
        headers[relay.SECRET_HEADER] = SECRET
        self.assertEqual(self.request(self.coord, "/web/api/v1/user", headers=headers)[0], 200)
        self.assertEqual(self.request(self.coord, "/api/v1/user", headers=headers)[0], 404)
        self.assertEqual(self.request(self.coord, "/webfoo", headers=headers)[0], 404)

    def test_mutations_require_admin_origin_and_keep_api_key_restriction(self):
        valid = self.auth(Origin=ADMIN, **{"Content-Type": "application/json"})
        self.assertEqual(self.request(self.admin, "/web/api/v1/user", "POST", valid, '{}')[0], 200)
        self.assertEqual(Headscale.mutations, ["/api/v1/user"])
        for wrong in (COORD, "https://evil.example.test"):
            self.assertEqual(self.request(self.admin, "/web/api/v1/user", "POST", self.auth(Origin=wrong), '{}')[0], 403)
        for path in ("/web/api/v1/apikey", "/web/api/v1/%61pikey"):
            self.assertEqual(self.request(self.admin, path, "POST", valid, '{}')[0], 403)
        self.assertEqual(Headscale.mutations, ["/api/v1/user"])

    def test_noncanonical_paths_and_client_secret_are_rejected(self):
        paths = ("/api/v1/user", "/web/../api/v1/user", "/web/%2e%2e/api/v1/user",
                 "/web/%252e%252e/api/v1/user", "/web//api/v1/user", "/web%2fapi/v1/user",
                 "/web/%5c../api/v1/user", "/webfoo")
        for path in paths:
            with self.subTest(path=path):
                self.assertEqual(self.request(self.admin, path, headers=self.auth())[0], 404)
        headers = self.auth(**{relay.SECRET_HEADER: "client-supplied-bogus-secret"})
        self.assertEqual(self.request(self.admin, "/web/api/v1/user", headers=headers)[0], 200)

    def test_only_package_settings_get_the_long_timeout(self):
        # Checks, change and rollback in derp_settings.py and ip_versions.py.
        main, console = relay.PACKAGE_TIMEOUT["coordination"], relay.PACKAGE_TIMEOUT["admin"]
        self.assertGreater(main, 30 + 2 * 45 + 60 + 60)
        self.assertGreater(console, main)
        relay_path = "/web/api/v1/package/relay"
        for role, method, path, timeout in (("admin", "PUT", "/web/api/v1/user", relay.FORWARD_TIMEOUT),
                                            ("admin", "GET", relay_path, relay.FORWARD_TIMEOUT),
                                            ("admin", "PUT", relay_path, console), ("coordination", "PUT", relay_path, main)):
            with self.subTest(role=role, method=method, path=path), \
                    patch.object(relay.http.client, "HTTPConnection", side_effect=OSError) as connect:
                handler = relay.RelayHandler.__new__(relay.RelayHandler)
                handler.path, handler.command, handler.server = path, method, SimpleNamespace(role=role)
                self.assertRaises(OSError, handler.forward, ("127.0.0.1", 1), {}, None)
                self.assertEqual(connect.call_args.kwargs["timeout"], timeout)

    def test_configuration_rejects_bad_secret_or_same_origin(self):
        with tempfile.TemporaryDirectory() as temp:
            config = Path(temp) / "split.json"
            headscale = Path(temp) / "headscale.yaml"
            secret = Path(temp) / "secret"
            config.write_text(json.dumps({"adminOrigin": ADMIN}))
            headscale.write_text(json.dumps({"server_url": COORD}))
            secret.write_text(SECRET)
            secret.chmod(0o600)
            with patch.object(relay, "COORD_CONFIG", str(config)), patch.object(relay, "SECRET_FILE", str(secret)), \
                    patch.dict(os.environ, {"CLOUDRON_APP_ORIGIN": COORD, "HEADSCALE_CONFIG": str(headscale)}):
                # Patch default argument as well; the production default is fixed at import time.
                with patch.object(relay, "read_secret", lambda: SECRET):
                    self.assertEqual(relay.coordination_config()["admin_origin"], ADMIN)
                    config.write_text(json.dumps({"adminOrigin": COORD}))
                    with self.assertRaises(ValueError): relay.coordination_config()
                    config.write_text(json.dumps({"adminOrigin": ADMIN}))
                    headscale.write_text(json.dumps({"server_url": ADMIN}))
                    with self.assertRaises(ValueError): relay.coordination_config()
                self.assertEqual(relay.read_secret(str(secret)), SECRET)
                secret.chmod(0o644)
                with self.assertRaises(ValueError): relay.read_secret(str(secret))


if __name__ == "__main__":
    unittest.main()
