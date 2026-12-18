#!/usr/bin/env python3
"""Mirror the latest stable GitHub installers; retain five completed releases."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import urllib.request

REPO = "Jaxton07/percho"
FILES = (
    "percho-mac-arm64.dmg",
    "percho-mac-x64.dmg",
    "percho-windows-x64.exe",
    "percho-windows-x64.zip",
    "percho-linux-x86_64.AppImage",
)
ROOT = Path("/srv/percho-downloads")


def request_for(url):
    headers = {"User-Agent": "percho-download-mirror"}
    # GitHub Actions 的共享出口 IP 会被匿名 API 限流（403 rate limit exceeded），
    # 有 token 时只发给 GitHub API，避免把凭据带到安装包下载地址。
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token and url.startswith("https://api.github.com/"):
        headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url, headers=headers)


def open_url(url):
    return urllib.request.urlopen(request_for(url), timeout=120)


def download(asset, target):
    digest = hashlib.sha256()
    size = 0
    with open_url(asset["browser_download_url"]) as source, target.open("wb") as output:
        while chunk := source.read(1024 * 1024):
            output.write(chunk)
            digest.update(chunk)
            size += len(chunk)
    if size != asset["size"] or f"sha256:{digest.hexdigest()}" != asset["digest"]:
        raise ValueError(f"Size or SHA256 mismatch: {asset['name']}")


def prune(root, current):
    releases = root / "releases"
    completed = [
        path for path in releases.iterdir()
        if re.fullmatch(r"v\d+\.\d+\.\d+", path.name)
        and path.is_dir() and not path.is_symlink()
        and (path / "release.json").is_file()
        and path.name != current
    ]
    completed.sort(key=lambda path: json.loads((path / "release.json").read_text())["published_at"], reverse=True)
    for old in completed[4:]:
        print(f"Removing mirror {old.name}", flush=True)
        shutil.rmtree(old)


def release_manifest(release):
    by_name = {asset["name"]: asset for asset in release["assets"]}
    return {
        "tag": release["tag_name"],
        "published_at": release["published_at"],
        "github_url": release["html_url"],
        "assets": [{key: by_name[name][key] for key in ("name", "size", "digest")} for name in FILES],
    }


def sync_release(release, root=ROOT):
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        raise ValueError(f"Not a stable release: {tag}")
    by_name = {asset["name"]: asset for asset in release["assets"]}
    assets = [by_name[name] for name in FILES]
    for asset in assets:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", asset["digest"]):
            raise ValueError(f"Missing SHA256: {asset['name']}")
    releases = root / "releases"
    releases.mkdir(parents=True, exist_ok=True)
    # Same mount as releases, so publishing is atomic even inside systemd's sandbox.
    # Caddy denies this directory; a killed run's partial files are removed next run.
    staging = root / ".staging"
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(mode=0o700)
    destination = releases / tag
    if not destination.exists():
        required = sum(asset["size"] for asset in assets) + 1024**3
        if shutil.disk_usage(root).free < required:
            raise RuntimeError("Not enough disk space; keeping the current download version")
        with tempfile.TemporaryDirectory(dir=staging) as temporary:
            staging = Path(temporary)
            for asset in assets:
                print(f"Downloading {tag}/{asset['name']}", flush=True)
                download(asset, staging / asset["name"])
            manifest = release_manifest(release)
            (staging / "release.json").write_text(json.dumps(manifest, indent=2) + "\n")
            # TemporaryDirectory is private by default; published files must be readable by Caddy.
            staging.chmod(0o755)
            staging.rename(destination)
    latest = root / ".latest-next"
    latest.unlink(missing_ok=True)
    latest.symlink_to(Path("releases") / tag, target_is_directory=True)
    os.replace(latest, root / "latest")
    prune(root, tag)
    print(f"Latest mirror: {tag}", flush=True)


def main():
    with open_url(f"https://api.github.com/repos/{REPO}/releases/latest") as response:
        release = json.load(response)
    sync_release(release)


if __name__ == "__main__":
    main()
