#!/usr/bin/env python3
"""Pair two installations of the same image in a browser, as on Cloudron.

A small local proxy stands in for Cloudron's: it is the only trusted peer and
adds the signed-in user under /web. No Cloudron server or real data is used.
"""
import http.client
import json
import os
import socket
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

IMAGE = os.getenv("COORD_IMAGE", "headscale-cloudron-app:ci")
SUFFIX = uuid.uuid4().hex[:12]
NETWORK = "headscale-pairing-" + SUFFIX
APPS = {role: {"name": "hs-%s-%s" % (role, SUFFIX), "id": str(uuid.uuid4())} for role in ("main", "console")}


def docker(*args, check=True):
    return subprocess.run(["docker", *args], check=check, text=True, capture_output=True).stdout.strip()


class CloudronProxy(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def forward(self):
        app = self.server.app
        headers = {k: v for k, v in self.headers.items() if k.lower() not in ("x-app-id", "x-remote-user", "connection")}
        if self.path.startswith("/web"):
            headers |= {"X-App-ID": app["id"], "X-Remote-User": "synthetic-admin"}
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)) or None
        connection = http.client.HTTPConnection("127.0.0.1", app["port"], timeout=60)
        try:
            connection.request(self.command, self.path, body, headers)
            response = connection.getresponse()
            data = response.read()
        except (OSError, http.client.HTTPException):
            self.send_error(502)
            return
        finally:
            connection.close()
        self.send_response(response.status)
        for key, value in response.getheaders():
            if key.lower() not in ("transfer-encoding", "content-length", "connection"):
                self.send_header(key, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(data)
            except BrokenPipeError:
                pass  # The browser moved to another page.

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = forward


def request(app, path, method="GET", body=None, headers=None):
    connection = http.client.HTTPConnection("127.0.0.1", app["public"], timeout=10)
    try:
        connection.request(method, path, body, {"Host": "localhost:%s" % app["public"], **(headers or {})})
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def until(check, message, seconds=60):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if check():
                return
        except OSError:
            pass
        time.sleep(.5)
    raise AssertionError(message + "\n" + "\n".join(docker("logs", "--tail", "40", app["name"], check=False) for app in APPS.values()))


def start(app, gateway):
    server = ThreadingHTTPServer(("127.0.0.1", 0), CloudronProxy)
    server.app = app
    app["public"] = server.server_port
    app["origin"] = "http://localhost:%s" % server.server_port
    threading.Thread(target=server.serve_forever, daemon=True).start()
    # Docker would assign a random port again on restart, so choose one.
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        app["port"] = sock.getsockname()[1]
    docker("run", "-d", "--name", app["name"], "--hostname", app["id"], "--network", NETWORK, "--network-alias", app["id"],
           "-p", "127.0.0.1:%s:8080" % app["port"], "-e", "CLOUDRON=1", "-e", "CLOUDRON_APP_ORIGIN=" + app["origin"],
           "-e", "CLOUDRON_PROXY_IP=" + gateway, IMAGE)


def browser(step):
    env = os.environ | {"STEP": step, "MAIN_ORIGIN": APPS["main"]["origin"], "CONSOLE_ORIGIN": APPS["console"]["origin"]}
    subprocess.run(["node", str(Path(__file__).with_name("console-pairing-browser.cjs"))], check=True, env=env, timeout=150)


def has(app, name):
    return docker("exec", app["name"], "sh", "-c", "[ -e /app/data/%s ] && echo yes || true" % name) == "yes"


def server_process(app):
    return docker("exec", app["name"], "python3", "-c", "import pathlib\nfor p in pathlib.Path('/proc').glob('[0-9]*'):\n"
                  " try: a=(p/'cmdline').read_bytes()\n except OSError: continue\n"
                  " if a.startswith(b'/usr/local/bin/headscale\\0serve'): print(p.name)")


def api_ready(app):
    return request(app, "/web/api/v1/user")[0] == 200


def main():
    main_app, console = APPS["main"], APPS["console"]
    try:
        docker("network", "create", NETWORK)
        gateway = json.loads(docker("network", "inspect", NETWORK))[0]["IPAM"]["Config"][0]["Gateway"]
        for app in APPS.values():
            start(app, gateway)
        for app in APPS.values():
            until(lambda: api_ready(app), app["name"] + " did not start")
        body = json.dumps({"name": "existing-user"})
        assert request(main_app, "/web/api/v1/user", "POST", body, {"X-Headscale-UI": "1"})[0] == 200
        before = server_process(main_app)
        assert before, "Headscale is not running"

        browser("pair")
        assert request(main_app, "/web/")[0] == 404 and request(main_app, "/api/v1/user")[0] == 404
        assert b"moved" in request(main_app, "/web/")[1]
        assert b"La console" in request(main_app, "/web/", headers={"Accept-Language": "fr-FR,fr;q=0.9"})[1]
        assert request(main_app, "/key?v=148")[0] == 200
        assert server_process(main_app) == before, "Pairing interrupted device coordination"
        assert not server_process(console), "The console app still runs its own Headscale"
        assert b"existing-user" in request(console, "/web/api/v1/user")[1]
        assert request(console, "/key?v=148")[0] == 403
        print("Paired: console served by the second app only; coordination was never interrupted", flush=True)

        # Both apps keep their roles after an update or a reboot.
        docker("restart", main_app["name"], console["name"])
        until(lambda: request(main_app, "/key?v=148")[0] == 200 and api_ready(console), "roles were lost on restart")
        assert request(main_app, "/web/")[0] == 404
        print("Restarted: roles preserved", flush=True)

        browser("undo")
        assert request(main_app, "/web/")[0] == 200 and not has(main_app, "admin-split.json") and not has(main_app, "admin-relay-secret")
        until(lambda: server_process(console) and api_ready(console), "The second app did not become a Headscale again")
        assert b"existing-user" not in request(console, "/web/api/v1/user")[1]
        print("Undone: console back on the main app; second app independent again", flush=True)

        # Disconnecting from the second app must not leave the main one without a console.
        browser("pair")
        docker("stop", main_app["name"])
        browser("offline")
        docker("start", main_app["name"])
        until(lambda: request(main_app, "/key?v=148")[0] == 200 and api_ready(console), "main app did not return")
        browser("disconnect")
        until(lambda: api_ready(main_app), "The main console stayed closed after disconnecting")
        started = time.monotonic()
        docker("stop", "-t", "20", main_app["name"])
        assert time.monotonic() - started < 18, "The app ignored the stop signal"
        print("Disconnected: main console restored; stop signal honored", flush=True)
    finally:
        docker("rm", "-f", *(app["name"] for app in APPS.values()), check=False)
        docker("network", "rm", NETWORK, check=False)


if __name__ == "__main__":
    main()
