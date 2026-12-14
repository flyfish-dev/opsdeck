#!/usr/bin/env python3
"""Prepare an auditable website artifact, then deploy without taking over hosts.

No credentials are saved or echoed. The default command only prepares a local
artifact. --deploy is the separately authorized CI step after that artifact has
been retained. Domain binding explicitly disables all override behavior.
"""
from __future__ import annotations

import argparse
import copy
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
WEBSITE = ROOT / "website"
WORKER = "opsdeck-web"
HOSTNAME = "opsdeck.flyfish.group"
ZONE_NAME = "flyfish.group"
REPOSITORY = "flyfish-dev/opsdeck"
DEFAULT_BUCKET = "opsdeck-releases"
MARKER = "OPSDECK_SITE_REPOSITORY"
COMMIT = re.compile(r"[0-9a-f]{40}")
IDENTIFIER = re.compile(r"[0-9a-f]{32}")
BUCKET = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]")
MAX_API_BYTES = 2 * 1024 * 1024
SITE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'"
DEMO_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'"


class DeployError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise DeployError(message)


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def regular(path):
    require(path.is_file() and not path.is_symlink(), "Deployment input contains a missing or linked file.")
    require(all(not parent.is_symlink() for parent in path.parents), "Deployment input traverses a symbolic link.")


def read_json(path, maximum=MAX_API_BYTES):
    regular(path)
    require(path.stat().st_size <= maximum, "Deployment metadata exceeds its size bound.")
    try:
        return json.loads(path.read_bytes())
    except (UnicodeError, json.JSONDecodeError) as error:
        raise DeployError("Deployment metadata is not valid JSON.") from error


def settings(environment, *, authenticated):
    account = environment.get("CLOUDFLARE_ACCOUNT_ID", "")
    token = environment.get("CLOUDFLARE_API_TOKEN", "")
    bucket = environment.get("OPSDECK_RELEASE_BUCKET") or DEFAULT_BUCKET
    if authenticated:
        missing = [name for name in ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN") if not environment.get(name)]
        require(not missing, "Missing deployment configuration: " + ", ".join(missing) + ".")
    require(not account or bool(IDENTIFIER.fullmatch(account)), "Invalid format for CLOUDFLARE_ACCOUNT_ID.")
    require(bool(BUCKET.fullmatch(bucket)), "Invalid format for OPSDECK_RELEASE_BUCKET.")
    require(not token or (len(token) <= 4096 and not any(character.isspace() for character in token)), "Invalid format for CLOUDFLARE_API_TOKEN.")
    return account, token, bucket


def manual_assets(client):
    """Return the complete illustrated guide only when its files match its manifest."""
    directory = client / "manual"
    if not directory.exists():
        return None
    for name in ("index.html", "manual.css", "manifest.json"):
        regular(directory / name)
    manifest = read_json(directory / "manifest.json")
    require(isinstance(manifest, dict) and isinstance(manifest.get("sourceSha256"), str)
            and re.fullmatch(r"[0-9a-f]{64}", manifest["sourceSha256"])
            and isinstance(manifest.get("screenshots"), list) and 0 < len(manifest["screenshots"]) <= 200,
            "Illustrated manual manifest is incomplete.")
    records = [("/manual/", "index.html", "text/html"),
               ("/manual/manual.css", "manual.css", "text/css"),
               ("/manual/manifest.json", "manifest.json", "application/json")]
    names = set()
    for item in manifest["screenshots"]:
        require(isinstance(item, dict) and isinstance(item.get("file"), str)
                and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}\.(?:jpg|jpeg|png)", item["file"])
                and item["file"] not in names, "Illustrated manual contains an invalid or duplicate screenshot path.")
        names.add(item["file"])
        path = directory / "images" / item["file"]; regular(path)
        require(type(item.get("size")) is int and item["size"] > 0 and path.stat().st_size == item["size"]
                and digest(path) == item.get("sha256"), "Illustrated manual screenshot differs from its manifest.")
        mime = "image/png" if path.suffix == ".png" else "image/jpeg"
        records.append(("/manual/images/" + item["file"], "images/" + item["file"], mime))
    html = (directory / "index.html").read_text(encoding="utf-8")
    references = re.findall(r'<img\b[^>]*\bsrc="images/([^"<>]+)"', html)
    require(set(references) == names and type(manifest.get("imagePlacements")) is int
            and manifest["imagePlacements"] == len(references),
            "Illustrated manual HTML does not include every reviewed screenshot.")
    expected = {relative for _, relative, _ in records}
    present = set()
    for path in directory.rglob("*"):
        require(not path.is_symlink(), "Illustrated manual contains a symbolic link.")
        if path.is_file(): present.add(path.relative_to(directory).as_posix())
    require(present == expected, "Illustrated manual contains missing or unlisted files.")
    return {"directory": directory, "manifest": manifest, "records": records}


