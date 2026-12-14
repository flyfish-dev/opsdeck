#!/usr/bin/env python3
"""Install exact built x64 packages on a separate Windows 11 ARM64 runner.

This is explicitly x64 emulation acceptance, not native Intel/AMD certification.
No compiler or build step can silently replace the binaries under test.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import zipfile

from collect_release_support import ROOT, command, sha256
from windows_pe import inspect_file
from windows_ci_cleanup import temporary_directory


def main(source):
    if os.environ.get('GITHUB_ACTIONS') != 'true' or os.name != 'nt':
        raise RuntimeError('Client acceptance requires a disposable Windows CI runner')
    source = source.resolve()
    manifest = json.loads((source / 'build-manifest.json').read_text(encoding='utf8'))
    version = json.loads((ROOT / 'package.json').read_text())['version']
    if (manifest['platform'], manifest['architecture'], manifest['version'], manifest['sourceCommit'], manifest['runId']) != (
            'windows', 'x64', version, os.environ['GITHUB_SHA'], os.environ['GITHUB_RUN_ID']):
        raise ValueError('Client acceptance artifact is from another build')
    packages = {}
    for item in manifest['files']:
        kind, name = item['kind'], item['path']
        if kind in packages or Path(name).name != name:
            raise ValueError('Duplicate or non-basename package input')
        path = source / name
        if path.is_symlink() or path.stat().st_size != item['size'] or sha256(path) != item['sha256']:
            raise ValueError('Client acceptance package bytes do not match build evidence')
        packages[kind] = path
    if set(packages) != {'msi', 'setup', 'standalone', 'portable', 'msix'}:
        raise ValueError('Client acceptance requires all Windows package kinds')
    release = ROOT / 'src-tauri/target/x86_64-pc-windows-msvc/release'
    destinations = {'msi': release / 'bundle/msi', 'setup': release / 'bundle/nsis', 'standalone': release}
    for kind, directory in destinations.items():
        directory.mkdir(parents=True, exist_ok=True)
        shutil.copy2(packages[kind], directory / packages[kind].name)
    inspect_file(release / 'indiebiz-manager.exe', architecture='x64')
    command(['pwsh', '-NoProfile', '-File', 'scripts/verify-windows-installers.ps1', '-Architecture', 'x64'])
    spec = importlib.util.spec_from_file_location('native_acceptance', ROOT / 'scripts/verify-native-packages.py')
    native = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(native)
    print(native.smoke(release / 'indiebiz-manager.exe', 'windows', 'Standalone x64 on Windows 11 ARM64', 'x64'))
    with temporary_directory(prefix='opsdeck-client-') as temporary:
        with zipfile.ZipFile(packages['portable']) as package:
            for entry in package.infolist():
                if Path(entry.filename).is_absolute() or '..' in Path(entry.filename).parts or '\\' in entry.filename:
                    raise ValueError('Unsafe portable archive member')
            package.extractall(temporary)
        binary = Path(temporary) / 'OpsDeck/indiebiz-manager.exe'
        if sha256(binary) != sha256(packages['standalone']):
            raise ValueError('Portable x64 client payload differs from built standalone')
        print(native.smoke(binary, 'windows', 'Portable x64 on Windows 11 ARM64', 'x64'))
    print('Windows 11 ARM64 x64 emulation acceptance passed; native Intel/AMD Windows 10/11 is not certified by this job.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    main(parser.parse_args().source)
