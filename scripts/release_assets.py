"""Validate and aggregate the six independently built OpsDeck package manifests.

This module uses only the Python standard library. It never infers verification
results from old releases, treats an unsigned package as signed, or removes an
existing output directory. Package contents are checked against the manifests;
platform builders remain responsible for the architecture/format checks they
report in ``checks``.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
from typing import Any


EXPECTED_KINDS = {
    "windows": ("msi", "setup", "standalone", "portable", "msix"),
    "macos": ("dmg", "app"),
    "linux": ("deb", "rpm", "appimage", "portable", "standalone"),
}
ARCHITECTURES = ("x64", "arm64")
PACKAGE_EXTENSIONS = {
    ("windows", "msi"): "msi",
    ("windows", "setup"): "exe",
    ("windows", "standalone"): "exe",
    ("windows", "portable"): "zip",
    ("windows", "msix"): "msix",
    ("macos", "dmg"): "dmg",
    ("macos", "app"): "zip",
    ("linux", "deb"): "deb",
    ("linux", "rpm"): "rpm",
    ("linux", "appimage"): "AppImage",
    ("linux", "portable"): "tar.gz",
    ("linux", "standalone"): "bin",
}
_MANIFEST_KEYS = {
    "schemaVersion", "platform", "architecture", "version", "sourceCommit",
    "runId", "files", "checks", "distribution",
}
_FILE_KEYS = {"kind", "path", "size", "sha256"}
_DISTRIBUTION_KEYS = {"ready", "signing", "notarization", "notes"}
_CHECK_STATUSES = {"passed", "failed", "not-run", "not-applicable"}
_SIGNING_STATUSES = {"unsigned", "self-signed", "publisher-signed", "mixed", "not-applicable"}
_NOTARIZATION_STATUSES = {"notarized", "not-notarized", "not-applicable"}
_SENSITIVE_SUFFIXES = {
    ".pfx", ".p12", ".pem", ".key", ".jks", ".keystore", ".kdbx",
    ".sqlite", ".sqlite3", ".db",
}
_SENSITIVE_NAMES = {".npmrc", ".netrc", ".pypirc", "credentials", "credentials.json"}
_VERSION = re.compile(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?")
_COMMIT = re.compile(r"[0-9a-f]{40}")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_RUN_ID = re.compile(r"[1-9]\d*")
_CHECK_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,63}")
_REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")


class ReleaseAssetError(ValueError):
    """A release input did not meet the current build's explicit contract."""


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ReleaseAssetError(message)


def _exact_keys(value: Any, keys: set[str], label: str) -> dict[str, Any]:
    _require(isinstance(value, dict) and set(value) == keys,
             f"{label} must contain exactly: {', '.join(sorted(keys))}")
    return value


def _text(value: Any, label: str, maximum: int = 4000) -> str:
    _require(isinstance(value, str) and bool(value.strip()) and len(value) <= maximum,
             f"{label} must be nonempty text of at most {maximum} characters")
    _require(not any(ord(char) < 32 and char not in "\n\t" for char in value),
             f"{label} contains control characters")
    return value


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = {}
    for key, value in pairs:
        _require(key not in result, f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _invalid_json_number(value: str) -> None:
    raise ReleaseAssetError(f"invalid JSON number: {value}")


def read_json(path: Path) -> Any:
    _require(path.stat().st_size <= 1024 * 1024, f"manifest is too large: {path.name}")
    try:
        return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_no_duplicate_keys,
                          parse_constant=_invalid_json_number)
    except (UnicodeError, json.JSONDecodeError) as error:
        raise ReleaseAssetError(f"invalid UTF-8 JSON in {path.name}: {error}") from error


def _is_link(path: Path) -> bool:
    # Directory junctions can escape the artifact tree on Windows even when
    # Path.is_symlink() is false. Python 3.12 exposes them separately.
    return path.is_symlink() or getattr(path, "is_junction", lambda: False)()


