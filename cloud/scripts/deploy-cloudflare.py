#!/usr/bin/env python3
"""Retain a source-bound private cloud artifact before a guarded deployment.

Only the independent opsdeck-cloud Worker, its custom domain and its private
bucket are in scope. Never changes token permissions, DNS origins, public bucket
settings, release storage or the website Worker. Raw tool/API output is withheld.
"""
from __future__ import annotations

import argparse
import copy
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
CLOUD = ROOT / "cloud"
ACCOUNT = "0602f2b38062606e1a22971acaccd4ee"
REPOSITORY, WORKER = "flyfish-dev/opsdeck", "opsdeck-cloud"
HOST, ZONE, BUCKET = "sync.opsdeck.flyfish.group", "flyfish.group", "opsdeck-cloud-data"
MARKER, SOURCE = "OPSDECK_CLOUD_REPOSITORY", "OPSDECK_CLOUD_SOURCE_SHA"
SHA = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
MAX_API_BYTES = 2 * 1024 * 1024


class DeployError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise DeployError(message)


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")


def regular(path):
    require(path.is_file() and not path.is_symlink() and all(not p.is_symlink() for p in path.parents), "Artifact has a missing or linked file.")


def read_json(path):
    regular(path)
    require(path.stat().st_size <= MAX_API_BYTES, "Metadata is too large.")
    try:
        return json.loads(path.read_bytes())
    except (UnicodeError, json.JSONDecodeError):
        raise DeployError("Metadata is not valid JSON.") from None


def digest(path):
    regular(path)
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def settings(environment, authenticated=False):
    require(environment.get("CLOUDFLARE_ACCOUNT_ID", ACCOUNT) == ACCOUNT, "Cloud deployment account is fixed to the reviewed account.")
    token = environment.get("CLOUDFLARE_API_TOKEN", "")
    require(not authenticated or bool(token), "Missing CLOUDFLARE_API_TOKEN.")
    require(not token or len(token) <= 4096 and not any(x.isspace() for x in token), "Invalid Cloudflare token format.")
    return token


