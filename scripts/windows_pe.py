"""Bounded, platform-independent PE inspection of the bytes being distributed.

An NSIS installer is normally an x86 bootstrapper even when its application
payload is x64/ARM64. Verify that payload separately; do not relabel the stub.
Reference: https://learn.microsoft.com/windows/win32/debug/pe-format
"""
from __future__ import annotations

from pathlib import Path
import hashlib
import struct


class PeError(ValueError):
    pass


MACHINES = {0x14C: "x86", 0x8664: "x64", 0xAA64: "arm64"}


def inspect_pe(data: bytes, *, architecture: str | None = None, bootstrapper: bool = False) -> dict:
    def require(condition, message):
        if not condition:
            raise PeError(message)

    def read(fmt, offset):
        size = struct.calcsize(fmt)
        require(0 <= offset <= len(data) - size, "Truncated PE header or section")
        return struct.unpack_from(fmt, data, offset)

    require(len(data) >= 64 and data[:2] == b"MZ", "Not a Windows executable (missing DOS signature)")
    pe, = read("<I", 0x3C)
    require(64 <= pe <= len(data) - 24 and data[pe:pe + 4] == b"PE\0\0", "Invalid PE signature/offset")
    machine, count, _, _, _, optional_size, flags = read("<HHIIIHH", pe + 4)
    require(machine in MACHINES, f"Unsupported PE machine: 0x{machine:04x}")
    actual = MACHINES[machine]
    require(architecture is None or actual == architecture or (bootstrapper and actual == "x86"),
            f"Executable architecture mismatch: expected {architecture}, found {actual}")
    require(flags & 0x2 and not flags & 0x2000, "PE is not an executable application (or is a DLL)")
    require(1 <= count <= 96, "Invalid PE section count")
    optional = pe + 24
    require(optional_size >= 96 and optional + optional_size <= len(data), "Truncated PE optional header")
    magic, = read("<H", optional)
    require(magic == (0x10B if actual == "x86" else 0x20B), "PE32/PE32+ header does not match machine architecture")
    minimum = 96 if magic == 0x10B else 112
    require(optional_size >= minimum, "Truncated PE Windows header")
    entry, = read("<I", optional + 16)
    image_alignment, file_alignment = read("<II", optional + 32)
    image_size, headers_size = read("<II", optional + 56)
    subsystem, = read("<H", optional + 68)
    require(subsystem == 2, "Executable does not use the Windows GUI subsystem")
    require(image_alignment > 0 and file_alignment > 0 and headers_size <= len(data), "Invalid PE image/header bounds")
    require(image_size > 0 and image_size % image_alignment == 0, "Invalid PE image size/alignment")
    sections = []
    table = optional + optional_size
    require(table + count * 40 <= headers_size, "PE section table extends beyond headers")
    for i in range(count):
        offset = table + i * 40
        name, virtual_size, rva, raw_size, raw_offset, _, _, _, _, attributes = read("<8sIIIIIIHHI", offset)
        require(raw_size == 0 or (raw_offset >= headers_size and raw_offset + raw_size <= len(data)),
                "Truncated PE section payload")
        require(rva + max(virtual_size, raw_size) <= image_size, "PE section extends beyond image")
        sections.append((name.rstrip(b"\0").decode("ascii", "replace"), rva, virtual_size, raw_offset, raw_size, attributes))
    require(any(rva <= entry < rva + max(virtual, raw) and attributes & 0x20000000
                for _, rva, virtual, _, raw, attributes in sections), "PE entry point is not in executable code")

    def file_offset(rva, length=1):
        for _, base, _, physical, size, _ in sections:
            if base <= rva and rva + length <= base + size:
                return physical + rva - base
        raise PeError("PE import directory points outside file-backed sections")

    directories, = read("<I", optional + minimum - 4)
    require(directories <= 16 and optional_size >= minimum + directories * 8, "Invalid PE data directories")
    imports = []
    if directories > 1:
        import_rva, import_size = read("<II", optional + minimum + 8)
        if import_rva:
            require(20 <= import_size <= 1024 * 1024, "Invalid PE import directory size")
            start = file_offset(import_rva, import_size)
            terminated = False
            for offset in range(start, start + import_size - 19, 20):
                descriptor = read("<IIIII", offset)
                if not any(descriptor):
                    terminated = True
                    break
                require(len(imports) < 128, "Too many imported DLLs")
                name_offset = file_offset(descriptor[3])
                end = data.find(b"\0", name_offset, min(name_offset + 256, len(data)))
                require(end > name_offset, "Invalid imported DLL name")
                name = data[name_offset:end]
                require(all(32 <= value < 127 for value in name) and b"/" not in name and b"\\" not in name,
                        "Invalid imported DLL path")
                imports.append(name.decode("ascii"))
            require(terminated, "Unterminated PE import directory")
    return {"machine": f"0x{machine:04x}", "architecture": actual,
            "format": "PE32" if magic == 0x10B else "PE32+", "subsystem": "Windows GUI",
            "sections": count, "size": len(data), "imports": imports}


