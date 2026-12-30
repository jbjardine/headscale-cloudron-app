"""Publish immutable single-platform release tags from an authenticated OCI archive."""
import hashlib
import json
import re
import subprocess
import tarfile
import urllib.error
import urllib.parse
import urllib.request

IMAGE = 'ghcr.io/jbjardine/headscale-cloudron-app'
CANDIDATE = 'headscale-cloudron-app:candidate'
DIGEST = re.compile(r'sha256:[0-9a-f]{64}')
TAG = re.compile(r'v[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+)?')
MEDIA_TYPES = {'application/vnd.oci.image.manifest.v1+json',
               'application/vnd.docker.distribution.manifest.v2+json'}


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def archive_manifest_digest(path):
    # Docker's containerd image store exports OCI descriptors. A legacy or
    # multi-platform archive is not sufficient proof of the exact manifest.
    with tarfile.open(path, 'r:*') as archive:
        index = json.load(archive.extractfile('index.json'))
        descriptors = index['manifests']
        if len(descriptors) != 1:
            raise RuntimeError('Expected exactly one frozen image manifest')
        descriptor = descriptors[0]
        expected = descriptor['digest']
        if not DIGEST.fullmatch(expected) or descriptor['mediaType'] not in MEDIA_TYPES:
            raise RuntimeError('Unexpected frozen image descriptor')
        blob = archive.extractfile('blobs/sha256/' + expected[7:]).read()
        if digest(blob) != expected or len(blob) != descriptor['size']:
            raise RuntimeError('Frozen image manifest digest mismatch')
        return expected


def remote_image_id(image, tag):
    if image != IMAGE or not TAG.fullmatch(tag):
        raise RuntimeError('Unexpected release image or tag')
    # The release package is public. Read its registry directly, do not expose
    # publishing credentials. Only an authoritative MANIFEST_UNKNOWN is absence.
    repository = image.removeprefix('ghcr.io/')
    query = urllib.parse.urlencode({'service': 'ghcr.io', 'scope': f'repository:{repository}:pull'})
    with urllib.request.urlopen('https://ghcr.io/token?' + query, timeout=30) as reply:
        token = json.load(reply)['token']
    request = urllib.request.Request(f'https://ghcr.io/v2/{repository}/manifests/{tag}', headers={
        'Authorization': 'Bearer ' + token, 'Accept': ', '.join(sorted(MEDIA_TYPES)),
    })
    try:
        with urllib.request.urlopen(request, timeout=30) as reply:
            manifest = reply.read()
            remote_digest = reply.headers.get('Docker-Content-Digest', '')
    except urllib.error.HTTPError as error:
        if error.code == 404:
            response = json.loads(error.read())
            if any(item.get('code') == 'MANIFEST_UNKNOWN' for item in response.get('errors', [])):
                return None
        raise RuntimeError('Registry lookup failed; refusing to publish') from error
    document = json.loads(manifest)
    if (not DIGEST.fullmatch(remote_digest) or digest(manifest) != remote_digest
            or document.get('mediaType') not in MEDIA_TYPES):
        raise RuntimeError('Registry manifest identity could not be verified')
    return remote_digest


def docker(*args):
    subprocess.run(['docker', *args], check=True)


def publish(image, tag, expected, *, listed):
    current = remote_image_id(image, tag)
    if current == expected or (current and listed):
        print(f'{tag} is already published; keeping its image')
        return
    # An image that no catalog lists is left over from a failed release.
    docker('tag', CANDIDATE, f'{image}:{tag}')
    docker('push', f'{image}:{tag}')
    if remote_image_id(image, tag) != expected:
        raise RuntimeError('Published manifest differs from the frozen manifest; refusing catalog update')
