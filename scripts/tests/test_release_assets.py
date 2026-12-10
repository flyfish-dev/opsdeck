"""Release aggregation contract tests using tiny, local, non-executable fixtures."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
from release_assets import ReleaseAssetError, prepare_release_assets  # noqa: E402


VERSION = "0.10.1"
COMMIT = "a" * 40
RUN_ID = "1234567890"
KINDS = {
    "windows": {"msi": "msi", "setup": "exe", "standalone": "exe", "portable": "zip", "msix": "msix"},
    "macos": {"dmg": "dmg", "app": "zip"},
    "linux": {"deb": "deb", "rpm": "rpm", "appimage": "AppImage", "portable": "tar.gz", "standalone": "bin"},
}


def write_manifest(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


@contextmanager
def fixture(*, ready=False):
    with tempfile.TemporaryDirectory(prefix="opsdeck-release-test-") as temporary:
        # macOS uses /var/folders, whose /var ancestor is a system symlink.
        # Tests use its physical path without weakening real input validation.
        root = Path(temporary).resolve()
        source, target = root / "input", root / "output"
        manifests = {}
        for platform, kinds in KINDS.items():
            for architecture in ("x64", "arm64"):
                base = source / f"download-{platform}" / f"{platform}-{architecture}"
                (base / "packages").mkdir(parents=True)
                files = []
                for kind, extension in kinds.items():
                    name = f"original-{kind}.{extension}"
                    if (platform, kind) == ("linux", "standalone"):
                        name = "indiebiz-manager"
                    if (platform, kind) == ("macos", "app"):
                        name = "OpsDeck.app.zip"
                    relative = f"packages/{name}"
                    data = f"NOT A REAL PACKAGE: {platform}/{architecture}/{kind}\n".encode()
                    (base / relative).write_bytes(data)
                    files.append({"kind": kind, "path": relative, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})
                manifest = {"schemaVersion": 1, "platform": platform, "architecture": architecture,
                            "version": VERSION, "sourceCommit": COMMIT, "runId": RUN_ID, "files": files,
                            "checks": {
                                "build": {"status": "passed", "detail": f"Current fixture build for {platform}/{architecture}"},
                                "package-structure": {"status": "passed", "detail": "Current fixture format checks"},
                                "runtime": {"status": "not-run", "detail": "No installer or GUI is executed in these unit fixtures"},
                            },
                            "distribution": {"ready": ready,
                                             "signing": "not-applicable" if platform == "linux" else "unsigned",
                                             "notarization": "not-notarized" if platform == "macos" else "not-applicable",
                                             "notes": ["Local test fixture; no production package or credential"]}}
                path = base / "build-manifest.json"
                write_manifest(path, manifest)
                manifests[(platform, architecture)] = path
        yield root, source, target, manifests


def aggregate(source, target, **overrides):
    options = {"version": VERSION, "source_commit": COMMIT, "run_id": RUN_ID}
    options.update(overrides)
    return prepare_release_assets(source, target, **options)


class ReleaseAssetsTests(unittest.TestCase):
    def make_symlink(self, link, destination, *, directory=False):
        try:
            link.symlink_to(destination, target_is_directory=directory)
        except (NotImplementedError, PermissionError) as error:
            self.skipTest(f"This host cannot create a symlink fixture: {error}")
        except OSError as error:
            if getattr(error, "winerror", None) == 1314:
                self.skipTest("The Windows runner does not grant symlink creation privileges")
            raise

    def test_exact_24_package_matrix_has_stable_names_and_all_output_hashes(self):
        with fixture() as (_, source, target, manifests):
            result = aggregate(source, target)
            expected = {f"OpsDeck_{VERSION}_{platform}_{arch}_{kind}.{extension}"
                        for platform, kinds in KINDS.items() for arch in ("x64", "arm64")
                        for kind, extension in kinds.items()}
            self.assertEqual(len(expected), 24)
            self.assertEqual({item.name for item in target.iterdir()}, expected | {"SHA256SUMS.txt", "RELEASE_MANIFEST.json", "RELEASE_NOTES.md"})
            self.assertEqual(result["packageCount"], 24)
            self.assertEqual(result["channel"], "preview")
            self.assertEqual(len(result["builds"]), 6)
            self.assertEqual(result, json.loads((target / "RELEASE_MANIFEST.json").read_text()))
            sums = (target / "SHA256SUMS.txt").read_text().splitlines()
            self.assertEqual(len(sums), 26)
            for line in sums:
                digest, name = line.split("  ", 1)
                self.assertEqual(digest, hashlib.sha256((target / name).read_bytes()).hexdigest())
            self.assertEqual([line.split("  ", 1)[1] for line in sums], sorted(expected | {"RELEASE_MANIFEST.json", "RELEASE_NOTES.md"}))
            self.assertTrue(all(path.is_file() for path in manifests.values()), "input manifests must remain unchanged")

    def test_fixture_resolves_a_symlinked_system_temporary_directory(self):
        factory = tempfile.TemporaryDirectory
        with factory(prefix="opsdeck-temp-parent-") as temporary:
            parent = Path(temporary).resolve()
            physical = parent / "physical-temp"
            physical.mkdir()
            alias = parent / "system-temp-alias"
            self.make_symlink(alias, physical, directory=True)
            with patch.object(tempfile, "TemporaryDirectory", side_effect=lambda **kwargs: factory(dir=alias, **kwargs)):
                with fixture() as (root, source, target, _):
                    self.assertTrue(root.is_relative_to(physical))
                    self.assertEqual(aggregate(source, target)["packageCount"], 24)

    def test_notes_report_only_current_checks_and_actual_distribution(self):
        with fixture() as (_, source, target, manifests):
            path = manifests[("macos", "arm64")]
            raw = json.loads(path.read_text())
            raw["distribution"]["signing"] = "self-signed"
            raw["checks"]["special-check"] = {"status": "passed", "detail": "CURRENT-RUN-ONLY-42"}
            write_manifest(path, raw)
            aggregate(source, target)
            notes = (target / "RELEASE_NOTES.md").read_text()
            self.assertIn("CURRENT-RUN-ONLY-42", notes)
            self.assertIn("not-run", notes)
            self.assertIn("unsigned", notes)
            self.assertIn("self-signed", notes)
            self.assertIn("not notarized", notes)
            self.assertNotIn("179", notes)
            self.assertNotIn("installation and startup verified", notes)
            self.assertNotIn("native Rust tests pass", notes)
            self.assertIn(f"/actions/runs/{RUN_ID}", notes)

    def test_results_are_deterministic_and_ignore_unlisted_non_sensitive_files(self):
        with fixture() as (root, source, target, _):
            (source / "unpublished-build-log.txt").write_text("This file must not become a release asset")
            aggregate(source, target)
            other = root / "second-output"
            aggregate(source, other)
            self.assertEqual({p.name: p.read_bytes() for p in target.iterdir()}, {p.name: p.read_bytes() for p in other.iterdir()})

    def test_missing_or_extra_manifests_are_rejected_before_output_creation(self):
        for count in (5, 7):
            with self.subTest(count=count), fixture() as (_, source, target, manifests):
                if count == 5:
                    next(iter(manifests.values())).unlink()
                else:
                    extra = source / "extra" / "build-manifest.json"
                    extra.parent.mkdir()
                    extra.write_bytes(next(iter(manifests.values())).read_bytes())
                with self.assertRaisesRegex(ReleaseAssetError, "exactly 6"):
                    aggregate(source, target)
                self.assertFalse(target.exists())

    def test_same_platform_and_architecture_cannot_replace_a_missing_build(self):
        with fixture() as (_, source, target, manifests):
            path = manifests[("linux", "arm64")]
            raw = json.loads(path.read_text())
            raw["architecture"] = "x64"
            write_manifest(path, raw)
            with self.assertRaisesRegex(ReleaseAssetError, "duplicate build manifest"):
                aggregate(source, target)
            self.assertFalse(target.exists())

    def test_package_matrix_rejects_missing_unknown_duplicate_and_shared_files(self):
        for change in ("missing", "unknown", "duplicate-kind", "duplicate-path"):
            with self.subTest(change=change), fixture() as (_, source, target, manifests):
                path = manifests[("windows", "x64")]
                raw = json.loads(path.read_text())
                if change == "missing":
                    raw["files"].pop()
                elif change == "unknown":
                    raw["files"][0]["kind"] = "certificate"
                elif change == "duplicate-kind":
                    raw["files"].append(raw["files"][0].copy())
                else:
                    setup = next(item for item in raw["files"] if item["kind"] == "setup")
                    standalone = next(item for item in raw["files"] if item["kind"] == "standalone")
                    standalone.update({key: setup[key] for key in ("path", "size", "sha256")})
                write_manifest(path, raw)
                with self.assertRaises(ReleaseAssetError):
                    aggregate(source, target)
                self.assertFalse(target.exists())

    def test_version_commit_run_and_schema_are_bound_to_the_expected_release(self):
        cases = (("version", "0.10.0"), ("sourceCommit", "b" * 40), ("sourceCommit", COMMIT[:7]),
                 ("runId", "999999"), ("runId", int(RUN_ID)), ("schemaVersion", 2), ("schemaVersion", True))
        for field, value in cases:
            with self.subTest(field=field, value=value), fixture() as (_, source, target, manifests):
                path = manifests[("windows", "arm64")]
                raw = json.loads(path.read_text())
                raw[field] = value
                write_manifest(path, raw)
                with self.assertRaises(ReleaseAssetError):
                    aggregate(source, target)
                self.assertFalse(target.exists())

    def test_expected_identity_is_required_instead_of_trusting_the_manifest(self):
        for override in ({"version": "../../other"}, {"source_commit": ""}, {"source_commit": "a" * 7}, {"run_id": ""}, {"run_id": 42}):
            with self.subTest(override=override), fixture() as (_, source, target, _):
                with self.assertRaises(ReleaseAssetError):
                    aggregate(source, target, **override)
                self.assertFalse(target.exists())

    def test_size_and_hash_require_the_actual_bytes(self):
        for change in ("hash", "size", "zero", "boolean", "missing-file", "changed-bytes"):
            with self.subTest(change=change), fixture() as (_, source, target, manifests):
                path = manifests[("linux", "x64")]
                raw = json.loads(path.read_text())
                item = raw["files"][0]
                if change == "hash":
                    item["sha256"] = "0" * 64
                elif change == "size":
                    item["size"] += 1
                elif change == "zero":
                    item["size"] = 0
                elif change == "boolean":
                    item["size"] = True
                elif change == "missing-file":
                    (path.parent / item["path"]).unlink()
                else:
                    package = path.parent / item["path"]
                    package.write_bytes(b"X" * item["size"])
                write_manifest(path, raw)
                with self.assertRaises(ReleaseAssetError):
                    aggregate(source, target)
                self.assertFalse(target.exists())

    def test_path_escapes_and_windows_aliases_are_rejected(self):
        for malicious in ("../outside.msi", "/outside.msi", "C:/outside.msi", "..\\outside.msi", "packages/../outside.msi", "packages//file.msi", "packages/./file.msi", "packages/file.msi:stream", "packages/file\n.msi"):
            with self.subTest(path=malicious), fixture() as (_, source, target, manifests):
                path = manifests[("windows", "x64")]
                raw = json.loads(path.read_text())
                raw["files"][0]["path"] = malicious
                write_manifest(path, raw)
                with self.assertRaises(ReleaseAssetError):
                    aggregate(source, target)
                self.assertFalse(target.exists())

    def test_symlinks_are_rejected_for_packages_directories_and_source_roots(self):
        for kind in ("package", "directory", "source"):
            with self.subTest(kind=kind), fixture() as (root, source, target, manifests):
                outside = root / "outside"
                outside.mkdir()
                secret = outside / "some-file"
                secret.write_text("must not be followed")
                if kind == "package":
                    path = manifests[("linux", "x64")]
                    item = json.loads(path.read_text())["files"][0]
                    package = path.parent / item["path"]
                    package.unlink()
                    self.make_symlink(package, secret)
                elif kind == "directory":
                    self.make_symlink(source / "linked-directory", outside, directory=True)
                else:
                    alias = root / "source-alias"
                    self.make_symlink(alias, source, directory=True)
                    source = alias
                with self.assertRaisesRegex(ReleaseAssetError, "symbolic links"):
                    aggregate(source, target)
                self.assertFalse(target.exists())

    def test_sensitive_files_cannot_be_silently_collected_or_published(self):
        for name in ("private.PFX", "signing.p12", "client.pem", ".env", ".env.production", "ledger.sqlite3", "credentials.json"):
            with self.subTest(name=name), fixture() as (_, source, target, _):
                (source / name).write_text("NON-SECRET TEST FIXTURE")
                with self.assertRaisesRegex(ReleaseAssetError, "sensitive"):
                    aggregate(source, target)
                self.assertFalse(target.exists())

    def test_nested_manifest_scopes_cannot_share_an_artifact_directory(self):
        with fixture() as (_, source, target, manifests):
            old = manifests[("linux", "arm64")]
            nested = manifests[("linux", "x64")].parent / "nested"
            old.parent.rename(nested)
            with self.assertRaisesRegex(ReleaseAssetError, "isolated"):
                aggregate(source, target)
            self.assertFalse(target.exists())

    def test_duplicate_json_keys_are_rejected(self):
        with fixture() as (_, source, target, manifests):
            path = manifests[("macos", "x64")]
            content = path.read_text().replace('"schemaVersion": 1,', '"schemaVersion": 1, "schemaVersion": 1,', 1)
            path.write_text(content)
            with self.assertRaisesRegex(ReleaseAssetError, "duplicate JSON key"):
                aggregate(source, target)
            self.assertFalse(target.exists())

    def test_failed_or_absent_current_required_checks_block_both_channels(self):
        for channel in ("preview", "stable"):
            for kind in ("missing", "not-run", "failed", "unrelated-failure"):
                with self.subTest(channel=channel, kind=kind), fixture(ready=True) as (_, source, target, manifests):
                    path = manifests[("macos", "x64")]
                    raw = json.loads(path.read_text())
                    if kind == "missing":
                        del raw["checks"]["build"]
                    elif kind == "unrelated-failure":
                        raw["checks"]["runtime"]["status"] = "failed"
                    else:
                        raw["checks"]["build"]["status"] = kind
                    write_manifest(path, raw)
                    with self.assertRaises(ReleaseAssetError):
                        aggregate(source, target, channel=channel)
                    self.assertFalse(target.exists())

    def test_stable_needs_an_explicit_ready_boolean_for_every_build(self):
        for readiness in (False, "true", 1, None):
            with self.subTest(readiness=readiness), fixture(ready=True) as (_, source, target, manifests):
                path = manifests[("windows", "arm64")]
                raw = json.loads(path.read_text())
                raw["distribution"]["ready"] = readiness
                write_manifest(path, raw)
                with self.assertRaises(ReleaseAssetError):
                    aggregate(source, target, channel="stable")
                self.assertFalse(target.exists())

    def test_stable_readiness_does_not_invent_publisher_signing_or_notarization(self):
        with fixture(ready=True) as (_, source, target, _):
            result = aggregate(source, target, channel="stable")
            self.assertEqual(result["channel"], "stable")
            notes = (target / "RELEASE_NOTES.md").read_text()
            self.assertIn("unsigned", notes)
            self.assertIn("not notarized", notes)
            self.assertNotIn("signed production release", notes)

    def test_distribution_cannot_hide_missing_platform_signature_information(self):
        for platform, field, value in (("macos", "notarization", "not-applicable"), ("macos", "signing", "not-applicable"),
                                       ("windows", "signing", "not-applicable"), ("windows", "notarization", "notarized")):
            with self.subTest(platform=platform, field=field), fixture() as (_, source, target, manifests):
                path = manifests[(platform, "x64")]
                raw = json.loads(path.read_text())
                raw["distribution"][field] = value
                write_manifest(path, raw)
                with self.assertRaises(ReleaseAssetError):
                    aggregate(source, target)

    def test_existing_output_is_never_deleted_even_when_empty(self):
        for populated in (False, True):
            with self.subTest(populated=populated), fixture() as (_, source, target, _):
                target.mkdir()
                if populated:
                    (target / "keep.txt").write_text("user-owned sentinel")
                with self.assertRaisesRegex(ReleaseAssetError, "output already exists"):
                    aggregate(source, target)
                self.assertTrue(target.is_dir())
                self.assertEqual([p.name for p in target.iterdir()], ["keep.txt"] if populated else [])
                if populated:
                    self.assertEqual((target / "keep.txt").read_text(), "user-owned sentinel")

    def test_output_cannot_be_nested_in_the_input_tree(self):
        with fixture() as (_, source, _, _):
            target = source / "output"
            with self.assertRaisesRegex(ReleaseAssetError, "not nested"):
                aggregate(source, target)
            self.assertFalse(target.exists())

    def test_cli_defaults_to_preview_and_honors_explicit_build_identity(self):
        with fixture() as (_, source, target, _):
            command = [sys.executable, str(SCRIPTS / "prepare-release-assets.py"), str(source), str(target),
                       "--version", VERSION, "--source-commit", COMMIT, "--run-id", RUN_ID]
            completed = subprocess.run(command, capture_output=True, text=True, check=False)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("24 verified packages", completed.stdout)
            self.assertEqual(json.loads((target / "RELEASE_MANIFEST.json").read_text())["channel"], "preview")


if __name__ == "__main__":
    unittest.main()