def inspect_file(path: str | Path, **kwargs) -> dict:
    path = Path(path)
    if not 64 <= path.stat().st_size <= 512 * 1024 * 1024:
        raise PeError("Windows executable has an invalid file size")
    return inspect_pe(path.read_bytes(), **kwargs)


def verify_installed_payload(reference: bytes, installed: bytes, *, architecture: str, bundle_type: str) -> dict:
    """Match all bytes, allowing only Tauri 2.11.2's one documented bundle marker.

    The bundler restores the UNK binary after building each installer. Therefore
    an installed MSI/NSS payload has a different hash from standalone by design.
    https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.2/crates/tauri-bundler/src/bundle.rs
    """
    if bundle_type not in ('msi', 'nsis'):
        raise PeError('Installed payload requires an explicit MSI or NSIS bundle type')
    inspect_pe(reference, architecture=architecture)
    inspect_pe(installed, architecture=architecture)
    original = b'__TAURI_BUNDLE_TYPE_VAR_UNK'
    replacement = b'__TAURI_BUNDLE_TYPE_VAR_' + (b'MSI' if bundle_type == 'msi' else b'NSS')
    if reference.count(original) != 1:
        raise PeError('Standalone must contain exactly one unpatched Tauri bundle marker')
    offset = reference.index(original)
    expected = reference[:offset] + replacement + reference[offset + len(original):]
    if installed != expected:
        raise PeError('Installed executable differs beyond the single expected Tauri bundle marker')
    return {'architecture': architecture, 'bundleType': bundle_type, 'markerOffset': offset,
            'allowedMarkerChange': 'UNK->' + replacement[-3:].decode('ascii'),
            'standaloneSha256': hashlib.sha256(reference).hexdigest(),
            'expectedInstalledSha256': hashlib.sha256(expected).hexdigest(),
            'installedSha256': hashlib.sha256(installed).hexdigest(), 'size': len(installed),
            'allOtherBytesIdentical': True}


if __name__ == '__main__':
    import argparse
    import json
    parser = argparse.ArgumentParser(description='Verify an installed payload against its exact standalone build and Tauri marker.')
    parser.add_argument('--reference', type=Path, required=True)
    parser.add_argument('--installed', type=Path, required=True)
    parser.add_argument('--architecture', choices=('x64', 'arm64'), required=True)
    parser.add_argument('--bundle-type', choices=('msi', 'nsis'), required=True)
    parser.add_argument('--report', type=Path, required=True)
    args = parser.parse_args()
    for path in (args.reference, args.installed):
        if not 64 <= path.stat().st_size <= 512 * 1024 * 1024:
            raise PeError('Invalid installed/reference executable file size')
    result = verify_installed_payload(args.reference.read_bytes(), args.installed.read_bytes(),
                                      architecture=args.architecture, bundle_type=args.bundle_type)
    args.report.write_text(json.dumps(result, indent=2) + '\n', encoding='utf8')
    print(json.dumps(result, indent=2))