def _absolute_without_symlinks(path: str | Path) -> Path:
    candidate = Path(os.path.abspath(path))
    for entry in (candidate, *candidate.parents):
        _require(not _is_link(entry), f"symbolic links or junctions are not accepted: {entry}")
    return candidate


def _sensitive_name(name: str) -> bool:
    lower = name.lower()
    return (lower in _SENSITIVE_NAMES or lower == ".env" or lower.startswith(".env.")
            or Path(lower).suffix in _SENSITIVE_SUFFIXES)


def _discover_manifests(source: Path) -> list[Path]:
    found = []
    for directory, dirs, files in os.walk(source, followlinks=False):
        for name in sorted(dirs + files):
            path = Path(directory) / name
            _require(not _is_link(path), f"symbolic links or junctions are not accepted: {path.relative_to(source)}")
            _require(not _sensitive_name(name), f"sensitive file or directory in release input: {path.relative_to(source)}")
            mode = path.lstat().st_mode
            _require(stat.S_ISDIR(mode) or stat.S_ISREG(mode),
                     f"non-regular entry in release input: {path.relative_to(source)}")
            if stat.S_ISREG(mode) and name == "build-manifest.json":
                found.append(path)
    _require(len(found) == 6, f"expected exactly 6 build manifests; found {len(found)}")
    found.sort()
    for index, path in enumerate(found):
        for other in found[index + 1:]:
            _require(path.parent not in other.parent.parents and other.parent not in path.parent.parents,
                     "build manifest directories must be isolated, not nested")
    return found


def _relative_package_path(base: Path, value: Any) -> Path:
    value = _text(value, "package path", 1000)
    _require("\\" not in value and ":" not in value and not any(ord(char) < 32 for char in value),
             "package path must be a POSIX relative path without drive letters or control characters")
    parts = value.split("/")
    _require(not PurePosixPath(value).is_absolute() and all(part not in ("", ".", "..") for part in parts),
             "package path must not be absolute, empty or escape its manifest directory")
    _require(not any(_sensitive_name(part) for part in parts), "sensitive package paths are not allowed")
    result = base.joinpath(*parts)
    for entry in (result, *result.parents):
        if entry == base:
            break
        _require(not _is_link(entry), "package paths must not traverse symbolic links or junctions")
    _require(result.is_file() and stat.S_ISREG(result.lstat().st_mode), f"missing regular package file: {value}")
    _require(result.resolve().is_relative_to(base.resolve()), "package path escaped its manifest directory")
    return result


def _hash_and_size(path: Path) -> tuple[str, int]:
    digest, size = hashlib.sha256(), 0
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _checks(value: Any, label: str) -> dict[str, Any]:
    _require(isinstance(value, dict) and 2 <= len(value) <= 100, f"{label}.checks must be a check object")
    _require({"build", "package-structure"}.issubset(value), f"{label} is missing build or package-structure checks")
    for name, check in value.items():
        _require(isinstance(name, str) and bool(_CHECK_NAME.fullmatch(name)), f"invalid check name in {label}")
        _exact_keys(check, {"status", "detail"}, f"{label}.checks.{name}")
        _require(isinstance(check["status"], str) and check["status"] in _CHECK_STATUSES, f"invalid check status in {label}.{name}")
        _text(check["detail"], f"{label}.checks.{name}.detail")
        _require(check["status"] != "failed", f"{label} check failed: {name}")
    for name in ("build", "package-structure"):
        _require(value[name]["status"] == "passed", f"{label} requires a passed {name} check")
    return value


