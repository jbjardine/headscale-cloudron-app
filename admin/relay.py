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
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DATA = "/app/data"
SECRET_FILE = DATA + "/admin-relay-secret"
COORD_CONFIG = DATA + "/admin-split.json"
ADMIN_CONFIG = DATA + "/admin-console.json"
MAX_BODY = 1024 * 1024
PASS_REQUEST_HEADERS = ("Accept", "Content-Type", "Origin", "X-Headscale-UI")
DROP_RESPONSE_HEADERS = {"connection", "content-length", "transfer-encoding", "keep-alive", "upgrade",
                         "proxy-authenticate", "proxy-authorization", "trailer", "set-cookie"}
SECRET_HEADER = "X-Headscale-Relay-Secret"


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

    data = read_json(COORD_CONFIG)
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


class RelayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    server_version = "HeadscaleConsole"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def log_message(self, fmt, *args):
        # Request targets, cookies and secrets must not be written to logs.
        pass

    def reply(self, status, message, headers=None):
        payload = message.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        for name, value in (headers or {}).items():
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
        try:
            config = self.server.config()
        except (OSError, ValueError, TypeError, KeyError, UnicodeError, ImportError):
            self.reply(503, "Console is not configured")
            return
        try:
            host = one_header(self.headers, "Host")
            request_origin = one_header(self.headers, "Origin")
            length = one_header(self.headers, "Content-Length")
            if one_header(self.headers, "Transfer-Encoding") is not None:
                raise ValueError("unsupported transfer encoding")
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
            else:
                supplied = one_header(self.headers, SECRET_HEADER) or ""
                if not hmac.compare_digest(supplied.encode("utf-8"), config["secret"].encode("ascii")):
                    self.reply(403, "Relay authentication required")
                    return
            if self.server.role == "admin" and self.path in ("/", "/web"):
                self.reply(302, "", {"Location": "/web/"})
                return
            if not canonical_web_path(self.path):
                self.reply(404, "Not found")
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
            self.reply(502, "Headscale console is unavailable")

    def forward(self, target, headers, body):
        connection = http.client.HTTPConnection(*target, timeout=30)
        try:
            connection.request(self.command, self.path, body=body, headers=headers)
            response = connection.getresponse()
            payload = response.read()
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
    if mode == "coordination-origin":
        print(coordination_config()["admin_origin"])
        return
    if mode == "coordination" and not os.path.exists(COORD_CONFIG):
        return
    if mode not in ("coordination", "admin"):
        raise ValueError("unknown relay mode")
    server = ThreadingHTTPServer(("0.0.0.0", 8091 if mode == "coordination" else 8080), RelayHandler)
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
