"""Let a second installation of this app serve the console of the first one.

The administrator starts on the new app, approves it on the main app, and is
sent back with a single-use code. The two apps then exchange the relay secret
over Cloudron's internal network. Both consoles work until the new one is
confirmed, so an unfinished setup never locks anyone out.
"""

import hashlib
import hmac
import http.client
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import socket
import threading
import time
import urllib.parse
import uuid

from gateway_settings import private_write


def _load_relay():
    here = Path(__file__).resolve().parent
    path = next(item for item in (here / "admin-relay.py", here / "admin/relay.py") if item.is_file())
    spec = importlib.util.spec_from_file_location("admin_relay_shared", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


relay = _load_relay()
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
LIFETIME = 600
RELAY_PORT = 8091


class PairingError(ValueError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def typed_origin(value):
    """Accept what people type: a hostname, or an address copied from the browser."""
    if not isinstance(value, str) or not value.strip() or len(value) > 300:
        raise PairingError(400, "Enter the address of your main Headscale app")
    value = value.strip()
    if "://" not in value:
        value = "https://" + value
    if not re.fullmatch(r"https?://[A-Za-z0-9.\[\]:-]+(?:[/?#].*)?", value):
        raise PairingError(400, "Enter a valid HTTPS address, such as headscale.example.com")
    try:
        parts = urllib.parse.urlsplit(value)
        return relay.origin(parts.scheme + "://" + parts.netloc)
    except ValueError:
        raise PairingError(400, "Enter a valid HTTPS address, such as headscale.example.com") from None


def canonical_uuid(value):
    if not isinstance(value, str) or str(uuid.UUID(value)) != value.lower():
        raise ValueError("not a canonical UUID")
    return value.lower()


def console_url(origin, **query):
    return origin + "/web/console.html?" + urllib.parse.urlencode(query)


class ConsolePairing:
    lock = threading.Lock()

    def __init__(self, app_origin, data="/app/data", app_id=None, port=RELAY_PORT):
        self.data = Path(data)
        # A direct Docker install may use plain HTTP. It keeps its own console
        # but cannot be paired.
        try:
            self.app_origin, self.pairable = relay.origin(app_origin), True
        except ValueError:
            self.app_origin, self.pairable = str(app_origin).rstrip("/"), False
        self._app_id = app_id
        self.port = port
        self.split = self.data / "admin-split.json"
        self.pending = self.data / "admin-pending.json"
        self.secret = self.data / "admin-relay-secret"
        self.console = self.data / "admin-console.json"
        self.offer = self.data / "console-offer.json"
        self.request = self.data / "console-request.json"

    def app_id(self):
        if not self.pairable:
            raise PairingError(409, "A separate console needs HTTPS on both apps")
        # Cloudron names each container after its app ID.
        try:
            return canonical_uuid(self._app_id or socket.gethostname())
        except ValueError:
            raise PairingError(503, "This app has no Cloudron app ID, so it cannot be paired") from None

    def state(self):
        # A broken or dangling file still means separated: never reopen the console by accident.
        if os.path.lexists(self.split):
            return "separated"
        return "pending" if os.path.lexists(self.pending) else "single"

    def admin_origin(self):
        path = {"separated": self.split, "pending": self.pending}.get(self.state())
        try:
            return relay.origin(relay.read_json(path)["adminOrigin"]) if path else None
        except (OSError, ValueError, KeyError):
            return None

    def allowed_origins(self):
        state, admin = self.state(), self.admin_origin()
        origins = {self.app_origin} if state != "separated" else set()
        return origins | ({admin} if admin else set())

    def status(self, via_console):
        return {"state": self.state(), "consoleOrigin": self.admin_origin(), "appOrigin": self.app_origin,
                "viaConsole": via_console}

    def check_identity(self, app_id, remote_user):
        # The console trusts these two headers once it is alone behind Cloudron.
        # Check them now, while this app can still explain what is wrong.
        if app_id != self.app_id() or not (remote_user or "").strip():
            raise PairingError(409, "Cloudron did not identify the signed-in user. Open this page from the Cloudron dashboard")

    def read_ticket(self, path, message, status=409):
        try:
            ticket = relay.read_json(path)
            if ticket["expires"] > time.time():
                return ticket
        except (OSError, ValueError, KeyError, TypeError):
            pass
        raise PairingError(status, message)

    def start(self, payload, has_machines):
        """On the new app: remember which Headscale it should serve."""
        self.app_id()
        target = typed_origin(payload.get("coordinationOrigin"))
        if target == self.app_origin:
            raise PairingError(400, "Enter the address of your other Headscale app, not this one")
        if self.state() != "single":
            raise PairingError(409, "This app already has a separate console")
        if has_machines:
            raise PairingError(409, "This Headscale already has machines. Use a new installation as the console")
        state = secrets.token_urlsafe(32)
        private_write(self.request, json.dumps({"coordinationOrigin": target, "state": state,
                                                "expires": time.time() + LIFETIME}))
        return {"url": console_url(target, request=state + "." + self.app_origin)}

    def authorize(self, payload):
        """On the main app: approve the displayed console and issue a single-use code."""
        try:
            admin = relay.origin(payload.get("console"))
        except ValueError:
            raise PairingError(400, "The console address is not valid") from None
        state = payload.get("state")
        if not isinstance(state, str) or not TOKEN.fullmatch(state):
            raise PairingError(400, "Start again from the new app")
        if admin == self.app_origin:
            raise PairingError(400, "The console must be a different app")
        if self.state() == "separated":
            raise PairingError(409, "This Headscale already has a separate console")
        code = secrets.token_urlsafe(32)
        app_id = self.app_id()
        private_write(self.offer, json.dumps({"codeHash": hashlib.sha256(code.encode()).hexdigest(),
                                              "adminOrigin": admin, "expires": time.time() + LIFETIME}))
        return {"url": console_url(admin, app=app_id, code=code, state=state)}

    def accept(self, payload):
        """On the main app, over the internal network: exchange the code for the relay secret."""
        denied = PairingError(403, "This authorization expired or was already used. Start again from the new app")
        if not isinstance(payload, dict):
            raise denied
        code, secret = payload.get("code"), payload.get("secret")
        if not all(isinstance(value, str) and TOKEN.fullmatch(value) for value in (code, secret)):
            raise denied
        with self.lock:
            offer = self.read_ticket(self.offer, str(denied), 403)
            if (self.state() == "separated" or payload.get("console") != offer.get("adminOrigin") or
                    not hmac.compare_digest(hashlib.sha256(code.encode()).hexdigest(), str(offer.get("codeHash")))):
                raise denied
            self.offer.unlink()
            self.pending.unlink(missing_ok=True)
            private_write(self.secret, secret + "\n")
            private_write(self.pending, json.dumps({"adminOrigin": offer["adminOrigin"]}))
        return {"appOrigin": self.app_origin}

    def complete(self, payload):
        """On the new app: redeem the code. Returns the step that turns it into a console."""
        expired = "This setup expired. Start again from this app"
        request = self.read_ticket(self.request, expired)
        state, code = payload.get("state"), payload.get("code")
        if not isinstance(state, str) or not hmac.compare_digest(state.encode(), str(request.get("state")).encode()):
            raise PairingError(409, expired)
        try:
            main_app = canonical_uuid(payload.get("app"))
        except ValueError:
            raise PairingError(400, expired) from None
        if not isinstance(code, str) or not TOKEN.fullmatch(code):
            raise PairingError(400, expired)
        secret = secrets.token_urlsafe(32)
        connection = http.client.HTTPConnection(main_app, self.port, timeout=15)
        try:
            connection.request("POST", "/pair", json.dumps({"code": code, "console": self.app_origin, "secret": secret}),
                               {"Content-Type": "application/json"})
            response = connection.getresponse()
            reply = json.loads(response.read(65536))
            status = response.status
        except (OSError, ValueError, http.client.HTTPException):
            raise PairingError(502, "The main Headscale did not answer. Both apps must run on the same Cloudron, "
                                    "with the same version") from None
        finally:
            connection.close()
        if status != 200:
            raise PairingError(409, reply.get("message") or expired)
        if reply.get("appOrigin") != request["coordinationOrigin"]:
            raise PairingError(409, "Another app answered. Enter the main address shown in Cloudron for your Headscale app")
        private_write(self.secret, secret + "\n")
        self.request.unlink(missing_ok=True)
        # The supervisor switches roles when this file appears, so write it
        # only after the browser has its answer.
        return lambda: private_write(self.console, json.dumps({"coordinationAppId": main_app}))

    def finish(self, via_console):
        """Close the console on the main address. Only a request through the new one can do it."""
        with self.lock:
            if self.state() == "separated":
                return
            admin = self.admin_origin()
            if self.state() != "pending" or not admin:
                raise PairingError(409, "No new console is waiting for confirmation")
            if not via_console:
                raise PairingError(409, "Open the new console and finish the setup there")
            private_write(self.split, json.dumps({"adminOrigin": admin}))
            self.pending.unlink(missing_ok=True)

    def undo(self):
        """Serve the console from the main address again and revoke the other app."""
        with self.lock:
            for path in (self.split, self.pending, self.offer, self.secret):
                path.unlink(missing_ok=True)

    def move(self, origin):
        """The paired console, proven by the relay secret, changed its address."""
        admin = relay.origin(origin)
        if admin == self.app_origin:
            raise ValueError("the console must keep its own address")
        with self.lock:
            path = {"separated": self.split, "pending": self.pending}[self.state()]
            private_write(path, json.dumps({"adminOrigin": admin}))
