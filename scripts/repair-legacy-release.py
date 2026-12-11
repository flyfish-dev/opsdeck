#!/usr/bin/env python3
"""Rename one verified historical ARM64 EXE; never upload, delete or replace bytes.

Prepare a retained plan first, then use --apply on that exact directory.
The repository, release, tag, asset, content hash and replacement filename are
deliberately fixed. This is not a general-purpose release editing command.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

from windows_pe import inspect_file, PeError

REPOSITORY = "flyfish-dev/opsdeck"
RELEASE_ID = 476295581
TAG = "continuous"
SOURCE = "2c5d3a1ad67faab9c1b023f6ad0dadcee3ce3213"
ASSET_ID = 859159391
OLD_NAME = "indiebiz-manager.exe"
NEW_NAME = "OpsDeck_0.10.0_legacy_windows_arm64_standalone.exe"
SIZE = 14947840
SHA256 = "e464bceb2838301a03f19e50dcdb6d7624c6d673ca9ffa1f23d7cf2339ca88c6"
CHECKSUM_ID = 859159313
CHECKSUM_SHA256 = "9873e34e7e811a771c644944a16ff8bddf6975764eb563a29a7ebf4583f73bd2"
VERIFIED_TAG = "v0.11.0-preview.6"
VERIFIED_RELEASE_ID = 476482726
VERIFIED_SOURCE = "8b78b692228364b666b37e28775c73f6f372680b"
TITLE = "OpsDeck continuous — historical archive (0.10.0)"
MARKER = "<!-- opsdeck-legacy-architecture-repair:v1 -->"
RELEASE_URL = f"https://github.com/{REPOSITORY}/releases/tag/{TAG}"
NOTICE = f"""{MARKER}
# 历史版本归档：continuous 已停止更新

