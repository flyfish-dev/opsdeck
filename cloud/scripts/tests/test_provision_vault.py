import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

PATH = Path(__file__).resolve().parents[1] / "provision-vault.py"
SPEC = importlib.util.spec_from_file_location("provision_vault", PATH)
provision = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(provision)


@unittest.skipUnless(os.name == "posix", "Operator command deliberately requires owner-only POSIX permissions")
class ProvisionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); self.registry = self.root / "registry.json"; self.private = self.root / "private"
        self.private.mkdir(mode=0o700); self.output = self.private / "invitation.txt"
        self.original = {"schema": 1, "vaults": {"a" * 32: {"invitationHash": "b" * 64, "quotaBytes": 100}}}
        self.registry.write_text(json.dumps(self.original))

    def test_new_invitation_only_updates_public_hash_and_is_private(self):
        result = provision.provision(self.registry, self.output, 2147483648)
        text = self.output.read_text().strip(); prefix, vault, token = text.split(".")
        self.assertEqual(prefix, "ODI1"); self.assertEqual(len(base64.urlsafe_b64decode(token + "=")), 32)
        self.assertEqual(vault, result["vaultId"]); self.assertFalse(result["recoveryKeyGenerated"])
        registry = json.loads(self.registry.read_text()); self.assertEqual(registry["vaults"]["a" * 32], self.original["vaults"]["a" * 32])
        self.assertEqual(registry["vaults"][vault], {"invitationHash": hashlib.sha256(token.encode()).hexdigest(), "quotaBytes": 2147483648})
        self.assertNotIn(token, self.registry.read_text()); self.assertNotIn(token, json.dumps(result))
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o600)

    def test_cli_never_prints_invitation(self):
        output, error = io.StringIO(), io.StringIO()
        with patch("sys.argv", [str(PATH), "--registry", str(self.registry), "--invitation-file", str(self.output)]), contextlib.redirect_stdout(output), contextlib.redirect_stderr(error):
            self.assertEqual(provision.main(), 0)
        invitation = self.output.read_text().strip()
        self.assertNotIn(invitation, output.getvalue() + error.getvalue()); self.assertNotIn(invitation.split(".")[2], output.getvalue() + error.getvalue())

    def test_existing_private_file_is_not_overwritten(self):
        self.output.write_text("existing private data")
        with self.assertRaises(ValueError): provision.provision(self.registry, self.output, 100)
        self.assertEqual(self.output.read_text(), "existing private data"); self.assertEqual(json.loads(self.registry.read_text()), self.original)

    def test_symlink_or_public_directory_or_git_output_is_rejected(self):
        self.output.symlink_to(self.registry)
        with self.assertRaises(ValueError): provision.provision(self.registry, self.output, 100)
        self.output.unlink(); self.private.chmod(0o755)
        with self.assertRaises(ValueError): provision.provision(self.registry, self.output, 100)
        self.private.chmod(0o700); (self.private / ".git").mkdir()
        with self.assertRaises(ValueError): provision.provision(self.registry, self.output, 100)
        self.assertEqual(json.loads(self.registry.read_text()), self.original)

    def test_concurrent_lock_is_never_removed_or_overwritten(self):
        lock = self.registry.with_name(self.registry.name + ".provision.lock"); lock.write_text("another operation")
        with self.assertRaises(ValueError): provision.provision(self.registry, self.output, 100)
        self.assertEqual(lock.read_text(), "another operation"); self.assertFalse(self.output.exists())

    def test_failed_registry_replace_retains_original_and_no_stranded_invitation(self):
        with patch.object(os, "replace", side_effect=OSError("fixture write failure")), self.assertRaises(OSError):
            provision.provision(self.registry, self.output, 100)
        self.assertEqual(json.loads(self.registry.read_text()), self.original); self.assertFalse(self.output.exists())
        self.assertFalse(list(self.root.glob("*.provision.lock"))); self.assertFalse(list(self.root.glob("vault-registry-*.tmp")))

    def test_invalid_quota_or_registry_never_creates_an_invitation(self):
        for quota in (True, 27, 2147483649):
            with self.subTest(quota=quota), self.assertRaises(ValueError): provision.provision(self.registry, self.output, quota)
        self.registry.write_text(json.dumps({"schema": 1, "vaults": {}, "privateKey": "not-allowed"}))
        with self.assertRaises(ValueError): provision.provision(self.registry, self.output, 100)
        self.assertFalse(self.output.exists())


if __name__ == "__main__": unittest.main()
