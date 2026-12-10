#!/usr/bin/env python3
"""Collect only the declared deliverables and bind evidence to their exact bytes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
from collect_release_support import package_paths, package_evidence

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {
    ('windows', 'x64'): 'x86_64-pc-windows-msvc', ('windows', 'arm64'): 'aarch64-pc-windows-msvc',
    ('linux', 'x64'): 'x86_64-unknown-linux-gnu', ('linux', 'arm64'): 'aarch64-unknown-linux-gnu',
    ('macos', 'x64'): 'x86_64-apple-darwin', ('macos', 'arm64'): 'aarch64-apple-darwin',
}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def collect(platform, arch):
    version = json.loads((ROOT / 'package.json').read_text())['version']
    source = json.loads((ROOT / 'artifacts/verification/source.json').read_text())
    verification = json.loads((ROOT / f'artifacts/verification/{platform}-{arch}.json').read_text())
    commit, run = os.environ['GITHUB_SHA'], os.environ['GITHUB_RUN_ID']
    for evidence in [source, verification]:
        if (evidence['version'], evidence['sourceCommit'], evidence['runId']) != (version, commit, run):
            raise ValueError('Verification evidence is from another version, commit or workflow run')
    if (verification['platform'], verification['architecture']) != (platform, arch):
        raise ValueError('Native verification belongs to another platform or architecture')
    selected = package_paths(platform, arch)
    if package_evidence(selected) != verification['packages']:
        raise ValueError('Package bytes have changed since native verification')
    out = ROOT / f'artifacts/release/{platform}-{arch}'
    if out.exists():
        raise ValueError(f'Refusing to overwrite a release collection: {out}')
    files = []
    out.mkdir(parents=True)
    for kind, candidate in selected.items():
        destination = out / candidate.name
        if destination.exists():
            raise ValueError(f'Duplicate filename: {candidate.name}')
        shutil.copy2(candidate, destination)
        expected = next(item for item in verification['packages'] if item['kind'] == kind)
        if destination.stat().st_size != expected['size'] or digest(destination) != expected['sha256']:
            raise ValueError(f'Package bytes changed during collection: {kind}')
        files.append({'kind': kind, 'path': destination.name, 'size': destination.stat().st_size, 'sha256': digest(destination)})
    manifest = {'schemaVersion': 1, 'platform': platform, 'architecture': arch, 'version': version,
                'sourceCommit': commit, 'runId': run, 'files': files,
                'checks': {**source['checks'], **verification['checks']}, 'distribution': verification['distribution']}
    (out / 'build-manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(f'Collected {platform}/{arch}: {len(files)} verified packages')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('platform', choices=['windows', 'macos', 'linux'])
    parser.add_argument('architecture', choices=['x64', 'arm64'])
    args = parser.parse_args()
    collect(args.platform, args.architecture)