本页保留旧版构建证据，不再作为当前客户下载入口。请使用
[已核验的不可变预发布 {VERIFIED_TAG}](https://github.com/{REPOSITORY}/releases/tag/{VERIFIED_TAG})，
或到 [全部版本](https://github.com/{REPOSITORY}/releases) 查看更新的版本化预发布。
Windows x64 电脑请选择名称明确包含 `windows_x64_setup.exe` 的安装程序。

## 历史 Windows 文件名纠正

旧文件 `{OLD_NAME}` 实际为 **Windows ARM64**，不能作为普通 Windows x64 程序使用。
现仅将同一附件更名为 `{NEW_NAME}`，附件 ID `{ASSET_ID}`、内容和摘要保持不变：

- 大小：`{SIZE}` 字节。
- SHA-256：`{SHA256}`。
- PE 架构：`0xaa64` / ARM64。

历史 `SHA256SUMS.txt` 和打包内文件名仍保留原始记录；其中 `{OLD_NAME}` 一行的摘要
对应上述新文件名。历史附件均不删除或重新上传。下方原说明完整保留，其中“滚动更新”
及旧测试记录仅描述当时版本，不代表当前发布状态或本次客户环境验收。

---

"""
BASE = f"repos/{REPOSITORY}"
RELEASE_PATH = f"{BASE}/releases/{RELEASE_ID}"
ASSET_PATH = f"{BASE}/releases/assets/{ASSET_ID}"
READ_PATHS = {
    RELEASE_PATH, f"{BASE}/releases/tags/{TAG}", f"{RELEASE_PATH}/assets?per_page=100",
    f"{BASE}/git/ref/tags/{TAG}", f"{BASE}/releases/tags/{VERIFIED_TAG}",
}


class RepairError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise RepairError(message)


def canonical(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode()


class GitHub:
    def __init__(self, environment):
        require(environment.get("GITHUB_REPOSITORY") == REPOSITORY, "This repair only applies to flyfish-dev/opsdeck.")
        require(environment.get("GH_TOKEN"), "GH_TOKEN must be supplied through the existing Actions environment.")
        self.environment = dict(environment)
        self.environment.pop("GH_DEBUG", None)
        self.environment.update(GH_HOST="github.com", GH_PROMPT_DISABLED="1", GH_PAGER="cat")

    def run(self, args, *, data=None, output=None):
        try:
            result = subprocess.run(["gh", *args], input=data, env=self.environment,
                stdout=output if output is not None else subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=180, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise RepairError("GitHub request did not finish; inspect the retained plan and retry safely.") from None
        require(result.returncode == 0, "GitHub request failed; raw output was withheld to protect credentials.")
        return result.stdout

    def api(self, endpoint, *, fields=None):
        allowed = READ_PATHS if fields is None else {RELEASE_PATH, ASSET_PATH}
        require(endpoint in allowed, "Request is outside this historical repair's fixed scope.")
        args = ["api", endpoint, "--method", "GET" if fields is None else "PATCH",
                "--header", "Accept: application/vnd.github+json"]
        if fields is not None:
            args += ["--input", "-"]
        try:
            return json.loads(self.run(args, data=None if fields is None else canonical(fields)))
        except (UnicodeError, json.JSONDecodeError):
            raise RepairError("GitHub returned invalid JSON.") from None

    def download(self, asset_id, destination):
        require(asset_id in (ASSET_ID, CHECKSUM_ID), "Asset download is outside the repair scope.")
        with destination.open("xb") as output:
            self.run(["api", f"{BASE}/releases/assets/{asset_id}",
                      "--header", "Accept: application/octet-stream"], output=output)

    def public_download(self, destination):
        request = urllib.request.Request(f"https://github.com/{REPOSITORY}/releases/download/{TAG}/{NEW_NAME}",
                                         headers={"Accept-Encoding": "identity"})
        try:
            with urllib.request.urlopen(request, timeout=60) as response, destination.open("xb") as output:
                count = 0
                while chunk := response.read(1024 * 1024):
                    count += len(chunk)
                    require(count <= SIZE, "Renamed public file exceeded its pinned size.")
                    output.write(chunk)
        except (OSError, urllib.error.URLError):
            raise RepairError("The renamed public download is not yet verified; rerun the idempotent repair.") from None


def read_state(api):
    release = api.api(RELEASE_PATH)
    require(isinstance(release, dict) and release.get("id") == RELEASE_ID and release.get("tag_name") == TAG
            and release.get("target_commitish") == SOURCE and release.get("html_url") == RELEASE_URL
            and release.get("draft") is False and release.get("prerelease") is True,
            "The historical release identity or publication state changed.")
    require(api.api(f"{BASE}/releases/tags/{TAG}").get("id") == RELEASE_ID, "The historical tag points to a different release.")
    tag = api.api(f"{BASE}/git/ref/tags/{TAG}")
    require(tag.get("ref") == f"refs/tags/{TAG}" and tag.get("object") == {"type": "commit", "sha": SOURCE,
            "url": f"https://api.github.com/{BASE}/git/commits/{SOURCE}"}, "The historical Git tag moved or changed type.")
    current = api.api(f"{BASE}/releases/tags/{VERIFIED_TAG}")
    require(current.get("id") == VERIFIED_RELEASE_ID and current.get("tag_name") == VERIFIED_TAG
            and current.get("target_commitish") == VERIFIED_SOURCE and current.get("draft") is False
            and current.get("prerelease") is True, "The verified replacement release is unavailable or changed.")
    body = release.get("body")
    require(isinstance(body, str) and 0 < len(body) < 60000, "Historical release body is missing or exceeds the bound.")
    require(MARKER not in body or body.startswith(NOTICE), "A different repair notice already exists; preserve it for manual review.")
    assets = api.api(f"{RELEASE_PATH}/assets?per_page=100")
    require(isinstance(assets, list) and 0 < len(assets) < 100, "Historical asset list is incomplete or ambiguous.")
    require(len({item.get("id") for item in assets}) == len(assets)
            and len({item.get("name") for item in assets}) == len(assets), "Duplicate historical asset identities.")
    pinned = [item for item in assets if item.get("id") == ASSET_ID]
    require(len(pinned) == 1, "The exact historical ARM64 asset is missing.")
    asset = pinned[0]
    require(asset.get("name") in (OLD_NAME, NEW_NAME) and asset.get("size") == SIZE
            and asset.get("digest") == "sha256:" + SHA256 and asset.get("state") == "uploaded",
            "Historical ARM64 asset identity, size or digest changed.")
    require(not any(item.get("id") != ASSET_ID and item.get("name") in (OLD_NAME, NEW_NAME) for item in assets),
            "The replacement name collides with another asset; nothing was overwritten.")
    checksum = [item for item in assets if item.get("id") == CHECKSUM_ID]
    require(len(checksum) == 1 and checksum[0].get("name") == "SHA256SUMS.txt"
            and checksum[0].get("digest") == "sha256:" + CHECKSUM_SHA256,
            "Historical checksum evidence changed.")
    keys = ("id", "name", "label", "size", "digest", "state", "content_type")
    return {"release": {key: release.get(key) for key in ("id", "tag_name", "target_commitish", "name", "body", "draft", "prerelease")},
            "assets": sorted(({key: item.get(key) for key in keys} for item in assets), key=lambda item: item["id"])}


def verify_binary(path):
    require(path.stat().st_size == SIZE and hashlib.sha256(path.read_bytes()).hexdigest() == SHA256,
            "Downloaded ARM64 file does not match the pinned original bytes.")
    try:
        return inspect_file(path, architecture="arm64")
    except PeError:
        raise RepairError("Historical executable is not a complete ARM64 Windows GUI PE file.") from None


def build_plan(api):
    before = read_state(api)
    with tempfile.TemporaryDirectory(prefix="opsdeck-legacy-check-") as temporary:
        binary = Path(temporary) / "asset.exe"
        api.download(ASSET_ID, binary)
        pe = verify_binary(binary)
        checksum = Path(temporary) / "SHA256SUMS.txt"
        api.download(CHECKSUM_ID, checksum)
        raw = checksum.read_bytes()
        require(hashlib.sha256(raw).hexdigest() == CHECKSUM_SHA256
                and f"{SHA256}  {OLD_NAME}\n".encode() in raw,
                "Historical checksum does not retain the original filename/hash mapping.")
    require(read_state(api) == before, "Historical metadata changed during verification; prepare a new plan.")
    after = copy.deepcopy(before)
    original_body = before["release"]["body"]
    after["release"].update(name=TITLE, body=original_body if original_body.startswith(NOTICE) else NOTICE + original_body)
    next(item for item in after["assets"] if item["id"] == ASSET_ID)["name"] = NEW_NAME
    return {"schemaVersion": 1, "repository": REPOSITORY, "releaseId": RELEASE_ID, "assetId": ASSET_ID,
            "oldName": OLD_NAME, "newName": NEW_NAME, "sha256": SHA256, "size": SIZE,
            "pe": pe, "checksumFilePreserved": True, "before": before, "after": after}


def apply_plan(api, plan):
    require(build_plan(api) == plan, "The retained plan or live evidence changed; no metadata was written.")
    current = copy.deepcopy(plan["before"])
    renamed = next(item for item in current["assets"] if item["id"] == ASSET_ID)
    mutations = []
    if renamed["name"] != NEW_NAME:
        api.api(ASSET_PATH, fields={"name": NEW_NAME})
        renamed["name"] = NEW_NAME
        mutations.append("asset-name")
        require(read_state(api) == current, "Asset rename read-back differs from the retained plan.")
    if current["release"] != plan["after"]["release"]:
        require(read_state(api) == current, "Historical metadata changed before the notice update.")
        api.api(RELEASE_PATH, fields={"name": TITLE, "body": plan["after"]["release"]["body"],
                                      "prerelease": True, "make_latest": "false"})
        mutations.append("release-title-and-notice")
    require(read_state(api) == plan["after"], "Historical metadata read-back does not match the approved result.")
    with tempfile.TemporaryDirectory(prefix="opsdeck-legacy-public-") as temporary:
        binary = Path(temporary) / "renamed.exe"
        api.public_download(binary)
        verify_binary(binary)
    return {"success": True, "repository": REPOSITORY, "releaseId": RELEASE_ID, "assetId": ASSET_ID,
            "newName": NEW_NAME, "sha256": SHA256, "size": SIZE, "architecture": "arm64",
            "publicDownloadVerified": True, "historicalChecksumsPreserved": True,
            "otherAssetsUnchanged": True, "originalBodyPreserved": True, "mutations": mutations}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        api = GitHub(dict(os.environ))
        directory = args.output.absolute()
        require(all(not path.is_symlink() for path in (directory, *directory.parents)), "Output path cannot traverse symbolic links.")
        if args.apply:
            plan_path = directory / "REPAIR_PLAN.json"
            require(plan_path.is_file() and not plan_path.is_symlink() and plan_path.stat().st_size < 256000,
                    "A retained bounded repair plan is required.")
            result = apply_plan(api, json.loads(plan_path.read_bytes()))
            (directory / "REPAIR_RESULT.json").write_bytes(canonical(result))
        else:
            require(not directory.exists() or not any(directory.iterdir()), "Use a new or empty repair output directory.")
            plan = build_plan(api)
            directory.mkdir(parents=True, exist_ok=True)
            data = canonical(plan)
            (directory / "REPAIR_PLAN.json").write_bytes(data)
            result = {"prepared": True, "releaseId": RELEASE_ID, "assetId": ASSET_ID,
                      "newName": NEW_NAME, "planSha256": hashlib.sha256(data).hexdigest()}
        print(json.dumps(result))
        return 0
    except (RepairError, OSError, ValueError) as error:
        message = str(error) if isinstance(error, RepairError) else "Repair input or output could not be processed safely."
        print("Legacy release repair stopped: " + message, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
