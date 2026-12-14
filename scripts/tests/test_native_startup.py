"""Native identity acceptance uses the running payload, not historical reports."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
import tempfile
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_native_startup import (BUILD_IDENTITY, MAX_STATUS_BYTES, StartupPending, current_process,
                                   expected_build_identity, read_startup_status, validate_startup_status)


COMMIT = "a" * 40
START = datetime(2026, 12, 14, 12, 0, 0, tzinfo=timezone.utc)


class NativeStartupTests(unittest.TestCase):
    def setUp(self):
        self.environment = {
            "GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": "flyfish-dev/opsdeck",
            "GITHUB_WORKFLOW_REF": BUILD_IDENTITY.WORKFLOW_REF, "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "push", "GITHUB_SHA": COMMIT,
            "GITHUB_RUN_ID": "12345678901", "GITHUB_RUN_NUMBER": "23",
        }
        self.environment.update(BUILD_IDENTITY.build_identity("0.12.0", self.environment,
                                official=True, channel="preview", checkout_commit=COMMIT))
        self.expected = expected_build_identity("0.12.0", self.environment, checkout_commit=COMMIT)
        self.status = {
            "schemaVersion": 1, "processId": 4000, "version": "0.12.0", "architecture": "x86_64",
            "operatingSystem": "windows", "stage": "frontend-ready",
            "recordedAt": (START + timedelta(seconds=1)).isoformat(),
            "buildIdentity": deepcopy(self.expected), "updaterReady": True,
        }

    def validate(self, status=None, **kwargs):
        arguments = dict(expected_identity=self.expected, family="windows", architecture="x64",
                         launched_pid=4000, started_at=START, now=START + timedelta(seconds=2))
        arguments.update(kwargs)
        return validate_startup_status(self.status if status is None else status, **arguments)

    def test_current_windows_payload_matches_official_five_part_identity(self):
        self.assertEqual(self.expected["runNumber"], 23)
        self.assertIs(type(self.expected["runNumber"]), int)
        self.assertIs(self.validate(), self.status)

    def test_each_compiled_identity_field_is_required_and_exact(self):
        for field in self.expected:
            for removed in (True, False):
                status = deepcopy(self.status)
                if removed:
                    del status["buildIdentity"][field]
                else:
                    status["buildIdentity"][field] = 24 if field == "runNumber" else "different-build"
                with self.subTest(field=field, removed=removed), self.assertRaisesRegex(ValueError, field):
                    self.validate(status)

    def test_same_application_version_from_another_preview_is_rejected(self):
        status = deepcopy(self.status)
        status["buildIdentity"].update(releaseTag="v0.12.0-preview.22", runId="12345678900", runNumber=22)
        with self.assertRaisesRegex(ValueError, "releaseTag"):
            self.validate(status)

    def test_identity_types_cannot_coerce_strings_or_booleans(self):
        for field, value in (("runNumber", "23"), ("runNumber", True), ("runId", 12345678901)):
            status = deepcopy(self.status)
            status["buildIdentity"][field] = value
            with self.subTest(field=field, value=value), self.assertRaisesRegex(ValueError, field):
                self.validate(status)

    def test_old_status_without_identity_or_updater_readiness_cannot_pass(self):
        for field in ("buildIdentity", "updaterReady"):
            status = deepcopy(self.status)
            del status[field]
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.validate(status)
        for value in (False, "true", 1, None):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "did not initialize"):
                self.validate({**self.status, "updaterReady": value})

    def test_wrong_platform_architecture_or_outer_version_is_rejected(self):
        for field, value in (("operatingSystem", "macos"), ("architecture", "aarch64"),
                             ("version", "0.11.3"), ("schemaVersion", True)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.validate({**self.status, field: value})

    def test_cloud_versions_require_current_process_engine_readiness(self):
        expected = {**self.expected, "version": "0.13.0", "releaseTag": "v0.13.0-preview.23"}
        status = {**self.status, "version": "0.13.0", "buildIdentity": expected, "cloudReady": True}
        self.validate(status, expected_identity=expected)
        for value in (False, None, "true", 1):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "cloud engine"):
                self.validate({**status, "cloudReady": value}, expected_identity=expected)
        del status["cloudReady"]
        with self.assertRaisesRegex(ValueError, "cloud engine"):
            self.validate(status, expected_identity=expected)

    def test_windows_x64_emulation_uses_payload_architecture(self):
        # Host architecture is deliberately absent from validation. An ARM64
        # runner may validate an x64 application only as the x64 package.
        self.validate(architecture="x64")
        with self.assertRaisesRegex(ValueError, "architecture"):
            self.validate(architecture="arm64")

    def test_foreign_or_native_ready_process_waits_instead_of_passing(self):
        for field, value in (("processId", 4001), ("processId", True), ("stage", "native-ready")):
            with self.subTest(field=field), self.assertRaises(StartupPending):
                self.validate({**self.status, field: value})

    def test_stale_pid_reuse_and_future_timestamp_are_not_current_evidence(self):
        for recorded in (START - timedelta(seconds=1), START + timedelta(minutes=5)):
            with self.subTest(recorded=recorded), self.assertRaises(StartupPending):
                self.validate({**self.status, "recordedAt": recorded.isoformat()})

    def test_timestamp_requires_real_timezone_aware_value(self):
        for stamp in (None, "not-a-date", "2026-12-14T12:00:01", True):
            with self.subTest(stamp=stamp), self.assertRaisesRegex(ValueError, "invalid timestamp"):
                self.validate({**self.status, "recordedAt": stamp})

    def test_linux_wrapper_accepts_only_application_in_this_launch_group(self):
        linux = {**self.status, "processId": 4001, "operatingSystem": "linux", "architecture": "aarch64"}
        self.validate(linux, family="linux", architecture="arm64", process_group=lambda pid: 4000)
        with self.assertRaises(StartupPending):
            self.validate(linux, family="linux", architecture="arm64", process_group=lambda pid: 3999)
        def exited(_pid):
            raise ProcessLookupError()
        self.assertFalse(current_process(4001, 4000, "linux", process_group=exited))

    def test_macos_requires_exact_application_pid_and_native_architecture(self):
        macos = {**self.status, "operatingSystem": "macos", "architecture": "aarch64"}
        self.validate(macos, family="macos", architecture="arm64")
        with self.assertRaises(StartupPending):
            self.validate({**macos, "processId": 4001}, family="macos", architecture="arm64")

    def test_development_never_accepts_an_official_identity(self):
        environment = {**self.environment, **BUILD_IDENTITY.build_identity("0.12.0", self.environment,
                        channel="preview", checkout_commit=COMMIT)}
        expected = expected_build_identity("0.12.0", environment, checkout_commit=COMMIT)
        self.assertEqual(expected["channel"], "development")
        self.assertIsNone(expected["releaseTag"])
        status = {**self.status, "buildIdentity": expected}
        self.validate(status, expected_identity=expected)
        with self.assertRaisesRegex(ValueError, "channel"):
            self.validate(expected_identity=expected)

    def test_local_uninjected_development_matches_compile_time_empty_values(self):
        expected = expected_build_identity("0.12.0", {}, checkout_commit=COMMIT)
        self.assertEqual(expected, {"version": "0.12.0", "channel": "development", "releaseTag": None,
                                    "sourceCommit": None, "runId": None, "runNumber": None})
        self.validate({**self.status, "buildIdentity": expected}, expected_identity=expected)

    def test_ci_cannot_validate_without_initialized_identity(self):
        environment = {key: value for key, value in self.environment.items() if key not in BUILD_IDENTITY.ENV_KEYS}
        with self.assertRaisesRegex(ValueError, "not initialized"):
            expected_build_identity("0.12.0", environment, checkout_commit=COMMIT)

    def test_startup_file_is_bounded_and_regular(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "regular file"):
                read_startup_status(directory)
            path = Path(directory) / "status.json"
            path.write_text(json.dumps(self.status), encoding="utf-8")
            self.assertEqual(read_startup_status(path), self.status)
            path.write_bytes(b" " * (MAX_STATUS_BYTES + 1))
            with self.assertRaisesRegex(ValueError, "size bound"):
                read_startup_status(path)


if __name__ == "__main__":
    unittest.main()
