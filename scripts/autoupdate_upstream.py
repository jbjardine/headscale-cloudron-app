#!/usr/bin/env python3
import argparse
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = ROOT / "Dockerfile"
MANIFEST = ROOT / "CloudronManifest.json"
VERSIONS = ROOT / "CloudronVersions.json"
CHANGELOG = ROOT / "CHANGELOG.md"
README = ROOT / "README.md"
STATE = ROOT / ".github" / "upstream-state.json"
GATEWAY = ROOT / "gateway"
IMAGE_NAME = "ghcr.io/jbjardine/headscale-cloudron-app"
HEADSCALE_VERSION_RE = re.compile(r"\d+\.\d+\.\d+")
HEADSCALE_UI_VERSION_RE = re.compile(r"\d{4}\.\d{2}\.\d{2}")
# Versions before 1.0.0 were the Headscale version followed by a package number.
PACKAGE_VERSION_RE = re.compile(r"(\d+)\.(\d+)\.(\d+)(?:-(\d+))?")
SHA256_RE = re.compile(r"[0-9a-f]{64}")
INLINED_FIELDS = ("description", "postInstallMessage")
LISTING_FIELDS = ("description", "tagline", "postInstallMessage", "checklist", "documentationUrl", "tags", "mediaLinks")


def require_match(name, value, pattern):
    if not pattern.fullmatch(value):
        raise SystemExit(f"Unexpected {name}: {value!r}")
    return value


def request_json(url, *, headers=None):
    request_headers = {"User-Agent": "headscale-cloudron-autoupdate"}
    if headers:
        request_headers.update(headers)
    req = urllib.request.Request(url, headers=request_headers)
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.load(resp)


def request_bytes(url, *, headers=None):
    request_headers = {"User-Agent": "headscale-cloudron-autoupdate"}
    if headers:
        request_headers.update(headers)
    req = urllib.request.Request(url, headers=request_headers)
    with urllib.request.urlopen(req, timeout=120) as resp:
        return resp.read()


def github_headers():
    headers = {"Accept": "application/vnd.github+json"}
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def latest_github_release(repo):
    release = request_json(
        f"https://api.github.com/repos/{repo}/releases/latest",
        headers=github_headers(),
    )
    if release.get("prerelease") or release.get("draft"):
        raise SystemExit(f"Refusing a draft or prerelease from {repo}")
    return release


def tailscale_latest():
    release = latest_github_release("tailscale/tailscale")
    version = require_match("Tailscale version", release["tag_name"].removeprefix("v"), HEADSCALE_VERSION_RE)
    module = request_bytes(f"https://raw.githubusercontent.com/tailscale/tailscale/v{version}/go.mod").decode()
    match = re.search(r"^go ([0-9.]+)$", module, re.MULTILINE)
    if not match:
        raise SystemExit("Could not determine the Tailscale Go toolchain requirement")
    return {"version": version, "go_version": require_match("Go version", match[1], HEADSCALE_VERSION_RE)}


def gateway_go_version(module, required):
    current = re.search(r"^go ([0-9.]+)$", module, re.MULTILINE)
    if not current:
        raise SystemExit("Missing gateway Go version")
    return max(current[1], required, key=lambda version: tuple(map(int, version.split("."))))


def refuse_downgrade(label, current, candidate):
    if tuple(map(int, candidate.split("."))) < tuple(map(int, current.split("."))):
        raise SystemExit(f"Refusing to downgrade {label} from {current} to {candidate}")


def asset_digest(asset):
    digest = asset.get("digest") or ""
    if digest.startswith("sha256:"):
        return require_match("asset SHA256", digest.split(":", 1)[1], SHA256_RE)

    data = request_bytes(asset["browser_download_url"], headers=github_headers())
    return require_match("asset SHA256", hashlib.sha256(data).hexdigest(), SHA256_RE)


def headscale_latest(current):
    """Newest stable release of the packaged series.

    A new series can drop settings and migrate the database without a way
    back, so moving to it takes a pull request.
    """
    releases = {}
    for release in request_json("https://api.github.com/repos/juanfont/headscale/releases?per_page=100", headers=github_headers()):
        number = release["tag_name"].removeprefix("v")
        if HEADSCALE_VERSION_RE.fullmatch(number) and not release.get("prerelease") and not release.get("draft"):
            releases[tuple(map(int, number.split(".")))] = release
    series = tuple(map(int, current.split(".")))[:2]
    candidates = [key for key in releases if key[:2] == series]
    if not candidates:
        raise SystemExit(f"No stable Headscale release found for {series[0]}.{series[1]}")
    if max(releases)[:2] > series:
        print(f"::warning::Headscale {'.'.join(map(str, max(releases)))} is available. Update to a new series by pull request.")
    version = ".".join(map(str, max(candidates)))
    release = releases[max(candidates)]
    asset_name = f"headscale_{version}_linux_amd64"
    for asset in release.get("assets", []):
        if asset["name"] == asset_name:
            return {
                "version": version,
                "sha256": asset_digest(asset),
            }
    raise SystemExit(f"Missing Headscale release asset: {asset_name}")


