"""PE loader regressions use deliberately non-runnable byte fixtures, never mocks."""
import importlib.util
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from windows_pe import PeError, inspect_pe, verify_installed_payload


def fixture(machine=0x8664):
    data = bytearray(1024)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3c, 128)
    data[128:132] = b"PE\0\0"
    struct.pack_into("<HHIIIHH", data, 132, machine, 1, 0, 0, 0, 240, 0x22)
    struct.pack_into("<H", data, 152, 0x10B if machine == 0x14c else 0x20B)
    struct.pack_into("<I", data, 168, 0x1000)
    struct.pack_into("<II", data, 184, 0x1000, 0x200)
    struct.pack_into("<II", data, 208, 0x2000, 0x200)
    struct.pack_into("<H", data, 220, 2)
    struct.pack_into("<8sIIIIIIHHI", data, 392, b".text", 1, 0x1000, 512, 512, 0, 0, 0, 0, 0x60000020)
    return data


class WindowsPeTests(unittest.TestCase):
    def test_installed_msi_and_nsis_allow_only_their_single_documented_marker_change(self):
        original = b'__TAURI_BUNDLE_TYPE_VAR_UNK'
        for architecture, machine in (('x64', 0x8664), ('arm64', 0xaa64)):
            reference = fixture(machine)
            reference[700:700 + len(original)] = original
            for kind, suffix in (('msi', b'MSI'), ('nsis', b'NSS')):
                installed = reference.replace(original, original[:-3] + suffix)
                result = verify_installed_payload(reference, installed, architecture=architecture, bundle_type=kind)
                self.assertEqual(result['markerOffset'], 700)
                self.assertNotEqual(result['standaloneSha256'], result['installedSha256'])
                self.assertEqual(result['expectedInstalledSha256'], result['installedSha256'])
                self.assertTrue(result['allOtherBytesIdentical'])

    def test_any_other_installed_byte_change_is_rejected(self):
        original = b'__TAURI_BUNDLE_TYPE_VAR_UNK'
        reference = fixture()
        reference[700:700 + len(original)] = original
        for mutate in ('code', 'wrong-marker', 'unchanged', 'extra-byte'):
            installed = reference.replace(original, original[:-3] + b'MSI')
            if mutate == 'code': installed[600] ^= 1
            if mutate == 'wrong-marker': installed = reference.replace(original, original[:-3] + b'NSS')
            if mutate == 'unchanged': installed = reference[:]
            if mutate == 'extra-byte': installed += b'X'
            with self.assertRaisesRegex(PeError, 'differs beyond'):
                verify_installed_payload(reference, installed, architecture='x64', bundle_type='msi')

    def test_ambiguous_or_absent_marker_never_weakens_payload_verification(self):
        marker = b'__TAURI_BUNDLE_TYPE_VAR_UNK'
        for count in (0, 2):
            reference = fixture()
            for i in range(count): reference[700 + i * 40:700 + i * 40 + len(marker)] = marker
            with self.assertRaisesRegex(PeError, 'exactly one'):
                verify_installed_payload(reference, reference, architecture='x64', bundle_type='msi')

    def test_installed_payload_still_requires_correct_native_architecture(self):
        marker = b'__TAURI_BUNDLE_TYPE_VAR_UNK'
        reference = fixture(0xaa64)
        reference[700:700 + len(marker)] = marker
        with self.assertRaisesRegex(PeError, 'architecture mismatch'):
            verify_installed_payload(reference, reference.replace(marker, marker[:-3] + b'MSI'), architecture='x64', bundle_type='msi')

    def test_declared_architecture_is_checked_against_executable_bytes(self):
        for machine, architecture in ((0x8664, "x64"), (0xaa64, "arm64")):
            self.assertEqual(inspect_pe(fixture(machine), architecture=architecture)["architecture"], architecture)
        # Regression: continuous/indiebiz-manager.exe was actually ARM64.
        with self.assertRaisesRegex(PeError, "architecture mismatch"):
            inspect_pe(fixture(0xaa64), architecture="x64")

    def test_nsis_x86_wrapper_is_allowed_only_for_bootstrapper(self):
        self.assertEqual(inspect_pe(fixture(0x14c), architecture="x64", bootstrapper=True)["format"], "PE32")
        with self.assertRaisesRegex(PeError, "architecture mismatch"):
            inspect_pe(fixture(0x14c), architecture="x64")
        with self.assertRaisesRegex(PeError, "architecture mismatch"):
            inspect_pe(fixture(0xaa64), architecture="x64", bootstrapper=True)

    def test_html_error_body_and_zero_byte_download_are_not_executables(self):
        for data in (b"", b"<!doctype html>Bad gateway" * 10):
            with self.assertRaisesRegex(PeError, "DOS signature"):
                inspect_pe(data)

    def test_truncated_download_with_valid_headers_is_rejected(self):
        with self.assertRaisesRegex(PeError, "section payload"):
            inspect_pe(fixture()[:-1])

    def test_header_offsets_are_bounded(self):
        data = fixture()
        struct.pack_into("<I", data, 0x3c, 0xfffffff0)
        with self.assertRaisesRegex(PeError, "signature/offset"):
            inspect_pe(data)

    def test_wrong_optional_header_magic_is_rejected(self):
        data = fixture()
        struct.pack_into("<H", data, 152, 0x10b)
        with self.assertRaisesRegex(PeError, "PE32/PE32"):
            inspect_pe(data)

    def test_dll_and_console_files_are_not_customer_gui_executables(self):
        for offset, value, error in ((150, 0x2022, "DLL"), (220, 3, "GUI")):
            data = fixture()
            struct.pack_into("<H", data, offset, value)
            with self.assertRaisesRegex(PeError, error):
                inspect_pe(data)

    def test_entry_point_and_sections_cannot_extend_beyond_image(self):
        for offset, value, error in ((168, 0x3000, "entry point"), (404, 0x3000, "beyond image")):
            data = fixture()
            struct.pack_into("<I", data, offset, value)
            with self.assertRaisesRegex(PeError, error):
                inspect_pe(data)

    def test_imports_cannot_point_outside_file_backed_sections(self):
        data = fixture()
        struct.pack_into("<I", data, 260, 2)
        struct.pack_into("<II", data, 272, 0x3000, 20)
        with self.assertRaisesRegex(PeError, "outside file-backed"):
            inspect_pe(data)

    def test_generic_legacy_download_name_is_rejected_even_with_an_architecture_label(self):
        path = Path(__file__).resolve().parents[1] / "verify-windows-release.py"
        spec = importlib.util.spec_from_file_location("verify_windows_release", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        files = [{"kind": kind, "platform": "windows", "architecture": "x64", "name": "indiebiz-manager.exe"}
                 for kind in ("setup", "standalone", "portable", "msi", "msix")]
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "RELEASE_MANIFEST.json").write_text(json.dumps({"version": "0.11.0", "files": files}))
            with self.assertRaisesRegex(ValueError, "generic legacy names"):
                module.verify(directory)


if __name__ == "__main__":
    unittest.main()
