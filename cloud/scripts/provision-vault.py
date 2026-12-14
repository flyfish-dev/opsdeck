#!/usr/bin/env python3
"""Provision one offline invitation; never generates a recovery/encryption key."""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import stat
import sys
import tempfile

SPEC = importlib.util.spec_from_file_location("cloud_deployment", Path(__file__).with_name("deploy-cloudflare.py"))
deployment = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(deployment)


def require(condition, message):
    if not condition: raise ValueError(message)


def safe_path(path):
    require(path.is_absolute() and all(not parent.is_symlink() for parent in (path, *path.parents)), "Paths must be absolute and may not traverse symbolic links.")


def provision(registry, invitation_file, quota_bytes):
    registry, invitation_file = Path(registry).absolute(), Path(invitation_file).absolute()
    require(os.name == "posix", "This offline operator command requires POSIX owner-only file permissions.")
    require(type(quota_bytes) is int and 28 <= quota_bytes <= 2147483648, "Quota must be between 28 bytes and 2 GiB.")
    safe_path(registry); safe_path(invitation_file)
    require(registry.is_file() and registry.stat().st_size <= 2 * 1024 * 1024, "Registry must be an existing bounded regular JSON file.")
    require(not invitation_file.exists(), "Invitation output already exists; it was not overwritten.")
    parent = invitation_file.parent
    require(parent.is_dir() and parent.stat().st_uid == os.geteuid() and stat.S_IMODE(parent.stat().st_mode) & 0o077 == 0,
            "Invitation output requires an existing owner-only directory (0700).")
    require(not any((ancestor / ".git").exists() for ancestor in (parent, *parent.parents)), "Invitation output must be outside version control.")
    require(registry != invitation_file, "Invitation and public registry must be separate files.")
    lock = registry.with_name(registry.name + ".provision.lock")
    lock_fd = None; private_created = False; temp_path = None; committed = False
    try:
        try: lock_fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        except FileExistsError: raise ValueError("Another provisioning operation or its retained lock exists. No registry change was made.") from None
        value = json.loads(registry.read_bytes()); deployment.validate_registry(value)
        require(len(value["vaults"]) < 1000, "The bounded invitation registry is full.")
        vault_id = secrets.token_hex(16)
        while vault_id in value["vaults"]: vault_id = secrets.token_hex(16)
        token = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")
        value["vaults"][vault_id] = {"invitationHash": hashlib.sha256(token.encode("ascii")).hexdigest(), "quotaBytes": quota_bytes}
        deployment.validate_registry(value)
        fd = os.open(invitation_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        private_created = True
        with os.fdopen(fd, "w", encoding="ascii") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(f"ODI1.{vault_id}.{token}\n"); output.flush(); os.fsync(output.fileno())
        private_directory_fd = os.open(parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try: os.fsync(private_directory_fd)
        finally: os.close(private_directory_fd)
        fd, temporary = tempfile.mkstemp(prefix="vault-registry-", suffix=".tmp", dir=registry.parent)
        temp_path = Path(temporary)
        with os.fdopen(fd, "wb") as output:
            os.fchmod(output.fileno(), stat.S_IMODE(registry.stat().st_mode) & 0o666)
            output.write(deployment.encoded(value)); output.flush(); os.fsync(output.fileno())
        os.replace(temp_path, registry); temp_path = None; committed = True
        directory_fd = os.open(registry.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try: os.fsync(directory_fd)
        finally: os.close(directory_fd)
        return {"vaultId": vault_id, "quotaBytes": quota_bytes, "registryUpdated": True,
                "privateInvitationWritten": True, "recoveryKeyGenerated": False, "deployed": False}
    finally:
        if temp_path is not None: temp_path.unlink(missing_ok=True)
        if private_created and not committed: invitation_file.unlink(missing_ok=True)
        if lock_fd is not None:
            os.close(lock_fd); lock.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", type=Path, required=True)
    parser.add_argument("--invitation-file", type=Path, required=True)
    parser.add_argument("--quota-bytes", type=int, default=2147483648)
    args = parser.parse_args()
    try:
        result = provision(args.registry, args.invitation_file, args.quota_bytes)
        print(json.dumps(result)); return 0
    except Exception as error:
        message = str(error) if isinstance(error, (ValueError, deployment.DeployError)) else "Offline invitation provisioning failed; no credentials or raw exception details were printed."
        print(message, file=sys.stderr); return 1


if __name__ == "__main__": raise SystemExit(main())
