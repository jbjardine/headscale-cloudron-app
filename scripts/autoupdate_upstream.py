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
RELEASE_NOTES = ROOT / "dist" / "autoupdate-release-notes.md"
IMAGE_NAME = "ghcr.io/jbjardine/headscale-cloudron-app"
HEADSCALE_VERSION_RE = re.compile(r"\d+\.\d+\.\d+")
HEADSCALE_UI_VERSION_RE = re.compile(r"\d{4}\.\d{2}\.\d{2}")
PACKAGE_VERSION_RE = re.compile(r"\d+\.\d+\.\d+-\d+")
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


def headscale_latest():
    release = latest_github_release("juanfont/headscale")
    tag_name = release["tag_name"]
    version = require_match("Headscale version", tag_name[1:] if tag_name.startswith("v") else tag_name, HEADSCALE_VERSION_RE)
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


def split_package_version(version):
    match = re.fullmatch(r"(?P<upstream>\d+\.\d+\.\d+)-(?P<package>\d+)", version)
    if not match:
        raise SystemExit(f"Unsupported package version format: {version}")
    return match.group("upstream"), int(match.group("package"))


def next_package_version(current_version, target_upstream, existing_versions):
    current_upstream, current_package = split_package_version(current_version)
    package = 1 if target_upstream != current_upstream else current_package + 1
    while f"{target_upstream}-{package}" in existing_versions:
        package += 1
    return f"{target_upstream}-{package}"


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


def sync_listing():
    manifest = inline_manifest(read_json(MANIFEST))
    versions = read_json(VERSIONS)
    version = manifest["version"]
    if version not in versions["versions"]:
        raise SystemExit(f"CloudronVersions.json is missing version {version}")
    entry = versions["versions"][version]["manifest"]
    for field in LISTING_FIELDS:
        if field in manifest:
            entry[field] = manifest[field]
        else:
            entry.pop(field, None)
    write_json(VERSIONS, versions)
    print(f"Synchronized the store listing of {version}.")
    return 0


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


def release_notes(version, reasons):
    require_match("package version", version, PACKAGE_VERSION_RE)
    lines = [
        f"Automatic Cloudron release v{version}.",
        "",
        "Changes:",
    ]
    lines.extend(f"- {reason}" for reason in reasons)
    lines.extend(
        [
            "",
            "Validation:",
            "- Cloudron catalog verification",
            "- manifest/catalog coherence check",
            "- GitHub Actions workflow lint",
            "- Docker build before publishing",
            "- API and gateway regression tests",
            "- Packaged API creation/expiry/restart smoke test",
            "- Embedded DERP relay/client verification and public STUN port checks",
            "- Original source/image artifact digest verification",
            "- Desktop and mobile enrollment/gateway browser tests",
        ]
    )
    return "\n".join(lines) + "\n"


def current_release_notes(version, versions):
    require_match("package version", version, PACKAGE_VERSION_RE)
    changelog = versions["versions"].get(version, {}).get("manifest", {}).get("changelog", "").strip()
    lines = [
        f"Automatic Cloudron release v{version}.",
        "",
        "Current packaged version:",
        f"- {changelog.lstrip('- ').strip() or 'No changelog entry available.'}",
        "",
        "This run did not find a newer upstream release; these notes are used only if a missing release artifact must be repaired.",
    ]
    return "\n".join(lines) + "\n"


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
    parser.add_argument("--sync-listing", action="store_true",
                        help="only copy the store listing from CloudronManifest.json to the current catalog entry")
    args = parser.parse_args()
    if args.sync_listing:
        return sync_listing()

    docker_text, current = parse_dockerfile()
    manifest = read_json(MANIFEST)
    versions = read_json(VERSIONS)
    state = load_state()
    require_match("current package version", manifest["version"], PACKAGE_VERSION_RE)
    pending_entry = versions["versions"].get(manifest["version"], {})
    pending = pending_entry.get("publishState") == "testing"

    headscale = headscale_latest()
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
        RELEASE_NOTES.parent.mkdir(parents=True, exist_ok=True)
        RELEASE_NOTES.write_text(current_release_notes(manifest["version"], versions), encoding="utf-8")
        write_outputs(
            args.github_output,
            {
                "changed": "false",
                "version": manifest["version"],
                "tag": f"v{manifest['version']}",
                "release_notes_path": RELEASE_NOTES.relative_to(ROOT).as_posix(),
                "headscale_version": headscale["version"],
                "headscale_ui_version": ui["version"],
                "alpine_tag": current["alpine"],
            },
        )
        print("No upstream updates found.")
        return 0

    if pending and target_headscale_version == manifest["upstreamVersion"]:
        new_version = manifest["version"]
    else:
        new_version = next_package_version(manifest["version"], target_headscale_version, versions["versions"])
    pending_notes = pending_entry.get("manifest", {}).get("changelog", "").lstrip("- ").strip() if pending else ""
    if pending_notes:
        reasons.insert(0, pending_notes)
    tag = f"v{new_version}"
    changelog_text = " ".join(reasons)
    notes = release_notes(new_version, reasons)

    DOCKERFILE.write_text(new_docker_text, encoding="utf-8")

    old_version = manifest["version"]
    manifest["version"] = new_version
    manifest["upstreamVersion"] = target_headscale_version
    write_json(MANIFEST, manifest)

    entry = {
        "manifest": catalog_manifest(manifest, new_version, target_headscale_version, f"- {changelog_text}"),
        "creationDate": cloudron_date(),
        "ts": cloudron_date(),
        "publishState": "published",
    }
    if pending:
        versions["versions"].pop(old_version, None)
    versions["versions"] = {new_version: entry, **versions["versions"]}
    write_json(VERSIONS, versions)

    changelog = CHANGELOG.read_text(encoding="utf-8")
    if pending:
        changelog = re.sub(rf"^## {re.escape(old_version)} - [^\n]+", f"## {new_version} - {today()}", changelog, count=1, flags=re.MULTILINE)
        extra_reasons = reasons[1:] if pending_notes else reasons
        if extra_reasons:
            changelog = changelog.replace(f"## {new_version} - {today()}\n\n", f"## {new_version} - {today()}\n\n" + "".join(f"- {reason}\n" for reason in extra_reasons), 1)
    else:
        changelog = changelog.replace(
            "# Changelog\n\n",
            f"# Changelog\n\n## {new_version} - {today()}\n\n- {changelog_text}\n\n",
            1,
        )
    CHANGELOG.write_text(changelog, encoding="utf-8")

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

    RELEASE_NOTES.parent.mkdir(parents=True, exist_ok=True)
    RELEASE_NOTES.write_text(notes, encoding="utf-8")

    write_outputs(
        args.github_output,
        {
            "changed": "true",
            "version": new_version,
            "tag": tag,
            "release_notes_path": RELEASE_NOTES.relative_to(ROOT).as_posix(),
            "headscale_version": headscale["version"],
            "headscale_ui_version": ui["version"],
            "alpine_tag": alpine_tag,
        },
    )
    print(f"Prepared automatic release {tag}")
    for reason in reasons:
        print(f"- {reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
