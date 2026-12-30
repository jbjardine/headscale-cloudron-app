from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

from scripts import autoupdate_upstream as updater


ROOT = Path(__file__).resolve().parents[1]
RAW_MAIN = "https://raw.githubusercontent.com/jbjardine/headscale-cloudron-app/main/"


def file_references(value):
    if isinstance(value, dict):
        return [item for child in value.values() for item in file_references(child)]
    if isinstance(value, list):
        return [item for child in value for item in file_references(child)]
    return [value] if isinstance(value, str) and value.startswith("file://") else []


def png_size(path):
    header = path.read_bytes()[:24]
    if len(header) != 24 or header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR":
        raise ValueError(f"Not a PNG file: {path}")
    return struct.unpack(">II", header[16:24])


class InlineListingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "repo"
        self.root.mkdir()
        (self.root / "DESCRIPTION.md").write_text("## Héadscale\n\nText\n", encoding="utf-8")
        (self.root / "POSTINSTALL.md").write_text("Ready\n", encoding="utf-8")
        self.manifest = {
            "version": "1.2.3-1", "icon": "file://icon.png", "tagline": "New", "tags": ["vpn", "new"],
            "mediaLinks": ["https://example.test/new.png"],
            "description": "file://DESCRIPTION.md", "postInstallMessage": "file://POSTINSTALL.md",
        }
        root_patch = patch.multiple(updater, ROOT=self.root, MANIFEST=self.root / "CloudronManifest.json",
                                    VERSIONS=self.root / "CloudronVersions.json")
        root_patch.start()
        self.addCleanup(root_patch.stop)

    def catalog(self, **changes):
        return updater.catalog_manifest({**self.manifest, **changes}, "1.2.3-1", "1.2.3", "- Notes")

    def test_files_are_inlined_without_changing_the_source_manifest(self):
        data = self.catalog()
        self.assertEqual(data["description"], "## Héadscale\n\nText\n")
        self.assertEqual(data["postInstallMessage"], "Ready\n")
        self.assertEqual(file_references(data), [])
        self.assertEqual(self.manifest["description"], "file://DESCRIPTION.md")
        self.assertEqual(self.catalog(description="Plain text")["description"], "Plain text")

    def test_paths_outside_the_repository_are_refused(self):
        outside = self.root.parent / "outside.md"
        outside.write_text("private\n")
        (self.root / "link.md").symlink_to(outside)
        for name in ("../outside.md", str(outside), "link.md"):
            with self.subTest(name=name), self.assertRaisesRegex(SystemExit, "outside the repository"):
                self.catalog(description="file://" + name)

    def test_unusable_files_are_refused(self):
        (self.root / "empty.md").write_text(" \n")
        (self.root / "latin.md").write_bytes(b"\xe9")
        (self.root / "folder").mkdir()
        (self.root / "link.md").symlink_to("DESCRIPTION.md")
        for name, message in (("absent.md", "missing"), ("folder", "missing"), ("link.md", "regular"),
                              ("empty.md", "empty"), ("latin.md", "UTF-8")):
            with self.subTest(name=name), self.assertRaisesRegex(SystemExit, "postInstallMessage.*" + message):
                self.catalog(postInstallMessage="file://" + name)


class PublishedListingTests(unittest.TestCase):
    def setUp(self):
        self.manifest = updater.read_json(updater.MANIFEST)
        self.versions = updater.read_json(updater.VERSIONS)["versions"]

    def test_catalog_has_no_file_reference(self):
        self.assertEqual(file_references(self.versions), [])

    def test_current_listing_is_published_or_ready_to_be(self):
        version = self.manifest["version"]
        expected = updater.catalog_manifest(self.manifest, version, self.manifest["upstreamVersion"], "- Notes")
        self.assertEqual(file_references(expected), [])
        if version not in self.versions:
            return  # The release adds the entry.
        for field in updater.LISTING_FIELDS:
            with self.subTest(field=field):
                self.assertEqual(self.versions[version]["manifest"].get(field), expected.get(field),
                                 "Raise the version to publish a new listing")

    def test_repository_media_are_local_png_files_with_a_3_to_1_ratio(self):
        for url in self.manifest["mediaLinks"]:
            if not url.startswith(RAW_MAIN):
                continue
            with self.subTest(url=url):
                path = ROOT / url.removeprefix(RAW_MAIN)
                self.assertTrue(path.is_file(), "missing local file")
                width, height = png_size(path)
                self.assertEqual(width, 3 * height, f"{width}x{height}")


if __name__ == "__main__":
    unittest.main()
