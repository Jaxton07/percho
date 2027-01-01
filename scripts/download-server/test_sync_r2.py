import copy
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from sync_releases import FILES
from sync_r2 import publish, sync_selected


class MemoryS3:
    def __init__(self):
        self.objects = {}
        self.uploads = 0
        self.fail_upload = None
        self.fail_copy = None
        self.corrupt_upload = None

    def get_paginator(self, name):
        return self

    def paginate(self, **kwargs):
        yield {"Contents": [{"Key": key} for key in self.objects]}

    def head_object(self, *, Bucket, Key):
        item = self.objects[Key]
        return {"ContentLength": len(item["Body"]), "Metadata": item.get("Metadata", {})}

    def get_object(self, *, Bucket, Key):
        return {"Body": io.BytesIO(self.objects[Key]["Body"])}

    def put_object(self, *, Bucket, Key, **kwargs):
        self.objects[Key] = copy.deepcopy(kwargs)

    def upload_file(self, filename, bucket, key, ExtraArgs):
        if self.fail_upload and key.endswith(self.fail_upload):
            raise RuntimeError("upload failed")
        self.uploads += 1
        self.put_object(Bucket=bucket, Key=key, Body=Path(filename).read_bytes(), **ExtraArgs)
        if key == self.corrupt_upload:
            self.objects[key]["Metadata"].clear()

    def copy_object(self, *, Bucket, Key, CopySource, MetadataDirective, **kwargs):
        if Key == self.fail_copy:
            raise RuntimeError("copy failed")
        self.put_object(Bucket=Bucket, Key=Key, Body=self.objects[CopySource["Key"]]["Body"], **kwargs)

    def delete_object(self, *, Bucket, Key):
        del self.objects[Key]


