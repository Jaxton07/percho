#!/usr/bin/env python3
"""Publish the two newest stable installer releases to R2."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re

import boto3
from botocore.config import Config

from sync_releases import FILES, REPO, open_url, release_manifest, sync_release

VERSION_CACHE = "public, max-age=31536000, immutable"


def object_keys(client, bucket):
    return {
        item["Key"]
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket)
        for item in page.get("Contents", [])
    }


def publish(client, bucket, directories):
    """Upload complete versions, refresh latest, then remove older version objects."""
    manifests = [json.loads((directory / "release.json").read_text()) for directory in directories]
    manifests.sort(key=lambda item: item["published_at"])
    current = manifests[-1]
    keep = {item["tag"] for item in manifests}
    if len(keep) > 2:
        raise ValueError("R2 accepts at most two retained versions")
    keys = object_keys(client, bucket)
    if "latest/release.json" in keys:
        previous = json.loads(client.get_object(Bucket=bucket, Key="latest/release.json")["Body"].read())
        if previous["published_at"] > current["published_at"]:
            raise ValueError("Refusing to replace a newer R2 release")

    for directory in directories:
        manifest = json.loads((directory / "release.json").read_text())
        tag = manifest["tag"]
        if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
            raise ValueError(f"Invalid release tag: {tag}")
        assets = {item["name"]: item for item in manifest["assets"]}
        for name in FILES:
            asset = assets[name]
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", asset["digest"]):
                raise ValueError(f"Missing SHA256: {name}")
            digest = asset["digest"].removeprefix("sha256:")
            key = f"releases/{tag}/{name}"
            if key in keys:
                head = client.head_object(Bucket=bucket, Key=key)
                if head["ContentLength"] == asset["size"] and head["Metadata"].get("sha256") == digest:
                    continue
            path = directory / name
            with path.open("rb") as source:
                actual_digest = hashlib.file_digest(source, "sha256").hexdigest()
            if path.stat().st_size != asset["size"] or actual_digest != digest:
                raise ValueError(f"Local file failed integrity check: {name}")
            print(f"Uploading {key}", flush=True)
            client.upload_file(str(path), bucket, key, ExtraArgs={
                "ContentType": "application/octet-stream",
                "ContentDisposition": f'attachment; filename="{name}"',
                "CacheControl": VERSION_CACHE,
                "Metadata": {"sha256": digest},
            })
            head = client.head_object(Bucket=bucket, Key=key)
            if head["ContentLength"] != asset["size"] or head["Metadata"].get("sha256") != digest:
                raise ValueError(f"Uploaded file failed verification: {key}")
        # Mark a version complete only after all five installers have been verified.
        client.put_object(Bucket=bucket, Key=f"releases/{tag}/release.json",
                          Body=(directory / "release.json").read_bytes(),
                          ContentType="application/json", CacheControl=VERSION_CACHE)

    for name in FILES:
        source = f"releases/{current['tag']}/{name}"
        head = client.head_object(Bucket=bucket, Key=source)
        client.copy_object(Bucket=bucket, Key=f"latest/{name}",
                           CopySource={"Bucket": bucket, "Key": source},
                           MetadataDirective="REPLACE", Metadata=head["Metadata"],
                           ContentType="application/octet-stream", CacheControl="no-store",
                           ContentDisposition=f'attachment; filename="{name}"')
    # Each object replacement is atomic; the five latest links update sequentially.
    # Publish the manifest last. A failed copy is retried by the next sync.
    client.put_object(Bucket=bucket, Key="latest/release.json",
                      Body=json.dumps(current).encode(), ContentType="application/json", CacheControl="no-store")
    for key in sorted(object_keys(client, bucket)):
        match = re.fullmatch(r"releases/(v\d+\.\d+\.\d+)/(.+)", key)
        if match and match[1] not in keep:
            print(f"Removing old R2 object {key}", flush=True)
            client.delete_object(Bucket=bucket, Key=key)
    print(f"R2 latest: {current['tag']}; retained: {', '.join(sorted(keep))}", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    args = parser.parse_args()
    with open_url(f"https://api.github.com/repos/{REPO}/releases?per_page=100") as response:
        releases = json.load(response)
    stable = [release for release in releases if not release["draft"] and not release["prerelease"]
              and re.fullmatch(r"v\d+\.\d+\.\d+", release["tag_name"])]
    stable.sort(key=lambda item: item["published_at"], reverse=True)
    selected = stable[:2]
    if not selected:
        raise ValueError("No stable releases found")
    client = boto3.client("s3", region_name="auto", endpoint_url=os.environ["R2_ENDPOINT"],
                          config=Config(request_checksum_calculation="when_required",
                                        response_checksum_validation="when_required"))
    bucket = os.environ["R2_BUCKET"]
    keys = object_keys(client, bucket)
    for release in reversed(selected):
        prefix = f"releases/{release['tag_name']}/"
        if all(prefix + name in keys for name in (*FILES, "release.json")):
            directory = args.root / "releases" / release["tag_name"]
            directory.mkdir(parents=True, exist_ok=True)
            (directory / "release.json").write_text(json.dumps(release_manifest(release)))
            print(f"Reusing complete R2 release {release['tag_name']}", flush=True)
        else:
            sync_release(release, args.root)
    publish(client, bucket,
            [args.root / "releases" / release["tag_name"] for release in selected])


if __name__ == "__main__":
    main()
