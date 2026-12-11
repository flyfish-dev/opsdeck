#!/usr/bin/env python3
"""Explicit, reviewed initialization of the existing OpsDeck assets-only Worker.

This is never called by the normal deployer. Plan is read-only; apply requires
the exact retained plan hash. Credentials stay in GitHub Actions environment.
No DNS, domain, bucket, settings, token, subscription or other Worker is created.
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
import mimetypes
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
SPEC = importlib.util.spec_from_file_location("opsdeck_bootstrap_deploy", HERE / "deploy-cloudflare.py")
deploy = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = deploy
SPEC.loader.exec_module(deploy)
SPEC_GH = importlib.util.spec_from_file_location("opsdeck_bootstrap_publisher", ROOT / "scripts/publish-release.py")
publisher = importlib.util.module_from_spec(SPEC_GH)
sys.modules[SPEC_GH.name] = publisher
SPEC_GH.loader.exec_module(publisher)

ACCOUNT = "0602f2b38062606e1a22971acaccd4ee"
WORKER, HOST, REPO, BUCKET = deploy.WORKER, deploy.HOSTNAME, deploy.REPOSITORY, deploy.DEFAULT_BUCKET
PREFIX = f"accounts/{ACCOUNT}/workers/scripts/{WORKER}"
BASE_SOURCE = "6e00a0f6403a0c56d08bf13b9ac72ce563b6f015"
BASE_MARKER_SHA = "491fcc8e536d728a7bfd3516df0b809d80a878544b7306f22866d8b35b95062f"
BASE_HEADERS_SHA = "979aebe15789be82300bd1481d68db30479942d1ede6b8d1d8c01e4837dec054"
WORKFLOW = ".github/workflows/bootstrap-cloudflare.yml"
SOURCE_WORKFLOW = ".github/workflows/website-deploy.yml"
SHA = re.compile(r"[0-9a-f]{64}")
USER_AGENT = "OpsDeck-bootstrap-verification/1.0 (+https://github.com/flyfish-dev/opsdeck)"
MAX_ZIP = 50 * 1024 * 1024
CONTROLS = {"_headers", "_redirects", ".assetsignore"}
require = deploy.require
BootstrapError = deploy.DeployError


def now():
    return datetime.now(timezone.utc)


def sha_bytes(value):
    return hashlib.sha256(value).hexdigest()


def fingerprint(value):
    return sha_bytes(deploy.json_bytes(value))


def full_uuid(value):
    require(isinstance(value, str), "A complete version/deployment UUID is required.")
    try:
        require(str(uuid.UUID(value)) == value, "Short, uppercase or noncanonical version/deployment ID rejected.")
    except ValueError as error:
        raise BootstrapError("A complete version/deployment UUID is required.") from error
    return value


def code_identity():
    paths = ["website/scripts/bootstrap-cloudflare.py", "website/scripts/deploy-cloudflare.py",
             "website/scripts/requirements-cloudflare-bootstrap.txt", "website/package.json", "website/package-lock.json", WORKFLOW,
             "website/public/_headers",
             "docs/release-verification/website-static-6e00-2026-12-11.json",
             "scripts/publish-release.py", "scripts/release_assets.py"]
    return {path: deploy.digest(ROOT / path) for path in paths}


def extract_zip(archive, output):
    require(not output.exists(), "Use a new artifact extraction directory.")
    require(all(not p.is_symlink() for p in (output, *output.parents)), "Linked extraction directory rejected.")
    with zipfile.ZipFile(archive) as source:
        members = source.infolist()
        require(0 < len(members) <= 200 and sum(p.file_size for p in members) <= MAX_ZIP, "Artifact ZIP exceeds its bound.")
        names = set()
        for member in members:
            name = member.filename.rstrip("/")
            parts = PurePosixPath(name)
            require(name and name != "." and str(parts) == name and not parts.is_absolute() and "\\" not in name and ".." not in parts.parts
                    and all(ord(c) >= 32 for c in name) and name not in names
                    and (member.external_attr >> 16) & 0o170000 != 0o120000,
                    "Unsafe, duplicate or linked ZIP member rejected.")
            names.add(name)
        output.mkdir(parents=True)
        for member in members:
            path = output / member.filename
            if member.is_dir():
                path.mkdir(parents=True, exist_ok=True)
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as target:
                    target.write(source.read(member))


class ArtifactGitHub(publisher.GitHub):
    """Retain fixed read phases and numeric failure status, never CLI output."""
    def download(self, endpoint, destination):
        require(re.fullmatch(rf"repos/{REPO}/actions/artifacts/[1-9]\d*/zip", endpoint) is not None,
                "Bootstrap downloads only exact Actions artifact ZIP endpoints in this repository.")
        # Actions archive endpoints negotiate GitHub JSON before their signed
        # 302 redirect. The release-asset octet-stream media type returns 415.
        # https://docs.github.com/en/rest/actions/artifacts#download-an-artifact
        with destination.open("xb") as output:
            self._run(["api", endpoint, "--method", "GET", "--header", "Accept: application/vnd.github+json"], output)

    def _run(self, arguments, output=None):
        endpoint = arguments[1] if len(arguments) > 1 else ""
        phase = ("artifact-download" if endpoint.endswith("/zip") else
                 "artifact-metadata" if "/actions/artifacts/" in endpoint else
                 "source-jobs" if "/jobs?" in endpoint else "source-run")
        print("GitHub bootstrap read phase: " + phase, file=sys.stderr)
        try:
            result = super()._run(arguments, output)
        except publisher.PublishError:
            raise BootstrapError("GitHub " + phase + " could not complete (PublishError); no CLI response was emitted.") from None
        if result.returncode:
            codes = sorted(set(re.findall(rb"\bHTTP ([1-5][0-9]{2})\b", result.stderr or b"")))
            status = ",".join(code.decode("ascii") for code in codes) or "unavailable"
            raise BootstrapError(f"GitHub {phase} failed (CLI exit {result.returncode}, HTTP {status}); no CLI response was emitted.")
        return result


def fetch_artifact(github, artifact_id, output, *, expected_zip_sha=None, expected_source=None, approved_plan_sha=None):
    require(re.fullmatch(r"[1-9]\d*", artifact_id) is not None, "Invalid artifact ID.")
    info = github.api(f"repos/{REPO}/actions/artifacts/{artifact_id}")
    require(info.get("id") == int(artifact_id) and info.get("expired") is False
            and type(info.get("size_in_bytes")) is int and 0 < info["size_in_bytes"] <= MAX_ZIP,
            "Artifact is expired or invalid.")
    digest = info.get("digest", "")
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", digest) is not None, "GitHub artifact SHA-256 is required.")
    if expected_zip_sha is not None:
        require(SHA.fullmatch(expected_zip_sha) and digest == "sha256:" + expected_zip_sha, "Reviewed artifact ZIP SHA-256 differs.")
    run_id = info.get("workflow_run", {}).get("id")
    require(type(run_id) is int and run_id > 0, "Artifact source run is missing.")
    run = github.api(f"repos/{REPO}/actions/runs/{run_id}")
    is_plan = approved_plan_sha is not None
    if not is_plan:
        require(isinstance(expected_zip_sha, str) and SHA.fullmatch(expected_zip_sha)
                and isinstance(expected_source, str) and deploy.COMMIT.fullmatch(expected_source),
                "Reviewed source artifact ZIP hash and complete commit are required.")
    require(run.get("path") == (WORKFLOW if is_plan else SOURCE_WORKFLOW)
            and run.get("head_branch") == "main" and run.get("head_repository", {}).get("full_name") == REPO
            and run.get("repository", {}).get("full_name") == REPO and run.get("status") == "completed"
            and run.get("event") in (("workflow_dispatch",) if is_plan else ("push", "workflow_dispatch", "workflow_run")),
            "Artifact is not from the approved repository/main workflow.")
    prefix = "opsdeck-cloudflare-bootstrap-plan" if is_plan else "opsdeck-website-deployment"
    require(info.get("name") == f"{prefix}-{run_id}-{run.get('run_attempt')}", "Artifact name or run attempt differs.")
    require(run.get("conclusion") in (("success",) if is_plan else ("success", "failure")), "Artifact workflow did not finish reviewably.")
    jobs = github.api(f"repos/{REPO}/actions/runs/{run_id}/attempts/{run['run_attempt']}/jobs?per_page=100")
    require(type(jobs.get("total_count")) is int and jobs["total_count"] == len(jobs.get("jobs", [])) <= 100,
            "Incomplete artifact workflow job list.")
    needed = {"Create the read-only bootstrap plan"} if is_plan else {
        "Build website and the protected Sites adapter",
        "Verify website, release HTTP behavior, and deployment ownership guards",
        "Prepare source-bound deployment files and dry-run the Worker",
        "Retain exact deployment files before any Cloudflare mutation"}
    require(any(needed <= {s.get("name") for s in job.get("steps", []) if s.get("conclusion") == "success"}
                for job in jobs["jobs"]), "Artifact build/verification/retention steps did not all succeed.")
    with tempfile.TemporaryDirectory(prefix="opsdeck-artifact-") as temp:
        archive = Path(temp) / "artifact.zip"
        github.download(f"repos/{REPO}/actions/artifacts/{artifact_id}/zip", archive)
        require(archive.stat().st_size == info["size_in_bytes"] and deploy.digest(archive) == digest[7:], "Downloaded artifact differs from GitHub digest/size.")
        extract_zip(archive, output)
    if is_plan:
        require(SHA.fullmatch(approved_plan_sha) and sorted(p.name for p in output.iterdir()) == ["BOOTSTRAP_PLAN.json"]
                and deploy.digest(output / "BOOTSTRAP_PLAN.json") == approved_plan_sha, "Approved plan hash or file set differs.")
    else:
        plan = deploy.verify_artifact(output)
        require(deploy.COMMIT.fullmatch(expected_source or "") and plan["sourceCommit"] == expected_source
                and run.get("head_sha") == expected_source and info["workflow_run"].get("head_sha") == expected_source
                and str(plan.get("workflowRunId")) == str(run_id)
                and str(plan.get("workflowRunAttempt")) == str(run["run_attempt"]), "Artifact source/run binding differs from the reviewed commit.")
    return {"artifactId": artifact_id, "artifactZipSha256": digest[7:], "artifactSize": info["size_in_bytes"],
            "runId": str(run_id), "runAttempt": run["run_attempt"], "sourceCommit": run["head_sha"]}


class Cloudflare(deploy.Cloudflare):
    """No redirect, retry, override target, or implicit provisioning on writes."""
    def request(self, method, path, **options):
        if method != "GET":
            require(method == "POST" and path in {PREFIX + "/assets-upload-session", PREFIX + "/deployments"},
                    "Bootstrap JSON write outside the reviewed endpoints rejected.")
        return super().request(method, path, **options)

    def upload(self, path, data, content_type, *, upload_token=None):
        allowed = path == PREFIX + "/versions?bindings_inherit=strict" or path == f"accounts/{ACCOUNT}/workers/assets/upload?base64=true"
        allowed = allowed or re.fullmatch(f"accounts/{ACCOUNT}/workers/assets/upload/[0-9a-f]{{32}}", path) is not None
        require(allowed and self.account == ACCOUNT, "Bootstrap upload endpoint outside approved scope.")
        require((upload_token is None) == path.startswith(PREFIX + "/versions"), "Upload credential used for the wrong endpoint.")
        request = urllib.request.Request("https://api.cloudflare.com/client/v4/" + path, method="POST", data=data,
            headers={"Authorization": "Bearer " + (upload_token or self.token), "Content-Type": content_type, "Accept": "application/json"})
        try:
            with self.opener.open(request, timeout=120) as response:
                status, raw = response.status, response.read(deploy.MAX_API_BYTES + 1)
            require(len(raw) <= deploy.MAX_API_BYTES, "Upload response exceeded its bound.")
            value = json.loads(raw)
            require(status in (200, 201, 202) and value.get("success") is True and isinstance(value.get("result"), dict),
                    "Cloudflare upload was not accepted; no raw body or JWT was retained.")
            return value["result"], status
        except (OSError, urllib.error.URLError, UnicodeError, json.JSONDecodeError):
            raise BootstrapError("Cloudflare upload outcome is unknown or denied; inspect retained identifiers before a new reviewed attempt. No retry was made.") from None


def deployment_identity(item):
    """Validate traffic identity, independently of optional API metadata."""
    require(isinstance(item, dict) and item.get("strategy") == "percentage"
            and isinstance(item.get("versions"), list) and len(item["versions"]) == 1,
            "Mixed or unknown production traffic is outside this bootstrap.")
    target = item["versions"][0]
    require(isinstance(target, dict) and type(target.get("percentage")) in (int, float)
            and target["percentage"] == 100, "Deployment must serve exactly 100% of traffic.")
    return {"id": full_uuid(item.get("id")), "strategy": "percentage", "versions": [{"version_id": full_uuid(target.get("version_id")), "percentage": 100}]}


def current_deployment(api):
    values = api.get(PREFIX + "/deployments?page=1&per_page=1", operation="Read active deployment")
    require(isinstance(values, dict) and isinstance(values.get("deployments"), list)
            and len(values["deployments"]) == 1, "One current production deployment is required.")
    return deployment_identity(values["deployments"][0])


def version_shape(raw, version_id):
    """Fixed structural diagnostics; no source, binding values, or asset JWT."""
    def shape(value):
        if value is None: return {"encoding": "null"}
        if isinstance(value, list): return {"encoding": "array", "count": len(value)}
        if isinstance(value, dict): return {"encoding": "object", "count": len(value)}
        if isinstance(value, str): return {"encoding": "string", "length": len(value)}
        return {"encoding": "boolean" if type(value) is bool else "number" if type(value) in (int, float) else "invalid"}
    def field(owner, key):
        return shape(owner[key]) if isinstance(owner, dict) and key in owner else {"encoding": "missing"}
    def object_shape(value, allowed):
        result = shape(value)
        if isinstance(value, dict):
            result.update(fields={key: shape(value[key]) for key in allowed if key in value},
                          unknownFieldCount=len(set(value) - set(allowed)))
        return result
    def label(value, limit):
        return value if isinstance(value, str) and len(value) <= limit and all(ord(c) >= 32 for c in value) else shape(value)
    if not isinstance(raw, dict): return {"requestedVersionId": version_id, "response": shape(raw)}
    result = {"requestedVersionId": version_id, "idMatches": raw.get("id") == version_id,
              "fields": {key: field(raw, key) for key in ("id", "modules", "bindings", "env", "main_module", "assets",
                  "cache_options", "exports", "compatibility_date", "compatibility_flags", "containers", "migrations", "migration_tag", "source")}}
    assets = raw.get("assets")
    if isinstance(assets, dict):
        result["assetConfiguration"] = object_shape(assets.get("config"), ("base_path", "html_handling", "not_found_handling", "run_worker_first", "headers", "redirects"))
    result["cacheOptions"] = object_shape(raw.get("cache_options"), ("enabled", "cross_version_cache"))
    exports = raw.get("exports")
    result["exports"] = object_shape(exports, ("default",))
    if isinstance(exports, dict) and isinstance(exports.get("default"), dict):
        result["defaultExport"] = object_shape(exports["default"], ("type", "cache", "state"))
        result["defaultExportCache"] = object_shape(exports["default"].get("cache"), ("enabled",))
    modules = raw.get("modules")
    if isinstance(modules, list):
        result["moduleMetadata"] = []
        for item in modules[:200]:
            if not isinstance(item, dict):
                result["moduleMetadata"].append(shape(item)); continue
            entry = {"name": label(item.get("name"), 256), "contentType": label(item.get("content_type"), 128),
                     "contentEncoding": field(item, "content_base64")}
            data = item.get("content_base64")
            if isinstance(data, str) and len(data) <= 34 * 1024 * 1024:
                try: entry["decodedBytes"] = len(base64.b64decode(data, validate=True))
                except (ValueError, TypeError): entry["validBase64"] = False
            result["moduleMetadata"].append(entry)
    return result


def version(api, worker_id, version_id, *, assets_baseline=False):
    full_uuid(version_id)
    raw = api.get(f"accounts/{ACCOUNT}/workers/workers/{urllib.parse.quote(worker_id, safe='')}/versions/{version_id}?include=modules",
                  operation="Read exact Worker version and modules")
    # Modern GET Version omits these optional fields on the observed assets-only
    # baseline. This exception is never used for a staged code version and is
    # accepted only after the fixed baseline's control bytes/routing pass below.
    omitted_bindings = assets_baseline and isinstance(raw, dict) and all(key not in raw for key in ("bindings", "env", "main_module"))
    available = isinstance(raw, dict) and raw.get("id") == version_id and isinstance(raw.get("modules"), list) and (isinstance(raw.get("bindings"), list) or omitted_bindings)
    if not available:
        print("Cloudflare bootstrap version shape: " + json.dumps(version_shape(raw, version_id), sort_keys=True), file=sys.stderr)
    require(available,
            "Exact version identity/modules/bindings are unavailable.")
    modules, names = [], set()
    for module in raw["modules"]:
        name = module.get("name")
        require(isinstance(name, str) and name not in names and len(name) <= 256, "Invalid or duplicate remote module.")
        try:
            data = base64.b64decode(module["content_base64"], validate=True)
        except (KeyError, TypeError, ValueError):
            raise BootstrapError("Remote module bytes are not available as strict Base64.") from None
        require(len(data) <= 25 * 1024 * 1024, "Remote module is oversized.")
        names.add(name)
        modules.append({"name": name, "contentType": module.get("content_type"), "sha256": sha_bytes(data), "size": len(data)})
    bindings = [] if omitted_bindings else raw["bindings"]
    require(all(isinstance(b, dict) and isinstance(b.get("name"), str) for b in bindings)
            and len({b["name"] for b in bindings}) == len(bindings), "Duplicate or invalid remote bindings.")
    bindings = [dict(b) for b in bindings]
    for binding in bindings:
        if binding.get("type") == "r2_bucket" and binding.get("jurisdiction") in (None, "default"):
            binding.pop("jurisdiction", None)
    assets = raw.get("assets")
    require(isinstance(assets, dict) and isinstance(assets.get("config"), dict), "Remote static asset configuration is missing.")
    config = {"base_path": "/", "html_handling": "auto-trailing-slash", "not_found_handling": "none", "run_worker_first": False, **assets["config"]}
    cache = raw.get("cache_options")
    if isinstance(cache, dict):
        cache = dict(cache)
        if cache.get("cross_version_cache") is False: cache.pop("cross_version_cache")
    exports = raw.get("exports") or {}
    require(isinstance(exports, dict) and set(exports) <= {"default"}, "Unexpected Worker or Durable Object exports.")
    normalized_exports = {}
    if raw.get("main_module"):
        entry = exports.get("default", {"type": "worker"})
        require(isinstance(entry, dict) and entry.get("type") == "worker"
                and set(entry) <= {"type", "cache", "state"} and entry.get("state", "created") == "created",
                "Unexpected default Worker export configuration.")
        entry_cache = entry.get("cache", {})
        require(isinstance(entry_cache, dict) and set(entry_cache) <= {"enabled"}, "Unexpected per-entrypoint cache configuration.")
        enabled = entry_cache.get("enabled", cache.get("enabled") if isinstance(cache, dict) else None)
        require(type(enabled) is bool, "Default Worker cache inheritance is not explicit.")
        normalized_exports = {"default": {"type": "worker", "cache": {"enabled": enabled}}}
    else:
        require(not exports, "Assets-only baseline unexpectedly declares code exports.")
    require(raw.get("containers") in (None, []) and raw.get("migrations") in (None, {})
            and raw.get("migration_tag") in (None, ""), "Container or Durable Object state is outside this initialization.")
    # Never return or persist assets.jwt. Only documented configuration is retained.
    result = {"id": version_id, "mainModule": raw.get("main_module"), "modules": sorted(modules, key=lambda m: m["name"]),
              "bindings": sorted(bindings, key=lambda b: b["name"]), "assetConfig": config,
              "cacheOptions": cache, "exports": normalized_exports, "compatibilityDate": raw.get("compatibility_date"),
              "compatibilityFlags": raw.get("compatibility_flags") or []}
    if omitted_bindings:
        verify_baseline({"activeVersion": result})
        print("Cloudflare bootstrap read: omitted bindings verified against the exact assets-only baseline.", file=sys.stderr)
    return result


def scope(api):
    require(api.account == ACCOUNT, "Wrong Cloudflare account.")
    query = urllib.parse.urlencode({"name": deploy.ZONE_NAME, "account.id": ACCOUNT, "status": "active", "per_page": 50})
    zones = api.get("zones?" + query, operation="Read active owned Zone")
    require(isinstance(zones, list) and len(zones) == 1, "Approved Zone must be unique.")
    zone = zones[0]
    require(zone.get("name") == deploy.ZONE_NAME and zone.get("status") == "active" and zone.get("account", {}).get("id") == ACCOUNT
            and deploy.IDENTIFIER.fullmatch(zone.get("id", "")), "Approved account does not own the active Zone.")
    zone_id = zone["id"]
    domains = api.get(f"accounts/{ACCOUNT}/workers/domains?" + urllib.parse.urlencode({"hostname": HOST, "per_page": 100}), operation="Read approved hostname")
    own = api.get(f"accounts/{ACCOUNT}/workers/domains?" + urllib.parse.urlencode({"service": WORKER, "per_page": 100}), operation="Read all Worker custom domains")
    require(isinstance(domains, list) and len(domains) == 1 and own == domains, "The Worker/domain is absent, shared or ambiguous.")
    item = domains[0]
    require(item.get("hostname") == HOST and item.get("service") == WORKER and item.get("zone_id") == zone_id
            and item.get("enabled") is True and item.get("previews_enabled") is False and item.get("environment", "production") == "production",
            "Custom-domain ownership or preview policy differs.")
    routes = api.get(f"zones/{zone_id}/workers/routes", operation="Read all Zone routes")
    cross = api.get(f"accounts/{ACCOUNT}/workers/services/{WORKER}/environments/production/routes?show_zonename=true", operation="Read Worker routes across zones")
    require(isinstance(routes, list) and len(routes) < 10000 and isinstance(cross, list) and len(cross) < 10000, "Incomplete route inventory.")
    for route in routes:
        matches = deploy.matching_host(route.get("pattern"))
        host = re.sub(r"^https?://", "", route["pattern"]).split("/", 1)[0].lower()
        require((not matches or route.get("script") == WORKER) and (route.get("script") != WORKER or host == HOST), "Conflicting or shared Worker route.")
    for route in cross:
        deploy.matching_host(route.get("pattern"))
        host = re.sub(r"^https?://", "", route["pattern"]).split("/", 1)[0].lower()
        require(host == HOST and (route.get("zone_id") == zone_id or route.get("zone_name") == deploy.ZONE_NAME), "Worker serves an unapproved route or Zone.")
    dns = api.get(f"zones/{zone_id}/dns_records?" + urllib.parse.urlencode({"name": HOST, "per_page": 100}), operation="Read current hostname DNS")
    require(isinstance(dns, list) and len(dns) < 100 and all(d.get("name") == HOST for d in dns), "Incomplete DNS inventory.")
    subdomain = api.get(PREFIX + "/subdomain", operation="Read disabled public previews")
    require(subdomain.get("enabled") is False and subdomain.get("previews_enabled") is False, "workers.dev and preview URLs must remain disabled.")
    bucket_path = f"accounts/{ACCOUNT}/r2/buckets/{BUCKET}"
    bucket = api.get(bucket_path, operation="Read existing private release bucket")
    require(bucket.get("name") == BUCKET and bucket.get("jurisdiction", "default") in ("default", None), "Existing bucket identity differs.")
    managed = api.get(bucket_path + "/domains/managed", operation="Read private bucket managed domain")
    custom = api.get(bucket_path + "/domains/custom", operation="Read private bucket custom domains")
    require(managed.get("enabled") is False and isinstance(custom.get("domains"), list)
            and all(d.get("enabled") is False for d in custom["domains"]), "Release bucket is public; bootstrap will not change it.")
    worker = api.get(f"accounts/{ACCOUNT}/workers/workers/{WORKER}", operation="Read immutable Worker identity")
    require(worker.get("name") == WORKER and isinstance(worker.get("id"), str) and 0 < len(worker["id"]) <= 128
            and not any(ord(c) < 32 for c in worker["id"]), "Immutable Worker identity is unavailable.")
    nonversioned = api.get(PREFIX + "/script-settings", operation="Read nonversioned Worker settings")
    require(isinstance(nonversioned, dict), "Nonversioned settings unavailable.")
    tags = nonversioned.get("tags", [])
    # The documented optional array<string> | null field uses null for no tags.
    # The raw settings fingerprint below deliberately retains that encoding.
    # https://developers.cloudflare.com/api/workers/legacy/scripts/settings/methods/get/
    encoding = "missing" if "tags" not in nonversioned else "null" if tags is None else "array" if isinstance(tags, list) else "invalid"
    print("Cloudflare bootstrap read: tagsEncoding=" + encoding, file=sys.stderr)
    if tags is None:
        tags = []
    require(isinstance(tags, list) and all(isinstance(t, str) for t in tags), "Invalid Worker tag inventory (" + type(tags).__name__ + ").")
    return {"workerId": worker["id"], "zoneId": zone_id, "domainsSha256": fingerprint(domains),
            "routesSha256": fingerprint(routes), "crossZoneRoutesSha256": fingerprint(cross), "dnsSha256": fingerprint(dns),
            "nonversionedSettingsSha256": fingerprint(nonversioned), "tags": tags,
            "subdomainSha256": fingerprint(subdomain), "bucketPublicPolicySha256": fingerprint({"managed": managed, "custom": custom}),
            "bucket": BUCKET, "bucketJurisdiction": bucket.get("jurisdiction", "default")}


def state(api):
    ownership = scope(api)
    active = current_deployment(api)
    active_version = version(api, ownership["workerId"], active["versions"][0]["version_id"], assets_baseline=True)
    latest = api.get(PREFIX + "/versions?page=1&per_page=1", operation="Read latest uploaded version")
    require(isinstance(latest.get("items"), list) and len(latest["items"]) == 1, "Latest uploaded version is ambiguous.")
    service = api.get(f"accounts/{ACCOUNT}/workers/services/{WORKER}", operation="Read exact CLI deployment origin")
    require(isinstance(service, dict) and isinstance(service.get("default_environment"), dict), "Deployment service metadata is unavailable.")
    script = service["default_environment"].get("script")
    require(script is None or isinstance(script, dict), "Deployment script metadata has an invalid shape.")
    origin = script.get("last_deployed_from") if script else None
    if origin is not None and (not isinstance(origin, str) or len(origin) > 128 or any(ord(c) < 32 for c in origin)):
        print("Cloudflare bootstrap read: invalidDeploymentOriginType=" + type(origin).__name__, file=sys.stderr)
    require(origin is None or isinstance(origin, str) and len(origin) <= 128 and all(ord(c) >= 32 for c in origin),
            "Deployment origin has an invalid shape.")
    # Cloudflare documents last_deployed_from as optional. Missing provenance
    # never becomes "dash": strict-cli still refuses it. The explicit direct
    # API path proves the complete fixed baseline independently; bind even the
    # unknown provenance and its raw encoding to the reviewed service digest.
    # https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/get/
    origin_encoding = "script-missing" if "script" not in service["default_environment"] else "script-null" if script is None else (
        "missing" if "last_deployed_from" not in script else "null" if origin is None else "empty-string" if origin == "" else "string")
    print("Cloudflare bootstrap read: deploymentOriginEncoding=" + origin_encoding, file=sys.stderr)
    return {"scope": ownership, "deployment": active, "activeVersion": active_version,
            "latestUploadedVersionId": full_uuid(latest["items"][0].get("id")), "lastDeployedFrom": origin,
            "deploymentOriginEncoding": origin_encoding, "serviceMetadataSha256": fingerprint(service)}


def verify_baseline(value):
    item = value["activeVersion"]
    require(item["mainModule"] in (None, "") and item["bindings"] == [], "Baseline is no longer an unbound assets-only Worker.")
    require(len(item["modules"]) == 1 and item["modules"][0]["name"] == "_headers"
            and item["modules"][0]["contentType"] == "text/plain" and item["modules"][0]["sha256"] == BASE_HEADERS_SHA,
            "Baseline executable/control modules differ from the reviewed static upload.")
    require(item["assetConfig"] == {"base_path": "/", "html_handling": "auto-trailing-slash",
            "not_found_handling": "single-page-application", "run_worker_first": False}, "Baseline static routing differs.")


def public_bytes(path, expected, *, html=False):
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args): return None
    headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity", "Cache-Control": "no-cache"}
    if html: headers.update({"X-Requested-With": "XMLHttpRequest", "Accept": "text/html,application/json;q=0.9"})
    url = f"https://{HOST}" + path
    with urllib.request.build_opener(NoRedirect()).open(urllib.request.Request(url, headers=headers), timeout=30) as response:
        data = response.read(expected["size"] + 1)
        require(response.status == 200 and response.geturl() == url and len(data) == expected["size"]
                and sha_bytes(data) == expected["sha256"], "Public source bytes, URL or status differ from the approved artifact.")
        require(not html or "text/html" in response.headers.get("Content-Type", ""), "Public HTML has the wrong content type.")
        return {"path": path, "size": len(data), "sha256": sha_bytes(data), "status": response.status,
                "contentType": response.headers.get("Content-Type"), "cacheControl": response.headers.get("Cache-Control"),
                "csp": response.headers.get("Content-Security-Policy")}


def baseline_public():
    record = deploy.read_json(ROOT / "docs/release-verification/website-static-6e00-2026-12-11.json")
    require(record["sourceCommit"] == BASE_SOURCE and record["deploymentMarker"]["sha256"] == BASE_MARKER_SHA,
            "Fixed baseline record changed.")
    expected = [{k: f[k] for k in ("path", "size", "sha256")} for f in record["publicStaticAssets"]]
    require(len(expected) == 10 and len({f["path"] for f in expected}) == 10
            and any(f["path"] == "/__deployment.json" and f["sha256"] == BASE_MARKER_SHA for f in expected), "Baseline asset inventory is incomplete.")
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda f: public_bytes(f["path"], f), expected))
    html = {"size": 1812, "sha256": "43ece6dbd29d775d4dd7f189493e31a92dd733d8cb4214b5fc5b7f5cca0d5e4a"}
    public_bytes("/", html, html=True)
    return {"sourceCommit": BASE_SOURCE, "markerSha256": BASE_MARKER_SHA, "staticAssets": expected, "html": html}


def asset_manifest(directory):
    from blake3 import blake3
    require(not (directory / "client/.assetsignore").exists(), "An asset ignore file needs a new reviewed implementation.")
    manifest, files = {}, {}
    for entry in deploy.artifact_files(directory):
        path = PurePosixPath(entry["path"])
        if path.parts[0] != "client":
            continue
        relative = path.relative_to("client").as_posix()
        if relative in CONTROLS: continue
        data = (directory / entry["path"]).read_bytes()
        token = blake3(base64.b64encode(data) + Path(relative).suffix[1:].encode("utf8")).hexdigest()[:32]
        mime = mimetypes.guess_type(relative)[0] or "application/octet-stream"
        if mime.startswith("text/"): mime += "; charset=utf-8"
        item = {"path": entry["path"], "mime": mime, "sha256": entry["sha256"], "size": entry["size"]}
        require(token not in files or all(files[token][key] == item[key] for key in ("mime", "sha256", "size")), "Asset hash collision or type ambiguity.")
        files[token] = item
        manifest["/" + relative] = {"hash": token, "size": len(data)}
    require(manifest and "/__deployment.json" in manifest and "/index.html" in manifest, "Complete asset manifest is missing required paths.")
    return manifest, files


def expected_version(directory, plan):
    config = deploy.read_json(directory / "wrangler.upload.json")
    require(set(config) == {"account_id", "assets", "cache", "compatibility_date", "main", "name", "preview_urls", "r2_buckets", "routes", "vars", "workers_dev"}, "Unexpected bootstrap runtime configuration.")
    require(config["assets"] == {"directory": "client", "binding": "ASSETS", "not_found_handling": "single-page-application",
                                 "run_worker_first": ["/api", "/api/*", "/downloads", "/downloads/*"]},
            "Prepared assets must come only from the exact reviewed client directory and routing configuration.")
    require((directory / "client/_headers").read_bytes() == (deploy.WEBSITE / "public/_headers").read_bytes(),
            "Prepared security/cache headers differ from the reviewed bootstrap contract.")
    modules = [{"name": "entry.js", "contentType": "application/javascript+module", "sha256": deploy.digest(directory / "bundle/entry.js"), "size": (directory / "bundle/entry.js").stat().st_size}]
    for name in ("_headers", "_redirects"):
        if (directory / "client" / name).exists():
            path = directory / "client" / name
            modules.append({"name": name, "contentType": "text/plain", "sha256": deploy.digest(path), "size": path.stat().st_size})
    bindings = [{"name": "ASSETS", "type": "assets"}, {"name": "RELEASE_BUCKET", "type": "r2_bucket", "bucket_name": BUCKET},
                {"name": deploy.MARKER, "type": "plain_text", "text": REPO},
                {"name": "OPSDECK_SITE_SOURCE_SHA", "type": "plain_text", "text": plan["sourceCommit"]}]
    return {"mainModule": "entry.js", "modules": sorted(modules, key=lambda m: m["name"]), "bindings": sorted(bindings, key=lambda b: b["name"]),
            "assetConfig": {"base_path": "/", "html_handling": "auto-trailing-slash", "not_found_handling": "single-page-application",
                            "run_worker_first": ["/api", "/api/*", "/downloads", "/downloads/*"]},
            "cacheOptions": {"enabled": True}, "exports": {"default": {"type": "worker", "cache": {"enabled": True}}},
            "compatibilityDate": config["compatibility_date"], "compatibilityFlags": []}


def verify_candidate(api, worker_id, version_id, expected):
    actual = version(api, worker_id, version_id)
    require({k: actual[k] for k in expected} == expected, "Staged version modules, bindings, source or runtime configuration differ; traffic was not promoted.")
    return {"versionId": version_id, "configurationSha256": fingerprint(expected), "moduleSha256": {m["name"]: m["sha256"] for m in actual["modules"]}}


def prepare_plan(directory, receipt, api, method, *, public=baseline_public):
    artifact = deploy.verify_artifact(directory)
    require(deploy.read_json(deploy.WEBSITE / "node_modules/wrangler/package.json").get("version") == "4.172.1", "Installed Wrangler differs from the reviewed pinned version.")
    require(artifact.get("accountId") == ACCOUNT and artifact.get("bucket") == BUCKET and artifact.get("workerToolVersion") == "4.172.1"
            and artifact["sourceCommit"] == receipt["sourceCommit"], "Artifact target/tool/source differs from the approved initialization.")
    expected = expected_version(directory, artifact)
    require(method in ("strict-cli", "direct-api"), "An explicit upload method is required.")
    before = state(api)
    verify_baseline(before)
    if method == "strict-cli":
        require(before["lastDeployedFrom"] == "dash" and before["latestUploadedVersionId"] == before["activeVersion"]["id"]
                and not any(t.startswith(("cf:service=", "cf:environment=")) for t in before["scope"]["tags"]),
                "Strict CLI origin/latest-version/tag constraints do not permit this upload. Review an explicit direct-api plan; no fallback occurred.")
    proof = public()
    require(proof["sourceCommit"] == BASE_SOURCE and proof["markerSha256"] == BASE_MARKER_SHA, "Baseline public identity differs.")
    manifest, _ = asset_manifest(directory)
    created = now()
    return {"schemaVersion": 1, "createdAt": created.isoformat(), "expiresAt": (created + timedelta(hours=24)).isoformat(),
            "accountId": ACCOUNT, "worker": WORKER, "hostname": HOST, "repository": REPO, "bucket": BUCKET,
            "uploadMethod": method, "artifact": receipt, "artifactPlanSha256": deploy.digest(directory / "DEPLOYMENT_PLAN.json"),
            "implementationSha256": code_identity(), "before": before, "baselinePublic": proof,
            "expectedVersion": expected, "assetManifestSha256": fingerprint(manifest),
            "assetCount": len(manifest), "sourceCommit": artifact["sourceCommit"], "fallbackTag": artifact["fallbackTag"],
            "productionConcurrency": "Shared workflow lock plus immediate deployment-ID recheck; Cloudflare offers no atomic conditional deployment POST.",
            "mutations": ["stage complete version and its assets", "promote exact verified version to 100%"],
            "preserved": ["DNS", "custom domains", "routes", "public preview switches", "nonversioned settings", "private bucket policy", "normal ownership guard"]}


def multipart(parts):
    boundary = "opsdeck-" + secrets.token_hex(16)
    body = bytearray()
    for name, filename, mime, value in parts:
        require(re.fullmatch(r"[A-Za-z0-9_.-]+", name) and re.fullmatch(r"[A-Za-z0-9_.-]+", filename), "Unsafe multipart part name.")
        body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{filename}"\r\nContent-Type: {mime}\r\n\r\n'.encode("ascii"))
        body.extend(value); body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode("ascii"))
    return bytes(body), "multipart/form-data; boundary=" + boundary


def jwt_payload(token):
    require(isinstance(token, str) and len(token) < 65536 and re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token), "Invalid upload JWT response.")
    try:
        body = token.split(".")[1]
        result = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    except (ValueError, UnicodeError):
        raise BootstrapError("Upload JWT metadata could not be read; its value was not retained.") from None
    require(isinstance(result, dict) and type(result.get("wrangler_single_asset_uploads", False)) is bool, "Unknown asset upload protocol.")
    return result


def upload_direct(api, directory, expected):
    manifest, files = asset_manifest(directory)
    session = api.request("POST", PREFIX + "/assets-upload-session", body={"manifest": manifest}, operation="Stage reviewed complete asset manifest")
    token = session.get("jwt")
    single = jwt_payload(token).get("wrangler_single_asset_uploads", False)
    buckets = session.get("buckets")
    require(isinstance(buckets, list) and all(isinstance(b, list) and b for b in buckets), "Invalid asset upload bucket response.")
    requested = [value for bucket in buckets for value in bucket]
    require(all(isinstance(value, str) and value in files for value in requested) and len(set(requested)) == len(requested), "Server requested unknown or duplicate asset bytes.")
    completion = token if not requested else None
    batches = [[value] for value in requested] if single else buckets
    for bucket in batches:
        if single:
            name = bucket[0]; item = files[name]
            result, status = api.upload(f"accounts/{ACCOUNT}/workers/assets/upload/{name}", (directory / item["path"]).read_bytes(), item["mime"], upload_token=token)
        else:
            parts = [(name, name, files[name]["mime"], base64.b64encode((directory / files[name]["path"]).read_bytes())) for name in bucket]
            data, content_type = multipart(parts)
            result, status = api.upload(f"accounts/{ACCOUNT}/workers/assets/upload?base64=true", data, content_type, upload_token=token)
        if result.get("jwt") and (status == 201 or single and status == 200):
            jwt_payload(result["jwt"]); completion = result["jwt"]
    require(completion is not None, "Asset upload has no completion JWT; no version or deployment was created.")
    config = {key: value for key, value in expected["assetConfig"].items() if key not in ("base_path", "html_handling")}
    for name in ("_headers", "_redirects"):
        path = directory / "client" / name
        if path.exists(): config[name] = path.read_text(encoding="utf8")
    metadata = {"main_module": "entry.js", "compatibility_date": expected["compatibilityDate"], "compatibility_flags": [],
                "cache_options": expected["cacheOptions"], "bindings": expected["bindings"], "assets": {"jwt": completion, "config": config}}
    data, content_type = multipart([("metadata", "metadata.json", "application/json", deploy.json_bytes(metadata)),
                                    ("entry.js", "entry.js", "application/javascript+module", (directory / "bundle/entry.js").read_bytes())])
    result, _ = api.upload(PREFIX + "/versions?bindings_inherit=strict", data, content_type)
    return full_uuid(result.get("id"))


def upload_cli(directory, environment):
    clean = {key: environment[key] for key in ("PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "SYSTEMROOT", "USERPROFILE") if key in environment}
    clean.update(CI="true", CLOUDFLARE_ACCOUNT_ID=ACCOUNT, CLOUDFLARE_API_TOKEN=environment["CLOUDFLARE_API_TOKEN"],
                 CLOUDFLARE_API_BASE_URL="https://api.cloudflare.com/client/v4", WRANGLER_SEND_METRICS="false")
    with tempfile.TemporaryDirectory(prefix="opsdeck-version-result-") as temp:
        output = Path(temp) / "result.jsonl"
        clean["WRANGLER_OUTPUT_FILE_PATH"] = str(output)
        deploy.command(["node", str(deploy.WEBSITE / "node_modules/wrangler/bin/wrangler.js"), "versions", "upload",
                        "--config", str(directory / "wrangler.upload.json"), "--strict", "--no-experimental-auto-create"],
                       clean, cwd=directory, timeout=600, credentials=True)
        deploy.regular(output)
        require(output.stat().st_size <= 1024 * 1024, "Structured version result is oversized.")
        events = [json.loads(line) for line in output.read_text(encoding="utf8").splitlines() if line.strip()]
        versions = [value for value in events if value.get("type") == "version-upload"]
        require(len(versions) == 1, "CLI did not return exactly one explicit staged version.")
        result = versions[0]
        require(result.get("version") == 1 and result.get("worker_name") == WORKER and result.get("worker_name_overridden") is False
                and result.get("wrangler_environment") in (None, ""), "CLI upload target or evidence schema was overridden.")
        return full_uuid(result.get("version_id"))


def verify_public_artifact(directory, artifact):
    expected = []
    for item in artifact["files"]:
        if item["path"].startswith("client/") and item["path"][7:] not in CONTROLS:
            path = "/" if item["path"] == "client/index.html" else "/" + item["path"][7:]
            expected.append((path, item, path == "/"))
    index = next(item for item in artifact["files"] if item["path"] == "client/index.html")
    expected.extend((path, index, True) for path in ("/download?platform=windows&arch=x64", "/guide"))
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(lambda args: public_bytes(args[0], args[1], html=args[2]), expected))
    expected_csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'"
    for item in results:
        path = item["path"]
        cache = ("public, max-age=31536000, immutable" if path.startswith("/assets/") else
                 "public, max-age=86400" if path.startswith(("/brand/", "/product/")) else
                 "public, max-age=60, must-revalidate" if path == "/releases/fallback.json" else "public, max-age=0, must-revalidate")
        require(item["csp"] == expected_csp and item["cacheControl"] == cache, "Live CSP or effective Cache-Control differs from the reviewed contract.")
    return results


def apply_plan(directory, receipt, reviewed, approved_sha, api, environment, result_path, *, public=baseline_public,
               stage_direct=upload_direct, stage_cli=upload_cli, live=deploy.verify_live, public_final=verify_public_artifact):
    require(SHA.fullmatch(approved_sha or "") and fingerprint(reviewed) == approved_sha, "Exact reviewed plan hash is required.")
    require(reviewed.get("schemaVersion") == 1 and reviewed.get("accountId") == ACCOUNT and reviewed.get("worker") == WORKER
            and reviewed.get("hostname") == HOST and reviewed.get("repository") == REPO and reviewed.get("bucket") == BUCKET,
            "Reviewed bootstrap target differs.")
    require(datetime.fromisoformat(reviewed["createdAt"]) <= now() + timedelta(minutes=5)
            and now() < datetime.fromisoformat(reviewed["expiresAt"]) <= datetime.fromisoformat(reviewed["createdAt"]) + timedelta(hours=24),
            "Reviewed plan is stale or has an invalid validity window.")
    require(reviewed["implementationSha256"] == code_identity() and reviewed["artifact"] == receipt, "Reviewed implementation or source artifact changed.")
    require(deploy.read_json(deploy.WEBSITE / "node_modules/wrangler/package.json").get("version") == "4.172.1", "Installed Wrangler differs from the reviewed pinned version.")
    artifact = deploy.verify_artifact(directory)
    require(deploy.digest(directory / "DEPLOYMENT_PLAN.json") == reviewed["artifactPlanSha256"]
            and artifact["sourceCommit"] == reviewed["sourceCommit"] and expected_version(directory, artifact) == reviewed["expectedVersion"], "Reviewed deployment content changed.")
    manifest, _ = asset_manifest(directory)
    require(fingerprint(manifest) == reviewed["assetManifestSha256"] and len(manifest) == reviewed["assetCount"], "Reviewed complete asset manifest changed.")
    before = state(api); verify_baseline(before)
    require(before == reviewed["before"] and public() == reviewed["baselinePublic"], "Production, ownership or public baseline changed since review.")
    result = {"schemaVersion": 1, "success": False, "planSha256": approved_sha, "sourceCommit": artifact["sourceCommit"],
              "priorDeploymentId": before["deployment"]["id"], "priorVersionId": before["activeVersion"]["id"], "phase": "before-upload"}
    result_path.write_bytes(deploy.json_bytes(result))
    try:
        method = reviewed["uploadMethod"]
        require(method in ("strict-cli", "direct-api"), "Explicit reviewed upload method is missing.")
        candidate = stage_cli(directory, environment) if method == "strict-cli" else stage_direct(api, directory, reviewed["expectedVersion"])
        result.update(phase="version-staged", stagedVersionId=full_uuid(candidate)); result_path.write_bytes(deploy.json_bytes(result))
        require(candidate != before["activeVersion"]["id"], "Stage did not return a new version.")
        result["stagedVerification"] = verify_candidate(api, before["scope"]["workerId"], candidate, reviewed["expectedVersion"])
        require(scope(api) == before["scope"] and current_deployment(api) == before["deployment"], "Ownership, nonversioned settings or current production changed during staging.")
        require(version(api, before["scope"]["workerId"], before["activeVersion"]["id"], assets_baseline=True) == before["activeVersion"]
                and public() == reviewed["baselinePublic"], "Prior active version or public source changed before promotion.")
        # Last operation before the single write is the full deployment-ID check.
        require(current_deployment(api) == before["deployment"], "Current deployment changed immediately before promotion.")
        result["phase"] = "promotion-requested"; result_path.write_bytes(deploy.json_bytes(result))
        posted = api.request("POST", PREFIX + "/deployments", body={"strategy": "percentage", "versions": [{"version_id": candidate, "percentage": 100}]}, operation="Promote exact reviewed version")
        expected_deployment = deployment_identity(posted)
        require(expected_deployment["versions"] == [{"version_id": candidate, "percentage": 100}]
                and expected_deployment["id"] != before["deployment"]["id"], "Promotion response did not identify the exact new deployment.")
        result.update(phase="production-readback", deploymentId=expected_deployment["id"]); result_path.write_bytes(deploy.json_bytes(result))
        require(current_deployment(api) == expected_deployment and scope(api) == before["scope"], "Promoted deployment/ownership did not read back unchanged.")
        result["normalOwnershipGuard"] = deploy.inspect_ownership(api)
        require(all(result["normalOwnershipGuard"][key] is True for key in ("domainAlreadyOwned", "workerExists")), "Normal ownership guard did not establish the initialized Worker.")
        verify_candidate(api, before["scope"]["workerId"], candidate, reviewed["expectedVersion"])
        result["publicSourceVerification"] = live(directory, artifact)
        result["publicAssetVerification"] = public_final(directory, artifact)
        result.update(success=True, phase="completed", completedAt=now().isoformat(), releaseCacheHitVerified=False)
    except Exception:
        # An unknown POST result is never retried. Preserve a sanitized state
        # observation for reconciliation; no automatic rollback or deletion.
        try: result["observedDeploymentAfterFailure"] = current_deployment(api)
        except Exception: result["observedDeploymentAfterFailure"] = "unavailable"
        raise
    finally:
        result_path.write_bytes(deploy.json_bytes(result))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("fetch-source", "fetch-plan", "plan", "apply"))
    parser.add_argument("--artifact-id"); parser.add_argument("--artifact-sha256"); parser.add_argument("--source-sha")
    parser.add_argument("--directory", type=Path, required=True); parser.add_argument("--receipt", type=Path)
    parser.add_argument("--review", type=Path); parser.add_argument("--plan-sha256")
    parser.add_argument("--method", choices=("strict-cli", "direct-api")); parser.add_argument("--result", type=Path)
    args = parser.parse_args()
    try:
        require(os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("GITHUB_REPOSITORY") == REPO
                and os.environ.get("GITHUB_REF") == "refs/heads/main", "One-time bootstrap is restricted to the approved main-branch Actions workflow.")
        if args.operation.startswith("fetch-"):
            require(args.receipt is not None, "A source receipt path is required.")
            environment = {key: value for key, value in os.environ.items() if key not in ("CLOUDFLARE_API_TOKEN", "OPSDECK_R2_API_TOKEN") and not key.startswith("R2_")}
            receipt = fetch_artifact(ArtifactGitHub(environment), args.artifact_id, args.directory,
                expected_zip_sha=args.artifact_sha256 if args.operation == "fetch-source" else None,
                expected_source=args.source_sha, approved_plan_sha=args.plan_sha256 if args.operation == "fetch-plan" else None)
            args.receipt.write_bytes(deploy.json_bytes(receipt)); print(json.dumps(receipt)); return 0
        account, token, bucket = deploy.settings(os.environ, authenticated=True)
        require(account == ACCOUNT and bucket == BUCKET, "Bootstrap account/bucket is fixed to the user-approved target.")
        require(args.receipt is not None and args.review is not None, "Reviewed artifact receipt and plan path are required.")
        receipt = deploy.read_json(args.receipt)
        api = Cloudflare(account, token)
        if args.operation == "plan":
            result = prepare_plan(args.directory, receipt, api, args.method)
            args.review.write_bytes(deploy.json_bytes(result))
            print(json.dumps({"readOnly": True, "planSha256": deploy.digest(args.review), "priorDeployment": result["before"]["deployment"],
                              "sourceCommit": result["sourceCommit"], "uploadMethod": result["uploadMethod"]})); return 0
        require(args.result is not None, "An outcome evidence path is required.")
        result = apply_plan(args.directory, receipt, deploy.read_json(args.review), args.plan_sha256, api, os.environ, args.result)
        print(json.dumps({"success": result["success"], "deploymentId": result["deploymentId"], "sourceCommit": result["sourceCommit"], "releaseCacheHitVerified": False})); return 0
    except BootstrapError as error:
        print("Cloudflare bootstrap stopped: " + str(error), file=sys.stderr); return 1
    except Exception as error:
        print(f"Cloudflare bootstrap stopped during {args.operation} ({type(error).__name__}). No raw response, token or JWT was emitted. Review retained phase/identifiers before another attempt.", file=sys.stderr); return 1


if __name__ == "__main__":
    raise SystemExit(main())
