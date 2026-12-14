#!/usr/bin/env bash
# Called only by the publication job on main, after validating the image.
set -euo pipefail
version=$1
workflow=$2
[[ "$version" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+)?$ ]]
test "$GITHUB_REF" = refs/heads/main
test "$(git rev-parse HEAD^)" = "$GITHUB_SHA"
branch="release/catalog-$version-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
head=$(git rev-parse HEAD)
repo="repos/$GITHUB_REPOSITORY"
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin "HEAD:refs/heads/$branch"
# GitHub can hold bot-created PR events for approval. Explicitly dispatch
# the unprivileged validation workflow on this exact frozen candidate.
gh workflow run "$workflow" --ref "$branch"
pr=$(gh api "$repo/pulls" -f base=main -f head="$branch" \
  -f title="Publish Cloudron catalog $version" \
  -f body="Generated from $GITHUB_SHA after image validation. The required checks run on $head." --jq .number)
echo "Catalog PR #$pr"
while :; do
  current=$(gh api "$repo/pulls/$pr")
  test "$(jq -r .head.sha <<<"$current")" = "$head"
  test "$(jq -r .state <<<"$current")" = open
  test "$(gh api "$repo/git/ref/heads/main" --jq .object.sha)" = "$GITHUB_SHA"
  run=$(gh run list --workflow "$workflow" --branch "$branch" --commit "$head" --event workflow_dispatch --limit 1 --json status,conclusion --jq '.[0] | .status + ":" + (.conclusion // "")')
  case "$run" in
    completed:success) break ;;
    completed:*) echo "::error::Catalog CI $run"; exit 1 ;;
  esac
  sleep 15
done
# No approval or admin override. GitHub enforces the active main rules.
merged=$(gh api -X PUT "$repo/pulls/$pr/merge" -f sha="$head" -f merge_method=merge --jq .sha)
test -n "$merged"
test "$(gh api "$repo/git/commits/$merged" --jq .tree.sha)" = "$(git rev-parse HEAD^{tree})"
echo "Published by PR #$pr at $merged"
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --no-tags origin main
test "$(git rev-parse FETCH_HEAD)" = "$merged"
git merge --ff-only "$merged"
