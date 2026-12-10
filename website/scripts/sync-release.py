#!/usr/bin/env python3
"""Verify public OpsDeck releases, mirror their bytes, then advance R2 catalogs.

No upload or mutation is made to GitHub. R2 writes are conditional. A partial
mirror has no public catalog and cannot be served by the download Worker.
"""
from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
from datetime import datetime
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from typing import Any
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
SPEC = importlib.util.spec_from_file_location("opsdeck_release_publisher", ROOT / "scripts/publish-release.py")
publisher = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = publisher
SPEC.loader.exec_module(publisher)
import release_assets as release_policy

REPOSITORY = "flyfish-dev/opsdeck"
WORKFLOW = ".github/workflows/full-release.yml"
WORKFLOW_NAME = "Build and verify complete OpsDeck release"
TAG = re.compile(r"v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-preview\.([1-9]\d*))?")
MAX_ASSET_BYTES = 512 * 1024 * 1024
MAX_CATALOG_BYTES = 4 * 1024 * 1024
METADATA = {"RELEASE_MANIFEST.json", "RELEASE_NOTES.md", "SHA256SUMS.txt", "BUILD_PROVENANCE.sigstore.json"}
IMMUTABLE = "public, max-age=31536000, immutable, no-transform"
OPTIONAL_NOT_RUN = {"windows": {"windows-installers-runtime"}, "linux": {"rpm-runtime"}, "macos": set()}