def command(arguments, environment, *, cwd=CLOUD, credentials=False, timeout=300):
    clean = {key: value for key, value in environment.items() if not any(part in key.upper() for part in ("TOKEN", "SECRET", "PASSWORD"))
             and not key.startswith("WRANGLER_") and key not in ("CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CF_API_KEY", "CLOUDFLARE_ENV")}
    clean.update(CI="true", WRANGLER_SEND_METRICS="false", CLOUDFLARE_ACCOUNT_ID=ACCOUNT,
                 CLOUDFLARE_API_BASE_URL="https://api.cloudflare.com/client/v4")
    if credentials:
        clean["CLOUDFLARE_API_TOKEN"] = settings(environment, True)
    try:
        result = subprocess.run(arguments, cwd=cwd, env=clean, capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise DeployError("Deployment tool did not complete; raw output was withheld.") from None
    require(result.returncode == 0, "Deployment tool failed; inspect target permissions and retained plan. Raw output was withheld.")
    return result.stdout


def base_configuration():
    return {"$schema": "node_modules/wrangler/config-schema.json", "name": WORKER, "main": "worker/index.mjs",
            "compatibility_date": "2026-12-12", "workers_dev": False, "preview_urls": False, "cache": {"enabled": False},
            "r2_buckets": [{"binding": "CLOUD_DATA", "bucket_name": BUCKET}],
            "durable_objects": {"bindings": [{"name": "VAULTS", "class_name": "CloudVault"}]},
            "migrations": [{"tag": "v1", "new_sqlite_classes": ["CloudVault"]}],
            "routes": [{"pattern": HOST, "custom_domain": True, "zone_name": ZONE}], "vars": {MARKER: REPOSITORY}}


def validate_registry(value):
    require(isinstance(value, dict) and set(value) == {"schema", "vaults"} and type(value["schema"]) is int and value["schema"] == 1
            and isinstance(value["vaults"], dict) and len(value["vaults"]) <= 1000, "Invalid public invitation registry.")
    for key, record in value["vaults"].items():
        require(isinstance(key, str) and re.fullmatch(r"[0-9a-f]{32}", key) and isinstance(record, dict)
                and set(record) == {"invitationHash", "quotaBytes"} and isinstance(record["invitationHash"], str)
                and HEX64.fullmatch(record["invitationHash"]) and type(record["quotaBytes"]) is int
                and 28 <= record["quotaBytes"] <= 2147483648, "Registry may contain only vault IDs, invitation hashes and bounded quotas.")


def files(directory):
    output = []
    for path in sorted(directory.rglob("*")):
        require(not path.is_symlink(), "Artifact contains a symbolic link.")
        relative = path.relative_to(directory).as_posix()
        if not path.is_file() or relative in {"DEPLOYMENT_PLAN.json", "DEPLOYMENT_RESULT.json", "PREFLIGHT.json"}:
            continue
        require(not path.name.startswith(".env") and path.suffix.lower() not in (".pem", ".key", ".p12", ".pfx")
                and path.name not in (".dev.vars", "credentials.json", ".npmrc"), "Artifact contains a sensitive file.")
        require(not any(ord(x) < 32 for x in relative), "Artifact has an invalid filename.")
        output.append({"path": relative, "size": path.stat().st_size, "sha256": digest(path)})
    return output


def prepare(directory, environment, *, runner=command):
    settings(environment)
    directory = Path(os.path.abspath(directory))
    require(all(not p.is_symlink() for p in (directory, *directory.parents)) and (not directory.exists() or not any(directory.iterdir())), "Use a new, empty, unlinked artifact directory.")
    config = read_json(CLOUD / "wrangler.jsonc")
    require(config == base_configuration(), "Cloud Worker configuration differs from its fixed private deployment scope.")
    registry = read_json(CLOUD / "vaults.json"); validate_registry(registry)
    source = runner(["git", "rev-parse", "HEAD"], environment, cwd=ROOT).decode("ascii").strip()
    require(SHA.fullmatch(source), "Source commit could not be identified.")
    clean = not runner(["git", "status", "--porcelain", "--untracked-files=all", "--", "cloud", ".github/workflows/cloud-deploy.yml"], environment, cwd=ROOT).strip()
    directory.mkdir(parents=True, exist_ok=True); (directory / "worker").mkdir()
    for name in ("index.mjs", "protocol.mjs", "vault.mjs"):
        regular(CLOUD / "worker" / name); shutil.copyfile(CLOUD / "worker" / name, directory / "worker" / name)
    shutil.copyfile(CLOUD / "vaults.json", directory / "vaults.json")
    desired = copy.deepcopy(config); desired.pop("$schema"); desired["account_id"] = ACCOUNT; desired["vars"][SOURCE] = source
    (directory / "wrangler.desired.json").write_bytes(encoded(desired))
    upload = copy.deepcopy(desired); upload["routes"] = []
    (directory / "wrangler.upload.json").write_bytes(encoded(upload))
    runner(["node", str(CLOUD / "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--config", str(directory / "wrangler.upload.json"), "--outdir", str(directory / "bundle")], environment)
    plan = {"schemaVersion": 1, "repository": REPOSITORY, "sourceCommit": source, "sourceTreeClean": clean,
            "accountId": ACCOUNT, "worker": WORKER, "hostname": HOST, "bucket": BUCKET, "protocol": 1,
            "createdAt": datetime.now(timezone.utc).isoformat(), "workflowRunId": environment.get("GITHUB_RUN_ID"),
            "vaultCount": len(registry["vaults"]), "domainBindingPolicy": "no-overrides", "files": files(directory)}
    (directory / "DEPLOYMENT_PLAN.json").write_bytes(encoded(plan))
    return plan


def verify(directory):
    directory = Path(os.path.abspath(directory))
    require(all(not p.is_symlink() for p in (directory, *directory.parents)), "Artifact directory is linked.")
    plan = read_json(directory / "DEPLOYMENT_PLAN.json")
    require(plan.get("schemaVersion") == 1 and plan.get("repository") == REPOSITORY and plan.get("accountId") == ACCOUNT
            and plan.get("worker") == WORKER and plan.get("hostname") == HOST and plan.get("bucket") == BUCKET
            and isinstance(plan.get("sourceCommit"), str) and SHA.fullmatch(plan["sourceCommit"]), "Artifact identity differs from the fixed cloud target.")
    require(plan.get("files") == files(directory), "Artifact changed after preparation.")
    desired = base_configuration(); desired.pop("$schema"); desired["account_id"] = ACCOUNT; desired["vars"][SOURCE] = plan["sourceCommit"]
    require(read_json(directory / "wrangler.desired.json") == desired, "Artifact changes the cloud deployment scope.")
    desired["routes"] = []
    require(read_json(directory / "wrangler.upload.json") == desired, "Upload must not override a hostname or DNS origin.")
    validate_registry(read_json(directory / "vaults.json"))
    return plan


class Cloudflare:
    def __init__(self, token):
        self.token = token
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        self.opener = urllib.request.build_opener(NoRedirect())

    def request(self, method, path, *, body=None, missing_ok=False):
        require(path.startswith((f"accounts/{ACCOUNT}/", "zones?", "zones/")) and ".." not in path, "Cloudflare request is outside the reviewed account scope.")
        request = urllib.request.Request("https://api.cloudflare.com/client/v4/" + path, method=method,
            headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json", "Accept": "application/json"},
            data=encoded(body) if body is not None else None)
        try:
            with self.opener.open(request, timeout=30) as response:
                raw = response.read(MAX_API_BYTES + 1)
            require(len(raw) <= MAX_API_BYTES, "Cloudflare response exceeds its size bound.")
            value = json.loads(raw)
            require(isinstance(value, dict) and value.get("success") is True and "result" in value, "Cloudflare did not confirm this operation.")
            if isinstance(value["result"], list) and value.get("result_info"):
                info = value["result_info"]
                require(info.get("page", 1) == 1 and info.get("total_pages", 1) <= 1
                        and info.get("total_count", len(value["result"])) == len(value["result"]), "Cloudflare returned an incomplete ownership listing.")
            return value["result"]
        except urllib.error.HTTPError as error:
            status = error.code; error.close()
            if missing_ok and status == 404: return None
            raise DeployError(f"Cloudflare {method} {path.split('?')[0]} failed (HTTP {status}). Check existing target permissions; no credentials or response body were logged.") from None
        except (OSError, urllib.error.URLError, UnicodeError, json.JSONDecodeError):
            raise DeployError("Cloudflare response could not be safely verified; no credentials or response body were logged.") from None

    def get(self, path, **kwargs):
        return self.request("GET", path, **kwargs)


def host_pattern(pattern):
    require(isinstance(pattern, str) and len(pattern) < 2000, "Invalid Worker route ownership response.")
    return re.sub(r"^https?://", "", pattern).split("/", 1)[0].lower()


def inspect_ownership(api):
    zones = api.get("zones?" + urllib.parse.urlencode({"name": ZONE, "account.id": ACCOUNT, "status": "active", "per_page": 50}))
    require(isinstance(zones, list) and len(zones) == 1 and zones[0].get("name") == ZONE and zones[0].get("status") == "active"
            and zones[0].get("account", {}).get("id") == ACCOUNT and re.fullmatch(r"[0-9a-f]{32}", zones[0].get("id", "")), "The fixed account does not uniquely own the active zone.")
    zone = zones[0]["id"]; base = f"accounts/{ACCOUNT}/workers/domains?"
    target = api.get(base + urllib.parse.urlencode({"hostname": HOST, "per_page": 100}))
    own = api.get(base + urllib.parse.urlencode({"service": WORKER, "per_page": 100}))
    require(isinstance(target, list) and isinstance(own, list) and len(target) <= 1 and own == target, "Worker or domain has other consumers; nothing was replaced.")
    for item in target:
        require(item.get("hostname") == HOST and item.get("service") == WORKER and item.get("zone_id") == zone
                and item.get("enabled") is True and item.get("previews_enabled") is False and item.get("environment", "production") == "production", "Existing domain is not owned by this cloud service.")
    routes = api.get(f"zones/{zone}/workers/routes")
    require(isinstance(routes, list) and len(routes) < 10000, "Worker routes could not be completely inspected.")
    for item in routes:
        host = host_pattern(item.get("pattern"))
        require(not fnmatch.fnmatchcase(HOST, host) or item.get("script") == WORKER, "A different Worker route controls the cloud hostname.")
        require(item.get("script") != WORKER or host == HOST, "Cloud Worker serves an unrelated hostname.")
    dns = api.get(f"zones/{zone}/dns_records?" + urllib.parse.urlencode({"name": HOST, "per_page": 100}))
    require(isinstance(dns, list) and len(dns) < 100 and all(item.get("name") == HOST for item in dns), "DNS ownership response is incomplete.")
    require(target or not any(item.get("type") in ("A", "AAAA", "CNAME") for item in dns), "Existing DNS origin must not be replaced.")
    worker = api.get(f"accounts/{ACCOUNT}/workers/scripts/{WORKER}/settings", missing_ok=True)
    source = None
    if worker is not None:
        bindings = worker.get("bindings") if isinstance(worker, dict) else None
        require(isinstance(bindings, list), "Worker settings could not be verified.")
        by_name = {item.get("name"): item for item in bindings}
        require(len(by_name) == len(bindings) and set(by_name) == {MARKER, SOURCE, "CLOUD_DATA", "VAULTS"}
                and by_name[MARKER].get("type") == "plain_text" and by_name[MARKER].get("text") == REPOSITORY
                and by_name["CLOUD_DATA"].get("type") == "r2_bucket" and by_name["CLOUD_DATA"].get("bucket_name") == BUCKET
                and by_name["VAULTS"].get("type") == "durable_object_namespace" and by_name["VAULTS"].get("class_name") == "CloudVault"
                and by_name["VAULTS"].get("script_name") in (None, WORKER) and by_name["VAULTS"].get("environment") in (None, "production")
                and isinstance(by_name["VAULTS"].get("namespace_id"), str) and bool(by_name["VAULTS"]["namespace_id"]),
                "Existing Worker lacks the exact independent cloud bindings and repository marker.")
        source = by_name[SOURCE].get("text")
        require(by_name[SOURCE].get("type") == "plain_text" and isinstance(source, str) and SHA.fullmatch(source), "Existing Worker source marker is invalid.")
        across = api.get(f"accounts/{ACCOUNT}/workers/services/{WORKER}/environments/production/routes?show_zonename=true")
        require(isinstance(across, list), "Cross-zone Worker routes could not be inspected.")
        for item in across:
            require(host_pattern(item.get("pattern")) == HOST and (item.get("zone_id") == zone or item.get("zone_name") == ZONE), "Cloud Worker also serves another zone or hostname.")
    require(not target or worker is not None, "Existing domain points to an unreadable Worker.")
    return {"zoneId": zone, "domainAlreadyOwned": bool(target), "workerExists": worker is not None, "sourceCommit": source}


def private_bucket(api):
    path = f"accounts/{ACCOUNT}/r2/buckets/{BUCKET}"
    bucket = api.get(path, missing_ok=True)
    if bucket is None:
        return {"exists": False, "private": None, "created": False}
    require(isinstance(bucket, dict) and bucket.get("name") == BUCKET and bucket.get("jurisdiction", "default") in ("default", None), "Private cloud bucket identity differs.")
    managed = api.get(path + "/domains/managed"); custom = api.get(path + "/domains/custom")
    require(isinstance(managed, dict) and managed.get("enabled") is False and isinstance(custom, dict)
            and isinstance(custom.get("domains"), list) and all(item.get("enabled") is False for item in custom["domains"]),
            "Cloud data bucket has public access. Deployment stops without changing its settings.")
    return {"exists": True, "private": True, "created": False}


def verify_live(*, opener=None, wait=time.sleep):
    if opener is None:
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs): return None
        opener = urllib.request.build_opener(NoRedirect()).open
    url = f"https://{HOST}/v1/health"
    for attempt in range(6):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "OpsDeck-cloud-deployment/1.0", "Accept": "application/json", "Accept-Encoding": "identity"})
            with opener(request, timeout=15) as response:
                require(response.geturl() == url and response.status == 200 and response.headers.get("Cache-Control") == "no-store"
                        and response.headers.get("Access-Control-Allow-Origin") is None, "Cloud health HTTPS/response policy mismatch.")
                data = response.read(4097)
            require(len(data) <= 4096 and json.loads(data) == {"protocol": 1, "service": WORKER}, "Cloud health response differs from protocol v1.")
            return {"health": "passed", "publicDataAccess": "not_tested_by_health"}
        except (OSError, urllib.error.URLError, UnicodeError, json.JSONDecodeError, DeployError):
            if attempt == 5: raise DeployError("Cloud HTTPS health did not match the exact service contract.") from None
            wait(2)


