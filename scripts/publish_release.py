#!/usr/bin/env python3
"""Publish the tested commit: image, catalog on main, Git tag, GitHub release.

Every step is skipped when it is already done, so a failed job can be re-run.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import publish_image  # noqa: E402
from scripts.autoupdate_upstream import changelog_section, split_package_version  # noqa: E402

IMAGE = publish_image.IMAGE


def run(*command, check=True):
    return subprocess.run(command, check=check, text=True, stdout=subprocess.PIPE).stdout.strip()


def succeeds(*command):
    return subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def push(*refs):
    run("git", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "origin", *refs)


def release_data():
    version = json.loads(Path("CloudronManifest.json").read_text(encoding="utf-8"))["version"]
    tag = "v" + version
    entry = json.loads(Path("CloudronVersions.json").read_text(encoding="utf-8"))["versions"].get(version, {})
    if (not publish_image.TAG.fullmatch(tag) or entry.get("publishState") != "published"
            or entry["manifest"].get("dockerImage") != f"{IMAGE}:{tag}"):
        raise SystemExit(f"The catalog does not publish {tag}")
    notes = changelog_section(Path("CHANGELOG.md").read_text(encoding="utf-8"), version)
    if not notes:
        raise SystemExit(f"CHANGELOG.md has no entry for {version}")
    return tag, notes


def version_key(version):
    upstream, package = split_package_version(version)
    return [int(part) for part in upstream.split(".")] + [package]


def publish(archive):
    tag, notes = release_data()
    branch = f"refs/heads/release/catalog-{tag}"
    if os.environ["GITHUB_REF"] != branch:
        raise SystemExit(f"{tag} can only be released from {branch}")
    run("git", "fetch", "origin", "+refs/heads/main:refs/remotes/origin/main")
    catalog = json.loads(run("git", "show", "origin/main:CloudronVersions.json"))["versions"]
    listed = tag[1:] in catalog
    if listed != succeeds("git", "merge-base", "--is-ancestor", "HEAD", "origin/main"):
        raise SystemExit(f"The catalog on main and this commit disagree about {tag}")
    if not listed and run("git", "rev-parse", "HEAD^") != run("git", "rev-parse", "origin/main"):
        raise SystemExit("Main changed during validation. Prepare release starts again after each merge.")
    tagged = succeeds("git", "ls-remote", "--exit-code", "origin", f"refs/tags/{tag}")
    if tagged and not listed:
        raise SystemExit(f"{tag} is already tagged but is not in the catalog on main")

    # A version that main already lists may be installed somewhere: keep its image.
    publish_image.publish(IMAGE, tag, publish_image.archive_manifest_digest(archive), listed=listed)
    if not listed:
        # No force and no bypass: GitHub still requires the check on this commit.
        push("HEAD:refs/heads/main")
    if not tagged:
        run("git", "-c", "user.name=github-actions[bot]",
            "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
            "tag", "--force", "--annotate", tag, "--message", f"Release {tag}")
        push(f"refs/tags/{tag}")
    # Finishing an older release must not move "latest" back.
    newest = all(version_key(tag[1:]) >= version_key(version) for version in catalog)
    for command in newest * (("pull", f"{IMAGE}:{tag}"), ("tag", f"{IMAGE}:{tag}", f"{IMAGE}:latest"), ("push", f"{IMAGE}:latest")):
        publish_image.docker(*command)
    if not succeeds("gh", "release", "view", tag):
        run("gh", "release", "create", tag, "--verify-tag", f"--latest={str(newest).lower()}", "--title", tag, "--notes", notes)
    push("--delete", branch)
    print(f"Published {tag}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    publish(parser.parse_args().archive)