class SyncError(ValueError):
    """A verified mirror could not be completed; published catalogs stay intact."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise SyncError(message)


def canonical(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def tag_parts(tag: str) -> tuple[str, str, str]:
    match = TAG.fullmatch(tag) if isinstance(tag, str) else None
    require(match is not None, "Only the fixed OpsDeck stable/preview version tags are supported.")
    return match[1], "preview" if match[2] else "stable", match[2] or ""


def tag_order(tag: str) -> tuple[int, ...]:
    version, _, number = tag_parts(tag)
    return (*[int(part) for part in version.split(".")], int(number or "0"))


def expected_names(version: str) -> set[str]:
    return METADATA | {
        f"OpsDeck_{version}_{platform}_{architecture}_{kind}.{publisher.PACKAGE_EXTENSIONS[(platform, kind)]}"
        for platform, kinds in publisher.EXPECTED_KINDS.items()
        for architecture in publisher.ARCHITECTURES for kind in kinds
    }


def release_assets(release: Any, tag: str) -> dict[str, dict[str, Any]]:
    version, channel, _ = tag_parts(tag)
    require(isinstance(release, dict) and release.get("tag_name") == tag, "GitHub returned a different release tag.")
    require(type(release.get("id")) is int and release["id"] > 0, "Invalid release identity.")
    require(release.get("draft") is False, "A draft release must never enter the public mirror.")
    require(type(release.get("prerelease")) is bool and release["prerelease"] == (channel == "preview"), "Release channel mismatch.")
    require(release.get("html_url") == f"https://github.com/{REPOSITORY}/releases/tag/{tag}", "Release repository mismatch.")
    published = release.get("published_at", "")
    require(isinstance(published, str) and bool(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", published)), "Release is not publicly published.")
    try:
        datetime.strptime(published, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError as error:
        raise SyncError("Invalid release publication time.") from error
    require(isinstance(release.get("target_commitish"), str) and bool(publisher.COMMIT.fullmatch(release["target_commitish"])),
            "Release target must be the publisher's complete commit SHA.")
    assets = release.get("assets")
    require(isinstance(assets, list) and len(assets) == 28, "Public release must contain exactly 28 verified assets.")
    result: dict[str, dict[str, Any]] = {}
    ids: set[int] = set()
    for asset in assets:
        require(isinstance(asset, dict), "Invalid GitHub asset.")
        name = publisher.safe_basename(asset.get("name"))
        require(name not in result and type(asset.get("id")) is int and asset["id"] > 0 and asset["id"] not in ids,
                "Duplicate asset identity.")
        require(asset.get("state") == "uploaded", "An unfinished asset must never enter the mirror.")
        require(type(asset.get("size")) is int and 0 < asset["size"] <= MAX_ASSET_BYTES, "Invalid or oversized release asset.")
        require(isinstance(asset.get("digest"), str) and bool(re.fullmatch(r"sha256:[0-9a-f]{64}", asset["digest"])),
                "GitHub must expose the SHA-256 of every published asset.")
        require(asset.get("url") == f"https://api.github.com/repos/{REPOSITORY}/releases/assets/{asset['id']}", "Foreign asset API URL.")
        require(asset.get("browser_download_url") == f"https://github.com/{REPOSITORY}/releases/download/{tag}/{name}", "Foreign asset download URL.")
        result[name] = asset
        ids.add(asset["id"])
    require(set(result) == expected_names(version), "Release filenames do not match the fixed 24-package allowlist.")
    return result


def fingerprint(release: dict[str, Any]) -> bytes:
    assets = release_assets(release, release["tag_name"])
    return canonical({key: release[key] for key in ("id", "tag_name", "target_commitish", "draft", "prerelease", "published_at")} | {
        "assets": sorted((item["id"], name, item["size"], item["digest"]) for name, item in assets.items())})


class GitHub(publisher.GitHub):
    def release(self, tag: str, *, missing_ok: bool = False) -> dict[str, Any] | None:
        tag_parts(tag)
        value = self.api(f"repos/{REPOSITORY}/releases/tags/{tag}", missing_ok=missing_ok)
        if value is not None:
            require(isinstance(value, dict) and type(value.get("id")) is int, "Invalid GitHub release response.")
            value["assets"] = self.api(f"repos/{REPOSITORY}/releases/{value['id']}/assets?per_page=100")
        return value

    def candidates(self) -> list[dict[str, Any]]:
        releases: list[dict[str, Any]] = []
        # Explicit bound: this is a release website, not an unrestricted API proxy.
        for page in range(1, 11):
            values = self.api(f"repos/{REPOSITORY}/releases?per_page=100&page={page}")
            require(isinstance(values, list), "Invalid GitHub release listing.")
            releases.extend(item for item in values if isinstance(item, dict) and item.get("draft") is False
                            and isinstance(item.get("tag_name"), str) and TAG.fullmatch(item["tag_name"]))
            if len(values) < 100:
                return releases
        raise SyncError("Release discovery exceeded its bounded listing; select an explicit tag.")

    def source_run(self, run_id: str, commit: str | None = None) -> dict[str, Any]:
        require(isinstance(run_id, str) and bool(publisher.NUMBER.fullmatch(run_id)), "Invalid source workflow run ID.")
        run = self.api(f"repos/{REPOSITORY}/actions/runs/{run_id}")
        require(isinstance(run, dict) and run.get("id") == int(run_id) and run.get("name") == WORKFLOW_NAME
                and run.get("path") == WORKFLOW and run.get("head_branch") == "main"
                and run.get("event") in ("push", "workflow_dispatch") and run.get("conclusion") == "success"
                and run.get("head_repository", {}).get("full_name") == REPOSITORY,
                "Only a successful full-release workflow from this repository's main branch may be mirrored.")
        require(isinstance(run.get("head_sha"), str) and bool(publisher.COMMIT.fullmatch(run["head_sha"]))
                and (commit is None or run["head_sha"] == commit), "Source workflow commit mismatch.")
        require(type(run.get("run_number")) is int and run["run_number"] > 0, "Invalid source workflow run number.")
        return run

    def tag_commit(self, tag: str) -> str:
        reference = self.api(f"repos/{REPOSITORY}/git/ref/tags/{tag}")
        item = reference.get("object", {}) if isinstance(reference, dict) else {}
        for _ in range(8):
            require(isinstance(item, dict) and isinstance(item.get("sha"), str) and bool(publisher.COMMIT.fullmatch(item["sha"])),
                    "Invalid release tag target.")
            if item.get("type") == "commit":
                return item["sha"]
            require(item.get("type") == "tag", "Unsupported release tag target.")
            reference = self.api(f"repos/{REPOSITORY}/git/tags/{item['sha']}")
            item = reference.get("object", {})
        raise SyncError("Release tag chain is too deep.")

    def package_json(self, commit: str) -> bytes:
        value = self.api(f"repos/{REPOSITORY}/contents/package.json?ref={commit}")
        require(isinstance(value, dict) and value.get("encoding") == "base64" and value.get("type") == "file",
                "Could not read package.json at the release commit.")
        try:
            data = base64.b64decode("".join(value["content"].split()), validate=True)
        except (KeyError, TypeError, ValueError) as error:
            raise SyncError("Invalid source package.json response.") from error
        require(len(data) <= 64 * 1024, "Source package.json exceeds its size limit.")
        publisher.json_object(data, "source package.json")
        return data

    def download_asset(self, asset: dict[str, Any], destination: Path) -> None:
        # gh handles GitHub's authenticated API -> public blob redirect. Caller
        # supplies only a validated numeric asset ID in our constant repository.
        self.download(f"repos/{REPOSITORY}/releases/assets/{asset['id']}", destination)
        require(publisher.hash_file(destination) == (asset["digest"].removeprefix("sha256:"), asset["size"]),
                f"Published asset download failed its GitHub digest/size check: {destination.name}.")

    def verify_provenance(self, directory: Path, commit: str) -> None:
        for path in sorted(directory.iterdir()):
            if path.name == publisher.PROVENANCE_FILE:
                continue
            self.command(["attestation", "verify", str(path), "--repo", REPOSITORY,
                          "--bundle", str(directory / publisher.PROVENANCE_FILE),
                          "--signer-workflow", f"{REPOSITORY}/{WORKFLOW}",
                          "--source-digest", commit, "--deny-self-hosted-runners"])


class R2:
    """S3 adapter. The SDK signs requests; credentials never enter files/logs."""
    def __init__(self, client: Any, bucket: str):
        self.client, self.bucket = client, bucket

    @staticmethod
    def status(error: Exception) -> int:
        response = getattr(error, "response", {})
        return response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)

    def head(self, key: str) -> dict[str, Any] | None:
        try:
            return self.client.head_object(Bucket=self.bucket, Key=key)
        except Exception as error:
            if self.status(error) == 404:
                return None
            raise SyncError("R2 metadata lookup failed.") from error

    def get(self, key: str) -> dict[str, Any] | None:
        try:
            return self.client.get_object(Bucket=self.bucket, Key=key)
        except Exception as error:
            if self.status(error) == 404:
                return None
            raise SyncError("R2 download failed.") from error

    def put(self, key: str, body: Any, size: int, digest: str, *, previous: str | None = None,
            cache_control: str = IMMUTABLE, content_type: str = "application/octet-stream") -> bool:
        condition = {"IfMatch": previous} if previous is not None else {"IfNoneMatch": "*"}
        try:
            self.client.put_object(Bucket=self.bucket, Key=key, Body=body, ContentLength=size,
                                   ContentType=content_type, CacheControl=cache_control,
                                   Metadata={"sha256": digest}, ChecksumSHA256=base64.b64encode(bytes.fromhex(digest)).decode("ascii"),
                                   **condition)
            return True
        except Exception as error:
            if self.status(error) == 412:
                return False
            raise SyncError("R2 conditional upload failed; no catalog was published.") from error


def read_verified(store: R2, key: str, maximum: int = MAX_CATALOG_BYTES) -> tuple[bytes, str] | None:
    result = store.get(key)
    if result is None:
        return None
    body = result["Body"]
    try:
        size = result.get("ContentLength")
        require(type(size) is int and 0 < size <= maximum, "Stored catalog size is invalid.")
        data = body.read(maximum + 1)
        require(len(data) == size and len(data) <= maximum, "Stored catalog is incomplete.")
        require(result.get("Metadata", {}).get("sha256") == hashlib.sha256(data).hexdigest(), "Stored catalog digest is invalid.")
        require(isinstance(result.get("ETag"), str) and bool(result["ETag"]), "Stored catalog has no conditional-write validator.")
        return data, result["ETag"]
    finally:
        body.close()


def verify_object(store: R2, key: str, expected_hash: str, expected_size: int) -> None:
    result = store.get(key)
    require(result is not None, "A mirrored object disappeared before catalog publication.")
    body = result["Body"]
    try:
        require(result.get("ContentLength") == expected_size and result.get("Metadata", {}).get("sha256") == expected_hash,
                "Stored object metadata differs from verified release bytes.")
        digest, size = hashlib.sha256(), 0
        while chunk := body.read(1024 * 1024):
            size += len(chunk)
            require(size <= expected_size, "Stored object exceeds its verified length.")
            digest.update(chunk)
        require(size == expected_size and digest.hexdigest() == expected_hash, "R2 read-back byte verification failed.")
    finally:
        body.close()


def put_immutable(store: R2, key: str, data: bytes, *, content_type: str = "application/json") -> str:
    digest = hashlib.sha256(data).hexdigest()
    store.put(key, data, len(data), digest, content_type=content_type)
    verify_object(store, key, digest, len(data))
    return digest


def advance_latest(store: R2, catalog: dict[str, Any], digest: str) -> bool:
    key = f"catalog/latest/{catalog['channel']}.json"
    pointer = {"schemaVersion": 1, "repository": REPOSITORY, "channel": catalog["channel"],
               "tag": catalog["tag"], "publishedAt": catalog["publishedAt"], "catalogSha256": digest}
    data = canonical(pointer)
    for _ in range(5):
        previous = read_verified(store, key)
        etag = None
        if previous:
            old_data, etag = previous
            old = publisher.json_object(old_data, "latest release pointer")
            require(old.get("schemaVersion") == 1 and old.get("repository") == REPOSITORY and old.get("channel") == catalog["channel"]
                    and isinstance(old.get("catalogSha256"), str) and bool(publisher.SHA256.fullmatch(old["catalogSha256"])),
                    "Existing latest pointer is invalid; it was not overwritten.")
            require(tag_parts(old.get("tag"))[1] == catalog["channel"], "Latest pointer channel mismatch.")
            if old["tag"] == catalog["tag"]:
                require(old_data == data, "Same release tag has different catalog bytes; use a new version/tag.")
                return False
            if tag_order(old["tag"]) > tag_order(catalog["tag"]):
                return False
        if store.put(key, data, len(data), hashlib.sha256(data).hexdigest(), previous=etag,
                     cache_control="public, max-age=60", content_type="application/json"):
            # A newer concurrent writer may already have advanced the pointer.
            latest = read_verified(store, key)
            require(latest is not None, "Latest pointer disappeared after publication.")
            current = publisher.json_object(latest[0], "latest release pointer")
            require(current.get("repository") == REPOSITORY and current.get("channel") == catalog["channel"]
                    and tag_order(current.get("tag")) >= tag_order(catalog["tag"]), "Latest pointer read-back failed.")
            if current.get("tag") == catalog["tag"]:
                require(latest[0] == data, "Latest pointer content changed during verification.")
            return True
    raise SyncError("Latest pointer changed repeatedly; safe to retry without overwriting versions.")


def make_catalog(release: dict[str, Any], verified: Any, manifest: dict[str, Any]) -> dict[str, Any]:
    files = {item["name"]: item for item in manifest["files"]}
    packages, metadata = [], []
    for name, asset in sorted(verified.assets.items()):
        item = {"name": name, "size": asset.size, "sha256": asset.sha256,
                "downloadUrl": f"/downloads/{verified.tag}/{name}",
                "githubUrl": f"https://github.com/{REPOSITORY}/releases/download/{verified.tag}/{name}"}
        if name in files:
            item.update({key: files[name][key] for key in ("platform", "architecture", "kind")})
            packages.append(item)
        else:
            metadata.append(item)
    builds = []
    for build in manifest["builds"]:
        label = f"{build['platform']}-{build['architecture']}"
        try:
            checks = release_policy._checks(build.get("checks"), label)
            release_policy._distribution(build.get("distribution"), build["platform"], label, verified.channel)
        except release_policy.ReleaseAssetError as error:
            raise SyncError(f"Published build metadata failed the original release policy: {error}") from error
        for name, check in checks.items():
            require(check["status"] != "not-run" or name in OPTIONAL_NOT_RUN[build["platform"]],
                    "An essential or unknown check is marked not-run; the release cannot be mirrored.")
        builds.append({key: build[key] for key in ("platform", "architecture", "checks", "distribution")})
    return {"schemaVersion": 1, "repository": REPOSITORY, "tag": verified.tag, "version": verified.version,
            "channel": verified.channel, "sourceCommit": verified.commit, "runId": manifest["runId"],
            "releaseId": release["id"], "publishedAt": release["published_at"], "releaseUrl": verified.url,
            "buildUrl": f"https://github.com/{REPOSITORY}/actions/runs/{manifest['runId']}",
            "notes": verified.notes, "builds": builds, "packages": packages, "metadata": metadata}


@dataclass
class PreparedRelease:
    verified: Any
    catalog: dict[str, Any]
    catalog_data: bytes
    source_fingerprint: bytes


def prepare_release(github: GitHub, tag: str, directory: Path, *, expected_run_id: str | None = None,
                    expected_commit: str | None = None) -> PreparedRelease:
    """Read-only GitHub verification; no R2 account or credentials required.

    A caller-owned directory can retain the exact 28 assets for a subsequent
    mirror job. Existing files are verified and reused, never overwritten.
    """
    version, channel, number = tag_parts(tag)
    release = github.release(tag)
    remote_assets = release_assets(release, tag)
    initial = fingerprint(release)
    commit = github.tag_commit(tag)
    require(commit == release["target_commitish"] and (expected_commit is None or commit == expected_commit), "Release tag/source commit mismatch.")
    directory = Path(os.path.abspath(directory))
    require(all(not path.is_symlink() for path in (directory, *directory.parents)), "Release input must not traverse symbolic links.")
    directory.mkdir(parents=True, exist_ok=True)
    require(directory.is_dir() and {path.name for path in directory.iterdir()} <= set(remote_assets),
            "Release input contains files outside the 28-asset allowlist.")
    for name, asset in sorted(remote_assets.items()):
        destination = directory / name
        if destination.exists() or destination.is_symlink():
            publisher.regular_file(destination)
            require(publisher.hash_file(destination) == (asset["digest"].removeprefix("sha256:"), asset["size"]),
                    f"Existing release input does not match its published asset: {name}.")
        else:
            with tempfile.TemporaryDirectory(prefix="opsdeck-fetch-", dir=directory.parent) as temporary:
                downloaded = Path(temporary) / name
                github.download_asset(asset, downloaded)
                # Same-filesystem atomic create: unlike replace, link cannot
                # silently overwrite a file that appeared during the download.
                os.link(downloaded, destination)
    manifest = publisher.json_object(publisher.small_file(directory / "RELEASE_MANIFEST.json"), "release manifest")
    run_id = manifest.get("runId")
    require(expected_run_id is None or run_id == expected_run_id, "Release belongs to a different workflow run.")
    run = github.source_run(run_id, commit)
    require(channel != "preview" or str(run["run_number"]) == number, "Preview tag does not match its source run number.")
    with tempfile.TemporaryDirectory(prefix="opsdeck-source-") as temporary:
        package_path = Path(temporary).resolve() / "package.json"
        package_path.write_bytes(github.package_json(commit))
        verified = publisher.load_release(directory, tag, channel,
            {"GITHUB_REPOSITORY": REPOSITORY, "GITHUB_SHA": commit, "GITHUB_RUN_ID": run_id,
             "GITHUB_RUN_NUMBER": number}, package_path=package_path)
    require(verified.version == version, "Release version mismatch.")
    catalog = make_catalog(release, verified, manifest)
    github.verify_provenance(directory, commit)
    require(fingerprint(github.release(tag)) == initial and github.tag_commit(tag) == commit,
            "Public release changed during verification; nothing was published to R2.")
    catalog_data = canonical(catalog)
    require(len(catalog_data) <= MAX_CATALOG_BYTES, "Public release catalog exceeds the Worker size bound.")
    return PreparedRelease(verified, catalog, catalog_data, initial)


def mirror_prepared(github: GitHub, store: R2, prepared: PreparedRelease) -> dict[str, Any]:
    verified, catalog = prepared.verified, prepared.catalog
    key = f"catalog/releases/{verified.tag}.json"
    existing = read_verified(store, key)
    require(existing is None or existing[0] == prepared.catalog_data, "Immutable release catalog already exists with different bytes.")
    for name, asset in sorted(verified.assets.items()):
        # Revalidate reusable local inputs immediately before writing, not just
        # when the prepare step ran. S3 checksums additionally bind upload bytes.
        publisher.regular_file(asset.path)
        require(publisher.hash_file(asset.path) == (asset.sha256, asset.size), "Verified release input changed before mirroring.")
        object_key = f"objects/{asset.sha256}/{name}"
        with asset.path.open("rb") as body:
            store.put(object_key, body, asset.size, asset.sha256)
        verify_object(store, object_key, asset.sha256, asset.size)
    require(fingerprint(github.release(verified.tag)) == prepared.source_fingerprint and github.tag_commit(verified.tag) == verified.commit,
            "Release changed while mirroring; partial objects remain private and no catalog was published.")
    digest = put_immutable(store, key, prepared.catalog_data)
    advanced = advance_latest(store, catalog, digest)
    return {"tag": verified.tag, "sourceCommit": verified.commit, "channel": verified.channel, "assetCount": 28,
            "catalogSha256": digest, "latestAdvanced": advanced, "releaseUrl": verified.url}


def synchronize(github: GitHub, store: R2, tag: str, *, expected_run_id: str | None = None,
                expected_commit: str | None = None, directory: Path | None = None) -> dict[str, Any]:
    if directory is not None:
        prepared = prepare_release(github, tag, directory, expected_run_id=expected_run_id, expected_commit=expected_commit)
        return mirror_prepared(github, store, prepared)
    with tempfile.TemporaryDirectory(prefix="opsdeck-release-mirror-") as temporary:
        prepared = prepare_release(github, tag, Path(temporary).resolve() / "assets",
                                   expected_run_id=expected_run_id, expected_commit=expected_commit)
        return mirror_prepared(github, store, prepared)


def write_catalog(path: Path, data: bytes) -> None:
    path = Path(os.path.abspath(path))
    require(all(not item.is_symlink() for item in (path, *path.parents)), "Catalog output must not traverse symbolic links.")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="opsdeck-catalog-", dir=path.parent) as temporary:
        staging = Path(temporary) / "catalog.json"
        staging.write_bytes(data)
        os.replace(staging, path)


def token_id(account: str, token: str) -> str:
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, request, file_pointer, code, message, headers, new_url):
            return None

    opener = urllib.request.build_opener(NoRedirect())
    for path in (f"accounts/{account}/tokens/verify", "user/tokens/verify"):
        request = urllib.request.Request(f"https://api.cloudflare.com/client/v4/{path}",
                                         headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
        try:
            with opener.open(request, timeout=15) as response:
                data = response.read(64 * 1024 + 1)
            require(len(data) <= 64 * 1024, "Token verification response exceeded its bound.")
            value = publisher.json_object(data, "token verification response")
            result = value.get("result", {})
            require(value.get("success") is True and isinstance(result, dict) and result.get("status") == "active"
                    and isinstance(result.get("id"), str) and bool(re.fullmatch(r"[0-9a-f]{32}", result["id"])),
                    "Cloudflare token is not active.")
            return result["id"]
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            if status not in (401, 403, 404):
                raise SyncError("Cloudflare token verification failed.") from None
        except (OSError, urllib.error.URLError):
            raise SyncError("Cloudflare token verification could not be reached.") from None
    raise SyncError("Could not verify token identity; configure CLOUDFLARE_API_TOKEN_ID or a bucket-scoped R2 token.")


def temporary_credentials(account: str, bucket: str, parent_id: str, parent_secret: str,
                          *, issued_at: int | None = None) -> dict[str, str]:
    """Cloudflare's documented local HS256 delegation, scoped to this writer."""
    issued = int(time.time()) if issued_at is None else issued_at
    claims = {"bucket": bucket, "actions": ["HeadObject", "GetObject", "PutObject"],
              "paths": {"prefixPaths": ["objects/", "catalog/"], "objectPaths": []},
              "sub": account, "iss": parent_id, "aud": f"{account}.r2.cloudflarestorage.com",
              "iat": issued, "exp": issued + 3600}

    def segment(value: Any) -> str:
        return base64.urlsafe_b64encode(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).rstrip(b"=").decode("ascii")

    unsigned = f"{segment({'alg': 'HS256', 'typ': 'JWT'})}.{segment(claims)}"
    signature = hmac.new(parent_secret.encode("utf-8"), unsigned.encode("ascii"), hashlib.sha256).digest()
    jwt = f"{unsigned}.{base64.urlsafe_b64encode(signature).rstrip(b'=').decode('ascii')}"
    return {"aws_access_key_id": parent_id, "aws_secret_access_key": hashlib.sha256(jwt.encode("ascii")).hexdigest(),
            "aws_session_token": base64.b64encode(f"jwt/{jwt}".encode("ascii")).decode("ascii")}


