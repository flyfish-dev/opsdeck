#!/usr/bin/env python3
"""Publish one verified, immutable OpsDeck release through an inspected draft.

Usage: python3 scripts/publish-release.py release-assets VERSIONED_TAG
The default channel is preview. GH_TOKEN remains in the subprocess environment;
neither credentials nor raw gh output are written to logs or temporary files.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
from typing import Any

from release_assets import ARCHITECTURES, EXPECTED_KINDS, PACKAGE_EXTENSIONS


ROOT = Path(__file__).resolve().parents[1]
SHA256 = re.compile(r"[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}")
VERSION = re.compile(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?")
NUMBER = re.compile(r"[1-9]\d*")
REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*")
BASENAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,220}")
METADATA = {"RELEASE_MANIFEST.json", "RELEASE_NOTES.md"}
CHECKSUM_FILE = "SHA256SUMS.txt"
PROVENANCE_FILE = "BUILD_PROVENANCE.sigstore.json"


class PublishError(ValueError):
    """A local or remote release invariant failed; never overwrite it."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise PublishError(message)


def json_object(data: bytes, label: str) -> dict[str, Any]:
    def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in pairs:
            require(key not in result, f"Duplicate JSON field in {label}.")
            result[key] = value
        return result

    try:
        value = json.loads(data, object_pairs_hook=unique,
                           parse_constant=lambda _: (_ for _ in ()).throw(PublishError(f"Invalid JSON number in {label}.")))
    except (UnicodeError, json.JSONDecodeError) as error:
        raise PublishError(f"Invalid UTF-8 JSON in {label}.") from error
    require(isinstance(value, dict) and bool(value), f"Expected a nonempty JSON object in {label}.")
    return value


def safe_basename(value: Any) -> str:
    require(isinstance(value, str) and bool(BASENAME.fullmatch(value)) and value not in (".", ".."),
            "Release assets must use safe, plain basenames without paths or control characters.")
    return value


def regular_file(path: Path) -> None:
    require(not path.is_symlink() and path.is_file() and stat.S_ISREG(path.lstat().st_mode),
            "Release input contains a missing, symbolic-link, or non-regular file.")


def small_file(path: Path, maximum: int = 1024 * 1024) -> bytes:
    regular_file(path)
    require(path.stat().st_size <= maximum, f"Release metadata is too large: {path.name}.")
    with path.open("rb") as source:
        data = source.read(maximum + 1)
    require(len(data) <= maximum, f"Release metadata changed size: {path.name}.")
    return data


def hash_file(path: Path) -> tuple[str, int]:
    digest, size = hashlib.sha256(), 0
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


@dataclass(frozen=True)
class Asset:
    name: str
    sha256: str
    size: int
    path: Path


@dataclass(frozen=True)
class ReleaseInput:
    version: str
    channel: str
    tag: str
    repository: str
    commit: str
    notes: str
    assets: dict[str, Asset]

    @property
    def url(self) -> str:
        return f"https://github.com/{self.repository}/releases/tag/{self.tag}"


