"""Shared release build helpers. No network access or credential handling."""
import hashlib
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {
    ('windows', 'x64'): 'x86_64-pc-windows-msvc', ('windows', 'arm64'): 'aarch64-pc-windows-msvc',
    ('linux', 'x64'): 'x86_64-unknown-linux-gnu', ('linux', 'arm64'): 'aarch64-unknown-linux-gnu',
    ('macos', 'x64'): 'x86_64-apple-darwin', ('macos', 'arm64'): 'aarch64-apple-darwin',
}


def command(args, *, output_path=None):
    result = subprocess.run(args, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf8', errors='replace')
    if output_path is not None:
        Path(output_path).write_text(result.stdout, encoding='utf8')
    # A legacy console must never mask a command's real exit status. Preserve
    # full Unicode in the evidence file and escape only unsupported log glyphs.
    encoding = getattr(sys.stdout, 'encoding', None) or 'utf8'
    printable = result.stdout.encode(encoding, errors='backslashreplace').decode(encoding)
    print(printable, end='', flush=True)
    if result.returncode:
        raise RuntimeError(f'Command failed ({result.returncode}): {args[0]}')
    return result.stdout


def one(directory, pattern):
    paths = list(directory.glob(pattern))
    if len(paths) != 1 or not paths[0].is_file() or paths[0].is_symlink():
        raise ValueError(f'Expected exactly one regular package: {directory}/{pattern}')
    return paths[0]


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def package_paths(family, arch):
    release = ROOT / f'src-tauri/target/{TARGETS[family, arch]}/release'
    if family == 'windows':
        patterns = {'msi': (release / 'bundle/msi', '*.msi'), 'setup': (release / 'bundle/nsis', '*-setup.exe'),
                    'standalone': (release, 'indiebiz-manager.exe'), 'portable': (ROOT / 'artifacts/portable', '*.zip'),
                    'msix': (ROOT / 'artifacts/msix', '*.msix')}
    elif family == 'linux':
        patterns = {'deb': (release / 'bundle/deb', '*.deb'), 'rpm': (release / 'bundle/rpm', '*.rpm'),
                    'appimage': (release / 'bundle/appimage', '*.AppImage'),
                    'portable': (ROOT / f'artifacts/linux/{arch}', '*.tar.gz'), 'standalone': (release, 'indiebiz-manager')}
    else:
        patterns = {'dmg': (ROOT / f'artifacts/macos/{arch}', '*.dmg'), 'app': (ROOT / f'artifacts/macos/{arch}', '*.app.zip')}
    return {kind: one(directory, pattern) for kind, (directory, pattern) in patterns.items()}


def package_evidence(paths):
    return [{'kind': kind, 'path': path.relative_to(ROOT).as_posix(), 'size': path.stat().st_size, 'sha256': sha256(path)}
            for kind, path in sorted(paths.items())]
