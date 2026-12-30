import hashlib
import io
import json
import os
import subprocess
import tarfile
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import yaml

from scripts import publish_image, publish_release

ROOT = Path(__file__).resolve().parents[1]
IMAGE = 'ghcr.io/jbjardine/headscale-cloudron-app'
CANDIDATE = 'sha256:' + 'a' * 64
OTHER = 'sha256:' + 'b' * 64


class ReleasePublicationTests(unittest.TestCase):
    def test_listed_version_keeps_its_image(self):
        with patch.object(publish_image, 'remote_image_id', return_value=OTHER), \
             patch.object(publish_image, 'docker') as docker, patch('builtins.print'):
            publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE, listed=True)
            docker.assert_not_called()

    def test_image_left_by_a_failed_release_is_replaced(self):
        with patch.object(publish_image, 'remote_image_id', side_effect=[OTHER, CANDIDATE]), \
             patch.object(publish_image, 'docker') as docker:
            publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE, listed=False)
            self.assertEqual(docker.call_args.args, ('push', IMAGE + ':v1.2.3-1'))

    def test_matching_version_is_reused_without_push(self):
        with patch.object(publish_image, 'remote_image_id', return_value=CANDIDATE), \
             patch.object(publish_image, 'docker') as docker:
            publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE, listed=False)
            docker.assert_not_called()

    def test_new_version_is_pushed_and_checked(self):
        with patch.object(publish_image, 'remote_image_id', side_effect=[None, CANDIDATE]) as remote, \
             patch.object(publish_image, 'docker') as docker:
            publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE, listed=False)
            self.assertEqual(remote.call_count, 2)
            self.assertEqual(docker.call_args_list[1].args, ('push', IMAGE + ':v1.2.3-1'))

    def test_registry_failure_never_authorizes_push(self):
        with patch.object(publish_image, 'remote_image_id', side_effect=RuntimeError('registry unavailable')), \
             patch.object(publish_image, 'docker') as docker:
            with self.assertRaisesRegex(RuntimeError, 'registry unavailable'):
                publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE, listed=False)
            docker.assert_not_called()

    def test_frozen_descriptor_proves_exact_manifest_digest(self):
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
        with patch.object(publish_image, 'remote_image_id', side_effect=[None, OTHER]), \
             patch.object(publish_image, 'docker'):
            with self.assertRaisesRegex(RuntimeError, 'refusing catalog update'):
                publish_image.publish(IMAGE, 'v1.2.3-1', CANDIDATE, listed=False)


