"""Offline publication regressions; every gh process is replaced by an in-memory API."""

import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
SPEC = importlib.util.spec_from_file_location("opsdeck_publish_release", SCRIPTS / "publish-release.py")
publisher = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = publisher
SPEC.loader.exec_module(publisher)

COMMIT = "a" * 40
OTHER_COMMIT = "b" * 40
TOKEN = "not-a-real-token-must-never-be-recorded"


class FakeGh:
    def __init__(self, release):
        self.input = release
        self.tag_commit = None
        self.release = None
        self.assets = {}
        self.data = {}
        self.events = []
        self.next_id = 100
        self.corrupt_download = False
        self.fail_upload_at = None
        self.upload_count = 0
        self.move_tag_after_downloads = False
        self.downloads = set()
        self.hide_draft_from_list = False
        self.missing_id_reads = 0
        self.create_wrong_source = False
        self.read_wrong_source = False

    def create_release(self, draft=True):
        self.release = {"id": 7, "tag_name": self.input.tag, "target_commitish": COMMIT,
                        "draft": draft, "prerelease": self.input.channel == "preview",
                        "body": self.input.notes, "html_url": self.input.url}

    def add_asset(self, name, data):
        self.next_id += 1
        item = {"id": self.next_id, "name": name, "size": len(data), "state": "uploaded",
                "digest": "sha256:" + hashlib.sha256(data).hexdigest()}
        self.assets[name] = item
        self.data[item["id"]] = data

    def result(self, arguments, value=None, *, missing=False, failed=False):
        return subprocess.CompletedProcess(arguments, 1 if missing or failed else 0,
                                           json.dumps(value).encode(),
                                           b"gh: Not Found (HTTP 404)" if missing else TOKEN.encode() if failed else b"")

    def run(self, arguments, **kwargs):
        assert arguments[0] == "gh"
        assert all(TOKEN not in value for value in arguments)
        assert kwargs["env"]["GH_TOKEN"] == TOKEN
        assert "GH_DEBUG" not in kwargs["env"]
        assert kwargs["env"]["GH_HOST"] == "github.com"
        assert "--clobber" not in arguments and "--force" not in arguments
        args = arguments[1:]
        if args[0] == "api":
            endpoint = args[1]
            if "/git/ref/tags/" in endpoint:
                self.events.append("read_tag")
                if self.tag_commit is None:
                    return self.result(arguments, missing=True)
                return self.result(arguments, {"ref": f"refs/tags/{self.input.tag}",
                                               "object": {"type": "commit", "sha": self.tag_commit}})
            if endpoint.endswith("/git/refs"):
                assert args[args.index("--method") + 1] == "POST"
                self.events.append("create_tag")
                self.tag_commit = COMMIT
                return self.result(arguments, {})
            if "/releases/tags/" in endpoint:
                # Exercise the authenticated draft-list fallback, not only the
                # published-by-tag endpoint's happy path.
                return self.result(arguments, self.release, missing=self.release is None or self.release["draft"])
            if "/releases?per_page=" in endpoint:
                return self.result(arguments, [self.release] if self.release and not self.hide_draft_from_list else [])
            if endpoint.endswith("/releases"):
                assert args[args.index("--method") + 1] == "POST"
                body = json.loads(Path(args[args.index("--input") + 1]).read_text(encoding="utf-8"))
                assert body == {"tag_name": self.input.tag, "target_commitish": COMMIT,
                                "name": f"OpsDeck {self.input.version} ({self.input.channel})",
                                "body": self.input.notes, "draft": True,
                                "prerelease": self.input.channel == "preview", "make_latest": "false"}
                self.events.append("create_draft")
                self.create_release()
                created = dict(self.release)
                if self.create_wrong_source:
                    created["target_commitish"] = OTHER_COMMIT
                return self.result(arguments, created)
            if endpoint.endswith("/releases/7"):
                self.events.append("read_release")
                if self.missing_id_reads:
                    self.missing_id_reads -= 1
                    return self.result(arguments, missing=True)
                current = dict(self.release)
                if self.read_wrong_source:
                    current["target_commitish"] = OTHER_COMMIT
                return self.result(arguments, current)
            if endpoint.endswith("/releases/7/assets?per_page=100"):
                self.events.append("list_assets")
                return self.result(arguments, list(self.assets.values()))
            if "/releases/assets/" in endpoint:
                asset_id = int(endpoint.rsplit("/", 1)[1])
                item = next(item for item in self.assets.values() if item["id"] == asset_id)
                self.events.append(("download", item["name"]))
                self.downloads.add(item["name"])
                data = self.data[asset_id]
                if self.corrupt_download:
                    data = bytes([data[0] ^ 1]) + data[1:]
                kwargs["stdout"].write(data)
                if self.move_tag_after_downloads and len(self.downloads) == 28:
                    self.tag_commit = OTHER_COMMIT
                return self.result(arguments)
            raise AssertionError(f"Unexpected API endpoint: {endpoint}")
        if args[:2] == ["release", "upload"]:
            assert self.release["draft"]
            self.upload_count += 1
            if self.upload_count == self.fail_upload_at:
                self.events.append("upload_failed")
                return self.result(arguments, failed=True)
            path = Path(args[3])
            assert path.name in self.input.assets and path.name not in self.assets
            self.events.append(("upload", path.name))
            self.add_asset(path.name, path.read_bytes())
            return self.result(arguments)
        if args[:2] == ["release", "edit"]:
            assert self.release["draft"] and "--draft=false" in args
            assert set(self.assets) == set(self.input.assets) == self.downloads
            assert ("--prerelease" in args) == (self.input.channel == "preview")
            self.events.append("publish")
            self.release["draft"] = False
            return self.result(arguments)
        raise AssertionError(f"Unexpected gh command: {args[:2]}")


class PublishReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        # On macOS /var is a symlink. A resolved fixture root is a normal input;
        # an explicitly supplied symbolic-link release path remains forbidden.
        self.root = Path(self.temporary.name).resolve()
        self.directory = self.root / "assets"
        self.directory.mkdir()
        self.package = self.root / "package.json"
        self.package.write_text(json.dumps({"version": "0.10.1"}), encoding="utf-8")
        self.environment = {"GH_TOKEN": TOKEN, "GH_DEBUG": "api", "GITHUB_REPOSITORY": "flyfish-dev/opsdeck",
                            "GITHUB_SHA": COMMIT, "GITHUB_RUN_ID": "12345", "GITHUB_RUN_NUMBER": "42"}
        self.tag = "v0.10.1-preview.42"
        files, builds = [], []
        for platform, kinds in publisher.EXPECTED_KINDS.items():
            for architecture in publisher.ARCHITECTURES:
                builds.append({"platform": platform, "architecture": architecture,
                               "distribution": {"ready": False}})
                for kind in kinds:
                    name = f"OpsDeck_0.10.1_{platform}_{architecture}_{kind}.{publisher.PACKAGE_EXTENSIONS[(platform, kind)]}"
                    data = f"offline fixture bytes: {platform}/{architecture}/{kind}\n".encode()
                    (self.directory / name).write_bytes(data)
                    files.append({"name": name, "platform": platform, "architecture": architecture, "kind": kind,
                                  "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "sourcePath": name})
        self.manifest = {"schemaVersion": 1, "project": "OpsDeck", "version": "0.10.1", "channel": "preview",
                         "sourceCommit": COMMIT, "repository": self.environment["GITHUB_REPOSITORY"],
                         "runId": "12345", "packageCount": 24, "builds": builds, "files": files}
        (self.directory / "RELEASE_NOTES.md").write_text("# Offline test release\n\nUnsigned preview fixture.\n", encoding="utf-8")
        (self.directory / publisher.PROVENANCE_FILE).write_text('{"offlineTestBundle":true}\n', encoding="utf-8")
        self.refresh_metadata()

    def refresh_metadata(self):
        (self.directory / "RELEASE_MANIFEST.json").write_text(json.dumps(self.manifest, sort_keys=True), encoding="utf-8")
        names = {item["name"] for item in self.manifest["files"]} | publisher.METADATA
        lines = [f"{hashlib.sha256((self.directory / name).read_bytes()).hexdigest()}  {name}\n" for name in sorted(names)]
        (self.directory / publisher.CHECKSUM_FILE).write_text("".join(lines), encoding="ascii")

    def load(self, channel="preview", tag=None):
        return publisher.load_release(self.directory, tag or self.tag, channel, self.environment, self.package)

    def publish(self, fake, release=None):
        with patch.object(publisher.subprocess, "run", side_effect=fake.run):
            return publisher.Publisher(release or fake.input, publisher.GitHub(self.environment)).publish()

    def test_complete_draft_is_download_verified_before_it_becomes_public(self):
        release = self.load()
        fake = FakeGh(release)
        self.assertFalse(self.publish(fake))
        uploads = [event for event in fake.events if isinstance(event, tuple) and event[0] == "upload"]
        downloads = [event for event in fake.events if isinstance(event, tuple) and event[0] == "download"]
        self.assertEqual(len(uploads), 28)
        self.assertEqual(len(downloads), 28)
        self.assertLess(fake.events.index("create_draft"), fake.events.index(uploads[0]))
        self.assertLess(fake.events.index(downloads[-1]), fake.events.index("publish"))
        self.assertGreater(len(fake.events) - 1 - fake.events[::-1].index("read_tag"), fake.events.index("publish"))
        self.assertFalse(fake.release["draft"])

    def test_created_id_survives_stale_lists_and_brief_missing_reads(self):
        fake = FakeGh(self.load())
        fake.hide_draft_from_list = True
        fake.missing_id_reads = 2
        with patch.object(publisher.time, "sleep") as delay:
            self.assertFalse(self.publish(fake))
        self.assertEqual(fake.events.count("create_draft"), 1)
        self.assertEqual(delay.call_count, 2)
        self.assertEqual(fake.upload_count, 28)
        self.assertFalse(fake.release["draft"])

    def test_created_id_missing_forever_never_recreates_or_uploads(self):
        fake = FakeGh(self.load())
        fake.hide_draft_from_list = True
        fake.missing_id_reads = 100
        with patch.object(publisher.time, "sleep") as delay:
            with self.assertRaisesRegex(publisher.PublishError, "bounded retry window"):
                self.publish(fake)
        self.assertEqual(fake.events.count("create_draft"), 1)
        self.assertEqual(fake.events.count("read_release"), 6)
        self.assertEqual(delay.call_count, 5)
        self.assertEqual(fake.upload_count, 0)
        self.assertTrue(fake.release["draft"])
        self.assertNotIn("publish", fake.events)

    def test_creation_and_id_readback_must_both_match_verified_source(self):
        for field in ("create_wrong_source", "read_wrong_source"):
            with self.subTest(field=field):
                fake = FakeGh(self.load())
                setattr(fake, field, True)
                with patch.object(publisher.time, "sleep") as delay:
                    with self.assertRaisesRegex(publisher.PublishError, "target commit"):
                        self.publish(fake)
                delay.assert_not_called()
                self.assertEqual(fake.events.count("create_draft"), 1)
                self.assertEqual(fake.upload_count, 0)
                self.assertNotIn("publish", fake.events)

    def test_hash_or_size_tampering_is_rejected_before_network_access(self):
        first = self.directory / self.manifest["files"][0]["name"]
        data = first.read_bytes()
        first.write_bytes(bytes([data[0] ^ 1]) + data[1:])
        with patch.object(publisher.subprocess, "run") as process:
            with self.assertRaisesRegex(publisher.PublishError, "hash or byte size"):
                self.load()
            process.assert_not_called()

    def test_checksum_paths_duplicates_and_wrong_hashes_are_rejected(self):
        path = self.directory / publisher.CHECKSUM_FILE
        original = path.read_text()
        for content in ("0" * 64 + "  ../outside.zip\n", original + original.splitlines()[0] + "\n",
                        "0" * 64 + original[64:]):
            with self.subTest(content=content[:70]):
                path.write_text(content)
                with self.assertRaises(publisher.PublishError):
                    self.load()
        path.write_text(original)

    def test_manifest_package_paths_are_rejected(self):
        self.manifest["files"][0]["name"] = "../outside.zip"
        (self.directory / "RELEASE_MANIFEST.json").write_text(json.dumps(self.manifest))
        with self.assertRaisesRegex(publisher.PublishError, "basenames"):
            self.load()

    def test_unlisted_files_and_symlink_files_are_never_uploaded(self):
        secret = self.directory / ".env"
        secret.write_text("must stay private")
        with self.assertRaisesRegex(publisher.PublishError, "unexpected files"):
            self.load()
        secret.unlink()
        package = self.directory / self.manifest["files"][0]["name"]
        outside = self.root / "outside.bin"
        package.rename(outside)
        try:
            package.symlink_to(outside)
        except OSError:
            self.skipTest("OS does not allow unprivileged symbolic-link creation")
        with self.assertRaisesRegex(publisher.PublishError, "symbolic-link"):
            self.load()

    def test_version_source_commit_run_and_tag_must_match_exactly(self):
        for tag in ("continuous", "v0.10.1", "v0.10.2-preview.42", "v0.10.1-preview.43"):
            with self.subTest(tag=tag), self.assertRaisesRegex(publisher.PublishError, "Tag does not match"):
                self.load(tag=tag)
        for key, wrong in (("version", "0.10.2"), ("sourceCommit", OTHER_COMMIT), ("runId", "999")):
            previous = self.manifest[key]
            self.manifest[key] = wrong
            self.refresh_metadata()
            with self.subTest(key=key), self.assertRaisesRegex(publisher.PublishError, key):
                self.load()
            self.manifest[key] = previous
        self.refresh_metadata()

    def test_stable_requires_explicit_stable_channel_and_all_six_ready_builds(self):
        with self.assertRaisesRegex(publisher.PublishError, "channel"):
            self.load(channel="stable", tag="v0.10.1")
        self.manifest["channel"] = "stable"
        self.refresh_metadata()
        with self.assertRaisesRegex(publisher.PublishError, "not ready"):
            self.load(channel="stable", tag="v0.10.1")
        for build in self.manifest["builds"]:
            build["distribution"]["ready"] = True
        self.refresh_metadata()
        release = self.load(channel="stable", tag="v0.10.1")
        fake = FakeGh(release)
        self.assertFalse(self.publish(fake))
        self.assertFalse(fake.release["prerelease"])
        self.manifest["builds"][0]["distribution"]["ready"] = 1
        self.refresh_metadata()
        with self.assertRaisesRegex(publisher.PublishError, "explicit boolean"):
            self.load(channel="stable", tag="v0.10.1")

    def test_duplicate_build_scopes_are_rejected(self):
        self.manifest["builds"][1] = self.manifest["builds"][0].copy()
        self.refresh_metadata()
        with self.assertRaisesRegex(publisher.PublishError, "build scope"):
            self.load()

    def test_missing_package_format_is_rejected(self):
        self.manifest["files"].pop()
        self.refresh_metadata()
        with self.assertRaisesRegex(publisher.PublishError, "exactly 24 package files"):
            self.load()

    def test_existing_tag_at_a_different_commit_is_never_rewritten(self):
        fake = FakeGh(self.load())
        fake.tag_commit = OTHER_COMMIT
        with self.assertRaisesRegex(publisher.PublishError, "different commit"):
            self.publish(fake)
        self.assertEqual(fake.tag_commit, OTHER_COMMIT)
        self.assertEqual(fake.events, ["read_tag"])

    def test_corrupt_download_keeps_draft_and_never_publishes(self):
        fake = FakeGh(self.load())
        fake.corrupt_download = True
        with self.assertRaisesRegex(publisher.PublishError, "Downloaded asset hash"):
            self.publish(fake)
        self.assertTrue(fake.release["draft"])
        self.assertEqual(len(fake.assets), 28)
        self.assertNotIn("publish", fake.events)

    def test_failed_upload_can_resume_draft_without_replacing_any_asset(self):
        fake = FakeGh(self.load())
        fake.fail_upload_at = 3
        with self.assertRaises(publisher.PublishError) as caught:
            self.publish(fake)
        self.assertNotIn(TOKEN, str(caught.exception))
        original_ids = {name: item["id"] for name, item in fake.assets.items()}
        self.assertEqual(len(original_ids), 2)
        self.assertTrue(fake.release["draft"])
        fake.fail_upload_at = None
        self.assertFalse(self.publish(fake))
        self.assertTrue(all(fake.assets[name]["id"] == asset_id for name, asset_id in original_ids.items()))
        self.assertEqual(len([event for event in fake.events if isinstance(event, tuple) and event[0] == "upload"]), 28)

    def test_published_release_is_read_only_and_idempotent_only_for_identical_bytes(self):
        fake = FakeGh(self.load())
        self.publish(fake)
        fake.events.clear()
        self.assertTrue(self.publish(fake))
        self.assertFalse(any(event in ("publish", "create_tag", "create_draft") or isinstance(event, tuple) and event[0] == "upload" for event in fake.events))
        self.assertEqual(len([event for event in fake.events if isinstance(event, tuple) and event[0] == "download"]), 28)
        fake.events.clear()
        fake.corrupt_download = True
        with self.assertRaisesRegex(publisher.PublishError, "Downloaded asset hash"):
            self.publish(fake)
        self.assertFalse(fake.release["draft"])
        self.assertNotIn("publish", fake.events)

    def test_published_release_with_extra_asset_is_not_mutated(self):
        fake = FakeGh(self.load())
        self.publish(fake)
        fake.events.clear()
        fake.add_asset("unexpected.zip", b"extra")
        with self.assertRaisesRegex(publisher.PublishError, "unexpected or duplicate"):
            self.publish(fake)
        self.assertIn("unexpected.zip", fake.assets)
        self.assertNotIn("publish", fake.events)

    def test_published_release_without_tag_is_not_silently_retargeted(self):
        fake = FakeGh(self.load())
        self.publish(fake)
        fake.events.clear()
        fake.tag_commit = None
        with self.assertRaisesRegex(publisher.PublishError, "will not be recreated"):
            self.publish(fake)
        self.assertIsNone(fake.tag_commit)
        self.assertNotIn("create_tag", fake.events)

    def test_moving_tag_during_download_stops_publication(self):
        fake = FakeGh(self.load())
        fake.move_tag_after_downloads = True
        with self.assertRaisesRegex(publisher.PublishError, "Tag changed"):
            self.publish(fake)
        self.assertTrue(fake.release["draft"])
        self.assertNotIn("publish", fake.events)

    def test_input_changed_after_validation_is_caught_before_any_gh_call(self):
        release = self.load()
        (self.directory / publisher.PROVENANCE_FILE).write_text('{"changed":true}')
        fake = FakeGh(release)
        with self.assertRaisesRegex(publisher.PublishError, "changed before upload"):
            self.publish(fake)
        self.assertEqual(fake.events, [])

    def test_summary_and_action_outputs_contain_public_metadata_only(self):
        release = self.load()
        summary, output = self.root / "summary.md", self.root / "output.txt"
        self.environment.update(GITHUB_STEP_SUMMARY=str(summary), GITHUB_OUTPUT=str(output))
        publisher.write_job_result(release, self.environment, success=True)
        for path in (summary, output):
            text = path.read_text()
            self.assertIn(release.url, text)
            self.assertNotIn(TOKEN, text)
        self.assertIn("verified_assets=28", output.read_text())


if __name__ == "__main__":
    unittest.main()