def _distribution(value: Any, platform: str, label: str, channel: str) -> dict[str, Any]:
    _exact_keys(value, _DISTRIBUTION_KEYS, f"{label}.distribution")
    _require(type(value["ready"]) is bool, f"{label}.distribution.ready must be a boolean")
    _require(isinstance(value["signing"], str) and value["signing"] in _SIGNING_STATUSES, f"invalid signing status in {label}")
    _require(isinstance(value["notarization"], str) and value["notarization"] in _NOTARIZATION_STATUSES,
             f"invalid notarization status in {label}")
    if platform == "macos":
        _require(value["notarization"] != "not-applicable", f"{label} must state its actual macOS notarization status")
        _require(value["signing"] != "not-applicable", f"{label} must state its actual macOS signing status")
    else:
        _require(value["notarization"] == "not-applicable", f"notarization is only applicable to macOS: {label}")
    if platform == "windows":
        _require(value["signing"] != "not-applicable", f"{label} must state its actual Windows signing status")
    _require(isinstance(value["notes"], list) and len(value["notes"]) <= 30, f"{label}.distribution.notes must be a list")
    for note in value["notes"]:
        _text(note, f"{label}.distribution.notes item")
    if channel == "stable":
        _require(value["ready"] is True, f"stable release blocked: {label} distribution.ready is not true")
    return value


