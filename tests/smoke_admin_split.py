#!/usr/bin/env python3
"""Exercise the two local images; no Cloudron server or real data is used."""
import http.client
import json
import os
import socket
import subprocess
import time
import uuid
from pathlib import Path


COORD_IMAGE = os.getenv("COORD_IMAGE", "headscale-admin-split-check:local")
ADMIN_IMAGE = os.getenv("ADMIN_IMAGE", "headscale-console-check:local")
ID = str(uuid.uuid4())
ADMIN_ID = str(uuid.uuid4())
SUFFIX = uuid.uuid4().hex[:12]
NETWORK = "headscale-split-" + SUFFIX
COORD = "hs-coord-" + SUFFIX
ADMIN = "hs-admin-" + SUFFIX
COORD_VOLUME = "hs-coord-data-" + SUFFIX
ADMIN_VOLUME = "hs-admin-data-" + SUFFIX
SECRET = "synthetic_" + "a" * 43


def docker(*args, check=True):
    return subprocess.run(["docker", *args], check=check, text=True, capture_output=True).stdout.strip()


def write(container, name, content, private=False):
    code = "import os,sys; p='/app/data/'+sys.argv[1]; open(p,'w').write(sys.argv[2]); os.chmod(p,int(sys.argv[3],8))"
    docker("exec", "-u", "cloudron", container, "python3", "-c", code, name, content, "600" if private else "644")


