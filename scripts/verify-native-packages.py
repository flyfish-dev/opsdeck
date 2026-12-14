#!/usr/bin/env python3
"""Execute native tests and package checks; never import historical acceptance results."""
import argparse
import ctypes
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform as host
import plistlib
import re
import signal
import sqlite3
import subprocess
import tarfile
import tempfile
import time
import zipfile
from collect_release_support import ROOT, TARGETS, one, command, sha256, package_paths, package_evidence
from windows_ci_cleanup import stop_windows_process, temporary_directory
from verify_native_startup import (StartupPending, current_process, expected_build_identity,
                                   read_startup_status, validate_startup_status)


def visible_windows(process_id):
    """Query the current process, never accept a surviving window from an earlier run."""
    from ctypes import wintypes
    found = []
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32 = ctypes.WinDLL('user32', use_last_error=True)
    user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user32.IsWindowVisible.argtypes = (wintypes.HWND,)
    user32.EnumWindows.argtypes = (callback_type, wintypes.LPARAM)
    @callback_type
    def visit(window, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(window, ctypes.byref(owner))
        if owner.value == process_id and user32.IsWindowVisible(window):
            found.append(window)
        return True
    user32.EnumWindows(visit, 0)
    return found


def smoke(binary, family, label, architecture):
    version = json.loads((ROOT / 'package.json').read_text(encoding='utf8'))['version']
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True, timeout=10).strip()
    identity = expected_build_identity(version, os.environ, checkout_commit=commit)
    with tempfile.TemporaryDirectory(prefix='opsdeck-smoke-') as temporary:
        scope = Path(temporary)
        env = os.environ.copy()
        if family == 'linux':
            for key, child in [('XDG_DATA_HOME', 'data'), ('XDG_CONFIG_HOME', 'config'), ('XDG_CACHE_HOME', 'cache')]:
                env[key] = str(scope / child)
            env['APPIMAGE_EXTRACT_AND_RUN'] = '1'
            args = ['xvfb-run', '-a', 'dbus-run-session', '--', str(binary)]
            db_root = scope / 'data'
        elif family == 'windows':
            if os.environ.get('GITHUB_ACTIONS') != 'true':
                raise RuntimeError('Windows native acceptance is restricted to disposable CI runners')
            # Tauri uses Windows Known Folders, which are not relocated by
            # overriding APPDATA. This runs only on the disposable CI account.
            roaming = subprocess.check_output(['pwsh', '-NoProfile', '-Command',
                "[Environment]::GetFolderPath('ApplicationData')"], text=True).strip()
            if not roaming:
                raise RuntimeError('Windows did not resolve the roaming application-data folder')
            args, db_root = [str(binary)], Path(roaming) / 'com.wybaby168.indiebiz'
        else:
            # The macOS runner is a fresh disposable account, not a user's machine.
            args = [str(binary)]
            db_root = Path.home() / 'Library/Application Support/com.wybaby168.indiebiz'
        with (scope / 'startup.log').open('w+') as log:
            started_at = datetime.now(timezone.utc)
            process = subprocess.Popen(args, env=env, stdout=log, stderr=log, start_new_session=family != 'windows')
            try:
                deadline = time.monotonic() + (60 if family == 'windows' else 25)
                found = None
                ready = None
                waiting_for = 'Startup evidence has not been written'
                while time.monotonic() < deadline:
                    if process.poll() is not None:
                        log.seek(0)
                        raise RuntimeError(f'{label} exited during startup ({process.returncode}): {log.read()[-4000:]}')
                    status_paths = list(db_root.rglob('startup-status.json')) if family == 'linux' and db_root.exists() else [db_root / 'startup-status.json']
                    for status_path in status_paths:
                        try:
                            candidate = read_startup_status(status_path)
                        except (OSError, ValueError) as error:
                            waiting_for = str(error)
                            continue
                        try:
                            ready = validate_startup_status(candidate, expected_identity=identity, family=family,
                                architecture=architecture, launched_pid=process.pid, started_at=started_at)
                        except StartupPending as error:
                            waiting_for = str(error)
                            continue
                        except ValueError as error:
                            raise RuntimeError(f'{label} startup identity verification failed: {error}') from error
                        if family == 'windows' and not visible_windows(process.pid):
                            waiting_for = 'Current application has no visible window'
                            continue
                        database = status_path.parent / 'app.sqlite3'
                        if not database.is_file():
                            waiting_for = 'Current application database has not been created'
                            continue
                        with sqlite3.connect(str(database)) as conn:
                            if conn.execute('PRAGMA integrity_check').fetchone()[0] == 'ok':
                                found = database
                                break
                    if found is not None:
                        break
                    time.sleep(0.25)
                if found is None:
                    log.seek(0)
                    raise RuntimeError(f'{label} did not reach current-process frontend/updater/SQLite readiness: {waiting_for}; {log.read()[-4000:]}')
                time.sleep(3)
                if process.poll() is not None or not current_process(ready['processId'], process.pid, family):
                    raise RuntimeError(f'{label} exited after database initialization')
                evidence = (ROOT / 'artifacts/verification/windows-client' if family == 'windows'
                            else ROOT / f'artifacts/verification/startup/{family}-{architecture}')
                evidence.mkdir(parents=True, exist_ok=True)
                key = re.sub(r'[^a-z0-9]+', '-', label.lower()).strip('-')
                receipt = {**ready, 'host': host.platform(), 'label': label, 'launcherProcessId': process.pid,
                    'executableSha256': sha256(binary), 'sqliteIntegrity': 'ok', 'buildIdentityVerified': True}
                if family == 'windows':
                    receipt['visibleWindow'] = True
                (evidence / f'{key}.json').write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf8')
                if family == 'windows':
                    command(['pwsh', '-NoProfile', '-File', 'scripts/capture-windows-window.ps1',
                             '-ProcessId', str(process.pid), '-OutputPath', str(evidence / f'{key}.png')],
                            output_path=evidence / f'{key}-capture.log')
                    if label == 'Installed MSI':
                        command(['pwsh', '-NoProfile', '-File', 'scripts/capture-windows-updates.ps1',
                                 '-ProcessId', str(process.pid), '-OutputPath', str(evidence / 'installed-msi-updates.png')],
                                output_path=evidence / 'installed-msi-updates-capture.log')
            finally:
                if family == 'windows':
                    try:
                        evidence = ROOT / 'artifacts/verification/windows-client'
                        evidence.mkdir(parents=True, exist_ok=True)
                        key = re.sub(r'[^a-z0-9]+', '-', label.lower()).strip('-')
                        try:
                            last_status = read_startup_status(db_root / 'startup-status.json')
                        except (OSError, ValueError):
                            last_status = None
                        cleanup_path = evidence / f'{key}-last-status.json'
                        cleanup_status = {
                            'processId': process.pid, 'exitCodeBeforeCleanup': process.poll(),
                            'startupStatus': last_status, 'host': host.platform()}
                        cleanup_path.write_text(json.dumps(cleanup_status, indent=2))
                    finally:
                        # Evidence-disk failures must not leave the launched app alive.
                        cleanup_result = stop_windows_process(process)
                    cleanup_status.update(cleanup_result)
                    cleanup_path.write_text(json.dumps(cleanup_status, indent=2))
                else:
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    try:
                        process.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=8)
        detail = 'visible window and captured screenshot; ' if family == 'windows' else ''
        build_label = identity['releaseTag'] or identity['channel']
        return (f'{label}: current-process rendered workspace, compiled build identity ({build_label}) and native updater initialization verified; '
                f'{detail}process stayed alive with an integrity-checked SQLite database on {host.platform()}')


