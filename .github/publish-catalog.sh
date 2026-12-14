#!/usr/bin/env bash
# Publish only the exact fast-forward commit tested by the repository's CI.
set -euo pipefail
version=$1
workflow=$2
[[ "$version" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+)?$ ]]
test "$GITHUB_REF" = refs/heads/main
test "$(git rev-parse HEAD^)" = "$GITHUB_SHA"
branch="release/catalog-$version-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
head=$(git rev-parse HEAD)
repo="repos/$GITHUB_REPOSITORY"
push_catalog_ref() { git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin "$@"; }
push_catalog_ref "HEAD:refs/heads/$branch"
cleanup() {
  if [ "$(gh api "$repo/git/ref/heads/$branch" --jq .object.sha)" = "$head" ]; then
    gh api -X DELETE "$repo/git/refs/heads/$branch"
  fi
}
trap cleanup EXIT
gh workflow run "$workflow" --ref "$branch"
while :; do
  test "$(gh api "$repo/git/ref/heads/main" --jq .object.sha)" = "$GITHUB_SHA"
  run=$(gh run list --workflow "$workflow" --branch "$branch" --commit "$head" --event workflow_dispatch --limit 1 --json status,conclusion --jq '.[0] | .status + ":" + (.conclusion // "")')
  case "$run" in
    completed:success) break ;;
    completed:*) echo "::error::Catalog CI $run"; exit 1 ;;
  esac
  sleep 20
done
# No force or bypass. GitHub independently requires the matching check.
push_catalog_ref "$head:refs/heads/main"
test "$(gh api "$repo/git/ref/heads/main" --jq .object.sha)" = "$head"
