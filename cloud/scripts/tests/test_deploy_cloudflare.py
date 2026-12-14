import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import urllib.parse

FILE = Path(__file__).resolve().parents[1] / "deploy-cloudflare.py"
spec = importlib.util.spec_from_file_location("cloud_deploy", FILE)
deploy = importlib.util.module_from_spec(spec); spec.loader.exec_module(deploy)
ZONE = "a" * 32
COMMIT = "c" * 40
TOKEN = "fake-token-never-log"


class Api:
    def __init__(self, token=TOKEN):
        self.token = token; self.events = []; self.worker = None; self.domains = []; self.routes = []; self.across = []; self.dns = []
        self.bucket = {"name": deploy.BUCKET}; self.managed = {"enabled": False}; self.custom = {"domains": []}
        self.zone = {"name": deploy.ZONE, "status": "active", "id": ZONE, "account": {"id": deploy.ACCOUNT}}
        self.fail = None

    def owned(self):
        self.worker = {"bindings": [
            {"name": deploy.MARKER, "type": "plain_text", "text": deploy.REPOSITORY},
            {"name": deploy.SOURCE, "type": "plain_text", "text": COMMIT},
            {"name": "CLOUD_DATA", "type": "r2_bucket", "bucket_name": deploy.BUCKET},
            {"name": "VAULTS", "type": "durable_object_namespace", "class_name": "CloudVault", "namespace_id": "fixture-namespace"}]}
        self.domains = [{"hostname": deploy.HOST, "service": deploy.WORKER, "zone_id": ZONE, "enabled": True, "previews_enabled": False}]

    def get(self, path, **kwargs): return self.request("GET", path, **kwargs)

    def request(self, method, path, *, body=None, **kwargs):
        self.events.append((method, path, body))
        if self.fail and self.fail in path: raise deploy.DeployError("Fixture permission denied; secret is not disclosed.")
        parsed = urllib.parse.urlparse(path); query = urllib.parse.parse_qs(parsed.query)
        if method == "GET":
            if parsed.path == "zones": return [copy.deepcopy(self.zone)]
            if parsed.path.endswith("/workers/domains"):
                key = "hostname" if "hostname" in query else "service"
                return [copy.deepcopy(x) for x in self.domains if x.get(key) == query[key][0]]
            if parsed.path == f"zones/{ZONE}/workers/routes": return copy.deepcopy(self.routes)
            if parsed.path.endswith("/dns_records"): return copy.deepcopy(self.dns)
            if parsed.path.endswith("/settings"): return copy.deepcopy(self.worker)
            if parsed.path.endswith("/production/routes"): return copy.deepcopy(self.across)
            if parsed.path.endswith("/domains/managed"): return copy.deepcopy(self.managed)
            if parsed.path.endswith("/domains/custom"): return copy.deepcopy(self.custom)
            if parsed.path.endswith("/r2/buckets/" + deploy.BUCKET): return copy.deepcopy(self.bucket)
        if method == "POST" and parsed.path.endswith("/r2/buckets"):
            assert body == {"name": deploy.BUCKET}; self.bucket = {"name": deploy.BUCKET}; return self.bucket
        if method == "PUT" and parsed.path.endswith("/domains/records"):
            self.domains = [{**body["origins"][0], "service": deploy.WORKER}]; return {}
        raise AssertionError((method, path))


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); self.cloud = self.root / "cloud"; self.cloud.mkdir(); (self.cloud / "worker").mkdir()
        (self.cloud / "wrangler.jsonc").write_bytes(deploy.encoded(deploy.base_configuration()))
        (self.cloud / "vaults.json").write_bytes(deploy.encoded({"schema": 1, "vaults": {}}))
        for name in ("index.mjs", "protocol.mjs", "vault.mjs"): (self.cloud / "worker" / name).write_text("// deployment fixture\n")
        self.patch = patch.object(deploy, "CLOUD", self.cloud); self.patch.start(); self.addCleanup(self.patch.stop)
        self.environment = {"CLOUDFLARE_ACCOUNT_ID": deploy.ACCOUNT, "CLOUDFLARE_API_TOKEN": TOKEN,
            "GITHUB_REPOSITORY": deploy.REPOSITORY, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "push", "GITHUB_SHA": COMMIT}
        self.directory = self.root / "artifact"

    def runner(self, args, environment, **kwargs):
        if args[:3] == ["git", "rev-parse", "HEAD"]: return (COMMIT + "\n").encode()
        if args[:2] == ["git", "status"]: return b""
        if "--dry-run" in args:
            output = Path(args[args.index("--outdir") + 1]); output.mkdir(); (output / "index.js").write_text("// bundled fixture\n")
        return b""

    def prepare(self): return deploy.prepare(self.directory, self.environment, runner=self.runner)

    def test_retained_artifact_is_exact_and_contains_no_credentials(self):
        plan = self.prepare(); self.assertEqual(deploy.verify(self.directory), plan)
        for path in self.directory.rglob("*"):
            if path.is_file(): self.assertNotIn(TOKEN.encode(), path.read_bytes())
        self.assertEqual(json.loads((self.directory / "wrangler.upload.json").read_text())["routes"], [])
        (self.directory / "worker/index.mjs").write_text("changed")
        with self.assertRaisesRegex(deploy.DeployError, "changed"): deploy.verify(self.directory)

    def test_public_release_bucket_or_extra_binding_cannot_be_selected(self):
        for change in ("bucket", "binding", "domain", "cache", "preview"):
            config = deploy.base_configuration()
            if change == "bucket": config["r2_buckets"][0]["bucket_name"] = "opsdeck-releases"
            if change == "binding": config["r2_buckets"].append({"binding": "RELEASE_BUCKET", "bucket_name": "opsdeck-releases"})
            if change == "domain": config["routes"][0]["pattern"] = "opsdeck.flyfish.group"
            if change == "cache": config["cache"]["enabled"] = True
            if change == "preview": config["workers_dev"] = True
            (self.cloud / "wrangler.jsonc").write_bytes(deploy.encoded(config))
            with self.subTest(change=change), self.assertRaises(deploy.DeployError): self.prepare()

    def test_registry_rejects_pii_keys_and_raw_credentials(self):
        for record in [
            {"invitationHash": "a" * 64, "quotaBytes": 2147483649},
            {"invitationHash": "a" * 64, "quotaBytes": True},
            {"invitationHash": "a" * 64, "quotaBytes": 100, "customerName": "fixture"},
            {"invitationHash": "raw-invitation", "quotaBytes": 100},
        ]:
            with self.subTest(record=record), self.assertRaises(deploy.DeployError):
                deploy.validate_registry({"schema": 1, "vaults": {"b" * 32: record}})

    def test_scope_checks_never_modify_other_worker_dns_or_routes(self):
        cases = ["account", "foreign_domain", "other_consumer", "dns", "wildcard", "missing_marker", "across_zone", "release_binding", "foreign_do"]
        for case in cases:
            api = Api()
            if case == "account": api.zone["account"]["id"] = "b" * 32
            if case == "foreign_domain": api.domains = [{"hostname": deploy.HOST, "service": "opsdeck-web"}]
            if case == "other_consumer": api.domains = [{"hostname": "other.flyfish.group", "service": deploy.WORKER}]
            if case == "dns": api.dns = [{"name": deploy.HOST, "type": "CNAME"}]
            if case == "wildcard": api.routes = [{"pattern": "*.flyfish.group/*", "script": "opsdeck-web"}]
            if case == "missing_marker": api.worker = {"bindings": []}
            if case in ("across_zone", "release_binding", "foreign_do"):
                api.owned()
                if case == "across_zone": api.across = [{"pattern": "other.example/*", "zone_id": "f" * 32}]
                if case == "release_binding": api.worker["bindings"][2]["bucket_name"] = "opsdeck-releases"
                if case == "foreign_do": api.worker["bindings"][3]["script_name"] = "another-worker"
            with self.subTest(case=case), self.assertRaises(deploy.DeployError): deploy.inspect_ownership(api)
            self.assertTrue(all(event[0] == "GET" for event in api.events))

    def test_read_only_preflight_does_not_create_missing_bucket(self):
        api = Api(); api.bucket = None
        self.assertEqual(deploy.private_bucket(api), {"exists": False, "private": None, "created": False})
        self.assertTrue(all(event[0] == "GET" for event in api.events))

    def test_public_bucket_and_permission_failure_do_not_change_policy(self):
        for mode in ("managed", "custom", "permission"):
            api = Api()
            if mode == "managed": api.managed["enabled"] = True
            if mode == "custom": api.custom["domains"] = [{"enabled": True}]
            if mode == "permission": api.fail = "/r2/buckets/"
            with self.subTest(mode=mode), self.assertRaises(deploy.DeployError): deploy.private_bucket(api)
            self.assertTrue(all(event[0] == "GET" for event in api.events))

    def test_missing_private_bucket_blocks_deployment_without_requesting_creation(self):
        self.prepare(); api = Api(); api.bucket = None
        with self.assertRaisesRegex(deploy.DeployError, "already exist"):
            deploy.deploy(self.directory, self.environment, api_factory=lambda _: api, runner=lambda *args, **kwargs: self.fail("No upload allowed"))
        self.assertTrue(all(item[0] == "GET" for item in api.events))

    def test_deploy_requires_exact_clean_trusted_main_source(self):
        self.prepare()
        for key, value in [("GITHUB_SHA", "b" * 40), ("GITHUB_REF", "refs/pull/1/merge"), ("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_REPOSITORY", "other/repo")]:
            with self.subTest(key=key), self.assertRaises(deploy.DeployError):
                deploy.deploy(self.directory, {**self.environment, key: value}, api_factory=lambda _: self.fail("No API call allowed"))

    def test_deploy_order_and_domain_override_flags_are_preserved(self):
        self.prepare(); api = Api()
        def runner(args, env, **kwargs):
            self.assertTrue(kwargs["credentials"]); api.owned(); api.domains = []; return b""
        result = deploy.deploy(self.directory, self.environment, api_factory=lambda _: api, runner=runner, live=lambda: {"health": "passed"})
        self.assertEqual(result["sourceCommit"], COMMIT); self.assertFalse(result["bucketCreated"])
        writes = [event for event in api.events if event[0] != "GET"]
        self.assertEqual([event[0] for event in writes], ["PUT"])
        self.assertEqual({key: value for key, value in writes[0][2].items() if key.startswith("override_")},
                         {"override_scope": False, "override_existing_origin": False, "override_existing_dns_record": False})

    def test_subprocess_gets_only_deployment_token_when_explicitly_needed(self):
        environment = {**self.environment, "GH_TOKEN": "github-fixture", "R2_SECRET_ACCESS_KEY": "r2-fixture", "WRANGLER_CI_OVERRIDE_NAME": "other", "WRANGLER_LOG": "debug"}
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"", b"")) as run:
            deploy.command(["fixture"], environment)
            self.assertNotIn("CLOUDFLARE_API_TOKEN", run.call_args.kwargs["env"])
            deploy.command(["fixture"], environment, credentials=True)
            clean = run.call_args.kwargs["env"]; self.assertEqual(clean["CLOUDFLARE_API_TOKEN"], TOKEN)
            for key in ("GH_TOKEN", "R2_SECRET_ACCESS_KEY", "WRANGLER_LOG", "WRANGLER_CI_OVERRIDE_NAME"): self.assertNotIn(key, clean)

    def test_api_error_does_not_disclose_server_body_or_token(self):
        api = deploy.Cloudflare(TOKEN)
        with patch.object(api.opener, "open", side_effect=urllib.error.HTTPError("https://api.cloudflare.com", 403, TOKEN, {}, io.BytesIO(TOKEN.encode()))):
            with self.assertRaises(deploy.DeployError) as raised: api.get(f"accounts/{deploy.ACCOUNT}/r2/buckets/{deploy.BUCKET}")
        self.assertNotIn(TOKEN, str(raised.exception)); self.assertIn("403", str(raised.exception))

    def test_linked_artifacts_and_account_overrides_are_rejected(self):
        with self.assertRaises(deploy.DeployError): deploy.settings({"CLOUDFLARE_ACCOUNT_ID": "b" * 32})
        self.prepare(); (self.directory / "worker/linked").symlink_to(self.cloud / "vaults.json")
        with self.assertRaises(deploy.DeployError): deploy.verify(self.directory)


if __name__ == "__main__": unittest.main()
