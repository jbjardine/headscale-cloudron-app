import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("updater", ROOT / "scripts/autoupdate_upstream.py")
updater = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updater)


class AutoupdateTests(unittest.TestCase):
    def test_gateway_update_keeps_the_newer_toolchain(self):
        module = "module example.test\n\ngo 1.27.5\n"
        self.assertEqual(updater.gateway_go_version(module, "1.27.4"), "1.27.5")
        self.assertEqual(updater.gateway_go_version(module, "1.27.10"), "1.27.10")

    def test_version_numbers_increase_and_downgrades_stop(self):
        self.assertEqual(updater.next_package_version("1.0.9"), "1.0.10")
        with self.assertRaisesRegex(SystemExit, "old numbering"):
            updater.next_package_version("0.29.9-2")
        ordered = ["0.29.9-1", "0.29.9-2", "1.0.0", "1.0.9", "1.0.10", "1.1.0"]
        self.assertEqual(sorted(reversed(ordered), key=updater.version_key), ordered)
        with self.assertRaisesRegex(SystemExit, "downgrade"):
            updater.refuse_downgrade("Headscale", "0.29.4", "0.29.3")

    def test_changelog_section_stops_at_the_next_version(self):
        text = "# Changelog\n\n## 1.2.3-2 - 2026-01-02\n\n- One\n  wrapped\n- Two\n\n## 1.2.3-1 - 2026-01-01\n\n- Old\n"
        self.assertEqual(updater.changelog_section(text, "1.2.3-2"), "- One\n  wrapped\n- Two")
        self.assertEqual(updater.changelog_section(text, "1.2.3-1"), "- Old")
        self.assertEqual(updater.changelog_section(text, "1.2.3-3"), "")
        self.assertEqual(updater.changelog_section(text.replace("-2 -", "-22 -"), "1.2.3-2"), "")

    def test_headscale_stays_in_its_series(self):
        def release(tag, **flags):
            asset = {"name": f"headscale_{tag[1:]}_linux_amd64", "digest": "sha256:" + "a" * 64}
            return {"tag_name": tag, "assets": [asset], **flags}

        releases = [release("v0.30.0"), release("v0.29.11-beta.1", prerelease=True), release("v0.29.12", draft=True),
                    release("v0.29.10"), release("v0.29.9")]
        with patch.object(updater, "request_json", return_value=releases), patch("builtins.print") as output:
            self.assertEqual(updater.headscale_latest("0.29.9")["version"], "0.29.10")
            self.assertIn("0.30.0", output.call_args.args[0])
            with self.assertRaisesRegex(SystemExit, "0.28"):
                updater.headscale_latest("0.28.0")

    def test_pending_package_is_prepared_once_and_published_version_is_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = {name: root / path.relative_to(ROOT) for name, path in
                     (("DOCKERFILE", updater.DOCKERFILE), ("MANIFEST", updater.MANIFEST), ("VERSIONS", updater.VERSIONS),
                      ("CHANGELOG", updater.CHANGELOG), ("README", updater.README), ("STATE", updater.STATE))}
            for name, path in paths.items():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(getattr(updater, name).read_bytes())
            gateway = root / "gateway"
            gateway.mkdir()
            (gateway / "go.mod").write_bytes((ROOT / "gateway/go.mod").read_bytes())
            state = json.loads(paths["STATE"].read_text())
            _, docker = updater.parse_dockerfile()
            manifest = json.loads(paths["MANIFEST"].read_text())
            for field in updater.INLINED_FIELDS:
                if manifest[field].startswith("file://"):
                    name = manifest[field].removeprefix("file://")
                    (root / name).write_bytes((ROOT / name).read_bytes())
            versions = json.loads(paths["VERSIONS"].read_text())
            staged = "250.0.0"
            manifest["version"] = staged
            paths["MANIFEST"].write_text(json.dumps(manifest))
            paths["CHANGELOG"].write_text(paths["CHANGELOG"].read_text().replace(
                "# Changelog\n\n", f"# Changelog\n\n## {staged} - 2026-01-01\n\n- First\n- Second\n\n", 1))
            with patch.multiple(updater, ROOT=root, GATEWAY=gateway, **paths), \
                 patch.object(updater, "headscale_latest", return_value={"version": docker["headscale_version"], "sha256": docker["headscale_sha256"]}), \
                 patch.object(updater, "headscale_ui_latest", return_value={"version": docker["headscale_ui_version"], "sha256": docker["headscale_ui_sha256"]}), \
                 patch.object(updater, "tailscale_latest", return_value={"version": state["tailscale_version"], "go_version": "1.26.6"}), \
                 patch.object(updater, "latest_alpine_tag", return_value=docker["alpine"]), \
                 patch.object(updater, "alpine_digest", return_value=state["alpine_digest"]), \
                 patch("sys.argv", ["autoupdate", "--github-output", str(root / "outputs")]):
                self.assertEqual(updater.main(), 0)
                self.assertEqual((root / "outputs").read_text(), f"changed=true\ntag=v{staged}\n")
                published = json.loads(paths["VERSIONS"].read_text())
                self.assertEqual(published["versions"][staged]["publishState"], "published")
                self.assertEqual(published["versions"][staged]["manifest"]["changelog"], "- First\n- Second")
                self.assertEqual({key: value for key, value in published["versions"].items() if key != staged}, versions["versions"])
                self.assertEqual(json.loads(paths["MANIFEST"].read_text())["version"], staged)
                self.assertEqual(paths["CHANGELOG"].read_text().count("## " + staged), 1)
                saved = {name: path.read_bytes() for name, path in paths.items()}
                (root / "outputs").write_text("")
                self.assertEqual(updater.main(), 0)
                self.assertIn("changed=false", (root / "outputs").read_text())
                self.assertEqual(saved, {name: path.read_bytes() for name, path in paths.items()})
            # An upstream update of a published version raises the patch number.
            newer = {"version": "99.0.0", "sha256": "b" * 64}
            (root / "outputs").write_text("")
            with patch.multiple(updater, ROOT=root, GATEWAY=gateway, **paths), \
                 patch.object(updater, "headscale_latest", return_value=newer), \
                 patch.object(updater, "headscale_ui_latest", return_value={"version": docker["headscale_ui_version"], "sha256": docker["headscale_ui_sha256"]}), \
                 patch.object(updater, "tailscale_latest", return_value={"version": state["tailscale_version"], "go_version": "1.26.6"}), \
                 patch.object(updater, "latest_alpine_tag", return_value=docker["alpine"]), \
                 patch.object(updater, "alpine_digest", return_value=state["alpine_digest"]), \
                 patch("sys.argv", ["autoupdate", "--github-output", str(root / "outputs")]):
                self.assertEqual(updater.main(), 0)
            manifest = json.loads(paths["MANIFEST"].read_text())
            self.assertEqual((manifest["version"], manifest["upstreamVersion"]), ("250.0.1", "99.0.0"))
            self.assertEqual((root / "outputs").read_text(), "changed=true\ntag=v250.0.1\n")

    def test_no_releases_are_accepted_from_a_prerelease_response(self):
        with patch.object(updater, "request_json", return_value={"prerelease": True, "draft": False}):
            with self.assertRaisesRegex(SystemExit, "prerelease"):
                updater.latest_github_release("example/repository")


if __name__ == "__main__":
    unittest.main()