def load_release(directory: Path, tag: str, channel: str, environment: dict[str, str],
                 package_path: Path = ROOT / "package.json") -> ReleaseInput:
    """Validate every input before any authenticated GitHub request is made."""
    directory = Path(os.path.abspath(directory))
    require(directory.is_dir(), "Release asset directory does not exist.")
    require(all(not path.is_symlink() for path in (directory, *directory.parents)),
            "Release directory must not traverse symbolic links.")
    version = json_object(small_file(package_path), "package.json").get("version")
    require(isinstance(version, str) and bool(VERSION.fullmatch(version)), "Invalid package.json version.")
    require(channel in ("preview", "stable"), "Release channel must be preview or stable.")
    repository, commit = environment.get("GITHUB_REPOSITORY", ""), environment.get("GITHUB_SHA", "")
    run_id, run_number = environment.get("GITHUB_RUN_ID", ""), environment.get("GITHUB_RUN_NUMBER", "")
    require(bool(REPOSITORY.fullmatch(repository)), "GITHUB_REPOSITORY must be owner/name.")
    require(bool(COMMIT.fullmatch(commit)), "GITHUB_SHA must be a full lowercase commit SHA.")
    require(bool(NUMBER.fullmatch(run_id)), "GITHUB_RUN_ID must be a positive decimal run ID.")
    if channel == "preview":
        require(bool(NUMBER.fullmatch(run_number)), "GITHUB_RUN_NUMBER is required for an immutable preview tag.")
    expected_tag = f"v{version}" + (f"-preview.{run_number}" if channel == "preview" else "")
    require(tag == expected_tag, "Tag does not match package version, channel, and this workflow run number.")

    manifest_data = small_file(directory / "RELEASE_MANIFEST.json")
    manifest = json_object(manifest_data, "RELEASE_MANIFEST.json")
    for key, value in (("version", version), ("channel", channel), ("sourceCommit", commit),
                       ("repository", repository), ("runId", run_id), ("project", "OpsDeck")):
        require(type(manifest.get(key)) is str and manifest[key] == value, f"Release manifest {key} does not match this run.")
    require(type(manifest.get("schemaVersion")) is int and manifest["schemaVersion"] == 1,
            "Unsupported release manifest schemaVersion.")
    require(type(manifest.get("packageCount")) is int and manifest["packageCount"] == 24,
            "Release manifest must declare exactly 24 packages.")
    expected_builds = {(platform, arch) for platform in EXPECTED_KINDS for arch in ARCHITECTURES}
    builds = manifest.get("builds")
    require(isinstance(builds, list) and len(builds) == 6, "Release manifest must contain all six builds.")
    scopes: set[tuple[str, str]] = set()
    for build in builds:
        require(isinstance(build, dict), "Invalid build entry in release manifest.")
        platform, architecture = build.get("platform"), build.get("architecture")
        require(isinstance(platform, str) and isinstance(architecture, str), "Invalid build scope.")
        scope = (platform, architecture)
        require(scope in expected_builds and scope not in scopes, "Duplicate or unknown build scope.")
        scopes.add(scope)
        distribution = build.get("distribution")
        require(isinstance(distribution, dict) and type(distribution.get("ready")) is bool,
                "Build distribution readiness must be an explicit boolean.")
        if channel == "stable":
            require(distribution["ready"] is True, "Stable release blocked: a build is not ready for distribution.")
    require(scopes == expected_builds, "Release is missing a required build scope.")

    files = manifest.get("files")
    require(isinstance(files, list) and len(files) == 24, "Release manifest must list exactly 24 package files.")
    assets: dict[str, Asset] = {}
    package_scopes: set[tuple[str, str, str]] = set()
    for item in files:
        require(isinstance(item, dict), "Invalid package entry in release manifest.")
        name = safe_basename(item.get("name"))
        platform, architecture, kind = item.get("platform"), item.get("architecture"), item.get("kind")
        require(all(isinstance(value, str) for value in (platform, architecture, kind)), "Invalid package scope.")
        require(platform in EXPECTED_KINDS and architecture in ARCHITECTURES and kind in EXPECTED_KINDS[platform],
                "Unknown package platform, architecture, or format.")
        scope = (platform, architecture, kind)
        require(scope not in package_scopes and name not in assets, "Duplicate package name or scope.")
        package_scopes.add(scope)
        expected_name = f"OpsDeck_{version}_{platform}_{architecture}_{kind}.{PACKAGE_EXTENSIONS[(platform, kind)]}"
        require(name == expected_name, "Package basename does not match its version and declared scope.")
        digest, size = item.get("sha256"), item.get("size")
        require(isinstance(digest, str) and bool(SHA256.fullmatch(digest)), "Invalid package SHA-256.")
        require(type(size) is int and size > 0, "Package size must be a positive integer.")
        assets[name] = Asset(name, digest, size, directory / name)

    checksum_data = small_file(directory / CHECKSUM_FILE)
    checksums: dict[str, str] = {}
    try:
        for line in checksum_data.decode("ascii").splitlines():
            match = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
            require(match is not None, "Invalid SHA256SUMS.txt line; expected SHA-256 and a plain basename.")
            name = safe_basename(match[2])
            require(name not in checksums, "Duplicate filename in SHA256SUMS.txt.")
            checksums[name] = match[1]
    except UnicodeError as error:
        raise PublishError("SHA256SUMS.txt must contain ASCII checksums and basenames.") from error
    require(set(checksums) == set(assets) | METADATA,
            "Checksum set must cover exactly the 24 packages, manifest, and release notes.")
    notes_data = small_file(directory / "RELEASE_NOTES.md")
    try:
        notes = notes_data.decode("utf-8")
    except UnicodeError as error:
        raise PublishError("Release notes must be valid UTF-8.") from error
    require(bool(notes.strip()) and "\x00" not in notes, "Release notes are empty or invalid.")
    provenance = small_file(directory / PROVENANCE_FILE, 10 * 1024 * 1024)
    json_object(provenance, PROVENANCE_FILE)
    for name, data in (("RELEASE_MANIFEST.json", manifest_data), ("RELEASE_NOTES.md", notes_data),
                       (CHECKSUM_FILE, checksum_data), (PROVENANCE_FILE, provenance)):
        assets[name] = Asset(name, hashlib.sha256(data).hexdigest(), len(data), directory / name)
    require({path.name for path in directory.iterdir()} == set(assets),
            "Release directory contains missing or unexpected files; nothing outside the allowlist may be uploaded.")
    for name, asset in assets.items():
        regular_file(asset.path)
        require(hash_file(asset.path) == (asset.sha256, asset.size), f"Local asset hash or byte size mismatch: {name}.")
        if name in checksums:
            require(checksums[name] == asset.sha256, f"Checksum does not match the actual file: {name}.")
    return ReleaseInput(version, channel, tag, repository, commit, notes, assets)


