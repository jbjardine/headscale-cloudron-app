#!/usr/bin/env python3
"""Update an existing install from the published image to the new one, and back.

Cloudron replaces the container and keeps /app/data. Only disposable volumes
and synthetic data are used.
"""
import datetime as dt
import hashlib
import http.client
import json
import os
import socket
import subprocess
import time
import uuid
from pathlib import Path


NEW_IMAGE = os.getenv("NEW_IMAGE", "headscale-cloudron-app:candidate")
OLD_IMAGE = os.getenv("OLD_IMAGE", "ghcr.io/jbjardine/headscale-cloudron-app:v0.29.9-2")
MANIFEST = Path(__file__).resolve().parents[1] / "CloudronManifest.json"
SUFFIX = uuid.uuid4().hex[:12]
NETWORK = "headscale-upgrade-" + SUFFIX
BACKUP = "config.yaml.before-cloudron-derp"
BACKUP_TEXT = "# Copy left by the old package\nserver_url: https://old.example\n"
# The old default rule, but written by hand: the comments make it the user's file.
HAND_WRITTEN = """// Home network, reviewed by hand – keep.
{
  /* Everyone may reach everything for now. */
  "acls": [
    {"action": "accept", "src": ["*"], "dst": ["*:*"]}, // trailing commas too
  ],
}
"""
WRITE = "import os,sys; p='/app/data/'+sys.argv[1]; open(p,'w',encoding='utf-8').write(sys.argv[2]); os.chmod(p,int(sys.argv[3],8))"
EDIT_CONFIG = """
import os
path = "/app/data/config.yaml"
text = open(path).read()
assert text.count("\\nlog:\\n  level: info\\n") == 1, "unexpected log section"
with open(path, "w") as handle:
    handle.write(text.replace("\\nlog:\\n  level: info\\n", "\\n# Edited by hand\\nlog:\\n  level: warn  # less noise\\n"))
os.chmod(path, 0o644)
"""
READ_CONFIG = "import json,yaml; print(json.dumps(yaml.safe_load(open('/app/data/config.yaml'))))"


def docker(*args, check=True, text=True):
    result = subprocess.run(["docker", *args], capture_output=True)
    if check and result.returncode:
        raise AssertionError("docker %s failed: %s" % (args[0], result.stderr.decode(errors="replace")[-2000:]))
    return result.stdout.decode(errors="replace").strip() if text else result.stdout


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def assert_eq(actual, expected, message):
    if actual != expected:
        raise AssertionError("%s: expected %r, got %r" % (message, expected, actual))


class App:
    """One Cloudron app: its address and volume outlive its container."""

    def __init__(self, role, gateway):
        self.name = "hs-upgrade-%s-%s" % (role, SUFFIX)
        self.volume = self.name + "-data"
        self.port = free_port()
        self.gateway = gateway
        docker("volume", "create", self.volume)

    def deploy(self, image):
        docker("stop", self.name, check=False)
        docker("rm", "-f", self.name, check=False)
        docker("run", "-d", "--name", self.name, "--platform", "linux/amd64", "--network", NETWORK,
               "-p", "127.0.0.1:%s:8080" % self.port, "-e", "CLOUDRON=1", "-e", "DERP_PORT=3479",
               "-e", "CLOUDRON_APP_ORIGIN=http://localhost:%s" % self.port,
               "-e", "CLOUDRON_PROXY_IP=" + self.gateway, "-v", self.volume + ":/app/data", image)
        self.ready()

    def restart(self):
        docker("restart", self.name)
        self.ready()

    def remove(self):
        docker("rm", "-f", self.name, check=False)
        docker("volume", "rm", self.volume, check=False)

    def request(self, path, method="GET", payload=None, timeout=10):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            body = None if payload is None else json.dumps(payload)
            conn.request(method, path, body, {"Content-Type": "application/json", "X-Headscale-UI": "1"})
            response = conn.getresponse()
            return response.status, response.read()
        finally:
            conn.close()

    def api(self, path, method="GET", payload=None, timeout=10):
        status, body = self.request("/web/api/v1/" + path, method, payload, timeout)
        if status != 200:
            raise AssertionError("%s %s: HTTP %s %s" % (method, path, status, body[:500]))
        return json.loads(body)

    def ready(self):
        until = time.monotonic() + 60
        while time.monotonic() < until:
            try:
                if all(self.request(path)[0] == 200 for path in ("/health", "/web/api/v1/user")):
                    return
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(0.5)
        logs = subprocess.run(["docker", "logs", "--tail", "60", self.name], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        raise AssertionError("service did not become ready: " + logs.stdout.decode(errors="replace"))

    def write(self, name, content, mode):
        docker("exec", "-u", "cloudron", self.name, "python3", "-c", WRITE, name, content, mode)

    def read(self, name):
        return docker("exec", self.name, "cat", "/app/data/" + name, text=False)

    def mode(self, name):
        return docker("exec", self.name, "stat", "-c", "%a", "/app/data/" + name)

    def facts(self):
        """What an update must never change. Secrets are only kept as digests."""
        users = [{key: user.get(key) for key in ("id", "name", "createdAt")} for user in self.api("user")["users"]]
        keys = [{"user": key["user"]["id"], **{name: key.get(name) for name in ("id", "expiration", "reusable")}}
                for user in users for key in self.api("preauthkey?user=" + user["id"])["preAuthKeys"]]
        status, public_key = self.request("/key?v=148")
        assert_eq(status, 200, "device coordination endpoint")
        return {"users": users, "enrollment keys": keys, "policy": self.read("acl.hujson"),
                "noise key": hashlib.sha256(self.read("noise_private.key")).hexdigest(),
                "console API key": hashlib.sha256(self.read("ui_apikey")).hexdigest(),
                "public key": json.loads(public_key)["publicKey"]}

    def check_facts(self, expected, when):
        actual = self.facts()
        for name in expected:
            assert_eq(actual[name], expected[name], "%s %s" % (name, when))
        assert_eq(self.request("/web/")[0], 200, "console " + when)


def prepare(app):
    """Use the old version as its owner would."""
    app.deploy(OLD_IMAGE)
    print("Old version: " + app.api("package/info")["version"], flush=True)
    first, second = (app.api("user", "POST", {"name": name})["user"]["id"] for name in ("upgrade-first", "upgrade-second"))
    expiration = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=7)).isoformat()
    app.api("preauthkey", "POST", {"user": first, "expiration": expiration, "reusable": True, "ephemeral": False})
    policy = {"groups": {"group:family": ["upgrade-first@", "upgrade-second@"]},
              "acls": [{"action": "accept", "src": ["group:family"], "dst": ["100.64.0.10:22,443"]}]}
    revision = app.api("package/policy")["revision"]
    saved = app.api("package/policy", "PUT", {"revision": revision, "document": policy}, timeout=90)
    assert_eq(saved["document"], policy, "saved policy")

    docker("exec", "-u", "cloudron", app.name, "python3", "-c", EDIT_CONFIG)
    app.write(BACKUP, BACKUP_TEXT, "644")
    app.restart()
    facts, config = app.facts(), app.read("config.yaml")
    assert_eq(({user["id"] for user in facts["users"]}, len(facts["enrollment keys"])), ({first, second}, 1), "prepared data")
    assert_eq(json.loads(facts["policy"]), policy, "policy file")
    for edit in (b"\n# Edited by hand\n", b"\n  level: warn  # less noise\n"):
        assert edit in config, "the old version lost a config.yaml edit"
    for name in ("config.yaml", BACKUP):
        assert_eq(app.mode(name), "644", "mode before the update: " + name)
    return facts, config, policy


