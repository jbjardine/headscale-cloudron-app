#!/usr/bin/env python3
"""Private transport for the separately authenticated Cloudron console."""

import hmac
import http.client
import ipaddress
import json
import os
import re
import socket
import stat
import sys
import threading
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DATA = "/app/data"
SECRET_FILE = DATA + "/admin-relay-secret"
COORD_CONFIG = DATA + "/admin-split.json"
PENDING_CONFIG = DATA + "/admin-pending.json"
ADMIN_CONFIG = DATA + "/admin-console.json"
MAX_BODY = 1024 * 1024
MAX_HEADERS = 64 * 1024
MAX_CONNECTIONS = 64
# Time a caller has to present its headers, whatever its pace.
HEADER_DEADLINE = 10
PASS_REQUEST_HEADERS = ("Accept", "Content-Type", "Origin", "X-Headscale-UI")
DROP_RESPONSE_HEADERS = {"connection", "content-length", "transfer-encoding", "keep-alive", "upgrade",
                         "proxy-authenticate", "proxy-authorization", "trailer", "set-cookie"}
SECRET_HEADER = "X-Headscale-Relay-Secret"
MOVED_HEADER = "X-Headscale-Console-Moved"
REFUSED_HEADER = "X-Headscale-Relay-Refused"
# A policy change can take up to a minute while Headscale restarts.
FORWARD_TIMEOUT = 75
# Relay and IP version changes check the configuration twice first and may roll
# back: 30 + 2 * 45 + 60 + 60 seconds at worst. The console app waits longer
# than the main one, so it can pass on the answer.
PACKAGE_TIMEOUT = {"coordination": 280, "admin": 290}
PACKAGE_API = "/web/api/v1/package/"
LOCAL_PAGE = "/web/console-connection"


HTML_HEADERS = {"Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"}
PAGE = """<!doctype html><html lang="{}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Headscale console</title>
<style>:root{{color-scheme:light dark}}body{{max-width:36rem;margin:12vh auto;padding:0 1.5rem;font:16px/1.55 system-ui,sans-serif}}
h1{{font-size:1.9rem;line-height:1.15}}a,button{{display:inline-block;margin:.5rem .75rem 0 0;padding:.6rem 1rem;border:1px solid;border-radius:.4rem;
background:none;color:inherit;font:inherit;text-decoration:none;cursor:pointer}}</style></head><body>{}</body></html>"""
CONNECTION_PAGE = {"en": PAGE.format("en", """<h1>The main Headscale is not answering</h1>
<p>This app shows the console of another Headscale app on the same Cloudron. That app may be restarting, stopped, or no longer linked to this one.</p>
<p><a href="/web/">Try again</a></p>
<h2>Disconnect this console</h2>
<p>The console goes back to the main Headscale address, and this app becomes a separate, empty Headscale. Devices are not changed.</p>
<form method="post"><button>Disconnect</button></form>"""), "fr": PAGE.format("fr", """<h1>Le Headscale principal ne répond pas</h1>
<p>Cette application affiche la console d’une autre application Headscale du même Cloudron. L’autre application est peut-être en cours de redémarrage, arrêtée, ou n’est plus liée à celle-ci.</p>
<p><a href="/web/">Réessayer</a></p>
<h2>Déconnecter cette console</h2>
<p>La console revient à l’adresse du Headscale principal et cette application devient un Headscale distinct et vide. Les appareils ne changent pas.</p>
<form method="post"><button>Déconnecter</button></form>""")}
RESTARTING = """<p>This app is restarting as a separate Headscale. You can uninstall it from Cloudron, or open it again in a few seconds.</p>
<p><a href="/web/">Open this app</a></p>"""
RESTARTING_FR = """<p>Cette application redémarre en tant que Headscale distinct. Vous pouvez la désinstaller depuis Cloudron, ou la rouvrir dans quelques secondes.</p>
<p><a href="/web/">Ouvrir cette application</a></p>"""
DISCONNECTED_PAGE = {"en": PAGE.format("en", """<h1>Console disconnected</h1>
<p>The console is available again on your main Headscale address.</p>""" + RESTARTING), "fr": PAGE.format("fr", """<h1>Console déconnectée</h1>
<p>La console est de nouveau disponible à l’adresse de votre Headscale principal.</p>""" + RESTARTING_FR)}
DISCONNECTED_ALONE_PAGE = {"en": PAGE.format("en", """<h1>Console disconnected</h1>
<p>The main Headscale did not answer, so its own console may still be closed. To reopen it, open that app's terminal in Cloudron and run <code>rm /app/data/admin-split.json</code>.</p>""" + RESTARTING), "fr": PAGE.format("fr", """<h1>Console déconnectée</h1>
<p>Le Headscale principal n’a pas répondu : sa propre console est peut-être encore fermée. Pour la rouvrir, ouvrez le terminal de cette autre application dans Cloudron et exécutez <code>rm /app/data/admin-split.json</code>.</p>""" + RESTARTING_FR)}


