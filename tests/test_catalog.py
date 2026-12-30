import json
from pathlib import Path
import unittest

from scripts.autoupdate_upstream import changelog_section
from scripts.publish_release import version_key


ROOT = Path(__file__).resolve().parents[1]
IMAGE = "ghcr.io/jbjardine/headscale-cloudron-app"


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.version = json.loads((ROOT / "CloudronManifest.json").read_text())["version"]
        self.versions = json.loads((ROOT / "CloudronVersions.json").read_text())["versions"]

    def test_entries_match_their_version_and_image(self):
        for version, entry in self.versions.items():
            with self.subTest(version=version):
                self.assertEqual(entry["manifest"]["version"], version)
                self.assertEqual(entry["manifest"]["dockerImage"], f"{IMAGE}:v{version}")

    def test_no_version_is_listed_before_its_release(self):
        # Cloudron also offers "testing" entries for installation, although
        # their image does not exist yet.
        early = [version for version, entry in self.versions.items() if entry["publishState"] == "testing"]
        self.assertEqual(early, [], "Remove these entries: the release adds them once the image exists")

    def test_current_version_is_published_or_ready_to_be(self):
        newest = max(self.versions, key=version_key)
        self.assertGreaterEqual(version_key(self.version), version_key(newest))
        self.assertTrue(changelog_section((ROOT / "CHANGELOG.md").read_text(), self.version),
                        f"CHANGELOG.md has no entry for {self.version}")

    def test_newest_entry_is_complete(self):
        manifest = self.versions[max(self.versions, key=version_key)]["manifest"]
        for field in ("addons", "capabilities", "udpPorts", "mediaLinks", "iconUrl"):
            self.assertIn(field, manifest)


if __name__ == "__main__":
    unittest.main()
