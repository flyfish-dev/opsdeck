"""Check collection evidence binding with real local files, never native binaries."""

from __future__ import annotations

from contextlib import contextmanager, redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
import collect_release_support as support  # noqa: E402
from release_assets import prepare_release_assets  # noqa: E402

spec = importlib.util.spec_from_file_location("opsdeck_release_collector_for_tests", SCRIPTS / "collect-release-packages.py")
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)

VERSION, COMMIT, RUN_ID = "0.10.1", "a" * 40, "1234567890"


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


@contextmanager
def fixture(platform="linux", architecture="x64"):
    with tempfile.TemporaryDirectory(prefix="opsdeck-collection-test-") as temporary:
        root = Path(temporary).resolve()
        release = f"src-tauri/target/{support.TARGETS[platform, architecture]}/release"
        if platform == "linux":
            layout = {"deb": f"{release}/bundle/deb/test.deb", "rpm": f"{release}/bundle/rpm/test.rpm",
                      "appimage": f"{release}/bundle/appimage/test.AppImage", "standalone": f"{release}/indiebiz-manager",
                      "portable": f"artifacts/linux/{architecture}/test.tar.gz"}
        elif platform == "windows":
            layout = {"msi": f"{release}/bundle/msi/test.msi", "setup": f"{release}/bundle/nsis/test-setup.exe",
                      "standalone": f"{release}/indiebiz-manager.exe", "portable": "artifacts/portable/test.zip",
                      "msix": "artifacts/msix/test.msix"}
        else:
            layout = {"dmg": f"artifacts/macos/{architecture}/test.dmg", "app": f"artifacts/macos/{architecture}/test.app.zip"}
        paths, facts = {}, []
        for kind, relative in sorted(layout.items()):
            data = f"NONEXECUTABLE COLLECTION FIXTURE {platform}/{architecture}/{kind}\n".encode()
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            paths[kind] = path
            facts.append({"kind": kind, "path": relative, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})
        identity = {"schemaVersion": 1, "version": VERSION, "sourceCommit": COMMIT, "runId": RUN_ID}
        source = root / "artifacts/verification/source.json"
        native = root / f"artifacts/verification/{platform}-{architecture}.json"
        write_json(root / "package.json", {"version": VERSION})
        write_json(source, {**identity, "checks": {"build": {"status": "passed", "detail": "Current local source fixture"}}})
        write_json(native, {**identity, "platform": platform, "architecture": architecture, "packages": facts,
                            "checks": {"package-structure": {"status": "passed", "detail": "Current local native fixture"}},
                            "distribution": {"ready": platform == "linux", "signing": "not-applicable" if platform == "linux" else "unsigned",
                                             "notarization": "not-notarized" if platform == "macos" else "not-applicable", "notes": []}})
        with patch.object(collector, "ROOT", root), patch.object(support, "ROOT", root), \
                patch.dict(os.environ, {"GITHUB_SHA": COMMIT, "GITHUB_RUN_ID": RUN_ID}):
            yield SimpleNamespace(root=root, source=source, native=native, paths=paths, facts=facts,
                                  output=root / f"artifacts/release/{platform}-{architecture}",
                                  platform=platform, architecture=architecture)


def collect(fixture):
    with redirect_stdout(io.StringIO()):
        collector.collect(fixture.platform, fixture.architecture)


