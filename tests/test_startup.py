import configparser
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
UPTIME = int(float(Path("/proc/uptime").read_text().split()[0])) if Path("/proc/uptime").exists() else None


@unittest.skipIf(UPTIME is None, "needs /proc/uptime")
class StartupTests(unittest.TestCase):
    """Run the container's start scripts with local paths and stand-in programs."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for name in ("bin", "data", "headscale", "headscale-ui"):
            (self.root / name).mkdir()
        self.calls = self.root / "calls"
        self.sleeps = self.root / "sleeps"
        self.sleeps.touch()
        self.program("sleep", 'echo "$1" >> "%s"\nexec /bin/sleep 0.005\n' % self.sleeps)
        self.env = {**os.environ, "PATH": "%s:%s" % (self.root / "bin", os.environ["PATH"])}

    def program(self, name, body):
        path = self.root / "bin" / name
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)

    def script(self, name):
        text = (ROOT / name).read_text()
        for old, new in (("/run/headscale-ui", self.root / "headscale-ui"), ("/run/headscale", self.root / "headscale"),
                         ("/app/data", self.root / "data"), ("/usr/local/bin", self.root / "bin"),
                         ("/usr/sbin", self.root / "bin")):
            text = text.replace(old, str(new))
        path = self.root / name
        path.write_text(text)
        return ["/bin/sh", str(path)]

    def pauses(self):
        return [int(value) for value in self.sleeps.read_text().split()]

    def test_supervisor_starts_headscale_through_the_paced_script(self):
        config = configparser.ConfigParser(interpolation=None)
        config.read(ROOT / "supervisord.conf")
        self.assertEqual(config.get("program:headscale", "command"), "/app/code/headscale-start.sh")
        self.assertEqual(config.get("program:headscale", "autorestart"), "true")
        self.assertIn("rm -f /run/headscale/start-state", (ROOT / "start.sh").read_text())
        self.assertEqual((ROOT / "Dockerfile").read_text().count("headscale-start.sh"), 3)

    def test_headscale_retries_stay_at_most_thirty_seconds_apart(self):
        self.program("headscale", 'echo "$$ $0 $*" >> "%s"\nexit 1\n' % self.calls)
        command = self.script("headscale-start.sh")
        for _ in range(41):
            process = subprocess.Popen(command, env=self.env, stderr=subprocess.PIPE, text=True)
            _, errors = process.communicate(timeout=20)
            self.assertEqual(process.returncode, 1)
        self.assertEqual(self.pauses(), list(range(1, 31)) + [30] * 10)
        self.assertEqual(errors, "Headscale stopped soon after starting; next try in 30 s\n")
        calls = self.calls.read_text().splitlines()
        self.assertEqual(len(calls), 41)
        # Same process and arguments: Supervisor's signals and the policy editor reach Headscale itself.
        self.assertEqual(calls[-1], "%d %s serve --config %s" % (
            process.pid, self.root / "bin/headscale", self.root / "data/config.yaml"))

    def test_headscale_restarts_at_once_after_a_normal_run(self):
        self.program("headscale", "exit 0\n")
        command = self.script("headscale-start.sh")
        state = self.root / "headscale/start-state"
        for content in (None, "", "%d 30\n" % (UPTIME - 3600)):
            with self.subTest(state=content):
                state.unlink(missing_ok=True)
                if content is not None:
                    state.write_text(content)
                subprocess.run(command, env=self.env, check=True, timeout=20)
                self.assertEqual(self.pauses(), [])
                self.assertEqual(state.read_text().split()[1], "0")

    def test_shutdown_is_immediate_during_a_pause(self):
        self.program("headscale", 'echo started >> "%s"\n' % self.calls)
        self.program("sleep", 'echo "$1" >> "%s"\nexec /bin/sleep 5\n' % self.sleeps)
        now = int(float(Path("/proc/uptime").read_text().split()[0]))
        (self.root / "headscale/start-state").write_text("%d 30\n" % now)
        process = subprocess.Popen(self.script("headscale-start.sh"), env=self.env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 10
        while not self.pauses() and time.monotonic() < deadline:
            time.sleep(0.01)
        started = time.monotonic()
        process.terminate()
        process.wait(timeout=10)
        self.assertLess(time.monotonic() - started, 2)
        self.assertFalse(self.calls.exists())

    def test_caddy_starts_without_the_console_key(self):
        self.program("caddy", 'echo "$*" >> "%s"\n' % self.calls)
        subprocess.run(self.script("caddy-start.sh"), env=self.env, check=True, timeout=20)
        self.assertEqual(self.pauses(), [])
        self.assertIn("run --config /app/code/Caddyfile", self.calls.read_text())

    def headscale_api(self, keys, unavailable=0):
        """A Headscale API whose first authenticated answers can be 503."""
        remaining = [unavailable]

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                status = 200
                if self.path != "/health":
                    if remaining[0]:
                        remaining[0] -= 1
                        status = 503
                    elif self.headers.get("Authorization") not in ["Bearer " + key for key in keys]:
                        status = 401
                self.send_response(status)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

        server = HTTPServer(("127.0.0.1", 0), Handler, bind_and_activate=False)
        self.addCleanup(server.server_close)
        server.server_bind()
        self.env["HEADSCALE_API_URL"] = "http://127.0.0.1:%d" % server.server_port
        self.env["no_proxy"] = "127.0.0.1"
        return server

    def open_api(self, server):
        unix = socket.socket(socket.AF_UNIX)
        self.addCleanup(unix.close)
        unix.bind(str(self.root / "headscale/headscale.sock"))
        server.server_activate()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)

    def test_console_key_is_created_once_after_a_long_wait(self):
        key_file = self.root / "data/ui_apikey"
        server = self.headscale_api(["new-key"])
        self.program("headscale", 'echo "$*" >> "%s"\necho \'"new-key"\'\n' % self.calls)
        process = subprocess.Popen(self.script("ui-init.sh"), env=self.env, stderr=subprocess.PIPE, text=True)
        self.addCleanup(process.stderr.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        deadline = time.monotonic() + 30
        while len(self.pauses()) < 120 and process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertIsNone(process.poll(), "Initialization gave up")
        self.assertFalse(key_file.exists())
        # The console page is served meanwhile and needs its settings.
        self.assertIn("headscaleURL", (self.root / "headscale-ui/config.js").read_text())
        self.open_api(server)
        self.assertEqual(process.wait(timeout=20), 0)
        self.assertEqual(key_file.read_text(), "new-key\n")
        self.assertEqual(key_file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(self.calls.read_text().splitlines()), 1)
        self.assertEqual(process.stderr.read(), "Headscale is not ready yet; the console opens once it is\n")

    def test_console_key_is_replaced_only_when_headscale_refuses_it(self):
        key_file = self.root / "data/ui_apikey"
        self.program("headscale", 'echo "$*" >> "%s"\necho \'{"key": "new-key"}\'\n' % self.calls)
        server = self.headscale_api(["kept-key", "new-key"], unavailable=8)
        self.open_api(server)
        command = self.script("ui-init.sh")
        key_file.write_text("kept-key\n")
        subprocess.run(command, env=self.env, check=True, timeout=20)
        self.assertEqual(key_file.read_text(), "kept-key\n")
        self.assertFalse(self.calls.exists())
        key_file.write_text("refused-key\n")
        subprocess.run(command, env=self.env, check=True, timeout=20)
        self.assertEqual(key_file.read_text(), "new-key\n")
        backups = list((self.root / "data").glob("ui_apikey.invalid-*"))
        self.assertEqual([path.read_text() for path in backups], ["refused-key\n"])


if __name__ == "__main__":
    unittest.main()
