import copy
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import urllib.error
import urllib.parse

SCRIPT = Path(__file__).resolve().parents[1] / "deploy-cloudflare.py"
SPEC = importlib.util.spec_from_file_location("opsdeck_cloudflare_deploy", SCRIPT)
deploy = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = deploy
SPEC.loader.exec_module(deploy)
ACCOUNT = "a" * 32
ZONE = "b" * 32
SOURCE = "c" * 40
TOKEN = "never-print-this-deployment-token"


class FakeCloudflare:
    def __init__(self):
        self.account = ACCOUNT
        self.events = []
        self.zone = {"id": ZONE, "name": deploy.ZONE_NAME, "status": "active", "account": {"id": ACCOUNT}}
        self.domains = []
        self.routes = []
        self.service_routes = []
        self.dns = []
        self.worker = None
        self.bucket = {"name": deploy.DEFAULT_BUCKET}
        self.managed = {"enabled": False}
        self.custom = {"domains": []}
        self.fail = None

    def owned(self):
        self.worker = {"bindings": [{"name": deploy.MARKER, "type": "plain_text", "text": deploy.REPOSITORY}]}
        self.domains = [{"hostname": deploy.HOSTNAME, "service": deploy.WORKER, "zone_id": ZONE,
                         "enabled": True, "previews_enabled": False, "environment": "production"}]

    def get(self, path, **options):
        return self.request("GET", path, **options)

    def request(self, method, path, *, body=None, **options):
        self.events.append((method, path, copy.deepcopy(body)))
        if self.fail and self.fail in path:
            raise deploy.DeployError("Mock permission denied; no token disclosed.")
        parts = urllib.parse.urlsplit(path)
        query = urllib.parse.parse_qs(parts.query)
        if method == "GET":
            if parts.path == "zones": return [copy.deepcopy(self.zone)]
            if parts.path.endswith("/workers/domains"):
                key = "hostname" if "hostname" in query else "service"
                return [copy.deepcopy(item) for item in self.domains if item.get(key) == query[key][0]]
            if parts.path.endswith("/environments/production/routes"): return copy.deepcopy(self.service_routes)
            if parts.path.endswith("/workers/routes"): return copy.deepcopy(self.routes)
            if parts.path.endswith("/dns_records"): return copy.deepcopy(self.dns)
            if parts.path.endswith("/settings"): return copy.deepcopy(self.worker)
            if parts.path.endswith("/domains/managed"): return copy.deepcopy(self.managed)
            if parts.path.endswith("/domains/custom"): return copy.deepcopy(self.custom)
            if parts.path.endswith("/r2/buckets/" + deploy.DEFAULT_BUCKET): return copy.deepcopy(self.bucket)
        if method == "POST" and parts.path.endswith("/r2/buckets"):
            self.bucket = {"name": body["name"]}
            return copy.deepcopy(self.bucket)
        if method == "PUT" and parts.path.endswith("/domains/records"):
            self.owned()
            return copy.deepcopy(self.domains)
        raise AssertionError(f"Unexpected mock operation: {method} {path}")


