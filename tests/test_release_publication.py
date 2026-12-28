import hashlib
import io
import json
import tarfile
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
IMAGE = 'ghcr.io/jbjardine/headscale-cloudron-app'
CANDIDATE = 'sha256:' + 'a' * 64
OTHER = 'sha256:' + 'b' * 64


class ReleasePublicationTests(unittest.TestCase):
    def test_existing_version_is_not_overwritten(self):
        from scripts import publish_image
        with patch.object(publish_image, 'remote_image_id', return_value=OTHER), \
             patch.object(publish_image, 'docker') as docker:
            with self.assertRaisesRegex(RuntimeError, 'different image'):
                publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE)
            docker.assert_not_called()

    def test_matching_version_is_reused_without_push(self):
        from scripts import publish_image
        with patch.object(publish_image, 'remote_image_id', return_value=CANDIDATE), \
             patch.object(publish_image, 'docker') as docker:
            publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE)
            docker.assert_not_called()

    def test_new_version_is_pushed_and_checked(self):
        from scripts import publish_image
        with patch.object(publish_image, 'remote_image_id', side_effect=[None, CANDIDATE]) as remote, \
             patch.object(publish_image, 'docker') as docker:
            publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE)
            self.assertEqual(remote.call_count, 2)
            self.assertEqual(docker.call_args_list[1].args, ('push', IMAGE + ':v1.2.3-1'))

    def test_registry_failure_never_authorizes_push(self):
        from scripts import publish_image
        with patch.object(publish_image, 'remote_image_id', side_effect=RuntimeError('registry unavailable')), \
             patch.object(publish_image, 'docker') as docker:
            with self.assertRaisesRegex(RuntimeError, 'registry unavailable'):
                publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE)
            docker.assert_not_called()

    def test_frozen_descriptor_proves_exact_manifest_digest(self):
        from scripts import publish_image
        payload = json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.manifest.v1+json'}).encode()
        expected = 'sha256:' + hashlib.sha256(payload).hexdigest()
        index = json.dumps({'manifests': [{'digest': expected, 'mediaType': 'application/vnd.oci.image.manifest.v1+json', 'size': len(payload)}]}).encode()
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'image.tar'
            for blob, succeeds in [(payload, True), (payload + b'x', False)]:
                with tarfile.open(path, 'w') as archive:
                    for name, content in [('index.json', index), ('blobs/sha256/' + expected[7:], blob)]:
                        entry = tarfile.TarInfo(name)
                        entry.size = len(content)
                        archive.addfile(entry, io.BytesIO(content))
                if succeeds:
                    self.assertEqual(publish_image.archive_manifest_digest(path), expected)
                else:
                    with self.assertRaisesRegex(RuntimeError, 'digest mismatch'):
                        publish_image.archive_manifest_digest(path)

    def test_new_tag_digest_mismatch_stops_catalog_update(self):
        from scripts import publish_image
        with patch.object(publish_image, 'remote_image_id', side_effect=[None, OTHER]), \
             patch.object(publish_image, 'docker'):
            with self.assertRaisesRegex(RuntimeError, 'refusing catalog update'):
                publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE)

    def test_publisher_stores_preserve_manifest_and_queue_releases(self):
        workflows = ROOT / '.github/workflows'
        for name in ('autopublish-upstream.yml', 'ghcr.yml'):
            content = (workflows / name).read_text()
            self.assertIn('queue: max', content)
            self.assertIn('"containerd-snapshotter":true', content.split('  publish:\n', 1)[1])
        build = (workflows / 'build-and-validate.yml').read_text()
        self.assertEqual(build.count('"containerd-snapshotter":true'), 2)
        ci = (workflows / 'ci.yml').read_text()
        self.assertIn('"containerd-snapshotter":true', ci)
        self.assertIn('scripts/test_image_roundtrip.sh headscale-cloudron-app:ci', ci)

    def test_older_release_snapshot_can_lint_without_new_config(self):
        workflow = (ROOT / '.github/workflows/build-and-validate.yml').read_text()
        self.assertIn('if [ -f .github/actionlint.yaml ]; then', workflow)
        self.assertIn('"${lint_config[@]}" .github/workflows/*.yml', workflow)

    def test_release_checks_use_eligible_push_and_limited_token(self):
        script = (ROOT / '.github/publish-catalog.sh').read_text()
        ci = (ROOT / '.github/workflows/ci.yml').read_text()
        workflow = (ROOT / '.github/workflows/autopublish-upstream.yml').read_text()
        self.assertIn('--event push', script)
        self.assertNotIn('gh workflow run', script)
        self.assertIn('GH_TOKEN="$CATALOG_PUSH_TOKEN" push_catalog_ref', script)
        self.assertIn('release/catalog-*', ci)
        self.assertIn('permission-contents: write', workflow)
        self.assertIn('CATALOG_PUSH_TOKEN:', workflow)
        self.assertLess(workflow.index('Create restricted catalog token'), workflow.index('Push the tested image before updating the catalog'))


if __name__ == '__main__':
    unittest.main()