def _validate_manifest(path: Path, source: Path, version: str, source_commit: str,
                       run_id: str, channel: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    raw = _exact_keys(read_json(path), _MANIFEST_KEYS, str(path.relative_to(source)))
    _require(type(raw["schemaVersion"]) is int and raw["schemaVersion"] == 1, "unsupported build manifest schemaVersion")
    platform, architecture = raw["platform"], raw["architecture"]
    _require(isinstance(platform, str) and platform in EXPECTED_KINDS, "unknown build platform")
    _require(isinstance(architecture, str) and architecture in ARCHITECTURES, "unknown build architecture")
    label = f"{platform}-{architecture}"
    for field, expected in (("version", version), ("sourceCommit", source_commit), ("runId", run_id)):
        _require(type(raw[field]) is str and raw[field] == expected, f"{label} {field} does not match this release")
    checks = _checks(raw["checks"], label)
    distribution = _distribution(raw["distribution"], platform, label, channel)
    files = raw["files"]
    _require(isinstance(files, list), f"{label}.files must be a list")
    kinds, paths, packages = set(), set(), []
    for item in files:
        _exact_keys(item, _FILE_KEYS, f"{label}.files item")
        kind = item["kind"]
        _require(isinstance(kind, str) and kind in EXPECTED_KINDS[platform], f"unknown package kind in {label}: {kind}")
        _require(kind not in kinds, f"duplicate package kind in {label}: {kind}")
        kinds.add(kind)
        package = _relative_package_path(path.parent, item["path"])
        path_key = item["path"].casefold()
        _require(path_key not in paths, f"duplicate package path in {label}")
        paths.add(path_key)
        extension = PACKAGE_EXTENSIONS[(platform, kind)]
        if (platform, kind) == ("linux", "standalone"):
            _require(package.suffix.lower() in ("", ".bin"), f"invalid standalone binary extension in {label}")
        else:
            _require(package.name.lower().endswith("." + extension.lower()), f"package extension does not match {label}/{kind}")
        _require(type(item["size"]) is int and item["size"] > 0, f"invalid package size in {label}/{kind}")
        _require(isinstance(item["sha256"], str) and bool(_SHA256.fullmatch(item["sha256"])), f"invalid sha256 in {label}/{kind}")
        digest, size = _hash_and_size(package)
        _require(size == item["size"], f"package size mismatch in {label}/{kind}")
        _require(digest == item["sha256"], f"package sha256 mismatch in {label}/{kind}")
        packages.append({"platform": platform, "architecture": architecture, "kind": kind,
                         "filename": f"OpsDeck_{version}_{platform}_{architecture}_{kind}.{extension}",
                         "size": size, "sha256": digest, "sourcePath": package.relative_to(source).as_posix(),
                         "_path": package})
    _require(kinds == set(EXPECTED_KINDS[platform]), f"missing required package kinds in {label}: {', '.join(sorted(set(EXPECTED_KINDS[platform]) - kinds))}")
    manifest_sha256, _ = _hash_and_size(path)
    build = {"platform": platform, "architecture": architecture,
             "manifest": path.relative_to(source).as_posix(), "manifestSha256": manifest_sha256,
             "checks": checks, "distribution": distribution}
    return build, packages


def _markdown(value: str) -> str:
    return (value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace("|", "\\|").replace("`", "\\`").replace("\n", " ").replace("\t", " "))


def _release_notes(manifest: dict[str, Any], repository: str) -> str:
    version, channel = manifest["version"], manifest["channel"]
    title = f"OpsDeck {version}" + (" — preview" if channel == "preview" else " — stable")
    lines = [f"# {title}", ""]
    # Customer-facing changes come from the exact checked-out version, before
    # engineering evidence. They never replace the current run's verification.
    if re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        highlights = Path(__file__).resolve().parents[1] / "docs" / "releases" / f"{version}.md"
        if highlights.is_file():
            text = highlights.read_text(encoding="utf-8")
            _require(len(text.encode("utf-8")) <= 32768, "Version highlights are too large")
            lines += [text.strip(), ""]
    lines += [f"Source commit: `{manifest['sourceCommit']}`.",
             f"Build run: https://github.com/{repository}/actions/runs/{manifest['runId']}", "",
             "## Download matrix", "", "| Platform | Architecture | Packages |", "| --- | --- | --- |"]
    for platform in EXPECTED_KINDS:
        for architecture in ARCHITECTURES:
            lines.append(f"| {platform} | {architecture} | {', '.join(EXPECTED_KINDS[platform])} |")
    lines += ["", "All 24 required packages were matched to this version, source commit and workflow run,",
              "and their declared byte sizes and SHA-256 hashes were verified during aggregation.",
              "`SHA256SUMS.txt` also covers `RELEASE_MANIFEST.json` and these release notes.", "",
              "## Checks recorded by this build", "",
              "Only the following current-run checks are reported. A package build or structure check",
              "does not establish installation, startup, signing, store certification, or production tax-provider validation.", "",
              "| Build | Check | Status | Evidence / detail |", "| --- | --- | --- | --- |"]
    for build in manifest["builds"]:
        label = f"{build['platform']}-{build['architecture']}"
        for name, check in sorted(build["checks"].items()):
            lines.append(f"| {label} | {_markdown(name)} | {check['status']} | {_markdown(check['detail'])} |")
    lines += ["", "## Distribution status", "",
              "| Build | Release readiness | Signing | macOS notarization |", "| --- | --- | --- | --- |"]
    for build in manifest["builds"]:
        distribution = build["distribution"]
        label = f"{build['platform']}-{build['architecture']}"
        ready = "ready" if distribution["ready"] else "not ready"
        lines.append(f"| {label} | {ready} | {distribution['signing']} | {distribution['notarization']} |")
    lines.append("")
    for build in manifest["builds"]:
        label, distribution = f"{build['platform']}-{build['architecture']}", build["distribution"]
        if distribution["signing"] == "unsigned":
            lines.append(f"- **{label}: unsigned.** No publisher-signature verification is claimed.")
        elif distribution["signing"] == "self-signed":
            lines.append(f"- **{label}: self-signed.** A self-signed certificate does not establish public publisher trust or store certification.")
        elif distribution["signing"] == "mixed":
            lines.append(f"- **{label}: mixed signing states.** Do not assume every package has a trusted publisher signature; see the build notes.")
        if distribution["notarization"] == "not-notarized":
            lines.append(f"- **{label}: not notarized.** Apple notarization is not claimed.")
        for note in distribution["notes"]:
            lines.append(f"- {label}: {_markdown(note)}")
    lines += ["", "Release readiness is the builder's explicit distribution decision; it does not change the signature",
              "or notarization status above. Production tax API access still requires the operator's valid authorization,",
              "provider configuration and real integration acceptance. Package checks do not submit tax returns or payments.", ""]
    return "\n".join(lines)


def _copy_verified(package: dict[str, Any], destination: Path) -> None:
    # Recheck while copying so a changed source cannot silently produce an asset
    # whose published checksum describes the bytes from an earlier validation.
    source = package["_path"]
    _absolute_without_symlinks(source)
    digest, size = hashlib.sha256(), 0
    with source.open("rb") as reader, destination.open("xb") as writer:
        while chunk := reader.read(1024 * 1024):
            writer.write(chunk)
            digest.update(chunk)
            size += len(chunk)
    _require(size == package["size"] and digest.hexdigest() == package["sha256"],
             f"package changed while being copied: {package['filename']}")
    if package["platform"] == "linux" and package["kind"] in ("standalone", "appimage"):
        destination.chmod(0o755)


def prepare_release_assets(source: str | Path, target: str | Path, *, version: str,
                           source_commit: str, run_id: str, channel: str = "preview",
                           repository: str = "flyfish-dev/opsdeck") -> dict[str, Any]:
    """Validate the entire input, then create a new output directory exclusively.

    Validation failures leave the target absent. An existing target, including an
    empty directory, is an error. I/O failure after creation leaves a partial new
    output and fails the caller; no existing directories or files are removed.
    """
    _require(isinstance(version, str) and bool(_VERSION.fullmatch(version)), "expected version must be a safe semantic version")
    _require(isinstance(source_commit, str) and bool(_COMMIT.fullmatch(source_commit)), "expected source commit must be a full lowercase SHA-1")
    _require(isinstance(run_id, str) and bool(_RUN_ID.fullmatch(run_id)), "expected run ID must be a positive decimal string")
    _require(channel in ("preview", "stable"), "channel must be preview or stable")
    _require(isinstance(repository, str) and bool(_REPOSITORY.fullmatch(repository)), "repository must be owner/name")
    source_path, target_path = _absolute_without_symlinks(source), _absolute_without_symlinks(target)
    _require(source_path.is_dir(), f"missing artifact directory: {source_path}")
    _require(not target_path.exists(), f"output already exists; choose a new directory: {target_path}")
    _require(source_path != target_path and source_path not in target_path.parents and target_path not in source_path.parents,
             "input and output directories must be separate, not nested")
    manifests = _discover_manifests(source_path)
    builds, packages, scopes = [], [], set()
    for path in manifests:
        build, entries = _validate_manifest(path, source_path, version, source_commit, run_id, channel)
        scope = (build["platform"], build["architecture"])
        _require(scope not in scopes, f"duplicate build manifest for {scope[0]}-{scope[1]}")
        scopes.add(scope)
        builds.append(build)
        packages.extend(entries)
    expected_scopes = {(platform, architecture) for platform in EXPECTED_KINDS for architecture in ARCHITECTURES}
    _require(scopes == expected_scopes and len(packages) == 24, "release must cover exactly all 6 builds and 24 packages")
    _require(len({package["filename"].casefold() for package in packages}) == 24, "normalized package names collide")
    order = {scope: index for index, scope in enumerate((p, a) for p in EXPECTED_KINDS for a in ARCHITECTURES)}
    builds.sort(key=lambda build: order[(build["platform"], build["architecture"])])
    packages.sort(key=lambda package: package["filename"])
    manifest = {"schemaVersion": 1, "project": "OpsDeck", "version": version, "channel": channel,
                "sourceCommit": source_commit, "runId": run_id, "repository": repository, "packageCount": 24,
                "builds": builds, "files": [{("name" if key == "filename" else key): value
                                              for key, value in package.items() if key != "_path"} for package in packages]}
    metadata = {"RELEASE_MANIFEST.json": json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + "\n",
                "RELEASE_NOTES.md": _release_notes(manifest, repository)}
    target_path.parent.mkdir(parents=True, exist_ok=True)
    target_path.mkdir(exist_ok=False)
    for package in packages:
        _copy_verified(package, target_path / package["filename"])
    checksums = {package["filename"]: package["sha256"] for package in packages}
    for name, content in metadata.items():
        data = content.encode("utf-8")
        with (target_path / name).open("xb") as handle:
            handle.write(data)
        checksums[name] = hashlib.sha256(data).hexdigest()
    with (target_path / "SHA256SUMS.txt").open("x", encoding="utf-8", newline="\n") as handle:
        handle.write("".join(f"{checksums[name]}  {name}\n" for name in sorted(checksums)))
    return manifest