def verify(family, arch):
    version = json.loads((ROOT / 'package.json').read_text())['version']
    target = TARGETS[family, arch]
    release = ROOT / f'src-tauri/target/{target}/release'
    before = package_evidence(package_paths(family, arch))
    checks = {}
    rust = command(['cargo', 'test', '--release', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--target', target])
    passed = sum(map(int, re.findall(r'test result: ok\. (\d+) passed;', rust)))
    if passed < 1:
        raise RuntimeError('Native test suite ran no tests')
    checks['native-tests'] = {'status': 'passed', 'detail': f'{passed} native Rust tests passed on {host.platform()}'}
    distribution = {'ready': False, 'signing': 'unsigned', 'notarization': 'not-applicable', 'notes': []}
    if family == 'linux':
        binary = release / 'indiebiz-manager'
        description = command(['file', str(binary)])
        assert ('x86-64' if arch == 'x64' else 'ARM aarch64') in description, description
        deb = one(release / 'bundle/deb', '*.deb')
        rpm = one(release / 'bundle/rpm', '*.rpm')
        appimage = one(release / 'bundle/appimage', '*.AppImage')
        assert command(['dpkg-deb', '--field', str(deb), 'Version']).strip() == version
        assert command(['dpkg-deb', '--field', str(deb), 'Architecture']).strip() == ('amd64' if arch == 'x64' else 'arm64')
        assert command(['rpm', '-qp', '--qf', '%{VERSION} %{ARCH}', str(rpm)]).strip() == f'{version} ' + ('x86_64' if arch == 'x64' else 'aarch64')
        # Tauri patches the executable's bundle-type marker for each format.
        # Compare an installed DEB with its own verified archive payload, not
        # the standalone binary subsequently patched for the AppImage build.
        with tempfile.TemporaryDirectory(prefix='opsdeck-deb-') as temp:
            command(['dpkg-deb', '-x', str(deb), temp])
            payload = Path(temp) / 'usr/bin/indiebiz-manager'
            if not payload.is_file():
                raise RuntimeError('DEB executable payload is missing')
            payload_description = command(['file', str(payload)])
            if ('x86-64' if arch == 'x64' else 'ARM aarch64') not in payload_description:
                raise RuntimeError(f'DEB payload architecture differs: {payload_description}')
            command(['sudo', 'apt-get', 'install', '-y', str(deb)])
            installed = Path('/usr/bin/indiebiz-manager')
            if not installed.is_file() or sha256(installed) != sha256(payload):
                raise RuntimeError('Installed DEB binary differs from its package payload')
        checks['deb-install-startup'] = {'status': 'passed', 'detail': 'DEB payload architecture and installed-payload SHA-256 match. ' + smoke(installed, family, 'Installed DEB', arch)}
        with tempfile.TemporaryDirectory(prefix='opsdeck-appimage-') as temp:
            extracted = subprocess.run([str(appimage), '--appimage-extract'], cwd=temp, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            if extracted.returncode:
                raise RuntimeError('AppImage extraction failed')
            embedded = Path(temp) / 'squashfs-root/usr/bin/indiebiz-manager'
            # linuxdeploy can strip/set RPATH inside AppDir. Compare with its
            # final deployment payload, not the un-deployed standalone ELF.
            deployed = release / 'bundle/appimage/indiebiz-manager.AppDir/usr/bin/indiebiz-manager'
            for payload in [embedded, deployed]:
                if not payload.is_file():
                    raise RuntimeError('AppImage deployment payload is missing')
                if ('x86-64' if arch == 'x64' else 'ARM aarch64') not in command(['file', str(payload)]):
                    raise RuntimeError('AppImage deployment payload architecture differs')
            if sha256(embedded) != sha256(deployed):
                raise RuntimeError('AppImage payload differs from the final deployed AppDir')
            checks['appimage-payload'] = {'status': 'passed', 'detail': f'Extracted ELF matches the final linuxdeploy AppDir exactly: SHA-256 {sha256(deployed)}'}
        checks['appimage-startup'] = {'status': 'passed', 'detail': smoke(appimage, family, 'AppImage extract-and-run', arch)}
        archive = one(ROOT / f'artifacts/linux/{arch}', '*.tar.gz')
        with tempfile.TemporaryDirectory(prefix='opsdeck-portable-') as temp:
            with tarfile.open(archive) as tar:
                tar.extractall(temp, filter='data')
            portable = Path(temp) / 'OpsDeck/indiebiz-manager'
            if sha256(portable) != sha256(binary):
                raise RuntimeError('Portable binary differs from the build')
            checks['portable-startup'] = {'status': 'passed', 'detail': smoke(portable, family, 'Extracted portable binary', arch)}
        checks['rpm-runtime'] = {'status': 'not-run', 'detail': 'RPM version/architecture inspected on Ubuntu; installation on RPM distributions is not certified by this run'}
        distribution.update(signing='not-applicable', ready=True, notes=[
            'Linux checks run on Ubuntu 24.04 of this architecture. RPM runtime compatibility requires target-distribution acceptance.',
            'The release pipeline must attach and verify GitHub/Sigstore build provenance before publication. No persistent private signing key is exported.',
        ])
    elif family == 'macos':
        app = release / 'bundle/macos/OpsDeck.app'
        binary = app / 'Contents/MacOS/indiebiz-manager'
        assert ('x86_64' if arch == 'x64' else 'arm64') in command(['file', str(binary)])
        with (app / 'Contents/Info.plist').open('rb') as stream:
            assert plistlib.load(stream)['CFBundleShortVersionString'] == version
        dmg = one(ROOT / f'artifacts/macos/{arch}', '*.dmg')
        command(['hdiutil', 'verify', str(dmg)])
        with tempfile.TemporaryDirectory(prefix='opsdeck-dmg-') as temp:
            mount = Path(temp) / 'volume'
            mount.mkdir()
            command(['hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', str(mount), str(dmg)])
            try:
                embedded = mount / 'OpsDeck.app'
                with (embedded / 'Contents/Info.plist').open('rb') as stream:
                    if plistlib.load(stream)['CFBundleShortVersionString'] != version:
                        raise RuntimeError('DMG application version differs from the build')
                command(['codesign', '--verify', '--deep', '--strict', str(embedded)])
                if sha256(embedded / 'Contents/MacOS/indiebiz-manager') != sha256(binary):
                    raise RuntimeError('DMG application binary differs from the build')
            finally:
                command(['hdiutil', 'detach', str(mount)])
        command(['codesign', '--verify', '--deep', '--strict', str(app)])
        signature = command(['codesign', '--display', '--verbose=4', str(app)])
        notarized = 'Authority=Developer ID Application:' in signature
        if notarized:
            command(['xcrun', 'stapler', 'validate', str(app)])
            command(['spctl', '--assess', '--type', 'execute', '--verbose=4', str(app)])
            command(['xcrun', 'stapler', 'validate', str(dmg)])
        archive = one(ROOT / f'artifacts/macos/{arch}', '*.app.zip')
        with tempfile.TemporaryDirectory(prefix='opsdeck-app-') as temp:
            command(['ditto', '-x', '-k', str(archive), temp])
            restored = Path(temp) / 'OpsDeck.app'
            command(['codesign', '--verify', '--deep', '--strict', str(restored)])
            if sha256(restored / 'Contents/MacOS/indiebiz-manager') != sha256(binary):
                raise RuntimeError('APP ZIP binary differs from the build')
            checks['app-startup'] = {'status': 'passed', 'detail': smoke(restored / 'Contents/MacOS/indiebiz-manager', family, 'Extracted APP ZIP', arch)}
        checks['dmg-integrity'] = {'status': 'passed', 'detail': 'hdiutil verify and read-only mount; embedded app version, signature and executable hash match; APP ZIP restored with ditto and codesign --verify --deep --strict'}
        distribution.update(ready=notarized, signing='publisher-signed' if notarized else 'self-signed',
                            notarization='notarized' if notarized else 'not-notarized', notes=[] if notarized else [
            'Ad-hoc signature verifies integrity only. Developer ID signing, Apple notarization and stapling remain required for the trusted public channel.'
        ])
    else:
        # PowerShell performs PE, Authenticode and MSIX inspection with Windows APIs.
        command(['pwsh', '-NoProfile', '-File', 'scripts/verify-windows-packages.ps1', '-Architecture', arch])
        native = json.loads((ROOT / f'artifacts/verification/windows-signing-{arch}.json').read_text(encoding='utf-8-sig'))
        distribution = native['distribution']
        checks.update(native['checks'])
        command(['pwsh', '-NoProfile', '-File', 'scripts/verify-windows-installers.ps1', '-Architecture', arch])
        installers = json.loads((ROOT / f'artifacts/verification/windows-installers-{arch}.json').read_text(encoding='utf-8-sig'))
        checks.update(installers['checks'])
        binary = release / 'indiebiz-manager.exe'
        checks['exe-startup'] = {'status': 'passed', 'detail': smoke(binary, family, 'Standalone EXE', arch)}
        archive = one(ROOT / 'artifacts/portable', '*.zip')
        with temporary_directory(prefix='opsdeck-portable-') as temp:
            with zipfile.ZipFile(archive) as bundle:
                bundle.extractall(temp)
            restored = Path(temp) / 'OpsDeck/indiebiz-manager.exe'
            if sha256(restored) != sha256(binary):
                raise RuntimeError('Portable ZIP binary differs from the build')
            checks['portable-startup'] = {'status': 'passed', 'detail': smoke(restored, family, 'Extracted portable EXE', arch)}
    checks['updater-startup'] = {'status': 'passed', 'detail':
        'Every launched package reported fresh frontend-ready evidence, the exact compiled version/channel/tag/source/run identity and successful native updater initialization. Acceptance scope: startup identity and initialization.'}
    checks['package-structure'] = {'status': 'passed', 'detail': f'Current {version} {family}/{arch} package architecture, version and payload checks passed'}
    after = package_evidence(package_paths(family, arch))
    if before != after:
        raise RuntimeError('Package bytes changed during verification')
    report = {'schemaVersion': 1, 'platform': family, 'architecture': arch,
              'version': version, 'sourceCommit': os.environ['GITHUB_SHA'],
              'runId': os.environ['GITHUB_RUN_ID'], 'checks': checks, 'distribution': distribution, 'packages': after}
    out = ROOT / f'artifacts/verification/{family}-{arch}.json'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('platform', choices=['windows', 'macos', 'linux'])
    parser.add_argument('architecture', choices=['x64', 'arm64'])
    parser.add_argument('--smoke-binary', type=Path)
    parser.add_argument('--smoke-label', default='Installed application')
    args = parser.parse_args()
    if args.smoke_binary:
        if args.platform != 'windows':
            parser.error('--smoke-binary is only supported by Windows installer acceptance')
        from windows_pe import inspect_file
        inspect_file(args.smoke_binary, architecture=args.architecture)
        print(smoke(args.smoke_binary, args.platform, args.smoke_label, args.architecture))
    else:
        verify(args.platform, args.architecture)