def headscale_ui_latest():
    release = latest_github_release("gurucomputing/headscale-ui")
    version = require_match("Headscale UI version", release["tag_name"], HEADSCALE_UI_VERSION_RE)
    for asset in release.get("assets", []):
        if asset["name"] == "headscale-ui.zip":
            return {
                "version": version,
                "sha256": asset_digest(asset),
            }
    raise SystemExit("Missing headscale-ui.zip release asset")


def dockerhub_alpine_tags():
    tags = []
    url = "https://hub.docker.com/v2/repositories/library/alpine/tags?page_size=100"
    while url:
        data = request_json(url)
        for result in data.get("results", []):
            name = result.get("name", "")
            if re.fullmatch(r"3\.\d+", name):
                tags.append(name)
        url = data.get("next")
    if not tags:
        raise SystemExit("No Alpine 3.x Docker Hub tags found")
    return tags


def latest_alpine_tag():
    return max(dockerhub_alpine_tags(), key=lambda value: tuple(map(int, value.split("."))))


def alpine_digest(tag):
    token_url = "https://auth.docker.io/token?" + urllib.parse.urlencode(
        {
            "service": "registry.docker.io",
            "scope": "repository:library/alpine:pull",
        }
    )
    token = request_json(token_url)["token"]
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": (
            "application/vnd.oci.image.index.v1+json, "
            "application/vnd.docker.distribution.manifest.list.v2+json"
        ),
    }
    req = urllib.request.Request(
        f"https://registry-1.docker.io/v2/library/alpine/manifests/{tag}",
        headers={"User-Agent": "headscale-cloudron-autoupdate", **headers},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        digest = resp.headers.get("Docker-Content-Digest")
    if not digest:
        raise SystemExit(f"Could not resolve alpine:{tag} digest")
    return digest


def read_json(path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def parse_dockerfile():
    text = DOCKERFILE.read_text(encoding="utf-8")
    patterns = {
        "alpine": r"^FROM alpine:(?P<value>\S+)",
        "headscale_version": r"HEADSCALE_VERSION=(?P<value>\S+)",
        "headscale_sha256": r"HEADSCALE_SHA256=(?P<value>[0-9a-f]+)",
        "headscale_ui_version": r"HEADSCALE_UI_VERSION=(?P<value>\S+)",
        "headscale_ui_sha256": r"HEADSCALE_UI_SHA256=(?P<value>[0-9a-f]+)",
    }
    values = {}
    for key, pattern in patterns.items():
        match = re.search(pattern, text, flags=re.MULTILINE)
        if not match:
            raise SystemExit(f"Could not parse {key} from Dockerfile")
        values[key] = match.group("value").rstrip(" \\")
    return text, values


def replace_docker_value(text, name, value):
    return re.sub(rf"({name}=)\S+", rf"\g<1>{value}", text)


def version_key(version):
    match = PACKAGE_VERSION_RE.fullmatch(version)
    if not match:
        raise SystemExit(f"Unsupported package version format: {version}")
    return tuple(int(part or 0) for part in match.groups())


def next_package_version(current):
    major, minor, patch, legacy = version_key(current)
    if legacy:
        raise SystemExit(f"{current} uses the old numbering; stage 1.0.0 or later by pull request")
    return f"{major}.{minor}.{patch + 1}"


def inline_file(field, value):
    if not value.startswith("file://"):
        return value
    name = value.removeprefix("file://")
    path = ROOT / name
    if not path.resolve().is_relative_to(ROOT.resolve()):
        raise SystemExit(f"{field} file is outside the repository: {name}")
    if path.is_symlink() or not path.is_file():
        raise SystemExit(f"{field} file is missing or not a regular file: {name}")
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as error:
        raise SystemExit(f"{field} file is not valid UTF-8: {name}") from error
    if not text.strip():
        raise SystemExit(f"{field} file is empty: {name}")
    return text


def inline_manifest(manifest):
    # Cloudron servers read the catalog alone, so it cannot reference local files.
    return {key: inline_file(key, value) if key in INLINED_FIELDS else value for key, value in manifest.items()}


def catalog_manifest(manifest, version, upstream_version, changelog):
    data = {key: value for key, value in inline_manifest(manifest).items() if key != "icon"}
    data["version"] = version
    data["upstreamVersion"] = upstream_version
    data["changelog"] = changelog
    data["dockerImage"] = f"{IMAGE_NAME}:v{version}"
    return data


def cloudron_date():
    now = dt.datetime.now(dt.timezone.utc)
    return now.strftime("%a, %d %b %Y 00:00:00 GMT")


def today():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")


def load_state():
    if not STATE.exists():
        return {}
    return read_json(STATE)


def write_outputs(path, values):
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        for key, value in values.items():
            value = str(value)
            if "\n" in value:
                handle.write(f"{key}<<EOF\n{value}\nEOF\n")
            else:
                handle.write(f"{key}={value}\n")


def changelog_heading(version):
    return rf"^## {re.escape(version)}(?![\w.-])[^\n]*\n+"


def changelog_section(changelog, version):
    section = re.search(changelog_heading(version) + r"(.*?)(?=^## |\Z)", changelog, flags=re.MULTILINE | re.DOTALL)
    return section[1].strip() if section else ""


def go_mod_tidy():
    command = ["go", "mod", "tidy"]
    for attempt in range(3):
        result = subprocess.run(command, cwd=GATEWAY, stderr=subprocess.PIPE, text=True)
        diagnostic = result.stderr
        sys.stderr.write(diagnostic)
        if result.returncode == 0:
            return

        # Retry the observed module-proxy HTTP/2 transport failure, never an
        # integrity error, and keep the normal Go verification settings.
        transport_error = any(
            'https://proxy.golang.org/' in line
            and 'stream error:' in line
            and 'INTERNAL_ERROR; received from peer' in line
            for line in diagnostic.splitlines()
        )
        integrity_error = any(
            marker in diagnostic.lower()
            for marker in ("checksum mismatch", "security error", "verifying module", "x509:")
        )
        if attempt == 2 or not transport_error or integrity_error:
            result.check_returncode()

        delay = 2 ** (attempt + 1)
        print(f"Go module proxy transport error; retrying in {delay}s.", file=sys.stderr, flush=True)
        time.sleep(delay)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--github-output", default=os.environ.get("GITHUB_OUTPUT"))
    args = parser.parse_args()

    docker_text, current = parse_dockerfile()
    manifest = read_json(MANIFEST)
    versions = read_json(VERSIONS)
    state = load_state()
    require_match("current package version", manifest["version"], PACKAGE_VERSION_RE)
    old_version = manifest["version"]
    changelog = CHANGELOG.read_text(encoding="utf-8")
    # A merged pull request stages a release by raising the manifest version.
    # The catalog lists it only here, once the release is being prepared.
    pending = old_version not in versions["versions"]
    if pending and not changelog_section(changelog, old_version):
        raise SystemExit(f"CHANGELOG.md has no entry for {old_version}")

    headscale = headscale_latest(current["headscale_version"])
    ui = headscale_ui_latest()
    tailscale = tailscale_latest()
    gateway_module = (GATEWAY / "go.mod").read_text()
    current_tailscale = re.search(r"tailscale.com v([0-9.]+)", gateway_module)[1]
    refuse_downgrade("Headscale", current["headscale_version"], headscale["version"])
    refuse_downgrade("Headscale UI", current["headscale_ui_version"], ui["version"])
    refuse_downgrade("Tailscale", current_tailscale, tailscale["version"])
    alpine_tag = latest_alpine_tag()
    alpine_tag_digest = alpine_digest(alpine_tag)
    current_alpine_digest = alpine_digest(current["alpine"])

    reasons = []
    new_docker_text = docker_text
    target_headscale_version = current["headscale_version"]

    if tailscale["version"] != current_tailscale:
        reasons.append(f"Update the official Tailscale gateway SDK to {tailscale['version']}.")
        builder = gateway_go_version(gateway_module, tailscale["go_version"])
        subprocess.run(["go", "mod", "edit", f"-require=tailscale.com@v{tailscale['version']}", f"-go={builder}"], cwd=GATEWAY, check=True)
        go_mod_tidy()
        new_docker_text = re.sub(r"^FROM golang:\S+ AS gateway-build$", f"FROM golang:{builder}-alpine AS gateway-build", new_docker_text, flags=re.MULTILINE)

    if headscale["version"] != current["headscale_version"]:
        target_headscale_version = headscale["version"]
        reasons.append(f"Bump upstream Headscale to {headscale['version']}.")
        new_docker_text = replace_docker_value(new_docker_text, "HEADSCALE_VERSION", headscale["version"])
        new_docker_text = replace_docker_value(new_docker_text, "HEADSCALE_SHA256", headscale["sha256"])
    elif headscale["sha256"] != current["headscale_sha256"]:
        reasons.append(f"Refresh Headscale {headscale['version']} SHA256.")
        new_docker_text = replace_docker_value(new_docker_text, "HEADSCALE_SHA256", headscale["sha256"])

    if ui["version"] != current["headscale_ui_version"]:
        reasons.append(f"Update bundled Headscale UI to {ui['version']}.")
        new_docker_text = replace_docker_value(new_docker_text, "HEADSCALE_UI_VERSION", ui["version"])
        new_docker_text = replace_docker_value(new_docker_text, "HEADSCALE_UI_SHA256", ui["sha256"])
    elif ui["sha256"] != current["headscale_ui_sha256"]:
        reasons.append(f"Refresh Headscale UI {ui['version']} SHA256.")
        new_docker_text = replace_docker_value(new_docker_text, "HEADSCALE_UI_SHA256", ui["sha256"])

    if alpine_tag != current["alpine"]:
        reasons.append(f"Move base image to Alpine {alpine_tag}.")
        new_docker_text = re.sub(r"^FROM alpine:\S+", f"FROM alpine:{alpine_tag}", new_docker_text, flags=re.MULTILINE)
    elif state.get("alpine_digest") and state.get("alpine_digest") != current_alpine_digest:
        reasons.append(f"Rebuild for updated alpine:{current['alpine']} digest.")

    if not reasons and not pending:
        write_outputs(args.github_output, {"changed": "false", "tag": f"v{old_version}"})
        print("No upstream updates found.")
        return 0

    new_version = old_version if pending else next_package_version(old_version)
    tag = f"v{new_version}"

    DOCKERFILE.write_text(new_docker_text, encoding="utf-8")

    manifest["version"] = new_version
    manifest["upstreamVersion"] = target_headscale_version
    write_json(MANIFEST, manifest)

    heading = f"## {new_version} - {today()}\n\n"
    additions = "".join(f"- {reason}\n" for reason in reasons)
    if pending:
        changelog = re.sub(changelog_heading(old_version), lambda _: heading + additions, changelog, count=1, flags=re.MULTILINE)
    else:
        changelog = changelog.replace("# Changelog\n\n", f"# Changelog\n\n{heading}{additions}\n", 1)
    CHANGELOG.write_text(changelog, encoding="utf-8")

    entry = {
        "manifest": catalog_manifest(manifest, new_version, target_headscale_version, changelog_section(changelog, new_version)),
        "creationDate": cloudron_date(),
        "ts": cloudron_date(),
        "publishState": "published",
    }
    versions["versions"] = {new_version: entry, **versions["versions"]}
    write_json(VERSIONS, versions)

    readme = README.read_text(encoding="utf-8")
    readme = readme.replace(f"v{old_version}", tag)
    for label, value in (("Headscale", target_headscale_version), ("Headscale UI", ui["version"]), ("Alpine", alpine_tag), ("Tailscale gateway SDK", tailscale["version"])):
        readme = re.sub(rf"(^- {re.escape(label)} `)[^`]+(`)", rf"\g<1>{value}\2", readme, flags=re.MULTILINE)
    README.write_text(readme, encoding="utf-8")

    STATE.parent.mkdir(parents=True, exist_ok=True)
    write_json(
        STATE,
        {
            "headscale_version": headscale["version"],
            "headscale_sha256": headscale["sha256"],
            "headscale_ui_version": ui["version"],
            "headscale_ui_sha256": ui["sha256"],
            "tailscale_version": tailscale["version"],
            "alpine_tag": alpine_tag if alpine_tag != current["alpine"] else current["alpine"],
            "alpine_digest": alpine_tag_digest if alpine_tag != current["alpine"] else current_alpine_digest,
            "updated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        },
    )

    write_outputs(args.github_output, {"changed": "true", "tag": tag})
    print(f"Prepared automatic release {tag}")
    for reason in reasons:
        print(f"- {reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
