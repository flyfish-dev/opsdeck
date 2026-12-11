"""Fixed historical rename regressions: no upload, delete or executable changes."""
import copy
import hashlib
import importlib.util
from pathlib import Path
import struct
import subprocess
import sys
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
SPEC = importlib.util.spec_from_file_location("opsdeck_legacy_repair", SCRIPTS / "repair-legacy-release.py")
repair = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(repair)


def pe_fixture():
    data = bytearray(1024)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3c, 128)
    data[128:132] = b"PE\0\0"
    struct.pack_into("<HHIIIHH", data, 132, 0xaa64, 1, 0, 0, 0, 240, 0x22)
    struct.pack_into("<H", data, 152, 0x20b)
    struct.pack_into("<I", data, 168, 0x1000)
    struct.pack_into("<II", data, 184, 0x1000, 0x200)
    struct.pack_into("<II", data, 208, 0x2000, 0x200)
    struct.pack_into("<H", data, 220, 2)
    struct.pack_into("<8sIIIIIIHHI", data, 392, b".text", 1, 0x1000, 512, 512, 0, 0, 0, 0, 0x60000020)
    return bytes(data)


class FakeGitHub:
    def __init__(self, data, checksum):
        self.data, self.checksum = data, checksum
        self.release = {"id": repair.RELEASE_ID, "tag_name": repair.TAG,
            "target_commitish": repair.SOURCE, "html_url": repair.RELEASE_URL,
            "draft": False, "prerelease": True, "name": "Historical original title",
            "body": "Original release body, retained exactly.\nSecond paragraph.\n"}
        self.assets = [
            {"id": repair.ASSET_ID, "name": repair.OLD_NAME, "size": repair.SIZE,
             "digest": "sha256:" + repair.SHA256, "state": "uploaded"},
            {"id": repair.CHECKSUM_ID, "name": "SHA256SUMS.txt", "size": len(checksum),
             "digest": "sha256:" + repair.CHECKSUM_SHA256, "state": "uploaded"},
            {"id": 42, "name": "untouched.zip", "size": 123, "digest": "sha256:" + "a" * 64, "state": "uploaded"},
        ]
        self.tag = {"ref": "refs/tags/continuous", "object": {"type": "commit", "sha": repair.SOURCE,
            "url": f"https://api.github.com/{repair.BASE}/git/commits/{repair.SOURCE}"}}
        self.replacement = {"id": repair.VERIFIED_RELEASE_ID, "tag_name": repair.VERIFIED_TAG,
            "target_commitish": repair.VERIFIED_SOURCE, "draft": False, "prerelease": True}
        self.writes = []
        self.public_data = None
        self.change_during_download = False

    def api(self, endpoint, *, fields=None):
        if fields is not None:
            self.writes.append((endpoint, copy.deepcopy(fields)))
            if endpoint == repair.ASSET_PATH:
                assert set(fields) == {"name"}
                self.assets[0].update(fields)
            elif endpoint == repair.RELEASE_PATH:
                assert set(fields) == {"name", "body", "prerelease", "make_latest"}
                assert fields["prerelease"] is True and fields["make_latest"] == "false"
                self.release.update({key: value for key, value in fields.items() if key != "make_latest"})
            else:
                raise AssertionError("Forbidden mutation")
            return {}
        if endpoint in (repair.RELEASE_PATH, f"{repair.BASE}/releases/tags/{repair.TAG}"):
            return copy.deepcopy(self.release)
        if endpoint == f"{repair.RELEASE_PATH}/assets?per_page=100":
            return copy.deepcopy(self.assets)
        if endpoint == f"{repair.BASE}/git/ref/tags/{repair.TAG}":
            return copy.deepcopy(self.tag)
        if endpoint == f"{repair.BASE}/releases/tags/{repair.VERIFIED_TAG}":
            return copy.deepcopy(self.replacement)
        raise AssertionError("Unexpected API endpoint")

    def download(self, asset_id, destination):
        assert asset_id in (repair.ASSET_ID, repair.CHECKSUM_ID)
        destination.write_bytes(self.data if asset_id == repair.ASSET_ID else self.checksum)
        if self.change_during_download:
            self.release["body"] += "Changed concurrently.\n"

    def public_download(self, destination):
        assert self.assets[0]["name"] == repair.NEW_NAME
        destination.write_bytes(self.data if self.public_data is None else self.public_data)


