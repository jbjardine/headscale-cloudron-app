"""Maintain only same-repository PRs. Never execute files from a PR here."""
import json
import os
import re
import subprocess
import sys


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True).strip()


def api(path, *args):
    return json.loads(gh("api", "repos/{owner}/{repo}/" + path, *args))


def eligible(commits):
    """Only signed Dependabot updates, plus merges of the base branch."""
    updates = []
    for c in commits:
        if len(c["parents"]) != 1:
            # GitHub's Update branch merge must bring in an ancestor of main.
            if len(c["parents"]) != 2 or not c["commit"]["verification"]["verified"]:
                return False
            if (c.get("author") or {}).get("login") not in {"github-actions[bot]", "dependabot[bot]"}:
                return False
            parent = c["parents"][1]["sha"]
            if api(f"compare/{parent}...main")["status"] not in {"ahead", "identical"}:
                return False
            continue
        if (c.get("author") or {}).get("login") != "dependabot[bot]" or not c["commit"]["verification"]["verified"]:
            return False
        message = c["commit"]["message"]
        types = re.findall(r"^\s*update-type: (\S+)", message, re.M)
        if not types or len(types) != message.count("- dependency-name:"):
            return False
        updates.extend(types)
    return bool(updates) and all(t in {"version-update:semver-patch", "version-update:semver-minor"} for t in updates)


def maintain(workflow, check):
    repo = os.environ["GITHUB_REPOSITORY"]
    event_sha = os.environ.get("CHECKED_SHA", "")
    for entry in api("pulls?state=open&base=main&per_page=100"):
        if entry["draft"] or (entry["head"]["repo"] or {}).get("full_name") != repo:
            continue
        n = entry["number"]
        head = entry["head"]["sha"]
        branch = entry["head"]["ref"]
        if event_sha and head != event_sha:
            continue
        bot = entry["user"]["login"] == "dependabot[bot]" and branch.startswith("dependabot/")
        if branch.startswith("release/catalog-"):
            continue
        pr = api(f"pulls/{n}")
        if pr["head"]["sha"] != head or pr["state"] != "open" or pr["draft"] or pr["mergeable"] is False:
            continue
        if bot:
            commits = api(f"pulls/{n}/commits?per_page=100")
            if len(commits) != pr["commits"] or not commits or commits[-1]["sha"] != head:
                continue
            automatic = eligible(commits)
        else:
            automatic = False
        comparison = api(f"compare/main...{head}")
        if comparison["behind_by"]:
            print(f"Updating #{n} against main")
            api(f"pulls/{n}/update-branch", "-X", "PUT", "-f", f"expected_head_sha={head}")
            if bot:
                gh("workflow", "run", workflow, "--ref", branch)
            continue
        if not automatic or pr["mergeable_state"] != "clean":
            continue
        runs = api(f"commits/{head}/check-runs?check_name={check}")["check_runs"]
        if not any(r["app"]["slug"] == "github-actions" and r["conclusion"] == "success" and r["head_sha"] == head for r in runs):
            continue
        print(f"Merging validated Dependabot update #{n}")
        result = api(f"pulls/{n}/merge", "-X", "PUT", "-f", f"sha={head}", "-f", "merge_method=merge")
        if not result.get("merged"):
            raise SystemExit("GitHub did not merge the checked commit")
        # A merge performed by GITHUB_TOKEN does not fire a push workflow.
        gh("workflow", "run", workflow, "--ref", "main")
        break


if __name__ == "__main__":
    maintain(*sys.argv[1:])