class GitHub:
    """Small gh adapter; captured error output is deliberately never exposed."""

    def __init__(self, environment: dict[str, str]):
        require(bool(environment.get("GH_TOKEN")), "GH_TOKEN is required in the environment.")
        self.environment = dict(environment)
        self.environment.pop("GH_DEBUG", None)
        self.environment.update(GH_HOST="github.com", GH_PROMPT_DISABLED="1", GH_PAGER="cat")

    def _run(self, arguments: list[str], output: Any = None) -> subprocess.CompletedProcess:
        try:
            return subprocess.run(["gh", *arguments], env=self.environment,
                                  stdout=output if output is not None else subprocess.PIPE,
                                  stderr=subprocess.PIPE, timeout=900, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise PublishError("GitHub CLI could not complete the operation; existing release assets were preserved.") from error

    def command(self, arguments: list[str]) -> None:
        result = self._run(arguments)
        require(result.returncode == 0, "GitHub CLI operation failed; inspect the retained draft before retrying.")

    def api(self, endpoint: str, *, method: str = "GET", fields: dict[str, str] | None = None,
            json_body: dict[str, Any] | None = None, missing_ok: bool = False) -> Any:
        require(not (fields and json_body), "Choose one structured API body encoding.")
        arguments = ["api", endpoint, "--method", method, "--header", "Accept: application/vnd.github+json"]
        for key, value in (fields or {}).items():
            arguments += ["--raw-field", f"{key}={value}"]
        if json_body is None:
            result = self._run(arguments)
        else:
            # Preserve actual JSON booleans and multiline notes without shell
            # interpolation, environment commands or credentials in a file.
            with tempfile.TemporaryDirectory(prefix="opsdeck-release-request-") as temporary:
                path = Path(temporary) / "body.json"
                path.write_text(json.dumps(json_body, ensure_ascii=False), encoding="utf-8")
                result = self._run([*arguments, "--input", str(path)])
        if result.returncode:
            if missing_ok and b"HTTP 404" in (result.stderr or b""):
                return None
            raise PublishError("GitHub API operation failed; no existing tag or asset was overwritten.")
        try:
            return json.loads(result.stdout)
        except (UnicodeError, json.JSONDecodeError) as error:
            raise PublishError("GitHub API returned an invalid JSON response.") from error

    def download(self, endpoint: str, destination: Path) -> None:
        with destination.open("xb") as output:
            result = self._run(["api", endpoint, "--header", "Accept: application/octet-stream"], output)
        require(result.returncode == 0, "GitHub asset download failed; the release was not approved for publication.")


class Publisher:
    def __init__(self, release: ReleaseInput, github: GitHub):
        self.release, self.github = release, github
        self.api = f"repos/{release.repository}"

    def tag_commit(self) -> str | None:
        reference = self.github.api(f"{self.api}/git/ref/tags/{self.release.tag}", missing_ok=True)
        if reference is None:
            return None
        require(isinstance(reference, dict) and reference.get("ref") == f"refs/tags/{self.release.tag}",
                "GitHub returned an unexpected tag reference.")
        target = reference.get("object")
        seen: set[str] = set()
        for _ in range(8):
            require(isinstance(target, dict) and isinstance(target.get("sha"), str) and bool(COMMIT.fullmatch(target["sha"])),
                    "Tag has an invalid Git object target.")
            if target.get("type") == "commit":
                return target["sha"]
            require(target.get("type") == "tag" and target["sha"] not in seen, "Tag does not resolve to a commit.")
            seen.add(target["sha"])
            annotated = self.github.api(f"{self.api}/git/tags/{target['sha']}")
            require(isinstance(annotated, dict), "Invalid annotated tag response.")
            target = annotated.get("object")
        raise PublishError("Tag annotation depth exceeds the supported limit.")

    def ensure_tag(self) -> None:
        commit = self.tag_commit()
        if commit is None:
            try:
                self.github.api(f"{self.api}/git/refs", method="POST",
                                fields={"ref": f"refs/tags/{self.release.tag}", "sha": self.release.commit})
            except PublishError:
                # A concurrent run may have created the same immutable ref.
                require(self.tag_commit() == self.release.commit,
                        "Tag creation failed or another run selected a different source commit.")
            commit = self.tag_commit()
        require(commit == self.release.commit, "Existing tag points to a different commit; choose a new tag. Tags are never rewritten.")

    def find_release(self) -> dict[str, Any] | None:
        release = self.github.api(f"{self.api}/releases/tags/{self.release.tag}", missing_ok=True)
        if release is not None:
            require(isinstance(release, dict), "Invalid release response.")
            return release
        # The by-tag endpoint may omit unpublished drafts. List authenticated
        # releases explicitly before deciding that a new draft can be created.
        matches = []
        for page in range(1, 101):
            releases = self.github.api(f"{self.api}/releases?per_page=100&page={page}")
            require(isinstance(releases, list) and all(isinstance(item, dict) for item in releases), "Invalid release listing.")
            matches += [item for item in releases if item.get("tag_name") == self.release.tag]
            require(len(matches) <= 1, "More than one release uses this tag; resolve the ambiguity manually.")
            if len(releases) < 100:
                return matches[0] if matches else None
        raise PublishError("Release listing exceeded its safety limit; no draft was created.")

    def create_draft(self) -> dict[str, Any]:
        # The create response gives us an exact identity; do not rediscover the
        # draft through a possibly stale list, and never repeat a creation whose
        # outcome is uncertain. Only missing readbacks of this one ID are retried.
        created = self.github.api(f"{self.api}/releases", method="POST", json_body={
            "tag_name": self.release.tag, "target_commitish": self.release.commit,
            "name": f"OpsDeck {self.release.version} ({self.release.channel})",
            "body": self.release.notes, "draft": True,
            "prerelease": self.release.channel == "preview", "make_latest": "false",
        })
        require(isinstance(created, dict), "Draft creation returned no verifiable identity; no assets were uploaded.")
        release_id = self.validate_release(created)
        require(created["draft"], "Draft creation returned a public release; no assets were uploaded.")
        for attempt in range(6):
            current = self.github.api(f"{self.api}/releases/{release_id}", missing_ok=True)
            if current is not None:
                require(isinstance(current, dict) and self.validate_release(current) == release_id and current["draft"],
                        "Created draft identity changed before upload; no assets were uploaded.")
                return current
            if attempt < 5:
                time.sleep(min(2 ** attempt, 8))
        raise PublishError("Created draft ID could not be read back within the bounded retry window; no assets were uploaded.")

    def validate_release(self, release: dict[str, Any], *, published: bool = False) -> int:
        require(type(release.get("id")) is int and release["id"] > 0, "Release is missing its numeric API ID.")
        require(release.get("tag_name") == self.release.tag and release.get("target_commitish") == self.release.commit,
                "Release tag or target commit does not match the verified source.")
        require(type(release.get("draft")) is bool and type(release.get("prerelease")) is bool, "Release visibility flags are invalid.")
        require(release["prerelease"] == (self.release.channel == "preview"), "Existing release channel does not match this run.")
        require(isinstance(release.get("body"), str) and release["body"].strip() == self.release.notes.strip(),
                "Existing release notes differ; use a new tag instead of changing a published release.")
        if published:
            require(release["draft"] is False and release.get("html_url") == self.release.url,
                    "Final GitHub release is not published at the expected URL.")
        return release["id"]

    def list_assets(self, release_id: int, *, complete: bool) -> dict[str, dict[str, Any]]:
        listing = self.github.api(f"{self.api}/releases/{release_id}/assets?per_page=100")
        require(isinstance(listing, list), "GitHub returned an invalid asset listing.")
        assets: dict[str, dict[str, Any]] = {}
        ids: set[int] = set()
        for item in listing:
            require(isinstance(item, dict), "Invalid release asset.")
            name = safe_basename(item.get("name"))
            require(name in self.release.assets and name not in assets, "Release contains an unexpected or duplicate asset; no assets were modified.")
            asset_id = item.get("id")
            require(type(asset_id) is int and asset_id > 0 and asset_id not in ids, "Release asset ID is invalid or duplicated.")
            expected = self.release.assets[name]
            require(item.get("state") == "uploaded" and type(item.get("size")) is int and item["size"] == expected.size,
                    f"Remote asset is incomplete or has the wrong byte size: {name}.")
            if item.get("digest") is not None:
                require(item["digest"] == f"sha256:{expected.sha256}", f"Remote asset digest differs: {name}.")
            assets[name] = item
            ids.add(asset_id)
        if complete:
            require(set(assets) == set(self.release.assets), "Release asset set is incomplete; publication was stopped.")
        return assets

    def verify_downloads(self, assets: dict[str, dict[str, Any]], directory: Path) -> None:
        directory.mkdir()
        for name, remote in sorted(assets.items()):
            destination = directory / name
            self.github.download(f"{self.api}/releases/assets/{remote['id']}", destination)
            expected = self.release.assets[name]
            require(hash_file(destination) == (expected.sha256, expected.size), f"Downloaded asset hash or size mismatch: {name}.")

    def assert_unchanged(self, before: dict[str, dict[str, Any]], after: dict[str, dict[str, Any]]) -> None:
        require({name: item["id"] for name, item in before.items()} == {name: item["id"] for name, item in after.items()},
                "Release assets changed during verification; publication was stopped.")

    def publish(self) -> bool:
        """Return True only for a previously published, byte-identical release."""
        with tempfile.TemporaryDirectory(prefix="opsdeck-release-") as temporary:
            temporary_path = Path(temporary)
            staging = temporary_path / "upload"
            staging.mkdir()
            # Freeze only validated bytes, so input changes cannot upload an
            # unverified file between the local check and the gh invocation.
            for name, asset in sorted(self.release.assets.items()):
                regular_file(asset.path)
                digest, size = hashlib.sha256(), 0
                with asset.path.open("rb") as source, (staging / name).open("xb") as target:
                    while chunk := source.read(1024 * 1024):
                        target.write(chunk)
                        digest.update(chunk)
                        size += len(chunk)
                require((digest.hexdigest(), size) == (asset.sha256, asset.size), f"Asset changed before upload: {name}.")
            release = self.find_release()
            if release is not None:
                self.validate_release(release)
                if not release["draft"]:
                    require(self.tag_commit() == self.release.commit,
                            "Published release tag is missing or targets a different commit; it will not be recreated or rewritten.")
                else:
                    self.ensure_tag()
            else:
                self.ensure_tag()
            if release is None:
                release = self.create_draft()
            release_id = self.validate_release(release)
            was_published = not release["draft"]
            existing = self.list_assets(release_id, complete=was_published)
            if was_published:
                self.verify_downloads(existing, temporary_path / "published-downloads")
            else:
                if existing:
                    self.verify_downloads(existing, temporary_path / "existing-draft-downloads")
                for name in sorted(set(self.release.assets) - set(existing)):
                    current = self.github.api(f"{self.api}/releases/{release_id}")
                    require(isinstance(current, dict) and self.validate_release(current) == release_id and current["draft"],
                            "Release became public during upload; no further assets were uploaded.")
                    self.github.command(["release", "upload", self.release.tag, str(staging / name), "--repo", self.release.repository])
                existing = self.list_assets(release_id, complete=True)
                self.verify_downloads(existing, temporary_path / "draft-downloads")
            self.assert_unchanged(existing, self.list_assets(release_id, complete=True))
            require(self.tag_commit() == self.release.commit, "Tag changed during release verification.")
            current = self.github.api(f"{self.api}/releases/{release_id}")
            require(isinstance(current, dict) and self.validate_release(current) == release_id, "Release identity changed during verification.")
            if not was_published:
                require(current["draft"], "Another process published the draft before verification completed.")
                self.github.command(["release", "edit", self.release.tag, "--repo", self.release.repository,
                                     "--draft=false", "--prerelease" if self.release.channel == "preview" else "--prerelease=false",
                                     "--latest=false" if self.release.channel == "preview" else "--latest=true"])
            final = self.github.api(f"{self.api}/releases/{release_id}")
            require(isinstance(final, dict) and self.validate_release(final, published=True) == release_id,
                    "Final release identity could not be verified.")
            require(self.tag_commit() == self.release.commit, "Final tag does not point to the verified source commit.")
            self.assert_unchanged(existing, self.list_assets(release_id, complete=True))
            return was_published


def write_job_result(release: ReleaseInput, environment: dict[str, str], *, success: bool, existing: bool = False) -> None:
    status = "Verified existing release" if existing else "Published verified release"
    if not success:
        status = "Release publication stopped; existing drafts and assets were preserved"
    summary = (f"## {status}\n\n"
               f"- Release: [{release.tag}]({release.url})\n"
               f"- Channel: `{release.channel}`\n- Source commit: `{release.commit}`\n"
               f"- Asset verification: {'28 of 28 files downloaded and SHA-256 checked' if success else 'incomplete; inspect the draft before retrying'}\n")
    if environment.get("GITHUB_STEP_SUMMARY"):
        with Path(environment["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as output:
            output.write(summary)
    if success and environment.get("GITHUB_OUTPUT"):
        with Path(environment["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
            output.write(f"release_url={release.url}\nrelease_tag={release.tag}\nrelease_channel={release.channel}\nsource_commit={release.commit}\nverified_assets=28\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("tag")
    parser.add_argument("--channel", choices=("preview", "stable"), default="preview")
    arguments = parser.parse_args()
    environment, release = dict(os.environ), None
    try:
        release = load_release(arguments.directory, arguments.tag, arguments.channel, environment)
        existing = Publisher(release, GitHub(environment)).publish()
    except (PublishError, OSError) as error:
        if release is not None:
            try:
                write_job_result(release, environment, success=False)
            except OSError:
                pass
        # OSError paths and gh output can include unexpected environment data.
        print(f"Release stopped: {error if isinstance(error, PublishError) else 'a local file operation failed.'}", file=sys.stderr)
        return 1
    try:
        write_job_result(release, environment, success=True, existing=existing)
    except OSError:
        print("Release verified; could not write the workflow summary/output files.", file=sys.stderr)
    print(f"{'Verified existing release' if existing else 'Published verified release'}: {release.url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