def deploy(directory, environment, *, api_factory=Cloudflare, runner=command, live=verify_live):
    directory = Path(directory); plan = verify(directory)
    require(plan.get("sourceTreeClean") is True and environment.get("GITHUB_REPOSITORY") == REPOSITORY
            and environment.get("GITHUB_REF") == "refs/heads/main" and environment.get("GITHUB_EVENT_NAME") in ("push", "workflow_dispatch")
            and environment.get("GITHUB_SHA") == plan["sourceCommit"], "Deployment requires the retained clean main artifact from its exact trusted CI source.")
    api = api_factory(settings(environment, True))
    inspect_ownership(api); bucket = private_bucket(api)
    require(bucket["exists"], "The approved private cloud bucket must already exist. No bucket was created and no permissions were changed.")
    ownership = inspect_ownership(api); verify(directory)
    runner(["node", str(CLOUD / "node_modules/wrangler/bin/wrangler.js"), "deploy", "--config", str(directory / "wrangler.upload.json")], environment, credentials=True, timeout=600)
    if not ownership["domainAlreadyOwned"]:
        api.request("PUT", f"accounts/{ACCOUNT}/workers/scripts/{WORKER}/domains/records", body={
            "override_scope": False, "override_existing_origin": False, "override_existing_dns_record": False,
            "origins": [{"hostname": HOST, "zone_id": ownership["zoneId"], "enabled": True, "previews_enabled": False}]})
    final = inspect_ownership(api); private_bucket(api)
    require(final["domainAlreadyOwned"] and final["sourceCommit"] == plan["sourceCommit"], "Deployed Worker source/domain readback differs from the retained artifact.")
    result = {"schemaVersion": 1, "success": True, "sourceCommit": plan["sourceCommit"], "worker": WORKER,
              "url": f"https://{HOST}/v1", "bucket": BUCKET, "bucketCreated": bucket["created"],
              "artifactPlanSha256": digest(directory / "DEPLOYMENT_PLAN.json"), **live()}
    (directory / "DEPLOYMENT_RESULT.json").write_bytes(encoded(result)); return result


