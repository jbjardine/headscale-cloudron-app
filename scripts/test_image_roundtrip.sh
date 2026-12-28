#!/usr/bin/env bash
# Real manifest preservation check on the CI runner only, without registry credentials.
set -euo pipefail
image=${1:?image to test}
archive=$(mktemp)
registry=''
cleanup() {
  if [[ -n "$registry" ]]; then docker rm -f "$registry" >/dev/null; fi
  rm -f "$archive"
}
trap cleanup EXIT
docker save "$image" -o "$archive"
expected=$(python3 - "$archive" <<'PY'
import sys
from scripts.publish_image import archive_manifest_digest
print(archive_manifest_digest(sys.argv[1]))
PY
)
# Remove only the test tag on this disposable runner, then reload frozen bytes.
docker image rm "$image" >/dev/null
docker load -i "$archive" >/dev/null
registry=$(docker run --rm -d -p 127.0.0.1::5000 registry:3)
address=$(docker port "$registry" 5000/tcp)
for i in {1..30}; do
  if curl --silent --fail "http://$address/v2/" >/dev/null; then break; fi
  sleep 1
done
curl --silent --fail "http://$address/v2/" >/dev/null
ref="$address/headscale-roundtrip:v0.0.0-1"
docker tag "$image" "$ref"
docker push "$ref"
actual=$(curl --silent --fail -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' "http://$address/v2/headscale-roundtrip/manifests/v0.0.0-1" | sha256sum | cut -d ' ' -f1)
test "sha256:$actual" = "$expected"
echo "Save/load/local registry manifest identity verified: $expected"