def writer_credentials(environment: dict[str, str], account: str, bucket: str) -> dict[str, str]:
    access, secret = environment.get("R2_ACCESS_KEY_ID"), environment.get("R2_SECRET_ACCESS_KEY")
    if access or secret:
        require(bool(access) and bool(secret), "Configure both bucket-scoped R2 credential fields.")
        if environment.get("R2_SESSION_TOKEN"):
            return {"aws_access_key_id": access, "aws_secret_access_key": secret,
                    "aws_session_token": environment["R2_SESSION_TOKEN"]}
    else:
        # An optional dedicated R2 API token takes precedence over the deployer
        # token. Neither path creates tokens or widens the parent's permissions.
        token = environment.get("OPSDECK_R2_API_TOKEN") or environment.get("CLOUDFLARE_API_TOKEN")
        require(bool(token) and len(token) <= 4096 and not any(character.isspace() for character in token),
                "An existing R2-capable API token or bucket-scoped R2 credentials must be configured.")
        access = (environment.get("OPSDECK_R2_API_TOKEN_ID") if environment.get("OPSDECK_R2_API_TOKEN")
                  else environment.get("CLOUDFLARE_API_TOKEN_ID")) or token_id(account, token)
        require(bool(re.fullmatch(r"[0-9a-f]{32}", access)), "Invalid parent token identifier.")
        secret = hashlib.sha256(token.encode("utf-8")).hexdigest()
    return temporary_credentials(account, bucket, access, secret)


