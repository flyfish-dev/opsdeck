import base64
import copy
import hashlib
import hmac
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "sync-release.py"
SPEC = importlib.util.spec_from_file_location("opsdeck_website_sync", SCRIPT)
sync = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sync
SPEC.loader.exec_module(sync)


class ServiceError(Exception):
    def __init__(self, status):
        self.response = {"ResponseMetadata": {"HTTPStatusCode": status}}


class FakeS3:
    def __init__(self, events):
        self.objects = {}
        self.events = events
        self.corrupt_key = None
        self.fail_after = None
        self.puts = 0
        self.conflict_once = False

    def put_object(self, **args):
        self.events.append(("put", args["Key"], args.get("IfMatch"), args.get("IfNoneMatch")))
        self.puts += 1
        if self.fail_after is not None and self.puts > self.fail_after:
            raise ServiceError(503)
        key, old = args["Key"], self.objects.get(args["Key"])
        if self.conflict_once and key.startswith("catalog/latest/"):
            self.conflict_once = False
            raise ServiceError(412)
        if (args.get("IfNoneMatch") == "*" and old is not None) or ("IfMatch" in args and (old is None or old["ETag"] != args["IfMatch"])):
            raise ServiceError(412)
        data = args["Body"].read() if hasattr(args["Body"], "read") else args["Body"]
        self.assert_integrity(data, args)
        self.objects[key] = {"data": data, "ContentLength": len(data), "Metadata": args["Metadata"],
                             "ETag": '"' + hashlib.md5(data).hexdigest() + '"'}
        return {"ETag": self.objects[key]["ETag"]}

    @staticmethod
    def assert_integrity(data, args):
        assert len(data) == args["ContentLength"]
        assert base64.b64encode(hashlib.sha256(data).digest()).decode() == args["ChecksumSHA256"]
        assert set(args) >= {"IfMatch"} or args.get("IfNoneMatch") == "*"

    def get_object(self, **args):
        self.events.append(("get", args["Key"]))
        if args["Key"] not in self.objects:
            raise ServiceError(404)
        result = copy.deepcopy(self.objects[args["Key"]])
        data = result.pop("data")
        if args["Key"] == self.corrupt_key:
            data = b"x" * len(data)
        result["Body"] = io.BytesIO(data)
        return result

    def head_object(self, **args):
        self.events.append(("head", args["Key"]))
        if args["Key"] not in self.objects:
            raise ServiceError(404)
        return {key: value for key, value in self.objects[args["Key"]].items() if key != "data"}