class LegacyRepairTests(unittest.TestCase):
    def setUp(self):
        self.data = pe_fixture()
        digest = hashlib.sha256(self.data).hexdigest()
        self.checksum = f"{digest}  {repair.OLD_NAME}\n".encode()
        self.constants = patch.multiple(repair, SIZE=len(self.data), SHA256=digest,
            CHECKSUM_SHA256=hashlib.sha256(self.checksum).hexdigest())
        self.constants.start()
        self.addCleanup(self.constants.stop)
        self.api = FakeGitHub(self.data, self.checksum)

    def test_prepare_is_read_only_and_apply_renames_same_id_preserving_all_other_bytes_and_history(self):
        original = copy.deepcopy(self.api.release)
        untouched = copy.deepcopy(self.api.assets[1:])
        plan = repair.build_plan(self.api)
        self.assertEqual(self.api.writes, [])
        self.assertEqual(plan["pe"]["machine"], "0xaa64")
        result = repair.apply_plan(self.api, plan)
        self.assertEqual(result["mutations"], ["asset-name", "release-title-and-notice"])
        self.assertTrue(result["publicDownloadVerified"])
        self.assertEqual(self.api.assets[0]["id"], repair.ASSET_ID)
        self.assertEqual(self.api.assets[1:], untouched)
        self.assertEqual(self.api.release["body"], repair.NOTICE + original["body"])
        self.assertEqual(self.api.data, self.data)
        self.assertEqual(self.api.checksum, self.checksum)

    def test_repeated_run_is_verified_without_new_mutations(self):
        repair.apply_plan(self.api, repair.build_plan(self.api))
        before = len(self.api.writes)
        result = repair.apply_plan(self.api, repair.build_plan(self.api))
        self.assertEqual(result["mutations"], [])
        self.assertEqual(len(self.api.writes), before)
        self.assertEqual(self.api.release["body"].count(repair.MARKER), 1)

    def test_retry_after_only_rename_does_not_rename_again_or_lose_original_body(self):
        original = self.api.release["body"]
        self.api.assets[0]["name"] = repair.NEW_NAME
        result = repair.apply_plan(self.api, repair.build_plan(self.api))
        self.assertEqual(result["mutations"], ["release-title-and-notice"])
        self.assertEqual(self.api.release["body"], repair.NOTICE + original)

    def test_wrong_release_source_tag_asset_and_digest_fail_before_any_write(self):
        changes = [lambda a: a.release.update(id=9), lambda a: a.release.update(draft=True),
                   lambda a: a.release.update(target_commitish="a" * 40),
                   lambda a: a.tag["object"].update(sha="a" * 40),
                   lambda a: a.assets[0].update(id=9), lambda a: a.assets[0].update(size=123),
                   lambda a: a.assets[0].update(digest="sha256:" + "b" * 64),
                   lambda a: a.replacement.update(draft=True)]
        for change in changes:
            with self.subTest(change=change):
                api = FakeGitHub(self.data, self.checksum)
                change(api)
                with self.assertRaises(repair.RepairError):
                    repair.build_plan(api)
                self.assertEqual(api.writes, [])

    def test_name_collision_and_incomplete_pages_are_not_overwritten(self):
        self.api.assets[-1]["name"] = repair.NEW_NAME
        with self.assertRaisesRegex(repair.RepairError, "collides"):
            repair.build_plan(self.api)
        self.assertEqual(self.api.writes, [])
        self.api.assets = self.api.assets * 34
        with self.assertRaisesRegex(repair.RepairError, "incomplete"):
            repair.build_plan(self.api)

    def test_corrupted_bytes_wrong_pe_machine_and_changed_historical_checksum_are_rejected(self):
        self.api.data = self.data[:-1]
        with self.assertRaisesRegex(repair.RepairError, "pinned original bytes"):
            repair.build_plan(self.api)
        wrong = bytearray(self.data)
        struct.pack_into("<H", wrong, 132, 0x8664)
        self.api.data = bytes(wrong)
        with patch.object(repair, "SHA256", hashlib.sha256(wrong).hexdigest()):
            self.api.assets[0]["digest"] = "sha256:" + repair.SHA256
            with self.assertRaisesRegex(repair.RepairError, "ARM64 Windows GUI"):
                repair.build_plan(self.api)
        self.api = FakeGitHub(self.data, self.checksum + b"changed")
        with self.assertRaisesRegex(repair.RepairError, "checksum"):
            repair.build_plan(self.api)
        self.assertEqual(self.api.writes, [])

    def test_plan_tampering_and_concurrent_remote_changes_stop_before_writes(self):
        plan = repair.build_plan(self.api)
        plan["after"]["release"]["body"] = "Overwritten!"
        with self.assertRaisesRegex(repair.RepairError, "retained plan"):
            repair.apply_plan(self.api, plan)
        self.assertEqual(self.api.writes, [])
        self.api.change_during_download = True
        with self.assertRaisesRegex(repair.RepairError, "changed during verification"):
            repair.build_plan(self.api)

    def test_failed_public_readback_cannot_report_success(self):
        self.api.public_data = self.data[:-3]
        with self.assertRaisesRegex(repair.RepairError, "pinned original bytes"):
            repair.apply_plan(self.api, repair.build_plan(self.api))

    def test_adapter_only_allows_fixed_paths_and_redacts_cli_failures(self):
        secret = "test-token-never-in-argv-or-errors"
        with self.assertRaisesRegex(repair.RepairError, "only applies"):
            repair.GitHub({"GITHUB_REPOSITORY": "other/repo", "GH_TOKEN": secret})
        api = repair.GitHub({"GITHUB_REPOSITORY": repair.REPOSITORY, "GH_TOKEN": secret, "GH_DEBUG": "api"})
        with patch.object(subprocess, "run") as run:
            with self.assertRaisesRegex(repair.RepairError, "fixed scope"):
                api.api(f"{repair.BASE}/issues", fields={"title": "forbidden"})
            run.assert_not_called()
        def fail(args, **kwargs):
            self.assertNotIn(secret, " ".join(args))
            self.assertNotIn("GH_DEBUG", kwargs["env"])
            return subprocess.CompletedProcess(args, 1, b"", secret.encode())
        with patch.object(subprocess, "run", side_effect=fail):
            with self.assertRaises(repair.RepairError) as caught:
                api.api(repair.RELEASE_PATH)
            self.assertNotIn(secret, str(caught.exception))


if __name__ == "__main__":
    unittest.main()
