#!/usr/bin/env python3
"""Bind compiled updates to the caller's release identity, without new assets.

Only the full-release workflow on main may request an official identity. A
standalone platform workflow or a local build remains development even when its
run number happens to equal a published preview's number.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = "flyfish-dev/opsdeck"
WORKFLOW_REF = f"{REPOSITORY}/.github/workflows/full-release.yml@refs/heads/main"
ENV_KEYS = (
    "OPSDECK_BUILD_CHANNEL", "OPSDECK_RELEASE_TAG", "OPSDECK_SOURCE_COMMIT",
    "OPSDECK_BUILD_RUN_ID", "OPSDECK_BUILD_RUN_NUMBER",
)
VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
COMMIT = re.compile(r"[0-9a-f]{40}")
NUMBER = re.compile(r"[1-9][0-9]*")
MAX_SAFE_INTEGER = 9007199254740991


def require(condition, message):
    if not condition:
        raise ValueError(message)


def build_identity(version, environment, *, official=False, channel="development", checkout_commit=""):
    require(isinstance(version, str) and len(version) < 100 and VERSION.fullmatch(version),
            "Build version must be a canonical numeric major.minor.patch version")
    require(type(official) is bool, "Official build selection must be an explicit boolean")
    require(channel in ("preview", "stable", "development"), "Unknown build channel")
    commit = environment.get("GITHUB_SHA", "") or checkout_commit
    run_id = environment.get("GITHUB_RUN_ID", "")
    run_number = environment.get("GITHUB_RUN_NUMBER", "")
    require(not commit or (isinstance(commit, str) and COMMIT.fullmatch(commit)), "Invalid source commit")
    require(not checkout_commit or (COMMIT.fullmatch(checkout_commit) and commit == checkout_commit),
            "Build source commit differs from the checked-out commit")
    for value, label in ((run_id, "run ID"), (run_number, "run number")):
        require(isinstance(value, str) and (not value or (len(value) <= 16 and NUMBER.fullmatch(value)
                and int(value) <= MAX_SAFE_INTEGER)), f"Invalid build {label}")
    require(bool(run_id) == bool(run_number), "Build run ID and run number must be present together")
    tag = ""
    if official:
        require(channel in ("preview", "stable"), "Official builds require a stable or preview channel")
        require(environment.get("GITHUB_ACTIONS") == "true"
                and environment.get("GITHUB_REPOSITORY") == REPOSITORY
                and environment.get("GITHUB_WORKFLOW_REF") == WORKFLOW_REF
                and environment.get("GITHUB_REF") == "refs/heads/main"
                and environment.get("GITHUB_EVENT_NAME") in ("push", "workflow_dispatch"),
                "Only the full-release workflow on main can declare an official build")
        require(commit and checkout_commit and environment.get("GITHUB_SHA") == checkout_commit and run_id and run_number,
                "Official builds require checked-out source and complete workflow run identity")
        tag = f"v{version}" + (f"-preview.{run_number}" if channel == "preview" else "")
        require(len(tag) <= 121, "Release tag exceeds the public catalog's length bound")
    else:
        channel = "development"
    return dict(zip(ENV_KEYS, (channel, tag, commit, run_id, run_number)))


def check_identity(version, environment, *, checkout_commit=""):
    present = [key in environment for key in ENV_KEYS]
    if not any(present):
        require(environment.get("GITHUB_ACTIONS") != "true", "CI build identity was not initialized")
        return build_identity(version, environment, checkout_commit=checkout_commit)
    require(all(present), "Compiled build identity is incomplete")
    channel = environment["OPSDECK_BUILD_CHANNEL"]
    expected = build_identity(version, environment, official=channel in ("preview", "stable"),
                              channel=channel, checkout_commit=checkout_commit)
    require(all(environment[key] == expected[key] for key in ENV_KEYS),
            "Compiled build identity does not match this version, source, channel and workflow run")
    return expected


def export_github_env(identity, destination):
    require(set(identity) == set(ENV_KEYS), "Unexpected build identity environment keys")
    require(all(isinstance(value, str) and not any(char in value for char in "\r\n\x00")
                for value in identity.values()), "Build identity cannot contain environment commands")
    # An empty release tag intentionally clears any inherited release identity.
    with Path(destination).open("a", encoding="utf-8", newline="\n") as output:
        output.write("".join(f"{key}={identity[key]}\n" for key in ENV_KEYS))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--official", choices=("true", "false"),
                        default=os.environ.get("OPSDECK_BUILD_OFFICIAL", "false"))
    parser.add_argument("--channel", choices=("development", "preview", "stable"),
                        default=os.environ.get("OPSDECK_REQUESTED_CHANNEL", "development"))
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--github-env", action="store_true")
    mode.add_argument("--check", action="store_true")
    args = parser.parse_args()
    require(args.official in ("true", "false"), "Official build selection must be true or false")
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    result = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, timeout=10)
    checkout_commit = result.stdout.strip() if result.returncode == 0 else ""
    if args.check:
        identity = check_identity(version, os.environ, checkout_commit=checkout_commit)
    else:
        identity = build_identity(version, os.environ, official=args.official == "true",
                                  channel=args.channel, checkout_commit=checkout_commit)
    if args.github_env:
        require(os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("GITHUB_ENV"),
                "GitHub environment export requires the runner's environment file")
        export_github_env(identity, os.environ["GITHUB_ENV"])
    print(json.dumps(identity, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f"Build identity validation failed: {error}", file=sys.stderr)
        sys.exit(1)