class FixtureGitHub(sync.GitHub):
    def __init__(self, events, version="0.10.1", number=5, run_id="48505732707"):
        super().__init__({"GH_TOKEN": "a-test-token"})
        self.events = events
        self.version, self.number, self.run_id = version, number, run_id
        self.tag = f"v{version}-preview.{number}"
        self.commit = "8" * 40
        self.files = {}
        self.manifest = {"schemaVersion": 1, "project": "OpsDeck", "version": version, "channel": "preview",
            "sourceCommit": self.commit, "runId": run_id, "repository": sync.REPOSITORY, "packageCount": 24, "builds": [], "files": []}
        for platform, kinds in sync.publisher.EXPECTED_KINDS.items():
            for architecture in sync.publisher.ARCHITECTURES:
                self.manifest["builds"].append({"platform": platform, "architecture": architecture,
                    "manifest": f"{platform}-{architecture}/manifest.json", "manifestSha256": "1" * 64,
                    "checks": {"build": {"status": "passed", "detail": "Build passed"},
                               "package-structure": {"status": "passed", "detail": "Package structure verified"},
                               "native-tests": {"status": "passed", "detail": "10 native tests"}},
                    "distribution": {"ready": platform == "linux", "signing": "self-signed" if platform == "macos" else "unsigned",
                                     "notarization": "not-notarized" if platform == "macos" else "not-applicable", "notes": ["preview"]}})
                for kind in kinds:
                    name = f"OpsDeck_{version}_{platform}_{architecture}_{kind}.{sync.publisher.PACKAGE_EXTENSIONS[(platform, kind)]}"
                    data = (name + " exact fixture bytes").encode()
                    self.files[name] = data
                    self.manifest["files"].append({"name": name, "platform": platform, "architecture": architecture, "kind": kind,
                        "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "sourcePath": f"{platform}-{architecture}/{name}"})
        self.files["RELEASE_NOTES.md"] = b"# OpsDeck preview\n\nThe binaries are unsigned.\n"
        self.files["BUILD_PROVENANCE.sigstore.json"] = b'{"verificationMaterial":{"testOnly":true}}'
        self.rebuild()
        self.run = {"id": int(run_id), "name": sync.WORKFLOW_NAME, "path": sync.WORKFLOW, "head_branch": "main", "event": "push",
                    "conclusion": "success", "head_repository": {"full_name": sync.REPOSITORY}, "head_sha": self.commit, "run_number": number}
        self.bad_download = None
        self.attestation_failure = False
        self.package_version = version
        self.tag_target = self.commit
        self.release_reads = 0
        self.mutate_on_release_read = None

    def rebuild(self):
        self.files["RELEASE_MANIFEST.json"] = sync.canonical(self.manifest)
        names = sorted(set(self.files) - {"SHA256SUMS.txt", "BUILD_PROVENANCE.sigstore.json"})
        self.files["SHA256SUMS.txt"] = "".join(f"{hashlib.sha256(self.files[name]).hexdigest()}  {name}\n" for name in names).encode()
        self.assets = [{"id": index + 100, "name": name, "state": "uploaded", "size": len(data),
                        "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
                        "url": f"https://api.github.com/repos/{sync.REPOSITORY}/releases/assets/{index + 100}",
                        "browser_download_url": f"https://github.com/{sync.REPOSITORY}/releases/download/{self.tag}/{name}"}
                       for index, (name, data) in enumerate(sorted(self.files.items()))]
        self.release_data = {"id": 476392156, "tag_name": self.tag, "draft": False, "prerelease": True,
             "target_commitish": self.commit, "published_at": "2026-12-10T05:30:00Z",
             "html_url": f"https://github.com/{sync.REPOSITORY}/releases/tag/{self.tag}", "assets": copy.deepcopy(self.assets)}

    def api(self, endpoint, **options):
        assert options.get("method", "GET") == "GET", "The mirror must never mutate GitHub"
        self.events.append(("github", endpoint))
        if endpoint.endswith(f"/releases/tags/{self.tag}"):
            self.release_reads += 1
            if self.release_reads == self.mutate_on_release_read:
                self.assets[0]["id"] += 10000
                self.assets[0]["url"] = f"https://api.github.com/repos/{sync.REPOSITORY}/releases/assets/{self.assets[0]['id']}"
            return copy.deepcopy(self.release_data)
        if "/releases/476392156/assets" in endpoint:
            return copy.deepcopy(self.assets)
        if "/git/ref/tags/" in endpoint:
            return {"object": {"type": "commit", "sha": self.tag_target}}
        if "/actions/runs/" in endpoint:
            return copy.deepcopy(self.run)
        if "/contents/package.json" in endpoint:
            return {"type": "file", "encoding": "base64", "content": base64.b64encode(sync.canonical({"version": self.package_version})).decode()}
        if "/releases?" in endpoint:
            return [copy.deepcopy(self.release_data)]
        raise AssertionError(f"Unexpected test API request: {endpoint}")

    def download(self, endpoint, destination):
        asset = next(item for item in self.assets if endpoint.endswith(f"/{item['id']}"))
        self.events.append(("download", asset["name"]))
        destination.write_bytes(b"corrupt" if self.bad_download == asset["name"] else self.files[asset["name"]])

    def command(self, arguments):
        assert arguments[:2] == ["attestation", "verify"]
        self.events.append(("attestation", Path(arguments[2]).name, tuple(arguments)))
        if self.attestation_failure:
            raise sync.SyncError("Attestation check failed.")


class MirrorTests(unittest.TestCase):
    def setup_fixture(self, **options):
        events = []
        github = FixtureGitHub(events, **options)
        client = FakeS3(events)
        return github, sync.R2(client, "opsdeck-releases"), client, events

    def test_exact_28_bytes_are_attested_read_back_then_catalog_and_pointer_published(self):
        github, store, client, events = self.setup_fixture()
        result = sync.synchronize(github, store, github.tag, expected_run_id=github.run_id, expected_commit=github.commit)
        self.assertEqual(result["assetCount"], 28)
        self.assertEqual(sum(event[0] == "attestation" for event in events), 27)
        first_put = next(index for index, event in enumerate(events) if event[0] == "put")
        self.assertTrue(all(index < first_put for index, event in enumerate(events) if event[0] == "attestation"))
        puts = [event[1] for event in events if event[0] == "put"]
        self.assertEqual(len(puts), 30)
        self.assertEqual(puts[-2:], [f"catalog/releases/{github.tag}.json", "catalog/latest/preview.json"])
        catalog_position = next(index for index, event in enumerate(events) if event[:2] == ("put", puts[-2]))
        for key in puts[:28]:
            self.assertTrue(any(event[:2] == ("get", key) for event in events[:catalog_position]))
        catalog = json.loads(client.objects[puts[-2]]["data"])
        self.assertEqual(len(catalog["packages"]), 24)
        self.assertEqual(len(catalog["metadata"]), 4)
        self.assertFalse(catalog["builds"][0]["distribution"]["ready"])
        self.assertEqual(catalog["packages"][0]["downloadUrl"].split('/')[1], "downloads")

    def test_same_release_is_idempotent_without_unconditional_overwrite(self):
        github, store, client, events = self.setup_fixture()
        sync.synchronize(github, store, github.tag)
        before = copy.deepcopy(client.objects)
        again = sync.synchronize(github, store, github.tag)
        self.assertFalse(again["latestAdvanced"])
        self.assertEqual(before, client.objects)
        self.assertTrue(all(event[2] is not None or event[3] == "*" for event in events if event[0] == "put"))

    def test_bad_download_and_provenance_failure_never_write_r2(self):
        for failure in ("download", "attestation"):
            with self.subTest(failure=failure):
                github, store, client, _ = self.setup_fixture()
                if failure == "download": github.bad_download = "RELEASE_NOTES.md"
                else: github.attestation_failure = True
                with self.assertRaises(sync.SyncError): sync.synchronize(github, store, github.tag)
                self.assertEqual(client.objects, {})

    def test_foreign_repo_path_injection_duplicate_assets_and_draft_rejected(self):
        github, _, _, _ = self.setup_fixture()
        for change in (
            lambda value: value.update(draft=True),
            lambda value: value.update(html_url="https://github.com/other/repo/releases/tag/test"),
            lambda value: value["assets"][0].update(name="../secret"),
            lambda value: value["assets"][0].update(url="https://internal.invalid/metadata"),
            lambda value: value["assets"].__setitem__(1, value["assets"][0]),
            lambda value: value["assets"][0].update(digest=None),
        ):
            value = copy.deepcopy(github.release_data); change(value)
            with self.assertRaises((sync.SyncError, sync.publisher.PublishError)):
                sync.release_assets(value, github.tag)

    def test_source_commit_version_channel_and_run_are_bound(self):
        for failure in ("tag", "package", "run", "branch", "fork", "failed", "expected"):
            with self.subTest(failure=failure):
                github, store, client, _ = self.setup_fixture()
                options = {}
                if failure == "tag": github.tag_target = "9" * 40
                if failure == "package": github.package_version = "0.99.0"
                if failure == "run": github.run["run_number"] = 7
                if failure == "branch": github.run["head_branch"] = "untrusted"
                if failure == "fork": github.run["head_repository"]["full_name"] = "attacker/opsdeck"
                if failure == "failed": github.run["conclusion"] = "failure"
                if failure == "expected": options["expected_run_id"] = "999"
                with self.assertRaises((sync.SyncError, sync.publisher.PublishError)):
                    sync.synchronize(github, store, github.tag, **options)
                self.assertEqual(client.objects, {})

    def test_only_known_optional_not_run_checks_survive_original_release_policy(self):
        github, store, client, _ = self.setup_fixture()
        for build in github.manifest["builds"]:
            name = {"windows": "windows-installers-runtime", "linux": "rpm-runtime"}.get(build["platform"])
            if name:
                build["checks"][name] = {"status": "not-run", "detail": "Target environment acceptance is not certified"}
        github.rebuild()
        sync.synchronize(github, store, github.tag)
        catalog = json.loads(client.objects[f"catalog/releases/{github.tag}.json"]["data"])
        self.assertEqual(catalog["builds"][0]["checks"]["windows-installers-runtime"]["status"], "not-run")
        for name in ("build", "package-structure", "native-tests", "unknown-security-check"):
            github, store, client, _ = self.setup_fixture()
            github.manifest["builds"][0]["checks"][name] = {"status": "not-run", "detail": "Not executed"}
            github.rebuild()
            with self.assertRaises(sync.SyncError): sync.synchronize(github, store, github.tag)
            self.assertEqual(client.objects, {})

    def test_exact_published_preview5_build_metadata_is_not_misclassified_as_failed(self):
        data = (SCRIPT.parent / "tests/fixtures/release-manifest-preview.5.json").read_bytes()
        self.assertEqual(hashlib.sha256(data).hexdigest(), "d9d8b7aa09efd9f0947d84f08ea9729ff61da0edf8b01443742198bf0720ae29")
        real_manifest = json.loads(data)
        github, store, client, _ = self.setup_fixture()
        github.manifest["builds"] = real_manifest["builds"]
        github.rebuild()
        sync.synchronize(github, store, github.tag)
        catalog = json.loads(client.objects[f"catalog/releases/{github.tag}.json"]["data"])
        self.assertEqual([build["checks"] for build in catalog["builds"]], [build["checks"] for build in real_manifest["builds"]])
        self.assertEqual(sum(check["status"] == "not-run" for build in catalog["builds"] for check in build["checks"].values()), 4)

    def test_prepare_cli_never_initializes_r2_or_requires_cloudflare_credentials(self):
        github, _, _, _ = self.setup_fixture()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            output = root / "public/fallback.json"
            args = [str(SCRIPT), "--prepare-only", "--tag", github.tag, "--assets-dir", str(root / "assets"), "--catalog-output", str(output)]
            with mock.patch.object(sys, "argv", args), mock.patch.object(sync, "GitHub", return_value=github), \
                 mock.patch.object(sync, "configured_store", side_effect=AssertionError("R2 must not be initialized")), \
                 mock.patch.dict(sync.os.environ, {}, clear=True), mock.patch("sys.stdout", new_callable=io.StringIO):
                self.assertEqual(sync.main(), 0)
            self.assertEqual(json.loads(output.read_bytes())["tag"], github.tag)

    def test_read_back_corruption_or_partial_upload_keeps_catalog_unpublished(self):
        for failure in ("corrupt", "upload"):
            github, store, client, _ = self.setup_fixture()
            if failure == "corrupt":
                name = sorted(github.files)[0]
                client.corrupt_key = f"objects/{hashlib.sha256(github.files[name]).hexdigest()}/{name}"
            else: client.fail_after = 3
            with self.assertRaises(sync.SyncError): sync.synchronize(github, store, github.tag)
            self.assertFalse(any(key.startswith("catalog/") for key in client.objects))

    def test_release_mutation_before_or_after_objects_never_publishes_catalog(self):
        for stage in (2, 3):
            github, store, client, _ = self.setup_fixture()
            github.mutate_on_release_read = stage
            with self.assertRaisesRegex(sync.SyncError, "changed"):
                sync.synchronize(github, store, github.tag)
            self.assertFalse(any(key.startswith("catalog/") for key in client.objects))
            if stage == 2: self.assertEqual(client.objects, {})

    def test_existing_tag_catalog_conflict_is_never_overwritten(self):
        github, store, client, _ = self.setup_fixture()
        key = f"catalog/releases/{github.tag}.json"
        original = b'{"different":"catalog"}'
        sync.put_immutable(store, key, original)
        with self.assertRaisesRegex(sync.SyncError, "Immutable release catalog"):
            sync.synchronize(github, store, github.tag)
        self.assertEqual(client.objects[key]["data"], original)
        self.assertNotIn("catalog/latest/preview.json", client.objects)

    def test_latest_compare_and_swap_retries_conflict_and_never_regresses(self):
        github, store, client, _ = self.setup_fixture()
        client.conflict_once = True
        result = sync.synchronize(github, store, github.tag)
        self.assertTrue(result["latestAdvanced"])
        old_catalog = json.loads(client.objects[f"catalog/releases/{github.tag}.json"]["data"])
        older = dict(old_catalog, tag="v0.10.1-preview.4")
        self.assertFalse(sync.advance_latest(store, older, "1" * 64))
        newest = dict(old_catalog, tag="v0.11.0-preview.6", version="0.11.0")
        self.assertTrue(sync.advance_latest(store, newest, "2" * 64))
        self.assertEqual(json.loads(client.objects["catalog/latest/preview.json"]["data"])["tag"], newest["tag"])

    def test_prepare_exports_identical_catalog_and_reuses_local_assets_without_r2(self):
        github, store, client, events = self.setup_fixture()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            prepared = sync.prepare_release(github, github.tag, root / "release-input")
            self.assertEqual(client.objects, {})
            self.assertEqual(sum(event[0] == "download" for event in events), 28)
            sync.write_catalog(root / "public" / "releases" / "fallback.json", prepared.catalog_data)
            before = sum(event[0] == "download" for event in events)
            sync.synchronize(github, store, github.tag, directory=root / "release-input")
            self.assertEqual(sum(event[0] == "download" for event in events), before)
            self.assertEqual((root / "public/releases/fallback.json").read_bytes(),
                             client.objects[f"catalog/releases/{github.tag}.json"]["data"])

    def test_reused_input_tampering_and_symlink_alias_fail_closed(self):
        github, store, client, _ = self.setup_fixture()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            prepared = sync.prepare_release(github, github.tag, root / "assets")
            (root / "assets/RELEASE_NOTES.md").write_bytes(b"changed after verification")
            with self.assertRaisesRegex(sync.SyncError, "changed before mirroring"):
                sync.mirror_prepared(github, store, prepared)
            self.assertFalse(any(key.startswith("catalog/") for key in client.objects))
            with self.assertRaisesRegex(sync.SyncError, "Existing release input"):
                sync.prepare_release(github, github.tag, root / "assets")
            alias = root / "alias"; alias.symlink_to(root / "assets", target_is_directory=True)
            with self.assertRaisesRegex(sync.SyncError, "symbolic"):
                sync.prepare_release(github, github.tag, alias)

    def test_source_run_discovery_uses_origin_run_not_sync_workflow_sha(self):
        github, _, _, _ = self.setup_fixture()
        self.assertEqual(sync.select_tags(github, None, github.run_id, github.commit), [github.tag])
        with self.assertRaisesRegex(sync.SyncError, "commit mismatch"):
            sync.select_tags(github, None, github.run_id, "9" * 40)
        self.assertEqual(sync.select_tags(github, None, None, None, "preview"), [github.tag])
        with self.assertRaisesRegex(sync.SyncError, "No published"):
            sync.select_tags(github, None, None, None, "stable")

    def test_temporary_credentials_are_one_hour_bucket_prefix_action_scoped_and_correctly_signed(self):
        account, parent_id, secret = "a" * 32, "b" * 32, "private-parent-secret"
        result = sync.temporary_credentials(account, "opsdeck-releases", parent_id, secret, issued_at=1800000000)
        self.assertEqual(result["aws_access_key_id"], parent_id)
        jwt = base64.b64decode(result["aws_session_token"]).decode().removeprefix("jwt/")
        header, payload, signature = jwt.split(".")
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        self.assertEqual(claims["exp"] - claims["iat"], 3600)
        self.assertEqual(claims["actions"], ["HeadObject", "GetObject", "PutObject"])
        self.assertEqual(claims["paths"]["prefixPaths"], ["objects/", "catalog/"])
        self.assertEqual(claims["bucket"], "opsdeck-releases")
        self.assertEqual(claims["aud"], f"{account}.r2.cloudflarestorage.com")
        expected = hmac.new(secret.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest()
        self.assertEqual(base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)), expected)
        self.assertEqual(result["aws_secret_access_key"], hashlib.sha256(jwt.encode()).hexdigest())
        self.assertNotIn(secret, json.dumps(result))

    def test_existing_api_token_derivation_needs_no_token_creation_permission(self):
        environment = {"CLOUDFLARE_API_TOKEN": "deploy-token-value", "CLOUDFLARE_API_TOKEN_ID": "b" * 32}
        with mock.patch.object(sync, "token_id", side_effect=AssertionError("No API request is necessary when ID is supplied")):
            with mock.patch.object(sync, "temporary_credentials", return_value={}) as mint:
                sync.writer_credentials(environment, "a" * 32, "opsdeck-releases")
                mint.assert_called_once_with("a" * 32, "opsdeck-releases", "b" * 32, hashlib.sha256(b"deploy-token-value").hexdigest())
        with self.assertRaises(sync.SyncError):
            sync.writer_credentials({}, "a" * 32, "opsdeck-releases")

    def test_token_identity_lookup_is_read_only_fixed_host_and_never_follows_redirects(self):
        calls = []
        class Opener:
            def open(self, request, timeout):
                calls.append((request.full_url, request.get_method()))
                return io.BytesIO(sync.canonical({"success": True, "result": {"status": "active", "id": "b" * 32}}))
        with mock.patch.object(sync.urllib.request, "build_opener", return_value=Opener()) as build:
            self.assertEqual(sync.token_id("a" * 32, "secret-value"), "b" * 32)
            handler = build.call_args.args[0]
            self.assertIsNone(handler.redirect_request(None, None, 302, None, None, "https://attacker.invalid/"))
        self.assertEqual(calls, [(f"https://api.cloudflare.com/client/v4/accounts/{'a' * 32}/tokens/verify", "GET")])

    def test_raw_sdk_failures_do_not_expose_credentials_or_signed_urls(self):
        class Failing:
            def get_object(self, **args): raise RuntimeError("https://secret.invalid/?X-Amz-Signature=private")
        with self.assertRaisesRegex(sync.SyncError, "^R2 download failed.$"):
            sync.R2(Failing(), "bucket").get("catalog/releases/test.json")

    def test_missing_configuration_fails_with_field_names_without_secret_values(self):
        with self.assertRaises(sync.SyncError) as raised:
            sync.configured_store({})
        for name in ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "OPSDECK_R2_API_TOKEN"):
            self.assertIn(name, str(raised.exception))
        self.assertNotIn("OPSDECK_RELEASE_BUCKET", str(raised.exception))
        with self.assertRaises(sync.SyncError) as raised:
            sync.configured_store({"CLOUDFLARE_ACCOUNT_ID": "a" * 32, "OPSDECK_RELEASE_BUCKET": "opsdeck-releases",
                                   "R2_ACCESS_KEY_ID": "not-to-be-printed"})
        self.assertIn("R2_SECRET_ACCESS_KEY", str(raised.exception))
        self.assertNotIn("not-to-be-printed", str(raised.exception))

    def test_mirror_workflow_defaults_enabled_and_only_explicit_false_pauses(self):
        workflow = (SCRIPT.parents[2] / ".github/workflows/website-release-sync.yml").read_text()
        self.assertIn("vars.OPSDECK_RELEASE_MIRROR_ENABLED != 'false'", workflow)
        self.assertNotIn("vars.OPSDECK_RELEASE_MIRROR_ENABLED == 'true'", workflow)


if __name__ == "__main__":
    unittest.main()