def configured_store(environment: dict[str, str]) -> R2:
    account = environment.get("CLOUDFLARE_ACCOUNT_ID", "")
    bucket = environment.get("OPSDECK_RELEASE_BUCKET") or "opsdeck-releases"
    missing = [name for name in ("CLOUDFLARE_ACCOUNT_ID",) if not environment.get(name)]
    if environment.get("R2_ACCESS_KEY_ID") or environment.get("R2_SECRET_ACCESS_KEY"):
        missing.extend(name for name in ("R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY") if not environment.get(name))
    elif not environment.get("OPSDECK_R2_API_TOKEN") and not environment.get("CLOUDFLARE_API_TOKEN"):
        missing.append("OPSDECK_R2_API_TOKEN or CLOUDFLARE_API_TOKEN (alternatively R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY)")
    require(not missing, "Missing mirror configuration: " + "; ".join(missing) + ".")
    require(bool(re.fullmatch(r"[0-9a-f]{32}", account)), "Invalid format for CLOUDFLARE_ACCOUNT_ID.")
    require(bool(re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket)), "Invalid format for OPSDECK_RELEASE_BUCKET.")
    credentials = writer_credentials(environment, account, bucket)
    try:
        import boto3
        from botocore.config import Config
    except ImportError as error:
        raise SyncError("Install the pinned website/scripts/requirements-release-sync.txt dependencies.") from error
    client = boto3.client("s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com", region_name="auto",
        **credentials,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}, connect_timeout=15, read_timeout=60,
                      retries={"mode": "standard", "max_attempts": 3},
                      request_checksum_calculation="when_required", response_checksum_validation="when_required"))
    return R2(client, bucket)