def check_update(app, facts, config, policy):
    app.deploy(NEW_IMAGE)
    app.check_facts(facts, "after the update")
    assert_eq(app.api("package/policy")["document"], policy, "policy shown after the update")
    assert_eq(app.read("config.yaml"), config, "config.yaml after the update")
    assert_eq(app.read(BACKUP), BACKUP_TEXT.encode(), "config.yaml copy after the update")
    parsed = json.loads(docker("exec", app.name, "python3", "-c", READ_CONFIG))
    assert_eq(parsed["prefixes"].get("v6"), "fd7a:115c:a1e0::/48", "IPv6 prefix")
    assert_eq(parsed["derp"]["server"]["enabled"], False, "DERP in config.yaml")
    assert_eq(app.api("package/info")["version"], json.loads(MANIFEST.read_text())["version"], "package version")
    relay, versions = app.api("package/relay"), app.api("package/ip-versions")
    assert_eq((relay["editable"], relay.get("enabled")), (True, False), "relay settings %r" % relay)
    assert_eq((versions["editable"], versions.get("ipv6")), (True, True), "IP version settings %r" % versions)
    # Both files may hold an OIDC client secret.
    for name in ("config.yaml", BACKUP):
        assert_eq(app.mode(name), "600", "mode after the update: " + name)


def main():
    apps = []
    try:
        docker("network", "create", NETWORK)
        # Requests from this machine arrive from the gateway, as from Cloudron's proxy.
        gateway = json.loads(docker("network", "inspect", NETWORK))[0]["IPAM"]["Config"][0]["Gateway"]
        apps.append(App("main", gateway))
        facts, config, policy = prepare(apps[0])
        check_update(apps[0], facts, config, policy)
        print("Update: users, keys, policy, identity and config.yaml kept; private modes; settings available", flush=True)
        apps[0].deploy(OLD_IMAGE)
        apps[0].check_facts(facts, "after going back")
        print("Way back: the old version still runs on the same data", flush=True)

        apps.append(App("acl", gateway))
        docker("run", "--rm", "--platform", "linux/amd64", "--entrypoint", "python3", "-v", apps[1].volume + ":/app/data",
               OLD_IMAGE, "-c", WRITE, "acl.hujson", HAND_WRITTEN, "644")
        for image, when in ((OLD_IMAGE, "on the old version"), (NEW_IMAGE, "after the update")):
            apps[1].deploy(image)
            assert_eq(apps[1].read("acl.hujson"), HAND_WRITTEN.encode(), "hand-written policy " + when)
            assert_eq(apps[1].api("policy")["policy"], HAND_WRITTEN, "policy in use " + when)
        print("Hand-written policy: byte-identical and in use after the update", flush=True)
    finally:
        for app in apps:
            app.remove()
        docker("network", "rm", NETWORK, check=False)


if __name__ == "__main__": main()