def main():
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--output", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(); mode.add_argument("--deploy", action="store_true"); mode.add_argument("--preflight", action="store_true")
    arguments = parser.parse_args(); environment = dict(os.environ)
    try:
        if arguments.deploy: result = deploy(arguments.output, environment)
        elif arguments.preflight:
            plan = verify(arguments.output); api = Cloudflare(settings(environment, True))
            result = {"schemaVersion": 1, "readOnly": True, "sourceCommit": plan["sourceCommit"],
                      "ownership": inspect_ownership(api), "bucket": private_bucket(api)}
            (arguments.output / "PREFLIGHT.json").write_bytes(encoded(result))
        else:
            plan = prepare(arguments.output, environment)
            result = {"prepared": True, "sourceCommit": plan["sourceCommit"], "sourceTreeClean": plan["sourceTreeClean"],
                      "worker": WORKER, "hostname": HOST, "bucket": BUCKET, "vaultCount": plan["vaultCount"]}
        print(json.dumps(result)); return 0
    except Exception as error:
        message = str(error) if isinstance(error, DeployError) else "Cloud deployment could not complete; raw exception details were withheld."
        print(message, file=sys.stderr)
        if (arguments.deploy or arguments.preflight) and arguments.output.is_dir():
            name = "DEPLOYMENT_RESULT.json" if arguments.deploy else "PREFLIGHT.json"
            (arguments.output / name).write_bytes(encoded({"success": False, "error": message}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
