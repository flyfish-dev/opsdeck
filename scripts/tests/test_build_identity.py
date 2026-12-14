"""Release identity regressions: no official tags from unrelated build runs."""
import importlib.util
from pathlib import Path
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "build-identity.py"
SPEC = importlib.util.spec_from_file_location("opsdeck_build_identity", SCRIPT)
identity = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(identity)
COMMIT = "a" * 40


class BuildIdentityTests(unittest.TestCase):
    def setUp(self):
        self.environment = {
            "GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": "flyfish-dev/opsdeck",
            "GITHUB_WORKFLOW_REF": identity.WORKFLOW_REF, "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "push", "GITHUB_SHA": COMMIT,
            "GITHUB_RUN_ID": "12345678901", "GITHUB_RUN_NUMBER": "23",
        }

    def build(self, **kwargs):
        return identity.build_identity("0.12.0", self.environment, checkout_commit=COMMIT, **kwargs)

    def test_full_release_embeds_preview_identity(self):
        actual = self.build(official=True, channel="preview")
        self.assertEqual(actual, {
            "OPSDECK_BUILD_CHANNEL": "preview", "OPSDECK_RELEASE_TAG": "v0.12.0-preview.23",
            "OPSDECK_SOURCE_COMMIT": COMMIT, "OPSDECK_BUILD_RUN_ID": "12345678901",
            "OPSDECK_BUILD_RUN_NUMBER": "23",
        })

    def test_manual_stable_release_uses_numeric_version_tag(self):
        self.environment["GITHUB_EVENT_NAME"] = "workflow_dispatch"
        actual = self.build(official=True, channel="stable")
        self.assertEqual(actual["OPSDECK_RELEASE_TAG"], "v0.12.0")
        self.assertEqual(actual["OPSDECK_BUILD_CHANNEL"], "stable")

    def test_same_version_previews_have_distinct_identity(self):
        first = self.build(official=True, channel="preview")
        self.environment.update(GITHUB_RUN_ID="12345678902", GITHUB_RUN_NUMBER="24")
        second = self.build(official=True, channel="preview")
        self.assertNotEqual(first["OPSDECK_RELEASE_TAG"], second["OPSDECK_RELEASE_TAG"])
        self.assertNotEqual(first["OPSDECK_BUILD_RUN_ID"], second["OPSDECK_BUILD_RUN_ID"])

    def test_rerun_keeps_original_release_identity(self):
        first = self.build(official=True, channel="preview")
        self.environment["GITHUB_RUN_ATTEMPT"] = "2"
        self.assertEqual(first, self.build(official=True, channel="preview"))

    def test_standalone_platform_run_cannot_claim_official_tag(self):
        self.environment.update(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_WORKFLOW_REF=
                                "flyfish-dev/opsdeck/.github/workflows/windows-msix.yml@refs/heads/main")
        actual = self.build(channel="preview")
        self.assertEqual(actual["OPSDECK_BUILD_CHANNEL"], "development")
        self.assertEqual(actual["OPSDECK_RELEASE_TAG"], "")
        self.assertEqual(actual["OPSDECK_SOURCE_COMMIT"], COMMIT)
        with self.assertRaisesRegex(ValueError, "Only the full-release"):
            self.build(official=True, channel="preview")

    def test_official_identity_requires_trusted_caller_context(self):
        for field, value in (("GITHUB_ACTIONS", "false"), ("GITHUB_REPOSITORY", "someone/opsdeck"),
                             ("GITHUB_WORKFLOW_REF", identity.WORKFLOW_REF.replace("main", "feature")),
                             ("GITHUB_REF", "refs/heads/feature"), ("GITHUB_EVENT_NAME", "pull_request")):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "Only the full-release"):
                identity.build_identity("0.12.0", {**self.environment, field: value}, official=True,
                                        channel="preview", checkout_commit=COMMIT)

    def test_local_build_keeps_source_but_no_release_or_run(self):
        actual = identity.build_identity("0.12.0", {}, checkout_commit=COMMIT)
        self.assertEqual(actual, dict(zip(identity.ENV_KEYS, ("development", "", COMMIT, "", ""))))

    def test_official_build_requires_source_and_run(self):
        for field in ("GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_RUN_NUMBER"):
            environment = {key: value for key, value in self.environment.items() if key != field}
            with self.subTest(field=field), self.assertRaises(ValueError):
                identity.build_identity("0.12.0", environment, official=True, channel="preview", checkout_commit=COMMIT)
        with self.assertRaisesRegex(ValueError, "Official builds require"):
            identity.build_identity("0.12.0", self.environment, official=True, channel="preview")

    def test_source_must_match_checked_out_commit(self):
        with self.assertRaisesRegex(ValueError, "checked-out commit"):
            identity.build_identity("0.12.0", self.environment, official=True,
                                    channel="preview", checkout_commit="b" * 40)

    def test_rejects_unsafe_version_or_environment_values(self):
        for version in ("0.12.0-preview.1", "01.12.0", "0.12.0\nBAD=1", "0.12", "../0.12.0", "0.1\u0662.0"):
            with self.subTest(version=version), self.assertRaises(ValueError):
                identity.build_identity(version, self.environment)
        for field, value in (("GITHUB_SHA", "A" * 40), ("GITHUB_SHA", "a" * 39),
                             ("GITHUB_RUN_ID", "001"), ("GITHUB_RUN_NUMBER", "0"),
                             ("GITHUB_RUN_NUMBER", "23\nOPSDECK_RELEASE_TAG=evil"),
                             ("GITHUB_RUN_NUMBER", "9007199254740992")):
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                identity.build_identity("0.12.0", {**self.environment, field: value})

    def test_unknown_channel_and_non_boolean_official_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "Unknown build channel"):
            self.build(channel="nightly")
        with self.assertRaisesRegex(ValueError, "explicit boolean"):
            self.build(official="false", channel="preview")
        with self.assertRaisesRegex(ValueError, "Official builds require"):
            self.build(official=True)

    def test_ci_requires_complete_initialized_identity(self):
        with self.assertRaisesRegex(ValueError, "not initialized"):
            identity.check_identity("0.12.0", self.environment, checkout_commit=COMMIT)
        with self.assertRaisesRegex(ValueError, "incomplete"):
            identity.check_identity("0.12.0", {**self.environment, "OPSDECK_BUILD_CHANNEL": "preview"},
                                    checkout_commit=COMMIT)

    def test_check_rejects_stale_or_modified_identity(self):
        built = self.build(official=True, channel="preview")
        current = {**self.environment, **built}
        self.assertEqual(identity.check_identity("0.12.0", current, checkout_commit=COMMIT), built)
        for key, value in (("OPSDECK_RELEASE_TAG", "v0.12.0-preview.22"),
                           ("OPSDECK_SOURCE_COMMIT", "b" * 40), ("OPSDECK_BUILD_RUN_ID", "123"),
                           ("OPSDECK_BUILD_RUN_NUMBER", "22"), ("OPSDECK_BUILD_CHANNEL", "stable")):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "does not match"):
                identity.check_identity("0.12.0", {**current, key: value}, checkout_commit=COMMIT)
        with self.assertRaisesRegex(ValueError, "does not match"):
            identity.check_identity("0.12.1", current, checkout_commit=COMMIT)

    def test_development_check_rejects_inherited_official_tag(self):
        built = self.build()
        with self.assertRaisesRegex(ValueError, "does not match"):
            identity.check_identity("0.12.0", {**self.environment, **built,
                                    "OPSDECK_RELEASE_TAG": "v0.12.0-preview.23"}, checkout_commit=COMMIT)

    def test_local_check_without_environment_remains_development(self):
        actual = identity.check_identity("0.12.0", {}, checkout_commit=COMMIT)
        self.assertEqual(actual["OPSDECK_BUILD_CHANNEL"], "development")
        self.assertEqual(actual["OPSDECK_RELEASE_TAG"], "")

    def test_github_export_clears_tag_and_cannot_inject_commands(self):
        built = self.build()
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / "github-env"
            destination.write_text("UNCHANGED=yes\n", encoding="utf-8")
            identity.export_github_env(built, destination)
            content = destination.read_text(encoding="utf-8")
            self.assertIn("OPSDECK_RELEASE_TAG=\n", content)
            self.assertTrue(content.startswith("UNCHANGED=yes\n"))
            with self.assertRaisesRegex(ValueError, "environment commands"):
                identity.export_github_env({**built, "OPSDECK_RELEASE_TAG": "\nINJECTED=value"}, destination)
            self.assertEqual(destination.read_text(encoding="utf-8"), content)


if __name__ == "__main__":
    unittest.main()
