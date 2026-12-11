#!/usr/bin/env python3
"""Reinspect canonical release EXEs and archived payloads after aggregation."""
import argparse
import hashlib
import json
from pathlib import Path
import xml.etree.ElementTree as ET
import zipfile

from windows_pe import inspect_file, inspect_pe


def embedded(archive, name):
    with zipfile.ZipFile(archive) as package:
        entries = [item for item in package.infolist() if item.filename == name]
        if len(entries) != 1 or not 64 <= entries[0].file_size <= 256 * 1024 * 1024:
            raise ValueError(f"Invalid or duplicated archive payload: {name}")
        return package.read(entries[0])


def verify(directory):
    directory = Path(directory)
    manifest = json.loads((directory / "RELEASE_MANIFEST.json").read_text(encoding="utf8"))
    result = []
    for architecture in ("x64", "arm64"):
        files = {item["kind"]: item for item in manifest["files"]
                 if (item["platform"], item["architecture"]) == ("windows", architecture)}
        if set(files) != {"setup", "standalone", "portable", "msi", "msix"}:
            raise ValueError("Incomplete Windows release package matrix")
        paths = {}
        for kind, item in files.items():
            extension = {"setup": "exe", "standalone": "exe", "portable": "zip", "msi": "msi", "msix": "msix"}[kind]
            if item["name"] != f"OpsDeck_{manifest['version']}_windows_{architecture}_{kind}.{extension}":
                raise ValueError("Windows downloads must explicitly name version, architecture and package kind; generic legacy names are forbidden")
            path = directory / item["name"]
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            if digest != item["sha256"] or path.stat().st_size != item["size"]:
                raise ValueError(f"Release package bytes changed: {item['name']}")
            paths[kind] = path
        standalone = inspect_file(paths["standalone"], architecture=architecture)
        setup = inspect_file(paths["setup"], architecture=architecture, bootstrapper=True)
        expected = files["standalone"]["sha256"]
        for kind, member in (("portable", "OpsDeck/indiebiz-manager.exe"), ("msix", "indiebiz-manager.exe")):
            data = embedded(paths[kind], member)
            inspect_pe(data, architecture=architecture)
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"{architecture} {kind} executable differs from standalone")
        with zipfile.ZipFile(paths["msix"]) as package:
            entry = package.getinfo("AppxManifest.xml")
            if entry.file_size > 1024 * 1024:
                raise ValueError("MSIX manifest is too large")
            identity = ET.fromstring(package.read(entry)).find("{http://schemas.microsoft.com/appx/manifest/foundation/windows10}Identity")
        if identity is None or identity.attrib.get("ProcessorArchitecture") != architecture or identity.attrib.get("Version") != manifest["version"] + ".0":
            raise ValueError("Release MSIX identity does not match its architecture/version")
        result.append({"architecture": architecture, "standalone": standalone, "installerBootstrapper": setup,
                       "portableAndMsixMatch": True})
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    print(json.dumps(verify(args.directory), indent=2))