def origin(value):
    if not isinstance(value, str):
        raise ValueError("origin is missing")
    url = urllib.parse.urlsplit(value)
    if (url.scheme not in ("http", "https") or not url.hostname or url.username or url.password or
            url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("origin must be an HTTP(S) origin without a path")
    # Cloudron supplies HTTPS; HTTP is useful only for an explicitly local development instance.
    if url.scheme != "https" and url.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("a non-local Cloudron origin must use HTTPS")
    try:
        port = url.port
    except ValueError as error:
        raise ValueError("invalid origin port") from error
    host = url.hostname.lower()
    if ":" in host:
        host = "[" + host + "]"
    authority = host + ((":" + str(port)) if port and port != (443 if url.scheme == "https" else 80) else "")
    return url.scheme + "://" + authority


def read_json(path):
    with open(path, encoding="utf-8") as source:
        result = json.load(source)
    if not isinstance(result, dict):
        raise ValueError("configuration must be a JSON object")
    return result


def read_secret(path=SECRET_FILE):
    info = os.stat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise ValueError("relay secret must be a private regular file (mode 600)")
    with open(path, encoding="ascii") as source:
        value = source.read(257).strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", value):
        raise ValueError("relay secret must be 43-128 URL-safe characters")
    return value


def coordination_config():
    # PyYAML is already part of the coordination image; the admin image does
    # not need it. Compare against Headscale's configured URL as well as the
    # Cloudron location, since the former can be customized.
    import yaml

    # While a new console awaits confirmation, the previous one still works.
    data = read_json(COORD_CONFIG if os.path.lexists(COORD_CONFIG) else PENDING_CONFIG)
    if set(data) != {"adminOrigin"}:
        raise ValueError("admin-split.json must contain only adminOrigin")
    admin_origin = origin(data["adminOrigin"])
    try:
        with open(os.environ.get("HEADSCALE_CONFIG", "/app/data/config.yaml"), encoding="utf-8") as source:
            headscale = yaml.safe_load(source)
    except yaml.YAMLError as error:
        raise ValueError("Headscale configuration is invalid") from error
    if not isinstance(headscale, dict):
        raise ValueError("Headscale configuration is invalid")
    if admin_origin in (origin(os.environ["CLOUDRON_APP_ORIGIN"]), origin(headscale.get("server_url"))):
        raise ValueError("the admin and coordination origins must be different")
    return {"admin_origin": admin_origin, "secret": read_secret()}


def admin_config():
    data = read_json(ADMIN_CONFIG)
    if set(data) != {"coordinationAppId"}:
        raise ValueError("admin-console.json must contain only coordinationAppId")
    if not isinstance(data["coordinationAppId"], str):
        raise ValueError("coordinationAppId must be a UUID")
    app_id = str(uuid.UUID(data["coordinationAppId"]))
    if app_id != data["coordinationAppId"].lower():
        raise ValueError("coordinationAppId must be a canonical UUID")
    own_id = str(uuid.UUID(socket.gethostname()))
    proxy_ip = str(ipaddress.ip_address(os.environ["CLOUDRON_PROXY_IP"]))
    return {"upstream_host": app_id, "upstream_port": 8091, "admin_origin": origin(os.environ["CLOUDRON_APP_ORIGIN"]),
            "proxy_ip": proxy_ip, "app_id": own_id, "secret": read_secret()}


def canonical_web_path(target):
    # Do not let a second URL decoder, slash merging or dot-segment cleaning
    # move an apparently allowed request to a different route.
    if not target.startswith("/") or target.startswith("//"):
        return False
    raw_path = target.split("?", 1)[0]
    if re.search(r"%(?![0-9a-fA-F]{2})", raw_path):
        return False
    try:
        path = urllib.parse.unquote(raw_path, errors="strict")
    except UnicodeError:
        return False
    if ("%" in path or "\\" in path or "//" in path or
            any(ord(c) < 32 or ord(c) == 127 for c in path) or
            any(segment in (".", "..") for segment in path.split("/"))):
        return False
    # Encoded slashes are rejected instead of relying on proxy-specific parsing.
    if re.search(r"%2f", raw_path, re.IGNORECASE):
        return False
    return path == "/web" or path.startswith("/web/")


def one_header(headers, name):
    values = headers.get_all(name, [])
    if len(values) > 1:
        raise ValueError("duplicate header")
    return values[0] if values else None


class LimitedHeaders:
    """Bound what an unauthenticated caller can make this process store."""

    def __init__(self, source):
        self.source, self.left = source, MAX_HEADERS

    def readline(self, size=-1):
        line = self.source.readline(self.left + 1 if size < 0 else min(size, self.left + 1))
        self.left -= len(line)
        if self.left < 0:
            raise http.client.HTTPException("request headers are too large")
        return line

    def __getattr__(self, name):
        return getattr(self.source, name)


class RelayServer(ThreadingHTTPServer):
    """Neighbors can reach this port, so it must not exhaust the app's memory."""
    daemon_threads = True

    def __init__(self, *args):
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(*args)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


class RelayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    server_version = "HeadscaleConsole"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(HEADER_DEADLINE)
        self.rfile = LimitedHeaders(self.rfile)

    def handle(self):
        def expire():
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

        self.deadline = threading.Timer(HEADER_DEADLINE, expire)
        self.deadline.daemon = True
        self.deadline.start()
        try:
            super().handle()
        except (http.client.HTTPException, OSError):
            pass
        finally:
            self.deadline.cancel()

    def log_message(self, fmt, *args):
        # Request targets, cookies and secrets must not be written to logs.
        pass

    def reply(self, status, message, headers=None):
        payload = message.encode("utf-8")
        self.send_response(status)
        for name, value in {"Content-Type": "text/plain; charset=utf-8", "Content-Length": str(len(payload)),
                            "Cache-Control": "no-store", **(headers or {})}.items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    def do_GET(self): self.handle_request()
    def do_HEAD(self): self.handle_request()
    def do_POST(self): self.handle_request()
    def do_PUT(self): self.handle_request()
    def do_PATCH(self): self.handle_request()
    def do_DELETE(self): self.handle_request()
    def do_OPTIONS(self): self.handle_request()

    def handle_request(self):
        if self.server.role == "admin" and self.path == "/health" and self.command in ("GET", "HEAD"):
            self.reply(200, "pass")
            return
        if self.server.role == "coordination" and self.path == "/pair" and self.command == "POST":
            self.pair()
            return
        if (self.server.role == "coordination" and self.path == "/release" and self.command == "POST" and
                self.pairing().state() == "single"):
            self.reply(200, "ok")
            return
        if self.server.role == "admin" and self.path == "/" and self.command in ("GET", "HEAD"):
            # Cloudron only identifies users under /web.
            self.reply(302, "", {"Location": "/web/"})
            return
        try:
            config = self.server.config()
        except (OSError, ValueError, TypeError, KeyError, UnicodeError, ImportError):
            self.refuse_configuration()
            return
        try:
            host = one_header(self.headers, "Host")
            request_origin = one_header(self.headers, "Origin")
            length = one_header(self.headers, "Content-Length")
            if one_header(self.headers, "Transfer-Encoding") is not None:
                raise ValueError("unsupported transfer encoding")
            if self.server.role == "coordination":
                supplied = one_header(self.headers, SECRET_HEADER) or ""
                if not hmac.compare_digest(supplied.encode("utf-8"), config["secret"].encode("ascii")):
                    self.reply(403, "Relay authentication required", {REFUSED_HEADER: "1"})
                    return
                self.deadline.cancel()
                if self.path == "/console-origin" and self.command == "POST":
                    self.pairing().move(self.read_json_body(int(length or "0")).get("adminOrigin"))
                    self.reply(200, "ok")
                    return
                if self.path == "/release" and self.command == "POST":
                    self.pairing().undo()
                    self.reply(200, "ok")
                    return
                if host is not None and host.lower() != urllib.parse.urlsplit(config["admin_origin"]).netloc:
                    self.reply(403, "Host denied", {MOVED_HEADER: "1"})
                    return
            if request_origin and request_origin != config["admin_origin"]:
                self.reply(403, "Origin denied")
                return
            if host is None or host.lower() != urllib.parse.urlsplit(config["admin_origin"]).netloc:
                self.reply(403, "Host denied")
                return
            if self.server.role == "admin":
                peer = str(ipaddress.ip_address(self.client_address[0]))
                app_id = one_header(self.headers, "X-App-ID")
                remote_user = one_header(self.headers, "X-Remote-User")
                if peer != config["proxy_ip"] or app_id != config["app_id"] or not (remote_user and remote_user.strip()):
                    self.reply(403, "Cloudron authentication required")
                    return
                self.deadline.cancel()
            if self.server.role == "admin" and self.path == "/web":
                self.reply(302, "", {"Location": "/web/"})
                return
            if not canonical_web_path(self.path):
                self.reply(404, "Not found")
                return
            if self.server.role == "admin" and os.environ.get("HEADSCALE_CONSOLE_ROLE") and self.path == LOCAL_PAGE:
                self.connection_page(request_origin)
                return
            size = int(length or "0")
            if size < 0 or size > MAX_BODY:
                self.reply(413, "Request body too large")
                return
            self.connection.settimeout(30)
            body = self.rfile.read(size) if size else None
            if body is not None and len(body) != size:
                raise ValueError("incomplete request")
            outgoing = {}
            for name in PASS_REQUEST_HEADERS:
                value = one_header(self.headers, name)
                if value is not None:
                    outgoing[name] = value
            outgoing["Host"] = urllib.parse.urlsplit(config["admin_origin"]).netloc
            if self.server.role == "admin":
                outgoing[SECRET_HEADER] = config["secret"]
                target = (config["upstream_host"], config["upstream_port"])
            else:
                target = self.server.local_target
            self.forward(target, outgoing, body)
        except (ValueError, UnicodeError, OverflowError):
            self.reply(400, "Invalid request")
        except (OSError, http.client.HTTPException):
            self.unavailable()

    def refuse_configuration(self):
        if self.server.role == "admin":
            self.reply(503, "Console is not configured")
        else:
            self.reply(503, "Console is not configured", {REFUSED_HEADER: "1"})

    def unavailable(self):
        # A page load gets a way out; API callers keep a plain status.
        if (self.server.role == "admin" and os.environ.get("HEADSCALE_CONSOLE_ROLE") and self.command == "GET" and
                "text/html" in (self.headers.get("Accept") or "")):
            self.reply(302, "", {"Location": LOCAL_PAGE})
            return
        self.reply(502, "Headscale console is unavailable")

    def read_json_body(self, size):
        if not 0 < size <= 4096:
            raise ValueError("invalid request size")
        self.connection.settimeout(10)
        value = json.loads(self.rfile.read(size))
        if not isinstance(value, dict):
            raise ValueError("a JSON object is required")
        return value

    def pairing(self):
        from console_pairing import ConsolePairing

        return ConsolePairing(os.environ["CLOUDRON_APP_ORIGIN"], DATA)

    def pair(self):
        try:
            from console_pairing import PairingError

            size = int(one_header(self.headers, "Content-Length") or "0")
            try:
                status, result = 200, self.pairing().accept(self.read_json_body(size))
            except PairingError as error:
                status, result = error.status, {"message": str(error)}
        except (ValueError, UnicodeError):
            status, result = 400, {"message": "Invalid request"}
        except (OSError, KeyError, ImportError):
            status, result = 503, {"message": "Pairing is unavailable"}
        self.reply(status, json.dumps(result), {"Content-Type": "application/json"})

    def notify(self, path, value=None):
        """Send the main app a message that the relay secret authenticates."""
        config = self.server.config()
        connection = http.client.HTTPConnection(config["upstream_host"], config["upstream_port"], timeout=10)
        try:
            connection.request("POST", path, json.dumps(value or {}),
                               {SECRET_HEADER: config["secret"], "Content-Type": "application/json"})
            return connection.getresponse().status == 200
        finally:
            connection.close()

    def connection_page(self, request_origin):
        # These pages work without the console files, so without its language choice.
        language = "fr" if (self.headers.get("Accept-Language") or "").lower().startswith("fr") else "en"
        if self.command == "POST":
            # Browsers always send Origin with a form post.
            if not request_origin:
                self.reply(403, "Origin required")
                return
            try:
                released = self.notify("/release")
            except (OSError, ValueError, KeyError, http.client.HTTPException):
                released = False
            for path in (ADMIN_CONFIG, SECRET_FILE):
                if os.path.lexists(path):
                    os.unlink(path)
            self.reply(200, (DISCONNECTED_PAGE if released else DISCONNECTED_ALONE_PAGE)[language], HTML_HEADERS)
        elif self.command in ("GET", "HEAD"):
            self.reply(200, CONNECTION_PAGE[language], HTML_HEADERS)
        else:
            self.reply(405, "Method not allowed")

    def forward(self, target, headers, body, retry=True):
        # Reads get the short limit: page reloads during a change would use up the connections.
        slow = self.path.startswith(PACKAGE_API) and self.command not in ("GET", "HEAD")
        connection = http.client.HTTPConnection(*target, timeout=PACKAGE_TIMEOUT[self.server.role] if slow else FORWARD_TIMEOUT)
        try:
            connection.request(self.command, self.path, body=body, headers=headers)
            response = connection.getresponse()
            payload = response.read()
            if self.server.role == "admin" and response.status == 403 and response.getheader(MOVED_HEADER) and retry:
                # Cloudron now serves this console at another address.
                if self.notify("/console-origin", {"adminOrigin": self.server.config()["admin_origin"]}):
                    self.forward(target, headers, body, retry=False)
                    return
            if os.environ.get("HEADSCALE_CONSOLE_ROLE") and response.getheader(REFUSED_HEADER):
                self.unavailable()
                return
            self.send_response(response.status)
            for name, value in response.getheaders():
                if name.lower() not in DROP_RESPONSE_HEADERS:
                    self.send_header(name, value)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)
        finally:
            connection.close()


def main():
    mode = sys.argv[1]
    if mode not in ("coordination", "admin"):
        raise ValueError("unknown relay mode")
    server = RelayServer(("0.0.0.0", 8091 if mode == "coordination" else 8080), RelayHandler)
    server.role = mode
    server.config = coordination_config if mode == "coordination" else admin_config
    server.local_target = ("127.0.0.1", 8092)
    print("Headscale %s relay listening" % mode, flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