def select_tags(github: GitHub, tag: str | None, run_id: str | None, commit: str | None,
                channel: str | None = None) -> list[str]:
    if commit:
        require(bool(publisher.COMMIT.fullmatch(commit)), "Expected source commit must be a full SHA.")
    run = github.source_run(run_id, commit) if run_id else None
    if tag:
        require(channel is None or tag_parts(tag)[1] == channel, "Selected tag and channel differ.")
        tag_parts(tag)
        return [tag]
    candidates = github.candidates()
    selected = {}
    for release in candidates:
        if run and release.get("target_commitish") != run["head_sha"]:
            continue
        _, release_channel, number = tag_parts(release["tag_name"])
        if channel is not None and release_channel != channel:
            continue
        if run and release_channel == "preview" and number != str(run["run_number"]):
            continue
        old = selected.get(release_channel)
        if old is None or tag_order(release["tag_name"]) > tag_order(old):
            selected[release_channel] = release["tag_name"]
    require(bool(selected), "No published OpsDeck release matches this source run/channel selection.")
    return sorted(selected.values(), key=tag_order)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", help="An exact immutable OpsDeck release tag; omitted selects newest per channel")
    parser.add_argument("--run-id", help="Require this successful full-release run")
    parser.add_argument("--expected-commit", help="Require this exact source SHA")
    parser.add_argument("--channel", choices=("preview", "stable"), help="Select only one release channel")
    parser.add_argument("--prepare-only", action="store_true", help="Verify and export a catalog without R2 credentials or writes")
    parser.add_argument("--assets-dir", type=Path, help="Keep/reuse the 28 exact release assets; requires one selected tag")
    parser.add_argument("--catalog-output", type=Path, help="Public JSON output for --prepare-only")
    arguments = parser.parse_args()
    try:
        environment = dict(os.environ)
        require(environment.get("GITHUB_REPOSITORY", REPOSITORY) == REPOSITORY, "This mirror only serves flyfish-dev/opsdeck.")
        require(not arguments.prepare_only or arguments.catalog_output is not None, "--prepare-only requires --catalog-output.")
        require(arguments.prepare_only or arguments.catalog_output is None, "--catalog-output requires --prepare-only.")
        store = None if arguments.prepare_only else configured_store(environment)
        github = GitHub(environment)
        tags = select_tags(github, arguments.tag, arguments.run_id, arguments.expected_commit, arguments.channel)
        require(not (arguments.prepare_only or arguments.assets_dir) or len(tags) == 1,
                "Choose one --tag or --channel when preparing a catalog or retaining inputs.")
        if arguments.prepare_only:
            with tempfile.TemporaryDirectory(prefix="opsdeck-release-prepare-") as temporary:
                directory = arguments.assets_dir or Path(temporary).resolve() / "assets"
                require(arguments.catalog_output.resolve() not in (directory.resolve(), *directory.resolve().parents)
                        and directory.resolve() not in arguments.catalog_output.resolve().parents,
                        "Catalog output must be outside the exact release-asset directory.")
                prepared = prepare_release(github, tags[0], directory, expected_run_id=arguments.run_id,
                                           expected_commit=arguments.expected_commit)
                write_catalog(arguments.catalog_output, prepared.catalog_data)
                print(json.dumps({"preparedRelease": tags[0], "assetCount": 28, "mirrored": False,
                                  "catalogSha256": hashlib.sha256(prepared.catalog_data).hexdigest()}))
            return 0
        results = [synchronize(github, store, tag, expected_run_id=arguments.run_id,
                               expected_commit=arguments.expected_commit, directory=arguments.assets_dir) for tag in tags]
        print(json.dumps({"verifiedMirrors": results}, ensure_ascii=False))
        if environment.get("GITHUB_STEP_SUMMARY"):
            with open(environment["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
                summary.write("\n## Verified OpsDeck release mirrors\n\n")
                for result in results:
                    summary.write(f"- [{result['tag']}]({result['releaseUrl']}): 28 assets downloaded, attestation verified, "
                                  f"mirrored and read back; source `{result['sourceCommit']}`; "
                                  f"catalog SHA-256 `{result['catalogSha256']}`.\n")
        return 0
    except (SyncError, publisher.PublishError) as error:
        print(f"Release mirror blocked: {error}", file=sys.stderr)
        return 1
    except Exception:
        # SDK and network exceptions can contain signed URLs/headers. Never echo.
        print("Release mirror failed before completion; existing published versions were preserved.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
