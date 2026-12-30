"""Maintain only same-repository PRs. Never execute files from a PR here.

Every run looks at all open pull requests, so a skipped run loses nothing.
"""
import json
import os
import re
import subprocess
import sys


def api(path, *args):
    env = dict(os.environ)
    if args:
        # Writes use the App token: a push made with GITHUB_TOKEN starts no CI.
        env["GH_TOKEN"] = os.environ["WRITE_TOKEN"]
    reply = subprocess.run(["gh", "api", "repos/{owner}/{repo}/" + path, *args], env=env, check=True, text=True, stdout=subprocess.PIPE)
    return json.loads(reply.stdout or "null")


def eligible(commits):
    """Only signed Dependabot updates, plus merges of the base branch."""
    updates = []
    for c in commits:
        if len(c["parents"]) != 1:
            # GitHub's Update branch merge must bring in an ancestor of main.
            if len(c["parents"]) != 2 or not c["commit"]["verification"]["verified"]:
                return False
            if (c.get("author") or {}).get("login") not in {os.environ["APP_LOGIN"], "github-actions[bot]", "dependabot[bot]"}:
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


def maintain_one(entry, check):
    """Return True once a pull request is merged."""
    n, head, branch = entry["number"], entry["head"]["sha"], entry["head"]["ref"]
    pr = api(f"pulls/{n}")
    if pr["head"]["sha"] != head or pr["state"] != "open" or pr["draft"] or pr["mergeable"] is False:
        return False
    if api(f"compare/main...{head}")["behind_by"]:
        print(f"Updating #{n} against main")
        api("merges", "-X", "POST", "-f", f"base={branch}", "-f", "head=main")
        return False
    if entry["user"]["login"] != "dependabot[bot]" or not branch.startswith("dependabot/"):
        return False
    commits = api(f"pulls/{n}/commits?per_page=100")
    if len(commits) != pr["commits"] or not commits or commits[-1]["sha"] != head or not eligible(commits):
        return False
    if pr["mergeable_state"] != "clean":
        return False
    runs = api(f"commits/{head}/check-runs?check_name={check}")["check_runs"]
    if not any(r["app"]["slug"] == "github-actions" and r["conclusion"] == "success" and r["head_sha"] == head for r in runs):
        return False
    print(f"Merging validated Dependabot update #{n}")
    if not api(f"pulls/{n}/merge", "-X", "PUT", "-f", f"sha={head}", "-f", "merge_method=merge").get("merged"):
        raise SystemExit("GitHub did not merge the checked commit")
    return True


def maintain(check):
    repo = os.environ["GITHUB_REPOSITORY"]
    for entry in api("pulls?state=open&base=main&per_page=100"):
        if entry["draft"] or (entry["head"]["repo"] or {}).get("full_name") != repo:
            continue
        try:
            # A merge pushes to main, which starts this workflow again for the
            # pull requests that are now behind.
            if maintain_one(entry, check):
                break
        except subprocess.CalledProcessError:
            # For example a workflow change, which the App may not write.
            print(f"::warning::GitHub refused the update of #{entry['number']}; handle it by hand.")


if __name__ == "__main__":
    maintain(*sys.argv[1:])
