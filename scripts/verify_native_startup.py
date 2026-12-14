"""Validate current-process startup evidence against compiled release identity."""
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path


SPEC = importlib.util.spec_from_file_location("opsdeck_build_identity", Path(__file__).with_name("build-identity.py"))
BUILD_IDENTITY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILD_IDENTITY)
MAX_STATUS_BYTES = 64 * 1024


class StartupPending(ValueError):
    """The launched application has not yet produced fresh frontend evidence."""


def expected_build_identity(version, environment, *, checkout_commit):
    compiled = BUILD_IDENTITY.check_identity(version, environment, checkout_commit=checkout_commit)
    # With no injected variables, build.rs embeds development and empty values;
    # a local git checkout alone is not evidence of an embedded source identity.
    if not any(key in environment for key in BUILD_IDENTITY.ENV_KEYS):
        compiled = BUILD_IDENTITY.build_identity(version, {})
    return {
        "version": version, "channel": compiled["OPSDECK_BUILD_CHANNEL"],
        "releaseTag": compiled["OPSDECK_RELEASE_TAG"] or None,
        "sourceCommit": compiled["OPSDECK_SOURCE_COMMIT"] or None,
        "runId": compiled["OPSDECK_BUILD_RUN_ID"] or None,
        "runNumber": int(compiled["OPSDECK_BUILD_RUN_NUMBER"]) if compiled["OPSDECK_BUILD_RUN_NUMBER"] else None,
    }


def read_startup_status(path):
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise ValueError("Startup evidence must be a regular file")
    with path.open("rb") as stream:
        data = stream.read(MAX_STATUS_BYTES + 1)
    if len(data) > MAX_STATUS_BYTES:
        raise ValueError("Startup evidence exceeds its size bound")
    return json.loads(data)


def current_process(process_id, launched_pid, family, *, process_group=None):
    if type(process_id) is not int or process_id <= 0:
        return False
    if family != "linux":
        return process_id == launched_pid
    # xvfb-run/dbus-run-session/AppImage can wrap the real application PID.
    # Popen(start_new_session=True) gives this launch its own process group.
    getter = process_group if process_group is not None else getattr(os, "getpgid", None)
    if getter is None:
        return False
    try:
        return getter(process_id) == launched_pid
    except OSError:
        return False


def validate_startup_status(status, *, expected_identity, family, architecture, launched_pid,
                            started_at, now=None, process_group=None):
    if not isinstance(status, dict) or not current_process(status.get("processId"), launched_pid,
                                                          family, process_group=process_group):
        raise StartupPending("Waiting for startup evidence from the currently launched application")
    if status.get("stage") != "frontend-ready":
        raise StartupPending("Waiting for current-process frontend readiness")
    try:
        stamp = status.get("recordedAt")
        if not isinstance(stamp, str) or len(stamp) > 100:
            raise ValueError("Missing startup timestamp")
        recorded = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        if recorded.tzinfo is None:
            raise ValueError("Startup timestamp must contain a timezone")
    except (ValueError, TypeError) as error:
        raise ValueError("Startup evidence has an invalid timestamp") from error
    current_time = now if now is not None else datetime.now(timezone.utc)
    if recorded < started_at or recorded > current_time + timedelta(seconds=5):
        raise StartupPending("Startup evidence was not recorded during this launch")
    if type(status.get("schemaVersion")) is not int or status["schemaVersion"] != 1:
        raise ValueError("Unsupported startup evidence schema")
    expected_arch = {"x64": "x86_64", "arm64": "aarch64"}.get(architecture)
    if expected_arch is None or family not in ("windows", "macos", "linux"):
        raise ValueError("Unknown native acceptance platform or architecture")
    if status.get("operatingSystem") != family or status.get("architecture") != expected_arch:
        raise ValueError("Running application platform or architecture differs from this package")
    if status.get("version") != expected_identity["version"]:
        raise ValueError("Running application version differs from this build")
    observed = status.get("buildIdentity")
    if not isinstance(observed, dict):
        raise ValueError("Running application did not report its compiled build identity")
    for field, expected in expected_identity.items():
        if field not in observed or type(observed[field]) is not type(expected) or observed[field] != expected:
            raise ValueError(f"Running application build identity differs in {field}")
    if status.get("updaterReady") is not True:
        raise ValueError("Native updater engine did not initialize successfully")
    if tuple(map(int, expected_identity["version"].split("."))) >= (0, 13, 0) and status.get("cloudReady") is not True:
        raise ValueError("Native cloud engine did not initialize successfully")
    return status
