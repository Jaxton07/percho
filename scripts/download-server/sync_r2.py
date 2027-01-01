#!/usr/bin/env python3
"""Publish the two newest stable installer releases to R2."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile

from sync_releases import FILES, REPO, download, open_url, release_manifest

VERSION_CACHE = "public, max-age=31536000, immutable"


def object_keys(client, bucket):
    return {
        item["Key"]
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket)
        for item in page.get("Contents", [])
    }


def verified_head(client, bucket, key, asset):
    head = client.head_object(Bucket=bucket, Key=key)
    if (head["ContentLength"] == asset["size"]
            and head.get("Metadata", {}).get("sha256") == asset["digest"].removeprefix("sha256:")):
        return head
    return None


def publish(client, bucket, directories, restore=None):
    """Upload complete versions, refresh latest, then remove older version objects."""
    versions = [(directory, json.loads((directory / "release.json").read_text())) for directory in directories]
    versions.sort(key=lambda item: item[1]["published_at"])
    current = versions[-1][1]
    keep = {manifest["tag"] for _, manifest in versions}
    if len(keep) > 2:
        raise ValueError("R2 accepts at most two retained versions")
    keys = object_keys(client, bucket)
    if "latest/release.json" in keys:
        previous = json.loads(client.get_object(Bucket=bucket, Key="latest/release.json")["Body"].read())
        if previous["published_at"] > current["published_at"]:
            raise ValueError("Refusing to replace a newer R2 release")

    current_heads = {}
    for directory, manifest in versions:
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
            head = verified_head(client, bucket, key, asset) if key in keys else None
            if head is not None:
                if manifest is current:
                    current_heads[name] = head
                continue
            path = directory / name
            if restore is not None:
                restore(tag, name, path)
            actual_digest = hashlib.sha256()
            with path.open("rb") as source:
                while chunk := source.read(1024 * 1024):
                    actual_digest.update(chunk)
            if path.stat().st_size != asset["size"] or actual_digest.hexdigest() != digest:
                raise ValueError(f"Local file failed integrity check: {name}")
            print(f"Uploading {key}", flush=True)
            client.upload_file(str(path), bucket, key, ExtraArgs={
                "ContentType": "application/octet-stream",
                "ContentDisposition": f'attachment; filename="{name}"',
                "CacheControl": VERSION_CACHE,
                "Metadata": {"sha256": digest},
            })
            head = verified_head(client, bucket, key, asset)
            if head is None:
                raise ValueError(f"Uploaded file failed verification: {key}")
            if manifest is current:
                current_heads[name] = head
            if restore is not None:
                path.unlink()
        # Mark a version complete only after all five installers have been verified.
        client.put_object(Bucket=bucket, Key=f"releases/{tag}/release.json",
                          Body=(directory / "release.json").read_bytes(),
                          ContentType="application/json", CacheControl=VERSION_CACHE)

    for name in FILES:
        source = f"releases/{current['tag']}/{name}"
        client.copy_object(Bucket=bucket, Key=f"latest/{name}",
                           CopySource={"Bucket": bucket, "Key": source},
                           MetadataDirective="REPLACE", Metadata=current_heads[name]["Metadata"],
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


def sync_selected(client, bucket, root, releases):
    """Use GitHub manifests as the authority, staging only installers that need repair."""
    root.mkdir(parents=True, exist_ok=True)
    sources = {
        (release["tag_name"], asset["name"]): asset
        for release in releases for asset in release["assets"]
    }

    def restore(tag, name, path):
        print(f"Downloading {tag}/{name}", flush=True)
        download(sources[tag, name], path)

    with tempfile.TemporaryDirectory(prefix="r2-sync-", dir=root) as staging:
        directories = []
        for release in releases:
            manifest = release_manifest(release)
            directory = Path(staging) / manifest["tag"]
            directory.mkdir()
            (directory / "release.json").write_text(json.dumps(manifest))
            directories.append(directory)
        publish(client, bucket, directories, restore=restore)


def main():
    import boto3
    from botocore.config import Config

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
    sync_selected(client, bucket, args.root, selected)


if __name__ == "__main__":
    main()