def remove(container, name):
    docker("exec", "-u", "cloudron", container, "python3", "-c", "import os,sys; os.unlink('/app/data/'+sys.argv[1])", name)


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def request(port, path, headers=None, method="GET", body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request(method, path, headers=headers or {}, body=body)
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()


def ready(port, container):
    until = time.monotonic() + 55
    while time.monotonic() < until:
        try:
            if request(port, "/health")[0] == 200:
                return
        except OSError:
            pass
        time.sleep(0.5)
    raise AssertionError("service did not become ready: " + docker("logs", container, check=False)[-4000:])


def console_ready(port):
    """On a first start, /health answers before the console key exists."""
    until = time.monotonic() + 30
    while request(port, "/web/api/v1/user")[0] != 200:
        if time.monotonic() > until: raise AssertionError("console API did not become ready")
        time.sleep(0.2)


def assert_eq(actual, expected, message):
    if actual != expected:
        raise AssertionError("%s: expected %r, got %r" % (message, expected, actual))


def check_device_endpoint(port):
    status, payload = request(port, "/key?v=148")
    assert_eq(status, 200, "device coordination endpoint")
    if not json.loads(payload).get("publicKey"):
        raise AssertionError("device coordination public key missing")


def check_neighbor(host):
    """Another container must not reach the console without the reverse proxy."""
    requests = [("GET", path, forged) for forged in ({}, {"X-Forwarded-For": "127.0.0.1", "X-Remote-User": "admin"})
                for path in ("/web", "/web/", "/web/config.js", "/web/api/v1/user", "/WEB/api/v1/user",
                             "//web/api/v1/user", "/%77eb/api/v1/user", "/foo/../web/api/v1/user")]
    requests.append(("POST", "/web/api/v1/user", {"X-Headscale-UI": "1"}))
    probe = """
import http.client, json, sys
host, requests = json.loads(sys.argv[1])
def status(method, path, headers):
    conn = http.client.HTTPConnection(host, 8080, timeout=5)
    conn.request(method, path, body='{"name":"neighbor"}' if method == "POST" else None, headers=headers)
    return conn.getresponse().status
for method, path, headers in requests:
    assert status(method, path, headers) == 403, (method, path, headers)
for path in ("/health", "/key?v=148"):
    assert status("GET", path, {}) == 200, path
"""
    docker("run", "--rm", "--network", NETWORK, "--entrypoint", "python3", COORD_IMAGE,
           "-c", probe, json.dumps([host, requests]))


CONSOLE_VARIANTS = (
    "/WEB", "/WEB/", "/Web/users.html", "/WEB/api/v1/user", "/%57EB/api/v1/user", "/%77eb/api/v1/user",
    "//web/", "//WEB/api/v1/user", "/./web/", "/foo/../web/", "/foo/../WEB/api/v1/user",
    "/web/../WEB/api/v1/user", "/web/x/../../WEB/", "/web/%2e%2e/WEB/", "/web/.%2E/WEB/api/v1/user",
    "/web%2fapi/v1/user", "/%2fweb/", "/WEB?x=/web/", "/WEB/config.js",
)


def check_console_paths(port):
    """Cloudron protects exactly /web, so no other spelling may serve the console."""
    for path in CONSOLE_VARIANTS:
        assert_eq(request(port, path)[0], 404, "other console path " + path)
    for path in ("/web", "/web/", "/web/?next=../x", "/web/users.html", "/web/config.js", "/web/api/v1/user",
                 "/web/api/v1/preauthkey?user=1"):
        assert_eq(request(port, path)[0], 200, "console path " + path)


def check_no_framing(port, headers=None):
    for path in ("/web/", "/web/settings.html", "/web/console.html"):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        connection.request("GET", path, headers=headers or {})
        assert_eq(connection.getresponse().getheader("Content-Security-Policy"), "frame-ancestors 'none'", "framing " + path)
        connection.close()


def main():
    coord_port, admin_port = free_port(), free_port()
    while admin_port == coord_port: admin_port = free_port()
    coord_origin, admin_origin = "http://localhost:%s" % coord_port, "http://localhost:%s" % admin_port
    headers = {"Host": "localhost:%s" % admin_port, "X-App-ID": ADMIN_ID, "X-Remote-User": "synthetic-admin"}
    try:
        docker("network", "create", NETWORK)
        docker("volume", "create", COORD_VOLUME)
        docker("volume", "create", ADMIN_VOLUME)
        gateway = json.loads(docker("network", "inspect", NETWORK))[0]["IPAM"]["Config"][0]["Gateway"]
        docker("run", "-d", "--name", COORD, "--platform", "linux/amd64", "--network", NETWORK,
               "--network-alias", ID, "-p", "127.0.0.1:%s:8080" % coord_port,
               "-e", "CLOUDRON_APP_ORIGIN=" + coord_origin, "-e", "CLOUDRON_PROXY_IP=" + gateway,
               "-v", COORD_VOLUME + ":/app/data", COORD_IMAGE)
        ready(coord_port, COORD)
        assert_eq(request(coord_port, "/web/")[0], 200, "legacy console")
        if request(coord_port, "/api/v1/user")[0] not in (401, 403):
            raise AssertionError("legacy native API did not reach Headscale authentication")
        check_device_endpoint(coord_port)
        console_ready(coord_port)
        check_neighbor(ID)
        check_console_paths(coord_port)
        check_no_framing(coord_port)
        print("Legacy: console present behind the proxy only; native API still authenticated", flush=True)

        write(COORD, "admin-relay-secret", SECRET + "\n", private=True)
        write(COORD, "admin-split.json", json.dumps({"adminOrigin": admin_origin}))
        docker("restart", COORD)
        ready(coord_port, COORD)
        for path in CONSOLE_VARIANTS + ("/web", "/web/", "/w%65b/api/v1/user", "/web%2fapi/v1/user",
                     "/foo/../web/", "/api/v1/user", "/%61pi/v1/user", "/api%2fv1/user"):
            assert_eq(request(coord_port, path)[0], 404, "blocked public " + path)
        check_device_endpoint(coord_port)
        print("Split: public UI/native API blocked including encoded paths; /key?v=148 reachable", flush=True)

        docker("run", "-d", "--name", ADMIN, "--platform", "linux/amd64", "--hostname", ADMIN_ID,
               "--network", NETWORK, "-p", "127.0.0.1:%s:8080" % admin_port,
               "-e", "CLOUDRON_APP_ORIGIN=" + admin_origin, "-e", "CLOUDRON_PROXY_IP=" + gateway,
               "-v", ADMIN_VOLUME + ":/app/data", ADMIN_IMAGE)
        ready(admin_port, ADMIN)
        write(ADMIN, "admin-relay-secret", SECRET + "\n", private=True)
        write(ADMIN, "admin-console.json", json.dumps({"coordinationAppId": ID}))
        # UUID DNS works, but the private Caddy socket refuses a neighbor.
        probe = "import socket; s=socket.socket(); s.settimeout(3); r=s.connect_ex((%r,8092)); s.close(); assert r != 0" % ID
        docker("exec", ADMIN, "python3", "-c", probe)
        inside = docker("exec", COORD, "curl", "-fsS", "-H", "Host: localhost:%s" % admin_port,
                        "http://127.0.0.1:8092/web/")
        if "Headscale" not in inside: raise AssertionError("loopback UI inaccessible")
        for path, caching in (("/web/", "no-cache"), ("/web/package-ui.js", "no-cache"), ("/web/config.js", "no-store")):
            sent = docker("exec", COORD, "curl", "-fsS", "-o", "/dev/null", "-w", "%header{cache-control}",
                          "http://127.0.0.1:8092" + path)
            assert_eq(sent, caching, "browser caching of " + path)
        for path in ("/web/", "/web/api/v1/user"):
            assert_eq(request(admin_port, path, headers)[0], 200, "admin relay " + path)
        check_no_framing(admin_port, headers)
        assert_eq(request(admin_port, "/web/api/v1/user", headers | {"Origin": "http://localhost:1"},
                          "POST", '{}')[0], 403, "foreign origin")
        assert_eq(request(admin_port, "/web/api/v1/apikey", headers | {"Origin": admin_origin},
                          "POST", '{}')[0], 403, "API key mutation")
        probe = ("import http.client; c=http.client.HTTPConnection(%r,8080,timeout=3); "
                 "c.request('GET','/web/api/v1/user',headers=%r); r=c.getresponse(); "
                 "assert r.status==403,r.status") % (ADMIN, headers)
        docker("exec", COORD, "python3", "-c", probe)
        print("Admin: UUID DNS and authenticated relay work; direct neighbor access and port 8092 denied", flush=True)

        js = Path(__file__).with_name("admin-split-browser.cjs")
        if os.environ.get("RUN_BROWSER") == "1":
            env = os.environ | {"ADMIN_ORIGIN": admin_origin, "COORD_ORIGIN": coord_origin, "ADMIN_ID": ADMIN_ID}
            subprocess.run(["node", str(js)], check=True, env=env)

        write(COORD, "admin-split.json", "{invalid")
        docker("restart", COORD); ready(coord_port, COORD)
        assert_eq(request(coord_port, "/web/")[0], 404, "invalid config public UI")
        check_device_endpoint(coord_port)
        assert_eq(request(admin_port, "/web/api/v1/user", headers)[0], 503, "invalid relay config")
        remove(COORD, "admin-split.json")
        docker("exec", "-u", "cloudron", COORD, "python3", "-c",
               "import os; os.symlink('missing-split-config', '/app/data/admin-split.json')")
        docker("restart", COORD); ready(coord_port, COORD)
        assert_eq(request(coord_port, "/web/")[0], 404, "dangling config public UI")
        check_device_endpoint(coord_port)
        remove(COORD, "admin-split.json")
        docker("restart", COORD); ready(coord_port, COORD)
        assert_eq(request(coord_port, "/web/")[0], 200, "legacy UI after rollback")
        print("Fail closed: malformed/dangling config preserves coordination; removal restores legacy", flush=True)
    finally:
        docker("rm", "-f", ADMIN, COORD, check=False)
        docker("network", "rm", NETWORK, check=False)
        docker("volume", "rm", ADMIN_VOLUME, COORD_VOLUME, check=False)


if __name__ == "__main__": main()