class Response(io.BytesIO):
    def __init__(self, data, url, *, content_type="application/json", status=200):
        super().__init__(data)
        self.url, self.status = url, status
        self.headers = {"Content-Type": content_type}

    def geturl(self): return self.url


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="opsdeck-deploy-test-")
        self.addCleanup(self.temporary.cleanup)
        # /var itself is a symlink on macOS; resolve the fixture root, not the
        # production path checks, so a real symlink input remains rejected.
        self.root = Path(self.temporary.name).resolve()
        self.website = self.root / "website"
        self.website.mkdir()
        self.output = self.root / "artifact"
        self.environment = {"CLOUDFLARE_ACCOUNT_ID": ACCOUNT, "CLOUDFLARE_API_TOKEN": TOKEN,
                            "GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "1"}
        self.calls = []
        for name, data in {
            "wrangler.jsonc": (SCRIPT.parents[1] / "wrangler.jsonc").read_bytes(),
            "package.json": deploy.json_bytes({"version": "0.11.0", "devDependencies": {"wrangler": "4.172.1"}}),
            "dist/client/index.html": b"<!doctype html><title>OpsDeck</title>",
            "dist/client/releases/fallback.json": deploy.json_bytes({"repository": deploy.REPOSITORY,
                "tag": "v0.10.1-preview.5", "sourceCommit": "8" * 40}),
            "worker/entry.mjs": b"export {default} from './downloads.mjs';\n",
            "worker/downloads.mjs": b"export default {fetch(){return new Response('fixture')}};\n",
            "node_modules/wrangler/bin/wrangler.js": b"// mocked tool\n",
        }.items():
            target = self.website / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)

    def runner(self, arguments, environment, **options):
        self.calls.append((arguments, environment, options))
        if arguments[:3] == ["git", "rev-parse", "HEAD"]: return (SOURCE + "\n").encode()
        if "--dry-run" in arguments:
            destination = Path(arguments[arguments.index("--outdir") + 1])
            destination.mkdir()
            (destination / "entry.js").write_bytes(b"bundled-worker")
        return b""

    def prepare(self):
        return deploy.prepare_artifact(self.output, self.environment, runner=self.runner, website=self.website)

    def test_prepare_retains_two_exact_configs_and_source_without_secrets(self):
        plan = self.prepare()
        self.assertEqual(plan["sourceCommit"], SOURCE)
        self.assertEqual(plan["bucket"], "opsdeck-releases")
        self.assertEqual(plan["accountId"], ACCOUNT)
        desired = json.loads((self.output / "wrangler.desired.json").read_bytes())
        upload = json.loads((self.output / "wrangler.upload.json").read_bytes())
        self.assertEqual(desired["routes"][0]["pattern"], deploy.HOSTNAME)
        self.assertEqual(upload["routes"], [])
        self.assertEqual(upload["assets"]["directory"], "client")
        self.assertTrue(any("validateCatalog" in str(call[0]) for call in self.calls))
        self.assertEqual(deploy.verify_artifact(self.output), plan)
        for file in self.output.rglob("*"):
            if file.is_file(): self.assertNotIn(TOKEN.encode(), file.read_bytes())

    def test_bucket_override_is_reviewable_in_plan_and_both_configs(self):
        self.environment["OPSDECK_RELEASE_BUCKET"] = "opsdeck-isolated-releases"
        plan = self.prepare()
        self.assertEqual(plan["bucket"], "opsdeck-isolated-releases")
        for name in ("wrangler.desired.json", "wrangler.upload.json"):
            self.assertEqual(json.loads((self.output / name).read_bytes())["r2_buckets"][0]["bucket_name"], plan["bucket"])

    def test_changed_asset_or_unlisted_file_blocks_before_any_api(self):
        self.prepare()
        (self.output / "client/index.html").write_text("tampered")
        with self.assertRaisesRegex(deploy.DeployError, "bytes changed"):
            deploy.deploy_artifact(self.output, self.environment, api_factory=lambda *_: self.fail("No API allowed"))

    def test_sensitive_or_linked_inputs_are_never_retained(self):
        sensitive = self.website / "dist/client/.env.production"
        sensitive.write_text("SECRET=value")
        with self.assertRaisesRegex(deploy.DeployError, "sensitive file"):
            self.prepare()
        sensitive.unlink()
        alias = self.root / "alias"
        alias.symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(deploy.DeployError, "symbolic"):
            deploy.prepare_artifact(alias / "artifact2", self.environment, runner=self.runner, website=self.website)

    def test_missing_credentials_name_only_and_no_cloudflare_call(self):
        self.prepare()
        with self.assertRaises(deploy.DeployError) as raised:
            deploy.deploy_artifact(self.output, {}, api_factory=lambda *_: self.fail("No API allowed"))
        self.assertIn("CLOUDFLARE_ACCOUNT_ID", str(raised.exception))
        self.assertIn("CLOUDFLARE_API_TOKEN", str(raised.exception))
        self.assertNotIn(TOKEN, str(raised.exception))

    def test_prepared_account_cannot_change_at_deploy(self):
        self.prepare()
        with self.assertRaisesRegex(deploy.DeployError, "differ from the retained artifact"):
            deploy.deploy_artifact(self.output, {**self.environment, "CLOUDFLARE_ACCOUNT_ID": "d" * 32},
                                   api_factory=lambda *_: self.fail("No API allowed"))

    def test_foreign_active_zone_is_never_modified(self):
        api = FakeCloudflare(); api.zone["account"]["id"] = "d" * 32
        with self.assertRaisesRegex(deploy.DeployError, "does not own"):
            deploy.inspect_ownership(api)
        self.assertTrue(all(event[0] == "GET" for event in api.events))

    def test_foreign_custom_domain_or_other_domain_on_same_worker_blocks(self):
        for item in [
            {"hostname": deploy.HOSTNAME, "service": "another-worker", "zone_id": ZONE, "enabled": True},
            {"hostname": "other.flyfish.group", "service": deploy.WORKER, "zone_id": ZONE, "enabled": True},
        ]:
            with self.subTest(item=item):
                api = FakeCloudflare(); api.domains = [item]
                with self.assertRaises(deploy.DeployError): deploy.inspect_ownership(api)

    def test_dns_origin_and_foreign_covering_route_block(self):
        for conflict in ("dns", "route"):
            api = FakeCloudflare()
            if conflict == "dns": api.dns = [{"name": deploy.HOSTNAME, "type": "CNAME", "content": "existing.example"}]
            else: api.routes = [{"pattern": "*.flyfish.group/*", "script": "existing-worker"}]
            with self.assertRaises(deploy.DeployError): deploy.inspect_ownership(api)

    def test_own_wildcard_route_cannot_change_other_hostnames(self):
        for pattern in ("*.flyfish.group/*", "*flyfish.group/*", "other.flyfish.group/*"):
            api = FakeCloudflare(); api.owned()
            api.routes = [{"pattern": pattern, "script": deploy.WORKER}]
            with self.subTest(pattern=pattern), self.assertRaisesRegex(deploy.DeployError, "another route"):
                deploy.inspect_ownership(api)

    def test_existing_worker_routes_in_another_zone_block(self):
        api = FakeCloudflare(); api.owned()
        api.service_routes = [{"pattern": "elsewhere.example/*", "zone_id": "d" * 32}]
        with self.assertRaisesRegex(deploy.DeployError, "outside the approved hostname/zone"):
            deploy.inspect_ownership(api)

    def test_existing_worker_without_repository_marker_is_not_replaced(self):
        api = FakeCloudflare(); api.worker = {"bindings": []}
        with self.assertRaisesRegex(deploy.DeployError, "repository marker"):
            deploy.inspect_ownership(api)

    def test_disabled_or_nonproduction_owned_domain_blocks(self):
        for change in ({"enabled": False}, {"environment": "staging"}, {"previews_enabled": True}):
            api = FakeCloudflare(); api.owned(); api.domains[0].update(change)
            with self.assertRaises(deploy.DeployError): deploy.inspect_ownership(api)

    def test_private_existing_bucket_is_not_created_or_modified(self):
        api = FakeCloudflare()
        self.assertFalse(deploy.private_bucket(api, deploy.DEFAULT_BUCKET))
        self.assertTrue(all(event[0] == "GET" for event in api.events))

    def test_missing_bucket_creation_is_exact_and_reread_private(self):
        api = FakeCloudflare(); api.bucket = None
        self.assertTrue(deploy.private_bucket(api, deploy.DEFAULT_BUCKET))
        mutations = [event for event in api.events if event[0] != "GET"]
        self.assertEqual(mutations, [("POST", f"accounts/{ACCOUNT}/r2/buckets", {"name": deploy.DEFAULT_BUCKET})])

    def test_public_bucket_or_permission_failure_never_disables_or_overwrites(self):
        for mode in ("managed", "custom", "permission"):
            api = FakeCloudflare()
            if mode == "managed": api.managed = {"enabled": True}
            if mode == "custom": api.custom = {"domains": [{"enabled": True}]}
            if mode == "permission": api.fail = "/r2/buckets/"
            with self.subTest(mode=mode), self.assertRaises(deploy.DeployError):
                deploy.private_bucket(api, deploy.DEFAULT_BUCKET)
            self.assertTrue(all(event[0] == "GET" for event in api.events))

    def test_deployment_orders_private_bucket_upload_no_override_binding_and_live_readback(self):
        self.prepare()
        api = FakeCloudflare(); api.bucket = None
        def upload(arguments, environment, **options):
            self.assertNotIn("--dry-run", arguments)
            config = json.loads(Path(arguments[-1]).read_bytes())
            self.assertEqual(config["routes"], [])
            self.assertTrue(options["credentials"])
            api.events.append(("UPLOAD", "worker", None))
            api.worker = {"bindings": [{"name": deploy.MARKER, "type": "plain_text", "text": deploy.REPOSITORY}]}
            return b""
        def live(*_):
            api.events.append(("LIVE", "readback", None))
            return {"httpsSourceCommitVerified": True, "fallbackSha256Verified": True, "htmlBytesVerified": True, "releaseCacheHitVerified": False}
        result = deploy.deploy_artifact(self.output, self.environment, api_factory=lambda *_: api, runner=upload, live=live)
        mutations = [event for event in api.events if event[0] != "GET"]
        self.assertEqual([event[0] for event in mutations], ["POST", "UPLOAD", "PUT", "LIVE"])
        domain = mutations[2][2]
        for field in ("override_scope", "override_existing_origin", "override_existing_dns_record"):
            self.assertIs(domain[field], False)
        self.assertEqual(domain["origins"][0]["hostname"], deploy.HOSTNAME)
        self.assertTrue(result["success"])
        self.assertFalse(result["releaseCacheHitVerified"])
        self.assertEqual(deploy.verify_artifact(self.output)["sourceCommit"], SOURCE)

    def test_new_conflict_between_preflight_and_upload_blocks_mutation(self):
        self.prepare(); api = FakeCloudflare()
        real_private = deploy.private_bucket
        def race(client, name):
            result = real_private(client, name)
            client.dns = [{"name": deploy.HOSTNAME, "type": "A", "content": "192.0.2.1"}]
            return result
        with mock.patch.object(deploy, "private_bucket", side_effect=race), self.assertRaises(deploy.DeployError):
            deploy.deploy_artifact(self.output, self.environment, api_factory=lambda *_: api,
                                   runner=lambda *_args, **_kw: self.fail("Upload must not happen"))
        self.assertTrue(all(event[0] == "GET" for event in api.events))

    def test_transport_rejects_redirects_incomplete_pages_and_hides_error_bodies(self):
        api = deploy.Cloudflare(ACCOUNT, TOKEN)
        redirect = next(handler for handler in api.opener.handlers if isinstance(handler, deploy.urllib.request.HTTPRedirectHandler))
        self.assertIsNone(redirect.redirect_request(None, None, 302, None, None, "https://other.invalid"))
        class Opener:
            def open(self, request, timeout):
                return io.BytesIO(deploy.json_bytes({"success": True, "result": [], "result_info": {"page": 1, "total_pages": 2, "total_count": 200}}))
        api.opener = Opener()
        with self.assertRaisesRegex(deploy.DeployError, "incomplete page"):
            api.get(f"accounts/{ACCOUNT}/workers/domains")
        class Denied:
            def open(self, request, timeout):
                raise urllib.error.HTTPError(request.full_url, 403, TOKEN, {}, io.BytesIO(TOKEN.encode()))
        api.opener = Denied()
        with self.assertRaises(deploy.DeployError) as raised:
            api.get(f"accounts/{ACCOUNT}/r2/buckets/opsdeck-releases", missing_ok=True)
        self.assertIn("HTTP 403", str(raised.exception))
        self.assertNotIn(TOKEN, str(raised.exception))

    def test_tool_environment_does_not_pass_unrelated_credentials(self):
        environment = {**self.environment, "GH_TOKEN": "private-gh", "R2_SECRET_ACCESS_KEY": "private-r2", "WRANGLER_LOG": "debug"}
        with mock.patch.object(deploy.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"ok", b"")) as run:
            deploy.command(["node", "wrangler"], environment, credentials=True)
            actual = run.call_args.kwargs["env"]
            self.assertEqual(actual["CLOUDFLARE_API_TOKEN"], TOKEN)
            self.assertNotIn("GH_TOKEN", actual)
            self.assertNotIn("R2_SECRET_ACCESS_KEY", actual)
            self.assertNotIn("WRANGLER_LOG", actual)
            deploy.command(["node", "wrangler"], environment)
            self.assertNotIn("CLOUDFLARE_API_TOKEN", run.call_args.kwargs["env"])

    def test_live_readback_requires_own_html_and_exact_fallback(self):
        plan = self.prepare()
        fixture = self
        class Opener:
            html = None
            redirect = False
            html_status = 200
            html_type = "text/html"
            def __init__(self):
                self.request_headers = []
            def open(self, request, timeout):
                url = request if isinstance(request, str) else request.full_url
                self.request_headers.append(dict(request.header_items()) if not isinstance(request, str) else {})
                path = urllib.parse.urlsplit(url).path
                file = fixture.output / "client" / ("index.html" if path == "/" else path.lstrip("/"))
                data = self.html if path == "/" and self.html is not None else file.read_bytes()
                if path == "/":
                    self.html_headers = dict(request.header_items()) if not isinstance(request, str) else {}
                    if self.html_headers.get("X-requested-with") != "XMLHttpRequest":
                        data += b"<script>platform navigation injection</script>"
                final = "https://other.invalid/" if path == "/" and self.redirect else url
                return Response(data, final, content_type=self.html_type if path == "/" else "application/json",
                                status=self.html_status if path == "/" else 200)
        opener = Opener()
        result = deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        self.assertTrue(result["htmlBytesVerified"])
        self.assertEqual(result["htmlVerificationRepresentation"], "xmlhttprequest")
        self.assertEqual(opener.html_headers["Accept-encoding"], "identity")
        self.assertEqual(opener.html_headers["Accept"], "text/html,application/json;q=0.9")
        self.assertEqual(len(opener.request_headers), 3)
        self.assertTrue(all(headers.get("User-agent") == "OpsDeck-deployment-verification/1.0 (+https://github.com/flyfish-dev/opsdeck)"
                            for headers in opener.request_headers))
        opener.html = b"old website"
        with self.assertRaisesRegex(deploy.DeployError, "HTML differs"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        # The original-asset response must still match every byte. Do not
        # silently strip a script merely because it resembles Cloudflare.
        opener.html = (self.output / "client/index.html").read_bytes() + b"<script>platform injection</script>"
        with self.assertRaisesRegex(deploy.DeployError, "HTML differs"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        opener.html = None; opener.redirect = True
        with self.assertRaisesRegex(deploy.DeployError, "own HTML"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        opener.redirect = False
        for status, content_type in [(201, "text/html"), (200, "application/json")]:
            with self.subTest(status=status, content_type=content_type):
                opener.html_status, opener.html_type = status, content_type
                with self.assertRaisesRegex(deploy.DeployError, "own HTML"):
                    deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        opener.html_status, opener.html_type = 200, "text/html"
        (self.output / "client/releases/fallback.json").write_bytes(b'{"modified": true}')
        with self.assertRaisesRegex(deploy.DeployError, "fallback catalog"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)

    def html_retry_fixture(self):
        demo = self.website / "dist/client/demo/index.html"
        demo.parent.mkdir(); demo.write_bytes(b"<!doctype html><title>Practice only</title>")
        (self.website / "dist/client/_headers").write_text(
            "/demo/*\n  ! Content-Security-Policy\n  Content-Security-Policy: " + deploy.DEMO_CSP + "\n")
        plan = self.prepare(); fixture = self
        class Opener:
            def __init__(self, path, bodies):
                self.path, self.bodies, self.requests = path, bodies, 0
                self.final_url, self.status, self.content_type = None, 200, "text/html"
                self.csp = deploy.DEMO_CSP
            def open(self, request, timeout):
                path = urllib.parse.urlsplit(request.full_url).path
                relative = "index.html" if path == "/" else "demo/index.html" if path == "/demo/" else path.lstrip("/")
                data = (fixture.output / "client" / relative).read_bytes()
                url, status, mime = request.full_url, 200, "text/html" if path.endswith("/") else "application/json"
                if path == self.path:
                    body = self.bodies[min(self.requests, len(self.bodies) - 1)]
                    self.requests += 1
                    if body is not None: data = body
                    url, status, mime = self.final_url or url, self.status, self.content_type
                response = Response(data, url, content_type=mime, status=status)
                if path == "/demo/": response.headers["Content-Security-Policy"] = self.csp
                return response
        return plan, Opener

    def test_live_html_transient_old_bytes_require_later_exact_readback(self):
        plan, Opener = self.html_retry_fixture()
        for path in ("/", "/demo/"):
            with self.subTest(path=path):
                opener = Opener(path, [b"old website representation", None]); wait = mock.Mock()
                result = deploy.verify_live(self.output, plan, opener=opener, wait=wait)
                self.assertTrue(result["httpsSourceCommitVerified"])
                self.assertTrue(result["fallbackSha256Verified"])
                self.assertTrue(result["htmlBytesVerified"])
                self.assertTrue(result["publicDemoHtmlBytesVerified"])
                self.assertEqual(opener.requests, 2)
                wait.assert_called_once_with(10)

    def test_live_html_persistent_mismatch_is_bounded_and_rejected(self):
        plan, Opener = self.html_retry_fixture()
        for path in ("/", "/demo/"):
            with self.subTest(path=path):
                opener = Opener(path, [b"wrong application"]); wait = mock.Mock()
                with self.assertRaisesRegex(deploy.DeployError, "HTML differs"):
                    deploy.verify_live(self.output, plan, opener=opener, wait=wait)
                self.assertEqual(opener.requests, 6)
                self.assertEqual(wait.call_args_list, [mock.call(10)] * 5)

    def test_live_html_redirect_status_mime_and_demo_csp_never_retry(self):
        plan, Opener = self.html_retry_fixture()
        for path in ("/", "/demo/"):
            for field, value in (("final_url", "https://other.invalid/"), ("status", 201),
                                 ("content_type", "application/json")):
                with self.subTest(path=path, field=field):
                    opener = Opener(path, [b"old website representation", None]); wait = mock.Mock()
                    setattr(opener, field, value)
                    with self.assertRaisesRegex(deploy.DeployError, "own HTML entrypoint"):
                        deploy.verify_live(self.output, plan, opener=opener, wait=wait)
                    self.assertEqual(opener.requests, 1)
                    wait.assert_not_called()
        opener = Opener("/demo/", [b"old practice representation", None]); wait = mock.Mock()
        opener.csp = deploy.DEMO_CSP.replace("connect-src 'none'", "connect-src 'self'")
        with self.assertRaisesRegex(deploy.DeployError, "no-network CSP"):
            deploy.verify_live(self.output, plan, opener=opener, wait=wait)
        self.assertEqual(opener.requests, 1)
        wait.assert_not_called()

    def test_public_demo_requires_dedicated_csp_before_upload_and_exact_live_bytes(self):
        demo = self.website / "dist/client/demo/index.html"
        demo.parent.mkdir(); demo.write_bytes(b"<!doctype html><title>Practice only</title>")
        headers = self.website / "dist/client/_headers"
        headers.write_text("/demo/*\n  Content-Security-Policy: default-src *\n")
        with self.assertRaisesRegex(deploy.DeployError, "no-network CSP"): self.prepare()
        headers.write_text("/demo/*\n  ! Content-Security-Policy\n  Content-Security-Policy: " + deploy.DEMO_CSP + "\n")
        plan = self.prepare(); fixture = self
        class Opener:
            csp = deploy.DEMO_CSP
            replace_demo = False
            def open(self, request, timeout):
                path = urllib.parse.urlsplit(request.full_url).path
                relative = "index.html" if path == "/" else "demo/index.html" if path == "/demo/" else path.lstrip("/")
                data = (fixture.output / "client" / relative).read_bytes()
                if path == "/demo/" and self.replace_demo: data = b"wrong application"
                response = Response(data, request.full_url, content_type="text/html" if path.endswith("/") else "application/json")
                if path == "/demo/": response.headers["Content-Security-Policy"] = self.csp
                return response
        opener = Opener()
        result = deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        self.assertTrue(result["publicDemoHtmlBytesVerified"])
        self.assertTrue(result["publicDemoNetworkBlockedByCsp"])
        opener.csp = deploy.DEMO_CSP.replace("connect-src 'none'", "connect-src 'self'")
        with self.assertRaisesRegex(deploy.DeployError, "no-network CSP"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        opener.csp = deploy.DEMO_CSP; opener.replace_demo = True
        with self.assertRaisesRegex(deploy.DeployError, "practice HTML differs"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)

    def test_manual_manifest_binds_all_images_and_rejects_unlisted_files(self):
        directory = self.website / "dist/client/manual"
        (directory / "images").mkdir(parents=True)
        image = directory / "images/01-practice.jpg"
        image.write_bytes(b"TEST-only screenshot bytes")
        (directory / "index.html").write_text('<!doctype html><img src="images/01-practice.jpg" alt="Test practice">')
        (directory / "manual.css").write_text("body{color:#123}")
        manifest = {"sourceSha256": "a" * 64, "imagePlacements": 1, "screenshots": [
            {"file": image.name, "size": image.stat().st_size, "sha256": deploy.digest(image)}]}
        manifest_path = directory / "manifest.json"
        manifest_path.write_bytes(deploy.json_bytes(manifest))
        self.assertEqual(len(deploy.manual_assets(directory.parent)["records"]), 4)
        for value in ["../outside.jpg", "/outside.jpg", "https://outside.invalid/image.jpg"]:
            bad = copy.deepcopy(manifest); bad["screenshots"][0]["file"] = value
            manifest_path.write_bytes(deploy.json_bytes(bad))
            with self.assertRaisesRegex(deploy.DeployError, "screenshot path"):
                deploy.manual_assets(directory.parent)
        manifest_path.write_bytes(deploy.json_bytes(manifest))
        (directory / "images/leftover.jpg").write_bytes(b"unreviewed stale file")
        with self.assertRaisesRegex(deploy.DeployError, "unlisted files"):
            deploy.manual_assets(directory.parent)
        (directory / "images/leftover.jpg").unlink()
        (directory / "index.html").write_text("<!doctype html><p>Missing screenshots</p>")
        with self.assertRaisesRegex(deploy.DeployError, "every reviewed screenshot"):
            deploy.manual_assets(directory.parent)
        (directory / "index.html").write_text('<!doctype html><img src="images/01-practice.jpg" alt="Test practice">')
        image.write_bytes(b"modified image")
        with self.assertRaisesRegex(deploy.DeployError, "screenshot differs"):
            self.prepare()

    def test_live_manual_checks_own_html_css_manifest_every_image_and_strict_csp(self):
        directory = self.website / "dist/client/manual"
        (directory / "images").mkdir(parents=True)
        image = directory / "images/01-practice.jpg"
        image.write_bytes(b"TEST-only screenshot bytes")
        (directory / "index.html").write_text('<!doctype html><img src="images/01-practice.jpg" alt="Test practice">')
        (directory / "manual.css").write_text("body{color:#123}")
        manifest = {"sourceSha256": "a" * 64, "imagePlacements": 1, "screenshots": [
            {"file": image.name, "size": image.stat().st_size, "sha256": deploy.digest(image)}]}
        (directory / "manifest.json").write_bytes(deploy.json_bytes(manifest))
        plan = self.prepare(); fixture = self
        class Opener:
            csp = deploy.SITE_CSP
            replace_image = False
            def open(self, request, timeout):
                path = urllib.parse.urlsplit(request.full_url).path
                relative = "index.html" if path == "/" else "manual/index.html" if path == "/manual/" else path.lstrip("/")
                data = (fixture.output / "client" / relative).read_bytes()
                if path.endswith(".jpg") and self.replace_image: data = b"truncated image"
                mime = "text/html" if path.endswith("/") else "text/css" if path.endswith(".css") else "image/jpeg" if path.endswith(".jpg") else "application/json"
                response = Response(data, request.full_url, content_type=mime)
                response.headers["Content-Security-Policy"] = self.csp
                return response
        opener = Opener()
        result = deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        self.assertTrue(result["publicManualBytesVerified"])
        self.assertEqual(result["publicManualScreenshotCount"], 1)
        self.assertEqual(result["publicManualSourceSha256"], manifest["sourceSha256"])
        self.assertEqual(len(result["publicManualFiles"]), 4)
        opener.replace_image = True
        with self.assertRaisesRegex(deploy.DeployError, "manual bytes differ"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)
        opener.replace_image = False; opener.csp = deploy.DEMO_CSP
        with self.assertRaisesRegex(deploy.DeployError, "main-site CSP"):
            deploy.verify_live(self.output, plan, opener=opener, wait=lambda _: None)


if __name__ == "__main__":
    unittest.main()