class ReleaseCollectionTests(unittest.TestCase):
    def test_package_evidence_describes_exact_relative_paths_sizes_and_bytes(self):
        with fixture() as local:
            actual = support.package_evidence(support.package_paths(local.platform, local.architecture))
            self.assertEqual(actual, local.facts)
            self.assertEqual({item["kind"] for item in actual}, {"deb", "rpm", "appimage", "portable", "standalone"})
            self.assertTrue(all(not Path(item["path"]).is_absolute() and "\\" not in item["path"] for item in actual))

    def test_six_real_collection_outputs_satisfy_the_24_package_aggregate_contract(self):
        with tempfile.TemporaryDirectory(prefix="opsdeck-collected-matrix-") as temporary:
            root = Path(temporary).resolve()
            source, output = root / "input", root / "output"
            for platform in ("windows", "macos", "linux"):
                for architecture in ("x64", "arm64"):
                    with fixture(platform, architecture) as local:
                        collect(local)
                        manifest = json.loads((local.output / "build-manifest.json").read_text())
                        self.assertEqual((manifest["platform"], manifest["architecture"]), (platform, architecture))
                        for item in manifest["files"]:
                            expected = next(fact for fact in local.facts if fact["kind"] == item["kind"])
                            self.assertEqual((item["size"], item["sha256"]), (expected["size"], expected["sha256"]))
                            self.assertEqual((local.output / item["path"]).read_bytes(), local.paths[item["kind"]].read_bytes())
                        shutil.copytree(local.output, source / f"{platform}-{architecture}")
            result = prepare_release_assets(source, output, version=VERSION, source_commit=COMMIT, run_id=RUN_ID)
            self.assertEqual(result["packageCount"], 24)
            self.assertEqual(len(result["files"]), 24)
            self.assertEqual(len(result["builds"]), 6)

    def test_native_report_from_another_platform_or_architecture_is_not_reused(self):
        for field, replacement in (("platform", "windows"), ("architecture", "arm64")):
            with self.subTest(field=field), fixture() as local:
                report = json.loads(local.native.read_text())
                report[field] = replacement
                write_json(local.native, report)
                with self.assertRaisesRegex(ValueError, "another platform or architecture"):
                    collect(local)
                self.assertFalse(local.output.exists())

    def test_both_source_and_native_reports_must_match_version_commit_and_run(self):
        for report_name in ("source", "native"):
            for field, replacement in (("version", "9.9.9"), ("sourceCommit", "b" * 40), ("runId", "99999999")):
                with self.subTest(report=report_name, field=field), fixture() as local:
                    path = getattr(local, report_name)
                    report = json.loads(path.read_text())
                    report[field] = replacement
                    write_json(path, report)
                    with self.assertRaisesRegex(ValueError, "another version, commit or workflow run"):
                        collect(local)
                    self.assertFalse(local.output.exists())

    def test_package_bytes_changed_after_native_verification_are_rejected(self):
        for same_size in (True, False):
            with self.subTest(same_size=same_size), fixture() as local:
                package = local.paths["deb"]
                original = package.read_bytes()
                package.write_bytes(b"X" * len(original) if same_size else original + b"extra")
                with self.assertRaisesRegex(ValueError, "changed since native verification"):
                    collect(local)
                self.assertFalse(local.output.exists())

    def test_changed_package_path_and_ambiguous_glob_cannot_select_unverified_packages(self):
        for change in ("rename", "second-package"):
            with self.subTest(change=change), fixture() as local:
                package = local.paths["deb"]
                replacement = package.with_name("replacement.deb")
                if change == "rename":
                    package.rename(replacement)
                else:
                    replacement.write_bytes(package.read_bytes())
                with self.assertRaises(ValueError):
                    collect(local)
                self.assertFalse(local.output.exists())

    def test_bytes_changed_during_copy_never_receive_a_build_manifest(self):
        with fixture() as local:
            original_copy = shutil.copy2
            changed = False

            def change_then_copy(source, destination, *args, **kwargs):
                nonlocal changed
                if not changed:
                    data = Path(source).read_bytes()
                    Path(source).write_bytes(b"Y" * len(data))
                    changed = True
                return original_copy(source, destination, *args, **kwargs)

            with patch.object(collector.shutil, "copy2", side_effect=change_then_copy):
                with self.assertRaisesRegex(ValueError, "changed during collection"):
                    collect(local)
            self.assertTrue(changed)
            self.assertFalse((local.output / "build-manifest.json").exists())


if __name__ == "__main__":
    unittest.main()