class R2Tests(unittest.TestCase):
    def setUp(self):
        temporary_root = Path(__file__).resolve().parents[2] / ".local/tmp/general-optimization/delivery/r2-tests"
        temporary_root.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=temporary_root)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.client = MemoryS3()

    def release(self, index):
        tag = f"v1.0.{index}"
        directory = self.root / tag
        directory.mkdir()
        assets = []
        for name in FILES:
            content = f"{tag}/{name}".encode()
            (directory / name).write_bytes(content)
            assets.append({"name": name, "size": len(content),
                           "digest": "sha256:" + hashlib.sha256(content).hexdigest()})
        manifest = {"tag": tag, "published_at": f"2026-11-{index + 1:02}T00:00:00Z",
                    "github_url": f"https://github.com/Jaxton07/percho/releases/tag/{tag}", "assets": assets}
        (directory / "release.json").write_text(json.dumps(manifest))
        return directory

    def publish(self, *directories):
        publish(self.client, "test-bucket", directories)

    def test_keeps_two_versions_latest_and_unrelated_objects(self):
        first, second, third = [self.release(index) for index in range(3)]
        self.client.put_object(Bucket="test-bucket", Key="unrelated.txt", Body=b"keep")
        self.publish(first)
        self.publish(second, third)
        keys = self.client.objects
        self.assertFalse(any(key.startswith("releases/v1.0.0/") for key in keys))
        for directory in (second, third):
            self.assertTrue(all(f"releases/{directory.name}/{name}" in keys for name in (*FILES, "release.json")))
        for name in FILES:
            self.assertEqual(keys[f"latest/{name}"]["Body"], (third / name).read_bytes())
            self.assertEqual(keys[f"latest/{name}"]["CacheControl"], "no-store")
        self.assertEqual(json.loads(keys["latest/release.json"]["Body"])["tag"], third.name)
        self.assertEqual(keys["unrelated.txt"]["Body"], b"keep")

    def test_failed_upload_does_not_publish_or_prune(self):
        first, second, third = [self.release(index) for index in range(3)]
        self.publish(first, second)
        before = copy.deepcopy(self.client.objects)
        self.client.fail_upload = FILES[-1]
        with self.assertRaisesRegex(RuntimeError, "upload failed"):
            self.publish(second, third)
        self.assertNotIn("releases/v1.0.2/release.json", self.client.objects)
        for key, value in before.items():
            self.assertEqual(self.client.objects[key], value)

    def test_retry_repairs_partial_latest_copy_before_pruning(self):
        first, second, third = [self.release(index) for index in range(3)]
        self.publish(first, second)
        self.client.fail_copy = f"latest/{FILES[1]}"
        with self.assertRaisesRegex(RuntimeError, "copy failed"):
            self.publish(second, third)
        self.assertEqual(json.loads(self.client.objects["latest/release.json"]["Body"])["tag"], second.name)
        self.assertIn("releases/v1.0.0/release.json", self.client.objects)
        self.client.fail_copy = None
        self.publish(second, third)
        for name in FILES:
            self.assertEqual(self.client.objects[f"latest/{name}"]["Body"], (third / name).read_bytes())

    def test_reuses_verified_objects_without_local_installers(self):
        directory = self.release(0)
        self.publish(directory)
        count = self.client.uploads
        for name in FILES:
            (directory / name).unlink()
        self.publish(directory)
        self.assertEqual(self.client.uploads, count)

    def sync_from_clean_runner(self, *directories, bad_download=None):
        releases = []
        by_url = {}
        for directory in directories:
            manifest = json.loads((directory / "release.json").read_text())
            assets = manifest["assets"]
            for asset in assets:
                name = asset["name"]
                url = f"https://example.invalid/{directory.name}/{name}"
                asset["browser_download_url"] = url
                by_url[url] = (directory / name).read_bytes() if name != bad_download else b"bad download"
            releases.append({"tag_name": directory.name, "html_url": manifest["github_url"],
                             "published_at": manifest["published_at"], "assets": assets})
        with tempfile.TemporaryDirectory(dir=self.root) as empty, patch(
            "sync_releases.open_url", side_effect=lambda url: io.BytesIO(by_url[url])
        ) as fetch:
            sync_selected(self.client, "test-bucket", Path(empty), releases)
            self.assertEqual(list(Path(empty).iterdir()), [])
            return [call.args[0] for call in fetch.call_args_list]

    def test_clean_runner_only_repairs_unverified_installers(self):
        directory = self.release(0)
        self.publish(directory)
        keys = self.client.objects
        prefix = f"releases/{directory.name}/"
        self.assertEqual(self.sync_from_clean_runner(directory), [])
        del keys[prefix + "release.json"]
        self.assertEqual(self.sync_from_clean_runner(directory), [])
        self.assertIn(prefix + "release.json", keys)
        del keys[prefix + FILES[0]]
        keys[prefix + FILES[1]]["Body"] += b"wrong size"
        keys[prefix + FILES[2]]["Metadata"]["sha256"] = "0" * 64
        keys[prefix + FILES[3]]["Metadata"].clear()
        uploads = self.client.uploads
        self.assertEqual(self.sync_from_clean_runner(directory), [
            f"https://example.invalid/{directory.name}/{name}" for name in FILES[:4]
        ])
        self.assertEqual(self.client.uploads, uploads + 4)
        self.assertEqual(self.sync_from_clean_runner(directory), [])
        for name in FILES:
            self.assertEqual(keys[f"latest/{name}"]["Body"], (directory / name).read_bytes())

    def test_clean_runner_preserves_latest_and_old_version_until_repairs_verify(self):
        first, second, third = [self.release(index) for index in range(3)]
        self.publish(first, second)
        keys = self.client.objects
        broken = f"releases/{second.name}/{FILES[-1]}"
        keys[broken]["Metadata"].clear()
        preserved = {key: copy.deepcopy(value) for key, value in keys.items()
                     if key.startswith((f"releases/{first.name}/", "latest/"))}
        with self.assertRaisesRegex(ValueError, "Size or SHA256 mismatch"):
            self.sync_from_clean_runner(second, third, bad_download=FILES[-1])
        self.client.corrupt_upload = broken
        with self.assertRaisesRegex(ValueError, "Uploaded file failed verification"):
            self.sync_from_clean_runner(second, third)
        self.assertNotIn(f"releases/{third.name}/release.json", keys)
        for key, value in preserved.items():
            self.assertEqual(keys[key], value)
        self.client.corrupt_upload = None
        self.sync_from_clean_runner(second, third)
        self.assertEqual(json.loads(keys["latest/release.json"]["Body"])["tag"], third.name)
        self.assertFalse(any(key.startswith(f"releases/{first.name}/") for key in keys))

    def test_corrupt_local_file_does_not_publish(self):
        directory = self.release(0)
        (directory / FILES[0]).write_bytes(b"broken")
        with self.assertRaisesRegex(ValueError, "integrity"):
            self.publish(directory)
        self.assertNotIn("latest/release.json", self.client.objects)

    def test_stale_sync_cannot_replace_newer_release(self):
        first, second = self.release(0), self.release(1)
        self.publish(second)
        before = copy.deepcopy(self.client.objects)
        with self.assertRaisesRegex(ValueError, "newer R2 release"):
            self.publish(first)
        self.assertEqual(self.client.objects, before)


if __name__ == "__main__":
    unittest.main()