class ReleaseFlowTests(unittest.TestCase):
    """Real Git repositories; only Docker, GHCR and the GitHub API are replaced."""

    TAG = 'v1.2.4'

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        self.origin = Path(temp.name) / 'origin.git'
        self.work = Path(temp.name) / 'work'
        subprocess.run(['git', 'init', '-q', '--bare', '-b', 'main', self.origin], check=True)
        subprocess.run(['git', 'clone', '-q', self.origin, self.work], check=True, stderr=subprocess.DEVNULL)
        os.chdir(self.work)
        self.git('checkout', '-q', '-b', 'main')
        self.write('1.2.3-1')
        self.git('push', '-q', 'origin', 'main')
        self.branch = 'refs/heads/release/catalog-' + self.TAG
        self.write('1.2.4')
        self.git('push', '-q', 'origin', 'HEAD:' + self.branch)
        self.events, self.releases = [], set()
        real_run, real_succeeds, real_push = publish_release.run, publish_release.succeeds, publish_release.push

        def run(*command, **options):
            if command[0] != 'gh':
                return real_run(*command, **options)
            self.events.append('release')
            self.releases.add(command[3])
            self.title, self.notes = command[-3], command[-1]

        def push(*refs):
            real_push(*refs)
            self.events.append(refs[0].split(':')[-1])

        def succeeds(*command):
            return command[3] in self.releases if command[0] == 'gh' else real_succeeds(*command)

        for target, name, value in (
            (publish_release, 'run', run), (publish_release, 'push', push), (publish_release, 'succeeds', succeeds),
            (publish_image, 'archive_manifest_digest', lambda archive: CANDIDATE),
            (publish_image, 'publish', lambda *args, listed: self.events.append(f'image listed={listed}')),
            (publish_image, 'docker', lambda *args: self.events.append('docker ' + args[0])),
        ):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for patcher in (patch.dict(os.environ, {'GITHUB_REF': self.branch}), patch('builtins.print')):
            patcher.start()
            self.addCleanup(patcher.stop)

    def git(self, *args):
        return subprocess.run(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.test', *args],
                              check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.strip()

    def write(self, version, *others, message=None):
        Path('CloudronManifest.json').write_text(json.dumps({'version': version, 'upstreamVersion': '0.29.9'}))
        Path('CloudronVersions.json').write_text(json.dumps({'versions': {item: {
            'publishState': 'published', 'manifest': {'dockerImage': f'{IMAGE}:v{item}'}} for item in (version, *others)}}))
        Path('CHANGELOG.md').write_text(f'# Changelog\n\n## {version} - 2026-01-01\n\n- One\n- Two\n')
        self.git('add', '.')
        self.git('commit', '-q', '-m', message or version)

    def remote(self, ref):
        return self.git('ls-remote', 'origin', ref).split('\t')[0]

    def test_image_comes_before_catalog_tag_and_release(self):
        publish_release.publish('image.tar')
        self.assertEqual(self.events, ['image listed=False', 'refs/heads/main', 'refs/tags/' + self.TAG,
                                       'docker pull', 'docker tag', 'docker push', 'release', '--delete'])
        self.assertEqual(self.remote('refs/heads/main'), self.git('rev-parse', 'HEAD'))
        self.assertEqual(self.remote(f'refs/tags/{self.TAG}^{{}}'), self.git('rev-parse', 'HEAD'))
        self.assertEqual(self.remote(self.branch), '')
        self.assertEqual((self.title, self.notes), ('v1.2.4 (Headscale 0.29.9)', '- One\n- Two'))

    def test_rerun_after_an_interruption_finishes_the_release(self):
        with patch.object(publish_image, 'docker', side_effect=RuntimeError('registry unavailable')), \
             self.assertRaisesRegex(RuntimeError, 'registry unavailable'):
            publish_release.publish('image.tar')
        self.events.clear()
        publish_release.publish('image.tar')
        self.assertEqual(self.events, ['image listed=True', 'docker pull', 'docker tag', 'docker push', 'release', '--delete'])

    def test_catalog_merged_by_hand_still_gets_its_tag_and_release(self):
        self.git('push', '-q', 'origin', 'HEAD:refs/heads/main')
        publish_release.publish('image.tar')
        self.assertEqual(self.events[:2], ['image listed=True', 'refs/tags/' + self.TAG])
        self.assertIn(self.TAG, self.releases)

    def test_finishing_an_older_release_does_not_move_latest_back(self):
        self.git('push', '-q', 'origin', 'HEAD:refs/heads/main')
        tested = self.git('rev-parse', 'HEAD')
        self.write('1.3.0', '1.2.4')
        self.git('push', '-q', 'origin', 'HEAD:refs/heads/main')
        self.git('checkout', '-q', tested)
        publish_release.publish('image.tar')
        self.assertEqual(self.events, ['image listed=True', 'refs/tags/' + self.TAG, 'release', '--delete'])

    def test_disagreement_between_catalog_and_history_stops_before_the_image(self):
        for listed_by_hand in (True, False):
            with self.subTest(listed_by_hand=listed_by_hand):
                self.git('checkout', '-q', '-B', 'other', 'main^' if listed_by_hand else 'main')
                self.write('1.2.4' if listed_by_hand else '1.2.3-1', message='edited by hand')
                self.git('push', '-q', '--force', 'origin', 'other:main')
                self.git('checkout', '-q', 'main')
                with self.assertRaisesRegex(SystemExit, 'disagree'):
                    publish_release.publish('image.tar')
        self.assertEqual(self.events, [])

    def test_a_branch_with_another_name_does_not_publish(self):
        with patch.dict(os.environ, {'GITHUB_REF': self.branch + '-recovery'}), \
             self.assertRaisesRegex(SystemExit, 'only be released from'):
            publish_release.publish('image.tar')

    def test_nothing_is_published_when_main_has_moved(self):
        self.git('checkout', '-q', '-b', 'other', 'HEAD^')
        self.git('commit', '-q', '--allow-empty', '-m', 'other')
        self.git('push', '-q', 'origin', 'other:main')
        self.git('checkout', '-q', 'main')
        with self.assertRaisesRegex(SystemExit, 'Main changed'):
            publish_release.publish('image.tar')
        self.assertEqual(self.events, [])

    def test_existing_tag_outside_main_stops_the_release(self):
        self.git('tag', self.TAG)
        self.git('push', '-q', 'origin', self.TAG)
        with self.assertRaisesRegex(SystemExit, 'already tagged'):
            publish_release.publish('image.tar')
        self.assertEqual(self.events, [])

    def test_unlisted_version_is_refused(self):
        Path('CloudronVersions.json').write_text(json.dumps({'versions': {}}))
        with self.assertRaisesRegex(SystemExit, 'does not publish'):
            publish_release.publish('image.tar')


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        folder = ROOT / '.github/workflows'
        self.workflows = {path.name: yaml.safe_load(path.read_text()) for path in folder.glob('*.yml')}

    def test_pull_requests_and_releases_share_the_checks_and_the_required_name(self):
        for name in ('ci.yml', 'release.yml'):
            jobs = self.workflows[name]['jobs']
            self.assertEqual(jobs['candidate']['uses'], './.github/workflows/build-and-validate.yml')
            self.assertEqual(jobs['validate-and-build']['needs'], 'candidate')
            self.assertIn('always()', jobs['validate-and-build']['if'])

    def test_default_token_can_write_only_in_the_release(self):
        for name, workflow in self.workflows.items():
            self.assertNotIn('write', workflow['permissions'].values(), name)
            for job, definition in workflow['jobs'].items():
                writes = {scope for scope, level in definition.get('permissions', {}).items() if level == 'write'}
                expected = {('release.yml', 'publish'): {'contents', 'packages'}, ('release.yml', 'report-failure'): {'issues'},
                            ('autopublish-upstream.yml', 'report-failure'): {'issues'}}
                self.assertEqual(writes, expected.get((name, job), set()))
        self.assertIn('validate-and-build', self.workflows['release.yml']['jobs']['publish']['needs'])


if __name__ == '__main__':
    unittest.main()
