#!/usr/bin/env python3
"""Create unique, stable asset names for the rolling preview release."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import shutil
import sys


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: prepare-release-assets.py <input-dir> <output-dir>")
    source = Path(sys.argv[1]).resolve()
    target = Path(sys.argv[2]).resolve()
    if not source.is_dir():
        raise SystemExit(f"missing artifact directory: {source}")
    target.mkdir(parents=True, exist_ok=True)
    for old in target.iterdir():
        if old.is_file():
            old.unlink()
        else:
            shutil.rmtree(old)

    used: set[str] = set()
    assets: list[Path] = []
    for path in sorted(source.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(source)
        name = relative.name
        if name in used:
            name = "-".join(relative.parts[:-1]) + "-" + name
        if name in used:
            raise RuntimeError(f"cannot create unique asset name for {relative}")
        used.add(name)
        destination = target / name
        shutil.copyfile(path, destination)
        assets.append(destination)

    if not assets:
        raise SystemExit("no release assets found")
    lines = [f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n" for path in assets]
    (target / "SHA256SUMS.txt").write_text("".join(lines), encoding="utf-8")

    run_url = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
    notes = f"""# OpsDeck continuous preview {os.environ['GITHUB_SHA'][:7]}

This rolling prerelease is rebuilt after every successful full-platform build on `main`.

## Download matrix

- Windows x64 and ARM64: MSI, NSIS, standalone EXE, portable ZIP and MSIX.
- macOS ARM64 and x64: DMG and APP ZIP.
- Linux x64 and ARM64: DEB, RPM, AppImage, portable tar.gz and standalone binary.

## Verification

- TypeScript checks and 179+ business/protocol tests pass.
- Rust native tests pass.
- Windows ARM64 native MSIX installation and startup verified.
- macOS ARM64 and x64 startup and DMG verification pass.
- Linux ARM64 DEB installation, AppImage and portable startup verified.

Build run: {run_url}

## Distribution boundary

These are engineering preview packages, not signed production releases. Microsoft Store certification is still required for the supported Windows Store installation path. macOS Developer ID signing and notarization, Microsoft Store-external signing and production tax-provider validation are not implied by this download page.

Portable packages do not store ledger data inside the archive directory. Back up data before migrating. Do not install development root certificates or disable Smart App Control on customer machines.
"""
    (target / "RELEASE_NOTES.md").write_text(notes, encoding="utf-8")
    print(f"Prepared {len(assets)} unique release assets")


if __name__ == "__main__":
    main()
