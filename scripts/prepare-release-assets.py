#!/usr/bin/env python3
"""Aggregate the current run's strict six-build / 24-package release matrix."""

from __future__ import annotations

import argparse
import os
from pathlib import Path

from release_assets import ReleaseAssetError, prepare_release_assets, read_json


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input_dir", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--version", help="expected package version (defaults to package.json)")
    parser.add_argument("--source-commit", default=os.environ.get("GITHUB_SHA", ""))
    parser.add_argument("--run-id", default=os.environ.get("GITHUB_RUN_ID", ""))
    parser.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", "flyfish-dev/opsdeck"))
    parser.add_argument("--channel", choices=("preview", "stable"), default="preview")
    arguments = parser.parse_args()
    try:
        version = arguments.version or read_json(Path(__file__).resolve().parents[1] / "package.json")["version"]
        manifest = prepare_release_assets(arguments.input_dir, arguments.output_dir, version=version,
                                          source_commit=arguments.source_commit, run_id=arguments.run_id,
                                          channel=arguments.channel, repository=arguments.repository)
    except (ReleaseAssetError, OSError, KeyError) as error:
        parser.error(str(error))
    print(f"Prepared {manifest['packageCount']} verified packages for OpsDeck {manifest['version']} ({manifest['channel']})")


if __name__ == "__main__":
    main()
