import copy
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest

from sync_releases import FILES
from sync_r2 import publish


class MemoryS3:
    def __init__(self):
        self.objects = {}
        self.uploads = 0
        self.fail_upload = None
        self.fail_copy = None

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

    def copy_object(self, *, Bucket, Key, CopySource, MetadataDirective, **kwargs):
        if Key == self.fail_copy:
            raise RuntimeError("copy failed")
        self.put_object(Bucket=Bucket, Key=Key, Body=self.objects[CopySource["Key"]]["Body"], **kwargs)

    def delete_object(self, *, Bucket, Key):
        del self.objects[Key]


class R2Tests(unittest.TestCase):
    def setUp(self):
        temporary_root = Path(__file__).resolve().parents[2] / ".local/tmp/r2-sync-tests"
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
