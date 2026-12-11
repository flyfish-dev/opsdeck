import base64
from contextlib import redirect_stderr
import copy
from datetime import timedelta
import importlib.util
import io
import json
from pathlib import Path
import sys
import subprocess
import tempfile
import unittest
from unittest import mock
import urllib.parse
import warnings
import zipfile

import test_deploy_cloudflare as fixtures

SCRIPT = Path(__file__).resolve().parents[1] / "bootstrap-cloudflare.py"
SPEC = importlib.util.spec_from_file_location("opsdeck_bootstrap_test", SCRIPT)
bootstrap = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = bootstrap
SPEC.loader.exec_module(bootstrap)

OLD_VERSION = "11111111-1111-4111-8111-111111111111"
OLD_DEPLOYMENT = "22222222-2222-4222-8222-222222222222"
NEW_VERSION = "33333333-3333-4333-8333-333333333333"
NEW_DEPLOYMENT = "44444444-4444-4444-8444-444444444444"
OTHER_DEPLOYMENT = "55555555-5555-4555-8555-555555555555"
WORKER_ID = "immutable-worker-id-not-assumed-to-be-a-uuid"


def raw_module(name, value, mime):
    return {"name": name, "content_type": mime, "content_base64": base64.b64encode(value).decode()}


class Api(fixtures.FakeCloudflare):
    def __init__(self, fixture):
        super().__init__()
        self.account = bootstrap.ACCOUNT
        self.zone["account"]["id"] = self.account
        self.owned(); self.worker = {"bindings": []}
        self.current = {"id": OLD_DEPLOYMENT, "strategy": "percentage", "versions": [{"version_id": OLD_VERSION, "percentage": 100}]}
        self.latest, self.origin, self.worker_id = OLD_VERSION, "dash", WORKER_ID
        self.tags, self.promotions, self.stage_count = [], [], 0
        self.fail_after_promote = False
        self.fixture = fixture
        old_headers = (Path(__file__).parent / "fixtures/cloudflare-static-headers.txt").read_bytes()
        assert bootstrap.sha_bytes(old_headers) == bootstrap.BASE_HEADERS_SHA
        self.versions = {OLD_VERSION: {"id": OLD_VERSION, "main_module": None, "bindings": [],
            "modules": [raw_module("_headers", old_headers, "text/plain")],
            "assets": {"jwt": "never-persist-remote-assets-jwt", "config": {"not_found_handling": "single-page-application"}},
            "cache_options": None, "compatibility_date": "2026-12-11", "compatibility_flags": []}}

    def request(self, method, path, **options):
        clean = urllib.parse.urlsplit(path).path
        if method == "GET":
            if clean == bootstrap.PREFIX + "/deployments": return {"deployments": [copy.deepcopy(self.current)]}
            if clean == bootstrap.PREFIX + "/versions": return {"items": [{"id": self.latest}]}
            if clean == bootstrap.PREFIX + "/subdomain": return {"enabled": False, "previews_enabled": False}
            if clean == bootstrap.PREFIX + "/script-settings": return {"tags": list(self.tags), "logpush": False}
            if clean == f"accounts/{self.account}/workers/workers/{bootstrap.WORKER}": return {"id": self.worker_id, "name": bootstrap.WORKER}
            if clean.startswith(f"accounts/{self.account}/workers/workers/{self.worker_id}/versions/"):
                return copy.deepcopy(self.versions[clean.rsplit("/", 1)[1]])
            if clean == f"accounts/{self.account}/workers/services/{bootstrap.WORKER}":
                return {"default_environment": {"script": {"last_deployed_from": self.origin}}}
        if method == "POST" and path == bootstrap.PREFIX + "/deployments":
            self.promotions.append(copy.deepcopy(options["body"]))
            self.current = {"id": NEW_DEPLOYMENT, **options["body"]}
            self.worker = {"bindings": self.versions[NEW_VERSION]["bindings"]}
            if self.fail_after_promote: raise bootstrap.BootstrapError("Transport timeout; outcome unknown")
            return copy.deepcopy(self.current)
        return super().request(method, path, **options)

    def stage(self, api, directory, expected):
        assert api is self
        self.stage_count += 1
        modules = [raw_module("entry.js", (directory / "bundle/entry.js").read_bytes(), "application/javascript+module")]
        for name in ("_headers", "_redirects"):
            if (directory / "client" / name).exists(): modules.append(raw_module(name, (directory / "client" / name).read_bytes(), "text/plain"))
        self.versions[NEW_VERSION] = {"id": NEW_VERSION, "main_module": "entry.js", "bindings": copy.deepcopy(expected["bindings"]),
            "modules": modules, "assets": {"jwt": "never-persist-completion-jwt", "config": copy.deepcopy(expected["assetConfig"])},
            "cache_options": {"enabled": True}, "compatibility_date": expected["compatibilityDate"], "compatibility_flags": []}
        self.latest = NEW_VERSION
        return NEW_VERSION


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.DeploymentTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.environment["CLOUDFLARE_ACCOUNT_ID"] = bootstrap.ACCOUNT
        self.fixture.environment["OPSDECK_RELEASE_BUCKET"] = bootstrap.BUCKET
        (self.fixture.website / "dist/client/_headers").write_bytes((bootstrap.ROOT / "website/public/_headers").read_bytes())
        self.artifact = self.fixture.prepare()
        self.directory = self.fixture.output
        self.receipt = {"artifactId": "99", "artifactZipSha256": "a" * 64, "artifactSize": 1234,
                        "runId": "123", "runAttempt": 1, "sourceCommit": self.artifact["sourceCommit"]}
        self.api = Api(self.fixture)
        self.public_proof = {"sourceCommit": bootstrap.BASE_SOURCE, "markerSha256": bootstrap.BASE_MARKER_SHA,
                             "staticAssets": [], "html": {"size": 1812}}
        self.result = self.fixture.root / "BOOTSTRAP_RESULT.json"

    def plan(self, method="direct-api"):
        return bootstrap.prepare_plan(self.directory, self.receipt, self.api, method, public=lambda: copy.deepcopy(self.public_proof))

    def apply(self, plan, **changes):
        options = {"public": lambda: copy.deepcopy(self.public_proof), "stage_direct": self.api.stage,
                   "live": lambda *_: {"htmlBytesVerified": True}, "public_final": lambda *_: [{"path": "/", "bytesVerified": True}]}
        options.update(changes)
        return bootstrap.apply_plan(self.directory, self.receipt, plan, bootstrap.fingerprint(plan), self.api,
                                    self.fixture.environment, self.result, **options)

    def test_read_only_plan_pins_full_identity_and_has_no_secret_or_mutation(self):
        plan = self.plan()
        self.assertEqual(plan["before"]["scope"]["workerId"], WORKER_ID)
        self.assertEqual(plan["before"]["deployment"]["id"], OLD_DEPLOYMENT)
        self.assertEqual(plan["before"]["activeVersion"]["id"], OLD_VERSION)
        self.assertEqual(plan["assetCount"], 3)
        self.assertFalse(self.api.promotions)
        self.assertTrue(all(event[0] == "GET" for event in self.api.events))
        self.assertNotIn("never-persist", json.dumps(plan))
        self.assertNotIn(self.fixture.environment["CLOUDFLARE_API_TOKEN"], json.dumps(plan))
        with self.assertRaisesRegex(bootstrap.BootstrapError, "repository marker"):
            bootstrap.deploy.inspect_ownership(self.api)

    def test_exact_staged_version_promotes_once_then_passes_unchanged_normal_guard(self):
        result = self.apply(self.plan())
        self.assertTrue(result["success"])
        self.assertFalse(result["releaseCacheHitVerified"])
        self.assertEqual(self.api.promotions, [{"strategy": "percentage", "versions": [{"version_id": NEW_VERSION, "percentage": 100}]}])
        self.assertEqual(result["priorDeploymentId"], OLD_DEPLOYMENT)
        self.assertEqual(result["deploymentId"], NEW_DEPLOYMENT)
        self.assertTrue(result["normalOwnershipGuard"]["domainAlreadyOwned"])
        self.assertNotIn("never-persist", self.result.read_text())

    def test_strict_cli_rejects_api_origin_inherited_version_and_service_tags(self):
        for field, value in [("origin", "api"), ("latest", NEW_VERSION), ("tags", ["cf:service=other"]), ("tags", ["cf:environment=production"])]:
            with self.subTest(field=field, value=value):
                saved = getattr(self.api, field); setattr(self.api, field, value)
                with self.assertRaisesRegex(bootstrap.BootstrapError, "Strict CLI"):
                    self.plan("strict-cli")
                self.assertFalse(self.api.promotions)
                setattr(self.api, field, saved)
        self.assertEqual(self.plan("strict-cli")["uploadMethod"], "strict-cli")

    def test_optional_origin_is_pinned_for_direct_api_and_never_assumed_dash(self):
        for response, encoding in [({"default_environment": {"script": {}}}, "missing"),
                                   ({"default_environment": {"script": {"last_deployed_from": None}}}, "null"),
                                   ({"default_environment": {"script": {"last_deployed_from": ""}}}, "empty-string"),
                                   ({"default_environment": {}}, "script-missing"),
                                   ({"default_environment": {"script": None}}, "script-null")]:
            with self.subTest(encoding=encoding):
                self.api = Api(self.fixture)
                original = self.api.request
                def request(method, path, **options):
                    if method == "GET" and path == f"accounts/{bootstrap.ACCOUNT}/workers/services/{bootstrap.WORKER}":
                        return copy.deepcopy(response)
                    return original(method, path, **options)
                with mock.patch.object(self.api, "request", side_effect=request):
                    with self.assertRaisesRegex(bootstrap.BootstrapError, "Strict CLI"):
                        self.plan("strict-cli")
                    plan = self.plan("direct-api")
                    self.assertIn(plan["before"]["lastDeployedFrom"], (None, ""))
                    self.assertEqual(plan["before"]["deploymentOriginEncoding"], encoding)
                    self.assertEqual(plan["before"]["serviceMetadataSha256"], bootstrap.fingerprint(response))
                    self.assertEqual(self.api.stage_count, 0)
                    self.assertTrue(self.apply(plan)["success"])

    def test_optional_origin_cannot_hide_changed_service_metadata_or_invalid_shapes(self):
        response = {"default_environment": {"script": {}}}
        original = self.api.request
        def request(method, path, **options):
            if method == "GET" and path == f"accounts/{bootstrap.ACCOUNT}/workers/services/{bootstrap.WORKER}":
                return copy.deepcopy(response)
            return original(method, path, **options)
        with mock.patch.object(self.api, "request", side_effect=request):
            plan = self.plan("direct-api")
            response["default_environment"]["script"]["last_deployed_from"] = None
            with self.assertRaisesRegex(bootstrap.BootstrapError, "since review"):
                self.apply(plan)
            for response in [[], {}, {"default_environment": []}, {"default_environment": {"script": []}},
                             {"default_environment": {"script": {"last_deployed_from": []}}},
                             {"default_environment": {"script": {"last_deployed_from": "dash\n"}}}]:
                with self.subTest(response=response):
                    with self.assertRaises(bootstrap.BootstrapError):
                        self.plan("direct-api")
        self.assertEqual(self.api.stage_count, 0)
        self.assertFalse(self.api.promotions)

    def test_foreign_scope_public_bucket_and_nonstatic_baseline_stop_before_stage(self):
        scenarios = [
            (lambda: self.api.zone["account"].update(id="f" * 32), "Zone"),
            (lambda: self.api.domains.append({**self.api.domains[0], "hostname": "other.flyfish.group"}), "shared"),
            (lambda: self.api.service_routes.append({"pattern": "other.example/*", "zone_id": "e" * 32}), "unapproved"),
            (lambda: self.api.managed.update(enabled=True), "public"),
            (lambda: self.api.versions[OLD_VERSION].update(main_module="unexpected.js", cache_options={"enabled": False}), "assets-only"),
            (lambda: self.api.versions[OLD_VERSION]["bindings"].append({"type": "secret_text", "name": "OTHER"}), "assets-only"),
            (lambda: self.api.versions[OLD_VERSION]["modules"][0].update(content_base64=base64.b64encode(b"changed").decode()), "modules"),
        ]
        for change, message in scenarios:
            with self.subTest(message=message):
                self.api = Api(self.fixture); change()
                with self.assertRaisesRegex(bootstrap.BootstrapError, message): self.plan()
                self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_full_ids_and_single_traffic_target_are_required(self):
        for value in ["102f8923", "latest", OLD_VERSION.upper(), None]:
            with self.subTest(value=value):
                # Uppercase example uses hexadecimal letters to make the case meaningful.
                if value == OLD_VERSION.upper(): value = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".upper()
                with self.assertRaises(bootstrap.BootstrapError): bootstrap.full_uuid(value)
        self.api.current["versions"].append({"version_id": NEW_VERSION, "percentage": 0})
        with self.assertRaisesRegex(bootstrap.BootstrapError, "Mixed"): self.plan()

    def test_expired_or_unreviewed_or_changed_implementation_plan_never_stages(self):
        plan = self.plan()
        with self.assertRaisesRegex(bootstrap.BootstrapError, "plan hash"):
            bootstrap.apply_plan(self.directory, self.receipt, plan, "0" * 64, self.api, self.fixture.environment, self.result)
        stale = copy.deepcopy(plan); stale["createdAt"] = (bootstrap.now() - timedelta(days=2)).isoformat(); stale["expiresAt"] = (bootstrap.now() - timedelta(days=1)).isoformat()
        with self.assertRaisesRegex(bootstrap.BootstrapError, "stale"): self.apply(stale)
        changed = copy.deepcopy(plan); changed["implementationSha256"]["website/scripts/bootstrap-cloudflare.py"] = "0" * 64
        with self.assertRaisesRegex(bootstrap.BootstrapError, "implementation"): self.apply(changed)
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_intervening_redeployment_to_same_version_stops_before_any_upload(self):
        plan = self.plan(); self.api.current["id"] = OTHER_DEPLOYMENT
        with self.assertRaisesRegex(bootstrap.BootstrapError, "since review"): self.apply(plan)
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_artifact_tampering_stops_before_any_upload(self):
        plan = self.plan(); (self.directory / "bundle/entry.js").write_bytes(b"changed")
        with self.assertRaisesRegex(bootstrap.BootstrapError, "bytes changed"): self.apply(plan)
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_self_consistent_external_asset_directory_is_rejected_before_cloudflare_reads(self):
        for name in ("wrangler.desired.json", "wrangler.upload.json"):
            path = self.directory / name
            value = json.loads(path.read_text()); value["assets"]["directory"] = "../other-assets"
            path.write_bytes(bootstrap.deploy.json_bytes(value))
        plan = json.loads((self.directory / "DEPLOYMENT_PLAN.json").read_text())
        plan["files"] = bootstrap.deploy.artifact_files(self.directory)
        (self.directory / "DEPLOYMENT_PLAN.json").write_bytes(bootstrap.deploy.json_bytes(plan))
        records = [*plan["files"], {"path": "DEPLOYMENT_PLAN.json", "sha256": bootstrap.deploy.digest(self.directory / "DEPLOYMENT_PLAN.json")}]
        (self.directory / "SHA256SUMS.txt").write_text("".join(f"{item['sha256']}  {item['path']}\n" for item in records))
        bootstrap.deploy.verify_artifact(self.directory)
        with self.assertRaisesRegex(bootstrap.BootstrapError, "exact reviewed client directory"):
            self.plan()
        self.assertFalse(self.api.events); self.assertEqual(self.api.stage_count, 0)

    def test_staged_modules_bindings_and_cache_must_match_before_promotion(self):
        cases = [lambda v: v["modules"][0].update(content_base64=base64.b64encode(b"wrong").decode()),
                 lambda v: v["bindings"].append({"name": "OTHER", "type": "secret_text"}),
                 lambda v: v["cache_options"].update(enabled=False),
                 lambda v: v.update(exports={"default": {"type": "worker", "cache": {"enabled": False}}}),
                 lambda v: v["cache_options"].update(cross_version_cache=True),
                 lambda v: v["assets"]["config"].update(run_worker_first=False),
                 lambda v: v.update(compatibility_date="2020-01-01")]
        for mutate in cases:
            with self.subTest(mutate=mutate):
                self.api = Api(self.fixture); plan = self.plan()
                def stage(*args):
                    result = self.api.stage(*args); mutate(self.api.versions[NEW_VERSION]); return result
                with self.assertRaisesRegex(bootstrap.BootstrapError, "Staged version"): self.apply(plan, stage_direct=stage)
                self.assertFalse(self.api.promotions)
                saved = json.loads(self.result.read_text()); self.assertFalse(saved["success"]); self.assertEqual(saved["stagedVersionId"], NEW_VERSION)

    def test_documented_cache_defaults_are_normalized_without_permitting_extra_exports(self):
        expected = bootstrap.expected_version(self.directory, self.artifact)
        self.api.stage(self.api, self.directory, expected)
        self.api.versions[NEW_VERSION]["cache_options"]["cross_version_cache"] = False
        self.api.versions[NEW_VERSION]["exports"] = {"default": {"type": "worker", "state": "created"}}
        bootstrap.verify_candidate(self.api, WORKER_ID, NEW_VERSION, expected)
        self.api.versions[NEW_VERSION]["exports"]["Counter"] = {"type": "durable-object", "storage": "sqlite"}
        with self.assertRaisesRegex(bootstrap.BootstrapError, "exports"):
            bootstrap.verify_candidate(self.api, WORKER_ID, NEW_VERSION, expected)

    def test_production_or_tags_changing_while_staging_never_promotes(self):
        for change in [lambda: self.api.current.update(id=OTHER_DEPLOYMENT), lambda: self.api.tags.append("another-change")]:
            self.api = Api(self.fixture); plan = self.plan()
            def stage(*args):
                result = self.api.stage(*args); change(); return result
            with self.assertRaisesRegex(bootstrap.BootstrapError, "during staging"): self.apply(plan, stage_direct=stage)
            self.assertFalse(self.api.promotions)

    def test_unknown_promotion_outcome_is_not_retried_or_rolled_back(self):
        plan = self.plan(); self.api.fail_after_promote = True
        with self.assertRaisesRegex(bootstrap.BootstrapError, "outcome unknown"): self.apply(plan)
        self.assertEqual(len(self.api.promotions), 1)
        result = json.loads(self.result.read_text())
        self.assertFalse(result["success"]); self.assertEqual(result["phase"], "promotion-requested")
        self.assertEqual(result["observedDeploymentAfterFailure"]["id"], NEW_DEPLOYMENT)

    def test_optional_deployment_metadata_does_not_change_exact_traffic_identity(self):
        original = self.api.request
        def request(method, path, **options):
            response = original(method, path, **options)
            if method == "POST" and path == bootstrap.PREFIX + "/deployments":
                response.update(created_on="2026-12-11T00:00:00Z", annotations=None)
                response["versions"][0]["optional_metadata"] = {"encoding": "future-field"}
            return response
        self.api.request = request
        result = self.apply(self.plan())
        self.assertTrue(result["success"])
        self.assertEqual(len(self.api.promotions), 1)

    def test_promotion_response_must_still_identify_one_exact_version_and_numeric_traffic(self):
        for target in [{"version_id": OLD_VERSION, "percentage": 100},
                       {"version_id": NEW_VERSION, "percentage": "100"},
                       {"version_id": NEW_VERSION, "percentage": True},
                       {"version_id": NEW_VERSION, "percentage": 99}]:
            with self.subTest(target=target):
                self.api = Api(self.fixture)
                original = self.api.request
                def request(method, path, **options):
                    response = original(method, path, **options)
                    if method == "POST" and path == bootstrap.PREFIX + "/deployments":
                        response["versions"] = [target]
                    return response
                self.api.request = request
                with self.assertRaises(bootstrap.BootstrapError): self.apply(self.plan())
                self.assertEqual(len(self.api.promotions), 1)
                self.assertFalse(json.loads(self.result.read_text())["success"])

    def test_public_readback_failure_cannot_become_bootstrap_success(self):
        def fail(*args): raise bootstrap.BootstrapError("public bytes mismatch")
        with self.assertRaisesRegex(bootstrap.BootstrapError, "public bytes"): self.apply(self.plan(), live=fail)
        result = json.loads(self.result.read_text())
        self.assertFalse(result["success"]); self.assertEqual(result["deploymentId"], NEW_DEPLOYMENT)
        self.assertEqual(len(self.api.promotions), 1)

    def test_complete_manifest_excludes_control_files_and_rejects_ignore_ambiguity(self):
        manifest, files = bootstrap.asset_manifest(self.directory)
        self.assertEqual(set(manifest), {"/index.html", "/__deployment.json", "/releases/fallback.json"})
        self.assertTrue(all(len(item["hash"]) == 32 and item["size"] > 0 for item in manifest.values()))
        self.assertEqual(len(files), 3)
        (self.directory / "client/.assetsignore").write_text("index.html\n")
        with self.assertRaisesRegex(bootstrap.BootstrapError, "ignore file"): bootstrap.asset_manifest(self.directory)

    def test_unsafe_zip_paths_duplicates_and_links_are_rejected(self):
        for names in [["../escape"], ["/absolute"], ["a", "a"], ["a\\b"]]:
            with self.subTest(names=names):
                path = self.fixture.root / "bad.zip"
                with warnings.catch_warnings(), zipfile.ZipFile(path, "w") as z:
                    warnings.simplefilter("ignore", UserWarning)
                    for name in names: z.writestr(name, b"bad")
                with self.assertRaisesRegex(bootstrap.BootstrapError, "ZIP member"):
                    bootstrap.extract_zip(path, self.fixture.root / "bad-output")
        path = self.fixture.root / "link.zip"
        with zipfile.ZipFile(path, "w") as z:
            info = zipfile.ZipInfo("link"); info.external_attr = 0o120777 << 16; z.writestr(info, b"/elsewhere")
        with self.assertRaisesRegex(bootstrap.BootstrapError, "ZIP member"):
            bootstrap.extract_zip(path, self.fixture.root / "link-output")

    def test_github_source_requires_reviewed_zip_source_and_successful_build_steps(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in self.directory.rglob("*"):
                if path.is_file(): archive.writestr(path.relative_to(self.directory).as_posix(), path.read_bytes())
        data = buffer.getvalue(); digest = bootstrap.sha_bytes(data)
        source = self.artifact["sourceCommit"]
        names = ["Build website and the protected Sites adapter",
                 "Verify website, release HTTP behavior, and deployment ownership guards",
                 "Prepare source-bound deployment files and dry-run the Worker",
                 "Retain exact deployment files before any Cloudflare mutation"]
        class Github:
            def __init__(self):
                self.download_count = 0
                self.info = {"id": 99, "expired": False, "size_in_bytes": len(data), "digest": "sha256:" + digest,
                             "name": "opsdeck-website-deployment-123-1", "workflow_run": {"id": 123, "head_sha": source}}
                self.run = {"path": bootstrap.SOURCE_WORKFLOW, "head_branch": "main", "head_repository": {"full_name": bootstrap.REPO},
                            "repository": {"full_name": bootstrap.REPO}, "status": "completed", "event": "push", "run_attempt": 1,
                            "conclusion": "failure", "head_sha": source}
                self.jobs = {"total_count": 1, "jobs": [{"steps": [{"name": name, "conclusion": "success"} for name in names]}]}
            def api(self, endpoint):
                if endpoint.endswith("/artifacts/99"): return self.info
                if endpoint.endswith("/runs/123"): return self.run
                if endpoint.endswith("/attempts/1/jobs?per_page=100"): return self.jobs
                raise AssertionError("Unexpected GitHub endpoint")
            def download(self, endpoint, target):
                assert endpoint == f"repos/{bootstrap.REPO}/actions/artifacts/99/zip"
                self.download_count += 1; target.write_bytes(data)
        gh = Github()
        receipt = bootstrap.fetch_artifact(gh, "99", self.fixture.root / "fetched", expected_zip_sha=digest, expected_source=source)
        self.assertEqual(receipt["sourceCommit"], source); self.assertEqual(gh.download_count, 1)
        # A website deploy failure does not invalidate already successful source,
        # tests and retained bytes, but those exact steps must have succeeded.
        for mutate in [lambda g: g.run["head_repository"].update(full_name="other/repo"),
                       lambda g: g.jobs["jobs"][0]["steps"][1].update(conclusion="failure"),
                       lambda g: g.info.update(digest="sha256:" + "0" * 64)]:
            gh = Github(); mutate(gh)
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.fetch_artifact(gh, "99", self.fixture.root / "rejected", expected_zip_sha=digest, expected_source=source)
            self.assertEqual(gh.download_count, 0)
        gh = Github()
        with self.assertRaisesRegex(bootstrap.BootstrapError, "source/run"):
            bootstrap.fetch_artifact(gh, "99", self.fixture.root / "wrong-source", expected_zip_sha=digest, expected_source="f" * 40)

    def test_public_baseline_change_after_staging_blocks_promotion(self):
        plan = self.plan(); calls = 0
        def public():
            nonlocal calls
            calls += 1
            if calls == 1: return copy.deepcopy(self.public_proof)
            return {**self.public_proof, "sourceCommit": "f" * 40}
        with self.assertRaisesRegex(bootstrap.BootstrapError, "public source changed"):
            self.apply(plan, public=public)
        self.assertEqual(self.api.stage_count, 1); self.assertFalse(self.api.promotions)

    def test_documented_null_tags_are_empty_but_raw_settings_encoding_stays_pinned(self):
        original = self.api.get
        settings = {"tags": None, "logpush": False}
        def read(path, **options):
            return copy.deepcopy(settings) if path == bootstrap.PREFIX + "/script-settings" else original(path, **options)
        stream = io.StringIO()
        with redirect_stderr(stream), mock.patch.object(self.api, "get", side_effect=read):
            result = bootstrap.scope(self.api)
            self.assertEqual(result["tags"], [])
            self.assertEqual(result["nonversionedSettingsSha256"], bootstrap.fingerprint(settings))
            settings["tags"] = []
            changed = bootstrap.scope(self.api)
        self.assertNotEqual(changed["nonversionedSettingsSha256"], result["nonversionedSettingsSha256"])
        self.assertIn("tagsEncoding=null", stream.getvalue())
        self.assertIn("tagsEncoding=array", stream.getvalue())

    def test_nonnull_invalid_tag_shapes_still_stop_without_cloudflare_writes(self):
        original = self.api.get
        for tags in ({}, "not-an-array", False, 0, [None], ["valid-tag", 3]):
            def read(path, **options):
                return {"tags": tags, "logpush": False} if path == bootstrap.PREFIX + "/script-settings" else original(path, **options)
            with redirect_stderr(io.StringIO()), mock.patch.object(self.api, "get", side_effect=read):
                with self.assertRaisesRegex(bootstrap.BootstrapError, "Invalid Worker tag inventory"):
                    bootstrap.scope(self.api)
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_version_diagnostic_preserves_refusal_and_never_exposes_payloads(self):
        item = self.api.versions[OLD_VERSION]
        item["bindings"] = None
        item["env"] = {"PRIVATE_BINDING": {"type": "secret_text", "text": "private-binding-value"}}
        item["assets"]["jwt"] = "private-asset-jwt"
        item["author_email"] = "private-email@example.com"
        item["compatibility_date"] = "private-unexpected-date"
        payload = b"private-module-source-with-secret"
        item["modules"] = [raw_module("_headers", payload, "text/plain")]
        item["cache_options"] = {"enabled": False, "cross_version_cache": False, "unknown-secret": "private-config"}
        stream = io.StringIO()
        with redirect_stderr(stream):
            with self.assertRaisesRegex(bootstrap.BootstrapError, "Exact version identity/modules/bindings"):
                bootstrap.version(self.api, WORKER_ID, OLD_VERSION)
        output = stream.getvalue()
        self.assertNotIn("private", output); self.assertNotIn("PRIVATE_BINDING", output)
        self.assertNotIn(base64.b64encode(payload).decode(), output)
        value = json.loads(output.removeprefix("Cloudflare bootstrap version shape: "))
        self.assertTrue(value["idMatches"])
        self.assertEqual(value["fields"]["bindings"], {"encoding": "null"})
        self.assertEqual(value["fields"]["env"], {"encoding": "object", "count": 1})
        self.assertEqual(value["moduleMetadata"][0]["decodedBytes"], len(payload))
        self.assertEqual(value["cacheOptions"]["unknownFieldCount"], 1)
        self.assertEqual(value["assetConfiguration"]["fields"]["not_found_handling"]["encoding"], "string")
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_omitted_bindings_are_normalized_only_for_the_exact_assets_baseline(self):
        old = self.api.versions[OLD_VERSION]
        del old["bindings"]; del old["main_module"]
        with redirect_stderr(io.StringIO()):
            plan = self.plan()
            self.assertEqual(plan["before"]["activeVersion"]["bindings"], [])
            self.assertIsNone(plan["before"]["activeVersion"]["mainModule"])
            with self.assertRaisesRegex(bootstrap.BootstrapError, "Exact version identity/modules/bindings"):
                bootstrap.version(self.api, WORKER_ID, OLD_VERSION)
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_missing_bindings_with_env_code_or_explicit_null_still_refuse(self):
        original = copy.deepcopy(self.api.versions[OLD_VERSION])
        for changes in ({"env": {"HIDDEN": {"type": "plain_text", "text": "private-value"}}},
                        {"env": {}}, {"main_module": "entry.js"}, {"main_module": None}, {"bindings": None}):
            old = copy.deepcopy(original)
            del old["bindings"]; del old["main_module"]
            old.update(changes); self.api.versions[OLD_VERSION] = old
            with redirect_stderr(io.StringIO()):
                with self.assertRaisesRegex(bootstrap.BootstrapError, "Exact version identity/modules/bindings"):
                    self.plan()
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_omitted_baseline_bindings_never_hide_changed_modules_or_routing(self):
        original = copy.deepcopy(self.api.versions[OLD_VERSION])
        for change in (lambda old: old["modules"].append(raw_module("entry.js", b"export default {}", "application/javascript+module")),
                       lambda old: old["modules"].__setitem__(0, raw_module("_headers", b"changed", "text/plain")),
                       lambda old: old["assets"]["config"].update(not_found_handling="404-page")):
            old = copy.deepcopy(original)
            del old["bindings"]; del old["main_module"]
            change(old); self.api.versions[OLD_VERSION] = old
            with redirect_stderr(io.StringIO()):
                with self.assertRaises(bootstrap.BootstrapError): self.plan()
        self.assertEqual(self.api.stage_count, 0); self.assertFalse(self.api.promotions)

    def test_strict_cli_scrubs_target_and_credentials_overrides_and_uses_structured_exact_id(self):
        environment = {**self.fixture.environment, "WRANGLER_CI_OVERRIDE_NAME": "other", "CLOUDFLARE_ENV": "other",
                       "GH_TOKEN": "private-gh", "R2_SECRET_ACCESS_KEY": "private-r2", "WRANGLER_LOG": "debug"}
        calls = []
        def command(arguments, clean, **options):
            calls.append((arguments, clean, options))
            Path(clean["WRANGLER_OUTPUT_FILE_PATH"]).write_text(json.dumps({"type": "version-upload", "version": 1, "worker_name": bootstrap.WORKER,
                "worker_name_overridden": False, "wrangler_environment": None, "version_id": NEW_VERSION}) + "\n")
            return b"human output is not authoritative"
        with mock.patch.object(bootstrap.deploy, "command", side_effect=command):
            self.assertEqual(bootstrap.upload_cli(self.directory, environment), NEW_VERSION)
        arguments, clean, options = calls[0]
        self.assertIn("--strict", arguments); self.assertIn("--no-experimental-auto-create", arguments)
        self.assertEqual(clean["CI"], "true"); self.assertEqual(options["cwd"], self.directory)
        for key in ("WRANGLER_CI_OVERRIDE_NAME", "CLOUDFLARE_ENV", "GH_TOKEN", "R2_SECRET_ACCESS_KEY", "WRANGLER_LOG"):
            self.assertNotIn(key, clean)
        self.assertFalse(Path(clean["WRANGLER_OUTPUT_FILE_PATH"]).exists())

    def test_strict_cli_failure_never_falls_back_to_direct_api(self):
        plan = self.plan("strict-cli")
        def fail(*args): raise bootstrap.BootstrapError("strict CLI refused")
        with self.assertRaisesRegex(bootstrap.BootstrapError, "strict CLI refused"):
            self.apply(plan, stage_cli=fail, stage_direct=lambda *_: self.fail("Direct fallback must not run"))
        self.assertFalse(self.api.promotions)

    def test_direct_asset_protocol_needs_known_hashes_and_final_completion(self):
        manifest, _ = bootstrap.asset_manifest(self.directory)
        hashes = [item["hash"] for item in manifest.values()]
        expected = bootstrap.expected_version(self.directory, self.artifact)
        jwt = lambda single=False: "header." + base64.urlsafe_b64encode(json.dumps({"wrangler_single_asset_uploads": single}).encode()).decode().rstrip("=") + ".signature"
        class UploadApi:
            def __init__(self, buckets, single=False, complete=True): self.buckets, self.single, self.complete, self.calls = buckets, single, complete, []
            def request(self, method, path, **options):
                self.calls.append(path)
                assert method == "POST" and options["body"] == {"manifest": manifest}
                return {"jwt": jwt(self.single), "buckets": self.buckets}
            def upload(self, path, data, content_type, **options):
                self.calls.append(path)
                if "/versions?" in path:
                    assert "upload_token" not in options
                    assert b'"keep_assets"' not in data and b'"keep_bindings"' not in data
                    assert b"bundled-worker" in data
                    return {"id": NEW_VERSION}, 201
                assert options["upload_token"] == jwt(self.single)
                return ({"jwt": jwt()} if self.complete else {}), ((200 if self.single else 201) if self.complete else 202)
        for single in (False, True):
            api = UploadApi([hashes], single=single)
            self.assertEqual(bootstrap.upload_direct(api, self.directory, expected), NEW_VERSION)
            self.assertEqual(api.calls[-1], bootstrap.PREFIX + "/versions?bindings_inherit=strict")
        api = UploadApi([["0" * 32]])
        with self.assertRaisesRegex(bootstrap.BootstrapError, "unknown"): bootstrap.upload_direct(api, self.directory, expected)
        self.assertEqual(len(api.calls), 1)
        api = UploadApi([hashes], complete=False)
        with self.assertRaisesRegex(bootstrap.BootstrapError, "completion JWT"): bootstrap.upload_direct(api, self.directory, expected)
        self.assertFalse(any("/versions?" in p for p in api.calls))
        api = UploadApi([])
        self.assertEqual(bootstrap.upload_direct(api, self.directory, expected), NEW_VERSION)


class ArtifactTransportTests(unittest.TestCase):
    def test_actions_archive_uses_documented_media_type_and_preserves_binary_zip(self):
        client = bootstrap.ArtifactGitHub({"GH_TOKEN": "private-token"})
        endpoint = "repos/flyfish-dev/opsdeck/actions/artifacts/99/zip"
        payload = b"PK\x03\x04\x00\xffbinary-artifact"
        calls = []
        def command(arguments, output):
            calls.append(arguments)
            if "Accept: application/vnd.github+json" not in arguments:
                return subprocess.CompletedProcess(arguments, 1, stderr=b"HTTP 415")
            output.write(payload)
            return subprocess.CompletedProcess(arguments, 0, stderr=b"")
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "artifact.zip"
            with redirect_stderr(io.StringIO()), mock.patch.object(bootstrap.publisher.GitHub, "_run", side_effect=command):
                client.download(endpoint, target)
            self.assertEqual(target.read_bytes(), payload)
            self.assertEqual(calls, [["api", endpoint, "--method", "GET", "--header", "Accept: application/vnd.github+json"]])

    def test_archive_adapter_rejects_other_repositories_and_nonartifact_endpoints(self):
        client = bootstrap.ArtifactGitHub({"GH_TOKEN": "private-token"})
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "artifact.zip"
            for endpoint in ("repos/other/project/actions/artifacts/99/zip", "repos/flyfish-dev/opsdeck/releases/assets/99",
                             "repos/flyfish-dev/opsdeck/actions/artifacts/99/zip?other=1", "https://example.com/artifact.zip"):
                with mock.patch.object(bootstrap.publisher.GitHub, "_run") as command:
                    with self.assertRaisesRegex(bootstrap.BootstrapError, "exact Actions artifact ZIP"):
                        client.download(endpoint, target)
                    command.assert_not_called()
                self.assertFalse(target.exists())

    def test_success_preserves_exact_binary_output_and_reports_only_fixed_phase(self):
        client = bootstrap.ArtifactGitHub({"GH_TOKEN": "private-token"})
        result = subprocess.CompletedProcess([], 0, stdout=b"private-binary-output", stderr=b"private-warning")
        phases = {"repos/flyfish-dev/opsdeck/actions/artifacts/99": "artifact-metadata",
                  "repos/flyfish-dev/opsdeck/actions/runs/123": "source-run",
                  "repos/flyfish-dev/opsdeck/actions/runs/123/attempts/1/jobs?per_page=100": "source-jobs",
                  "repos/flyfish-dev/opsdeck/actions/artifacts/99/zip": "artifact-download"}
        for endpoint, phase in phases.items():
            stream = io.StringIO(); target = io.BytesIO()
            with redirect_stderr(stream), mock.patch.object(bootstrap.publisher.GitHub, "_run", return_value=result) as call:
                self.assertIs(client._run(["api", endpoint], target), result)
            call.assert_called_once_with(["api", endpoint], target)
            self.assertEqual(stream.getvalue(), "GitHub bootstrap read phase: " + phase + "\n")

    def test_failure_exposes_numeric_status_without_raw_stderr_stdout_or_token(self):
        client = bootstrap.ArtifactGitHub({"GH_TOKEN": "private-token"})
        result = subprocess.CompletedProcess([], 1, stdout=b"private-body", stderr=b"private-token HTTP 403 private-response")
        stream = io.StringIO()
        with redirect_stderr(stream), mock.patch.object(bootstrap.publisher.GitHub, "_run", return_value=result):
            with self.assertRaisesRegex(bootstrap.BootstrapError, r"artifact-download failed \(CLI exit 1, HTTP 403\)") as failure:
                client._run(["api", "repos/flyfish-dev/opsdeck/actions/artifacts/99/zip"])
        self.assertNotIn("private", str(failure.exception) + stream.getvalue())

    def test_transport_failure_never_emits_underlying_message(self):
        client = bootstrap.ArtifactGitHub({"GH_TOKEN": "private-token"})
        stream = io.StringIO()
        with redirect_stderr(stream), mock.patch.object(bootstrap.publisher.GitHub, "_run", side_effect=bootstrap.publisher.PublishError("private-response")):
            with self.assertRaisesRegex(bootstrap.BootstrapError, "source-run could not complete") as failure:
                client._run(["api", "repos/flyfish-dev/opsdeck/actions/runs/123"])
        self.assertNotIn("private", str(failure.exception) + stream.getvalue())


if __name__ == "__main__":
    unittest.main()