def command(arguments, environment, *, cwd=ROOT, timeout=300, credentials=False):
    clean = dict(environment)
    for key in ("GH_DEBUG", "WRANGLER_LOG", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CF_API_TOKEN", "CF_API_KEY"):
        clean.pop(key, None)
    for key in tuple(clean):
        if key in ("GH_TOKEN", "GITHUB_TOKEN", "OPSDECK_R2_API_TOKEN") or key.startswith("R2_") or (key == "CLOUDFLARE_API_TOKEN" and not credentials):
            clean.pop(key, None)
    clean.update(CI="true", WRANGLER_SEND_METRICS="false", CLOUDFLARE_API_BASE_URL="https://api.cloudflare.com/client/v4")
    try:
        completed = subprocess.run(arguments, cwd=cwd, env=clean, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise DeployError("A deployment tool could not complete; credentials and raw tool output were not emitted.") from error
    require(completed.returncode == 0,
            "A deployment tool failed; review the retained artifact and Cloudflare permissions. Raw output is withheld to protect credentials.")
    return completed.stdout


def validate_base(config):
    require(config.get("name") == WORKER and config.get("main") == "worker/entry.mjs", "Unexpected website Worker identity or entrypoint.")
    require(config.get("workers_dev") is False and config.get("preview_urls") is False, "Only the approved custom domain may be deployed.")
    require(config.get("routes") == [{"pattern": HOSTNAME, "custom_domain": True, "zone_name": ZONE_NAME}], "Website domain configuration changed outside the approved scope.")
    require(config.get("cache") == {"enabled": True}, "Workers Cache must remain enabled.")
    assets = config.get("assets", {})
    require(assets.get("directory") == "dist/client" and assets.get("binding") == "ASSETS"
            and assets.get("not_found_handling") == "single-page-application"
            and assets.get("run_worker_first") == ["/api", "/api/*", "/downloads", "/downloads/*"], "Website asset/API routing differs from the release contract.")
    require(config.get("r2_buckets") == [{"binding": "RELEASE_BUCKET", "bucket_name": DEFAULT_BUCKET}], "Unexpected R2 binding in the base configuration.")
    require(config.get("vars") == {MARKER: REPOSITORY}, "Unexpected website runtime variables.")


def artifact_files(directory):
    result = []
    for path in sorted(directory.rglob("*")):
        require(not path.is_symlink(), "Deployment artifact contains a symbolic link.")
        if not path.is_file():
            continue
        relative = path.relative_to(directory).as_posix()
        require(not any(ord(character) < 32 for character in relative), "Deployment filename contains control characters.")
        require(not (path.name.startswith(".env") or path.name in {".dev.vars", ".npmrc", "credentials.json"}
                     or path.suffix.lower() in {".pem", ".key", ".p12", ".pfx"}), "A sensitive file was found in the public artifact.")
        if relative not in ("DEPLOYMENT_PLAN.json", "SHA256SUMS.txt", "DEPLOYMENT_RESULT.json"):
            result.append({"path": relative, "size": path.stat().st_size, "sha256": digest(path)})
    return result


def prepare_artifact(directory, environment, *, runner=command, website=WEBSITE):
    account, _, bucket = settings(environment, authenticated=False)
    directory = Path(os.path.abspath(directory))
    require(all(not item.is_symlink() for item in (directory, *directory.parents)), "Artifact output must not traverse symbolic links.")
    require(not directory.exists() or not any(directory.iterdir()), "Use a new or empty deployment artifact directory.")
    config = read_json(website / "wrangler.jsonc")
    validate_base(config)
    package = read_json(website / "package.json")
    require(isinstance(package.get("version"), str) and bool(re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", package["version"])), "Website version must be numeric major.minor.patch.")
    source = runner(["git", "rev-parse", "HEAD"], environment, cwd=ROOT).decode("ascii").strip()
    require(bool(COMMIT.fullmatch(source)), "Could not identify the checked-out website source SHA.")
    fallback_path = website / "dist/client/releases/fallback.json"
    fallback = read_json(fallback_path, 4 * 1024 * 1024)
    runner(["node", "--input-type=module", "-e",
        "import{readFile}from'node:fs/promises';import{pathToFileURL}from'node:url';const{validateCatalog}=await import(pathToFileURL(process.argv[1]));validateCatalog(JSON.parse(await readFile(process.argv[2],'utf8')));",
        str(website / "worker/downloads.mjs"), str(fallback_path)], environment)
    require(fallback.get("repository") == REPOSITORY, "Built fallback belongs to a different repository.")
    regular(website / "dist/client/index.html")
    manual_assets(website / "dist/client")
    if (website / "dist/client/demo/index.html").is_file():
        regular(website / "dist/client/_headers")
        require("/demo/*\n  ! Content-Security-Policy\n  Content-Security-Policy: " + DEMO_CSP + "\n"
                in (website / "dist/client/_headers").read_text(encoding="utf-8"),
                "Public practice application must retain its dedicated no-network CSP.")
    for path in (website / "dist/client").rglob("*"):
        require(not path.is_symlink(), "Static website input contains a symbolic link.")
        if path.is_file():
            require(path.stat().st_size <= 25 * 1024 * 1024, "A static asset exceeds the Workers asset size limit.")
    directory.mkdir(parents=True, exist_ok=True)
    shutil.copytree(website / "dist/client", directory / "client")
    (directory / "worker").mkdir()
    for name in ("entry.mjs", "downloads.mjs"):
        regular(website / "worker" / name)
        shutil.copyfile(website / "worker" / name, directory / "worker" / name)
    public_record = {"schemaVersion": 1, "repository": REPOSITORY, "sourceCommit": source,
                     "version": package["version"], "worker": WORKER, "hostname": HOSTNAME,
                     "fallbackTag": fallback["tag"], "fallbackSourceCommit": fallback["sourceCommit"],
                     "fallbackSha256": digest(fallback_path)}
    (directory / "client/__deployment.json").write_bytes(json_bytes(public_record))
    desired = copy.deepcopy(config)
    desired.pop("$schema", None)
    desired["assets"]["directory"] = "client"
    desired["r2_buckets"][0]["bucket_name"] = bucket
    if account:
        desired["account_id"] = account
    desired["vars"]["OPSDECK_SITE_SOURCE_SHA"] = source
    (directory / "wrangler.desired.json").write_bytes(json_bytes(desired))
    upload = copy.deepcopy(desired)
    # Wrangler's non-TTY custom-domain branch forces both override flags true.
    # Keep domains out of that step, then bind using explicit no-override APIs.
    upload["routes"] = []
    (directory / "wrangler.upload.json").write_bytes(json_bytes(upload))
    wrangler = website / "node_modules/wrangler/bin/wrangler.js"
    regular(wrangler)
    runner(["node", str(wrangler), "deploy", "--dry-run", "--config", str(directory / "wrangler.upload.json"),
            "--outdir", str(directory / "bundle")], environment, cwd=website)
    plan = {**public_record, "createdAt": datetime.now(timezone.utc).isoformat(), "bucket": bucket,
            "accountId": account or None, "workflowRunId": environment.get("GITHUB_RUN_ID") or None,
            "workflowRunAttempt": environment.get("GITHUB_RUN_ATTEMPT") or None,
            "workerToolVersion": package.get("devDependencies", {}).get("wrangler"),
            "domainBindingPolicy": "preserve-existing-or-create-without-overrides",
            "files": artifact_files(directory)}
    (directory / "DEPLOYMENT_PLAN.json").write_bytes(json_bytes(plan))
    checksums = [*plan["files"], {"path": "DEPLOYMENT_PLAN.json", "sha256": digest(directory / "DEPLOYMENT_PLAN.json")}]
    (directory / "SHA256SUMS.txt").write_text("".join(f"{item['sha256']}  {item['path']}\n" for item in checksums), encoding="ascii")
    return plan


def verify_artifact(directory):
    directory = Path(os.path.abspath(directory))
    require(all(not item.is_symlink() for item in (directory, *directory.parents)), "Deployment artifact traverses a symbolic link.")
    plan = read_json(directory / "DEPLOYMENT_PLAN.json")
    require(plan.get("repository") == REPOSITORY and plan.get("worker") == WORKER and plan.get("hostname") == HOSTNAME
            and isinstance(plan.get("sourceCommit"), str) and bool(COMMIT.fullmatch(plan["sourceCommit"])), "Deployment artifact identity mismatch.")
    require(isinstance(plan.get("files"), list) and plan["files"] == artifact_files(directory), "Deployment artifact bytes changed after preparation.")
    manual_assets(directory / "client")
    expected = {item["path"]: item["sha256"] for item in plan["files"]}
    expected["DEPLOYMENT_PLAN.json"] = digest(directory / "DEPLOYMENT_PLAN.json")
    regular(directory / "SHA256SUMS.txt")
    actual = {}
    for line in (directory / "SHA256SUMS.txt").read_text(encoding="ascii").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
        require(match is not None and match[2] not in actual, "Invalid deployment checksum list.")
        actual[match[2]] = match[1]
    require(actual == expected, "Deployment checksum set differs from the prepared artifact.")
    desired = read_json(directory / "wrangler.desired.json")
    upload = read_json(directory / "wrangler.upload.json")
    require(desired.get("name") == WORKER and desired.get("main") == "worker/entry.mjs"
            and desired.get("routes") == [{"pattern": HOSTNAME, "custom_domain": True, "zone_name": ZONE_NAME}], "Prepared domain or Worker differs from the approved target.")
    expected_upload = copy.deepcopy(desired); expected_upload["routes"] = []
    require(upload == expected_upload, "Upload configuration attempts to change undeclared fields or domains.")
    require(desired.get("r2_buckets") == [{"binding": "RELEASE_BUCKET", "bucket_name": plan.get("bucket")}], "Prepared R2 binding mismatch.")
    require(desired.get("account_id") == plan.get("accountId") and desired.get("vars") == {
        MARKER: REPOSITORY, "OPSDECK_SITE_SOURCE_SHA": plan["sourceCommit"]}, "Prepared account or source identity mismatch.")
    base = copy.deepcopy(desired)
    base["assets"]["directory"] = "dist/client"
    base["r2_buckets"][0]["bucket_name"] = DEFAULT_BUCKET
    base["vars"].pop("OPSDECK_SITE_SOURCE_SHA")
    validate_base(base)
    return plan


class Cloudflare:
    def __init__(self, account, token):
        self.account, self.token = account, token
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, request, file_pointer, code, message, headers, new_url):
                return None
        self.opener = urllib.request.build_opener(NoRedirect())

    def request(self, method, path, *, body=None, missing_ok=False, operation="Cloudflare operation"):
        require(path.startswith((f"accounts/{self.account}/", "zones?", "zones/")) and ".." not in path, "Cloudflare request is outside the deployment scope.")
        request = urllib.request.Request("https://api.cloudflare.com/client/v4/" + path, method=method,
            headers={"Authorization": f"Bearer {self.token}", "Accept": "application/json", "Content-Type": "application/json"},
            data=json_bytes(body) if body is not None else None)
        try:
            with self.opener.open(request, timeout=30) as response:
                data = response.read(MAX_API_BYTES + 1)
            require(len(data) <= MAX_API_BYTES, operation + " exceeded its response bound.")
            result = json.loads(data)
            require(isinstance(result, dict) and result.get("success") is True and "result" in result,
                    operation + " was not accepted; verify the documented token permissions.")
            if isinstance(result["result"], list) and result.get("result_info"):
                info = result["result_info"]
                require(isinstance(info, dict) and info.get("page", 1) == 1
                        and isinstance(info.get("total_pages", 1), int) and info.get("total_pages", 1) <= 1
                        and isinstance(info.get("total_count", len(result["result"])), int)
                        and info.get("total_count", len(result["result"])) == len(result["result"]),
                        operation + " returned an incomplete page; deployment stopped before changing ownership.")
            return result["result"]
        except urllib.error.HTTPError as error:
            status = error.code; error.close()
            if missing_ok and status == 404:
                return None
            raise DeployError(f"{operation} failed (HTTP {status}); check the documented permission for this operation. No token values were logged.") from None
        except (OSError, urllib.error.URLError, UnicodeError, json.JSONDecodeError):
            raise DeployError(operation + " could not be read safely; no response body or credentials were logged.") from None

    def get(self, path, **options):
        return self.request("GET", path, **options)


def matching_host(pattern):
    require(isinstance(pattern, str) and len(pattern) < 2000, "Invalid existing Worker route pattern.")
    value = re.sub(r"^https?://", "", pattern)
    host = value.split("/", 1)[0].lower()
    return fnmatch.fnmatchcase(HOSTNAME, host)


def inspect_ownership(api):
    query = urllib.parse.urlencode({"name": ZONE_NAME, "account.id": api.account, "status": "active", "per_page": 50})
    zones = api.get("zones?" + query, operation="Zone ownership lookup")
    require(isinstance(zones, list) and len(zones) == 1, "The active flyfish.group zone was not uniquely found in CLOUDFLARE_ACCOUNT_ID.")
    zone = zones[0]
    require(zone.get("name") == ZONE_NAME and zone.get("status") == "active" and zone.get("account", {}).get("id") == api.account
            and isinstance(zone.get("id"), str) and bool(IDENTIFIER.fullmatch(zone["id"])), "The configured Cloudflare account does not own the required active zone.")
    zone_id = zone["id"]
    base = f"accounts/{api.account}/workers/domains"
    target = api.get(base + "?" + urllib.parse.urlencode({"hostname": HOSTNAME, "per_page": 100}), operation="Custom-domain ownership lookup")
    own = api.get(base + "?" + urllib.parse.urlencode({"service": WORKER, "per_page": 100}), operation="Existing Worker domain lookup")
    require(isinstance(target, list) and len(target) <= 1 and isinstance(own, list) and len(own) < 100,
            "Custom-domain ownership response was incomplete or ambiguous.")
    require(all(item.get("hostname") == HOSTNAME and item.get("service") == WORKER and item.get("zone_id") == zone_id
                and item.get("enabled") is True and item.get("previews_enabled") is False
                and item.get("environment", "production") == "production" for item in target),
            "opsdeck.flyfish.group belongs to a different Worker/domain scope; it was not overwritten.")
    require(len(own) == len(target) and all(item.get("hostname") == HOSTNAME and item.get("service") == WORKER and item.get("zone_id") == zone_id for item in own),
            "opsdeck-web is also serving another custom domain; deployment stopped to preserve it.")
    routes = api.get(f"zones/{zone_id}/workers/routes", operation="Existing Worker route lookup")
    require(isinstance(routes, list) and len(routes) < 10000, "Existing Worker routes could not be fully checked.")
    for route in routes:
        matches = matching_host(route.get("pattern"))
        require(not matches or route.get("script") == WORKER, "An existing route controls the requested hostname; it was not overwritten.")
        route_host = re.sub(r"^https?://", "", route["pattern"]).split("/", 1)[0].lower()
        require(route.get("script") != WORKER or route_host == HOSTNAME, "opsdeck-web already serves another route; deployment stopped to preserve it.")
    dns = api.get(f"zones/{zone_id}/dns_records?" + urllib.parse.urlencode({"name": HOSTNAME, "per_page": 100}), operation="Existing hostname DNS lookup")
    require(isinstance(dns, list) and len(dns) < 100 and all(item.get("name") == HOSTNAME for item in dns), "Hostname DNS ownership could not be fully checked.")
    require(bool(target) or not any(item.get("type") in ("A", "AAAA", "CNAME") for item in dns),
            "An existing DNS origin uses opsdeck.flyfish.group; it was not replaced.")
    current = api.get(f"accounts/{api.account}/workers/scripts/{WORKER}/settings", missing_ok=True, operation="Existing Worker identity lookup")
    if current is not None:
        require(isinstance(current, dict) and isinstance(current.get("bindings"), list)
                and any(item.get("name") == MARKER and item.get("type") == "plain_text" and item.get("text") == REPOSITORY for item in current["bindings"]),
                "An existing opsdeck-web Worker has no matching repository marker; its code was not replaced.")
        # A Worker is account-scoped and can serve routes in other zones. This
        # is the account-wide endpoint used by the pinned Wrangler's own remote
        # trigger reader; checking only this zone would miss those consumers.
        deployed_routes = api.get(f"accounts/{api.account}/workers/services/{WORKER}/environments/production/routes?show_zonename=true",
                                  operation="Read existing Worker routes across zones")
        require(isinstance(deployed_routes, list), "Existing Worker routes across zones could not be read.")
        for route in deployed_routes:
            pattern = route.get("pattern")
            matching_host(pattern)  # Also validates the response field.
            route_host = re.sub(r"^https?://", "", pattern).split("/", 1)[0].lower()
            require(route_host == HOSTNAME and (route.get("zone_id") == zone_id or route.get("zone_name") == ZONE_NAME),
                    "opsdeck-web also serves a route outside the approved hostname/zone; its code was not replaced.")
    require(not target or current is not None, "An existing custom domain refers to an unreadable Worker; deployment stopped.")
    return {"zoneId": zone_id, "domainAlreadyOwned": bool(target), "workerExists": current is not None}


def private_bucket(api, name):
    path = f"accounts/{api.account}/r2/buckets/{name}"
    value = api.get(path, missing_ok=True, operation="R2 bucket lookup (Workers R2 Storage Read)")
    created = False
    if value is None:
        api.request("POST", f"accounts/{api.account}/r2/buckets", body={"name": name},
                    operation="Create missing R2 bucket (Workers R2 Storage Write)")
        created = True
        value = api.get(path, operation="Read back created R2 bucket")
    require(isinstance(value, dict) and value.get("name") == name and value.get("jurisdiction", "default") in ("default", None),
            "R2 bucket identity or jurisdiction does not match the deployment configuration.")
    managed = api.get(path + "/domains/managed", operation="Check private R2 managed-domain policy")
    custom = api.get(path + "/domains/custom", operation="Check private R2 custom-domain policy")
    require(isinstance(managed, dict) and managed.get("enabled") is False, "OPSDECK_RELEASE_BUCKET has public r2.dev access; select a private bucket.")
    require(isinstance(custom, dict) and isinstance(custom.get("domains"), list)
            and all(item.get("enabled") is False for item in custom["domains"]),
            "OPSDECK_RELEASE_BUCKET has a public custom domain; select a private bucket.")
    return created


def bind_domain(api, ownership):
    if ownership["domainAlreadyOwned"]:
        return
    origins = [{"hostname": HOSTNAME, "zone_id": ownership["zoneId"], "enabled": True, "previews_enabled": False}]
    # This is the same endpoint/options used by the pinned official Wrangler
    # custom-domain publisher, with its non-interactive override behavior removed.
    api.request("PUT", f"accounts/{api.account}/workers/scripts/{WORKER}/domains/records", body={
        "override_scope": False, "override_existing_origin": False, "override_existing_dns_record": False, "origins": origins,
    }, operation="Bind approved custom domain without replacing existing origins")


def verify_live(directory, plan, *, opener=None, wait=time.sleep):
    opener = opener or urllib.request.build_opener()
    expected = (directory / "client/__deployment.json").read_bytes()
    public_headers = {
        "Accept-Encoding": "identity",
        "User-Agent": "OpsDeck-deployment-verification/1.0 (+https://github.com/flyfish-dev/opsdeck)",
    }
    for attempt in range(6):
        if attempt:
            wait(10)
        try:
            request = urllib.request.Request(f"https://{HOSTNAME}/__deployment.json", headers={**public_headers, "Cache-Control": "no-cache"})
            with opener.open(request, timeout=20) as response:
                data = response.read(len(expected) + 1)
                final_url = response.geturl()
            if final_url == f"https://{HOSTNAME}/__deployment.json" and data == expected:
                break
        except (OSError, urllib.error.URLError):
            continue
    else:
        raise DeployError("Cloudflare accepted the deployment, but HTTPS/DNS/certificate propagation or source-SHA read-back is not yet verified.")
    request = urllib.request.Request(f"https://{HOSTNAME}/releases/fallback.json", headers=public_headers)
    with opener.open(request, timeout=30) as response:
        data = response.read(4 * 1024 * 1024 + 1)
        require(response.geturl() == f"https://{HOSTNAME}/releases/fallback.json", "Public fallback unexpectedly redirected.")
    require(hashlib.sha256(data).hexdigest() == plan["fallbackSha256"], "Public fallback catalog does not match the verified build artifact.")
    def read_exact_html(request, expected_html, response_error, bytes_error, *, csp=None):
        # Allow a brief HTML mismatch after the source marker was verified.
        # Retry only a byte mismatch: redirects, status, MIME and CSP failures
        # remain immediate failures, and every successful byte must be exact.
        for attempt in range(6):
            if attempt:
                wait(10)
            with opener.open(request, timeout=30) as response:
                require(response.geturl() == request.full_url and response.status == 200
                        and "text/html" in response.headers.get("Content-Type", ""), response_error)
                if csp is not None:
                    require(response.headers.get("Content-Security-Policy") == csp,
                            "Public practice application does not have its exact no-network CSP.")
                if response.read(len(expected_html) + 1) == expected_html:
                    return
        raise DeployError(bytes_error)
    # Request the original asset representation. Cloudflare can append its own
    # detection/analytics scripts to navigation HTML; XHR returns the retained
    # static bytes without relaxing source identity or the exact-byte check.
    request = urllib.request.Request(f"https://{HOSTNAME}/", headers={
        **public_headers,
        "Accept": "text/html,application/json;q=0.9",
        "X-Requested-With": "XMLHttpRequest",
    })
    read_exact_html(request, (directory / "client/index.html").read_bytes(),
                    "The public website did not serve its own HTML entrypoint.",
                    "Public HTML differs from the retained website build.")
    verified = {"httpsSourceCommitVerified": True, "fallbackSha256Verified": True,
                "htmlBytesVerified": True, "htmlVerificationRepresentation": "xmlhttprequest",
                "releaseCacheHitVerified": False}
    demo_html = directory / "client/demo/index.html"
    if demo_html.is_file():
        request = urllib.request.Request(f"https://{HOSTNAME}/demo/", headers={
            **public_headers, "Accept": "text/html", "X-Requested-With": "XMLHttpRequest",
        })
        read_exact_html(request, demo_html.read_bytes(),
                        "Public practice application did not serve its own HTML entrypoint.",
                        "Public practice HTML differs from the retained build.", csp=DEMO_CSP)
        verified.update(publicDemoHtmlBytesVerified=True, publicDemoNetworkBlockedByCsp=True)
    manual = manual_assets(directory / "client")
    if manual:
        def read_manual(record):
            public_path, relative, mime = record
            headers = {**public_headers, "Accept": mime}
            if mime == "text/html": headers["X-Requested-With"] = "XMLHttpRequest"
            url = f"https://{HOSTNAME}" + public_path
            expected = (manual["directory"] / relative).read_bytes()
            with opener.open(urllib.request.Request(url, headers=headers), timeout=30) as response:
                require(response.geturl() == url and response.status == 200
                        and response.headers.get("Content-Type", "").split(";", 1)[0].strip() == mime,
                        "Public illustrated manual returned a redirect, status or content type mismatch: " + public_path)
                require(response.read(len(expected) + 1) == expected,
                        "Public illustrated manual bytes differ from the retained artifact: " + public_path)
                require(response.headers.get("Content-Security-Policy") == SITE_CSP,
                        "Public illustrated manual does not retain the main-site CSP: " + public_path)
            return {"path": public_path, "size": len(expected), "sha256": hashlib.sha256(expected).hexdigest()}
        with ThreadPoolExecutor(max_workers=4) as pool:
            verified["publicManualFiles"] = list(pool.map(read_manual, manual["records"]))
        verified.update(publicManualBytesVerified=True,
                        publicManualScreenshotCount=len(manual["manifest"]["screenshots"]),
                        publicManualSourceSha256=manual["manifest"]["sourceSha256"])
    return verified


def deploy_artifact(directory, environment, *, api_factory=Cloudflare, runner=command, live=verify_live):
    directory = Path(directory).absolute()
    plan = verify_artifact(directory)
    account, token, bucket = settings(environment, authenticated=True)
    require(plan.get("accountId") == account and plan.get("bucket") == bucket,
            "Deployment account/bucket settings differ from the retained artifact; prepare a new reviewable artifact.")
    api = api_factory(account, token)
    ownership = inspect_ownership(api)
    created = private_bucket(api, bucket)
    # Check again after any provisioning, before changing Worker code.
    ownership = inspect_ownership(api)
    verify_artifact(directory)
    runner(["node", str(WEBSITE / "node_modules/wrangler/bin/wrangler.js"), "deploy", "--config", str(directory / "wrangler.upload.json")],
           environment, cwd=WEBSITE, timeout=600, credentials=True)
    bind_domain(api, ownership)
    confirmed = inspect_ownership(api)
    require(confirmed["domainAlreadyOwned"] and confirmed["workerExists"], "Cloudflare custom-domain/Worker binding could not be read back.")
    live_checks = live(directory, plan)
    result = {"schemaVersion": 1, "success": True, "worker": WORKER, "url": f"https://{HOSTNAME}", "sourceCommit": plan["sourceCommit"],
              "fallbackTag": plan["fallbackTag"], "bucketCreated": created, "accountId": account,
              "artifactPlanSha256": digest(directory / "DEPLOYMENT_PLAN.json"), **live_checks}
    (directory / "DEPLOYMENT_RESULT.json").write_bytes(json_bytes(result))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="Retained deployment artifact directory")
    parser.add_argument("--deploy", action="store_true", help="Deploy the already prepared and retained artifact")
    arguments = parser.parse_args()
    environment = dict(os.environ)
    try:
        if arguments.deploy:
            result = deploy_artifact(arguments.output, environment)
            print(json.dumps(result))
            if environment.get("GITHUB_STEP_SUMMARY"):
                with open(environment["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
                    summary.write(f"\n## OpsDeck website deployed\n\n- URL: https://{HOSTNAME}\n- Website source: `{result['sourceCommit']}`\n"
                                  f"- Verified fallback: `{result['fallbackTag']}`\n- Public source SHA and fallback SHA-256 read back successfully.\n"
                                  "- Release mirroring and full download/cache-HIT acceptance remain separate jobs.\n")
        else:
            result = prepare_artifact(arguments.output, environment)
            print(json.dumps({"prepared": True, "sourceCommit": result["sourceCommit"], "fallbackTag": result["fallbackTag"],
                              "worker": WORKER, "hostname": HOSTNAME, "bucket": result["bucket"], "fileCount": len(result["files"])}))
        return 0
    except DeployError as error:
        print(f"Website deployment blocked: {error}", file=sys.stderr)
        if arguments.deploy and arguments.output.is_dir():
            (arguments.output / "DEPLOYMENT_RESULT.json").write_bytes(json_bytes({"success": False, "error": str(error)}))
        return 1
    except Exception:
        message = "Website deployment failed; raw exception details were withheld to protect credentials. The retained artifact is available for diagnosis."
        print(message, file=sys.stderr)
        if arguments.deploy and arguments.output.is_dir():
            (arguments.output / "DEPLOYMENT_RESULT.json").write_bytes(json_bytes({"success": False, "error": message}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
