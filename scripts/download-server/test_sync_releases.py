import copy
import hashlib
import json
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

from sync_releases import FILES, request_for, sync_release


class RequestTests(unittest.TestCase):
    def test_github_api_requests_carry_available_token(self):
        with patch.dict(os.environ, {"GITHUB_TOKEN": "actions-token"}, clear=False):
            request = request_for("https://api.github.com/repos/Jaxton07/percho/releases?per_page=100")
        self.assertEqual(request.get_header("Authorization"), "Bearer actions-token")

    def test_installer_downloads_never_receive_the_token(self):
        with patch.dict(os.environ, {"GITHUB_TOKEN": "actions-token"}, clear=False):
            request = request_for("https://objects.githubusercontent.com/asset.dmg")
        self.assertIsNone(request.get_header("Authorization"))

    def test_anonymous_when_no_token_is_available(self):
        with patch.dict(os.environ, {}, clear=True):
            request = request_for("https://api.github.com/repos/Jaxton07/percho/releases")
        self.assertIsNone(request.get_header("Authorization"))


class MirrorTests(unittest.TestCase):
    def setUp(self):
        temporary_root = Path(__file__).resolve().parents[2] / ".local/tmp/general-optimization/delivery/download-mirror-tests"
        temporary_root.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=temporary_root)
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.root = self.base / "public"
        self.root.mkdir()
        self.source = self.base / "installer"
        self.source.write_bytes(b"Percho installer fixture")
        content = self.source.read_bytes()
        self.release = {
            "tag_name": "v1.0.0", "draft": False, "prerelease": False,
            "published_at": "2026-11-01T00:00:00Z", "html_url": "https://github.com/Jaxton07/percho/releases/tag/v1.0.0",
            "assets": [{"name": name, "size": len(content),
                        "digest": "sha256:" + hashlib.sha256(content).hexdigest(),
                        "browser_download_url": self.source.as_uri()} for name in FILES],
        }

    def sync(self, release):
        with patch("sync_releases.shutil.disk_usage") as disk:
            disk.return_value.free = 10 * 1024**3
            sync_release(release, self.root)

    def test_retains_five_complete_versions_and_unrelated_files(self):
        (self.root / "test.txt").write_text("keep")
        for index in range(7):
            release = copy.deepcopy(self.release)
            release["tag_name"] = f"v1.0.{index}"
            release["published_at"] = f"2026-11-{index + 1:02}T00:00:00Z"
            self.sync(release)
        self.assertEqual(sorted(path.name for path in (self.root / "releases").iterdir()),
                         [f"v1.0.{index}" for index in range(2, 7)])
        self.assertEqual((self.root / "latest").resolve().name, "v1.0.6")
        self.assertEqual((self.root / "test.txt").read_text(), "keep")
        self.assertEqual(json.loads((self.root / "latest/release.json").read_text())["tag"], "v1.0.6")

    def test_failed_integrity_keeps_current_and_removes_partial_files(self):
        self.sync(self.release)
        broken = copy.deepcopy(self.release)
        broken["tag_name"] = "v1.0.1"
        broken["assets"][-1]["digest"] = "sha256:" + "0" * 64
        with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
            self.sync(broken)
        self.assertEqual((self.root / "latest").resolve().name, "v1.0.0")
        self.assertFalse((self.root / "releases/v1.0.1").exists())
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_missing_asset_and_beta_do_not_change_current(self):
        self.sync(self.release)
        for invalid in ({**self.release, "assets": self.release["assets"][:-1]},
                        {**self.release, "prerelease": True}):
            with self.assertRaises((ValueError, KeyError)):
                self.sync(invalid)
        self.assertEqual((self.root / "latest").resolve().name, "v1.0.0")

    def test_low_disk_space_does_not_delete_current(self):
        self.sync(self.release)
        with patch("sync_releases.shutil.disk_usage") as disk:
            disk.return_value.free = 10
            with self.assertRaisesRegex(RuntimeError, "Not enough disk"):
                sync_release({**self.release, "tag_name": "v1.0.1"}, self.root)
        self.assertEqual((self.root / "latest").resolve().name, "v1.0.0")


if __name__ == "__main__":
    unittest.main()
