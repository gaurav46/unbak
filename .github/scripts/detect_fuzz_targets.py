#!/usr/bin/env python3
"""Detect Rust/fuzz workspace presence and enumerate cargo-fuzz targets for GitHub Actions."""

from __future__ import annotations

import argparse
import json
import os
import sys
import tomllib
from collections.abc import Mapping
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def detect_components(root: Path) -> tuple[bool, bool, list[str]]:
    """Return ``(has_rust, has_fuzz, fuzz_targets)`` for the repository at ``root``."""
    has_rust = (root / "Cargo.toml").is_file()
    fuzz_manifest = root / "fuzz" / "Cargo.toml"
    has_fuzz = fuzz_manifest.is_file()
    if not has_fuzz:
        return has_rust, False, []

    with fuzz_manifest.open("rb") as fh:
        data = tomllib.load(fh)
    raw_bins = data.get("bin", [])
    targets = [
        entry["name"]
        for entry in raw_bins
        if isinstance(entry, dict) and isinstance(entry.get("name"), str) and entry["name"]
    ]
    return has_rust, True, targets


def format_outputs(has_rust: bool, has_fuzz: bool, targets: list[str]) -> list[str]:
    """Format ``rust``, ``fuzz``, and compact JSON ``fuzz_targets`` output lines."""
    targets_json = json.dumps(targets, separators=(",", ":"))
    return [
        f"rust={'true' if has_rust else 'false'}",
        f"fuzz={'true' if has_fuzz else 'false'}",
        f"fuzz_targets={targets_json}",
    ]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Detect Cargo.toml, fuzz/Cargo.toml, and cargo-fuzz [[bin]] target names, "
            "writing GitHub Actions step outputs."
        )
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=REPO_ROOT,
        help="Repository root directory (defaults to the repo containing this script).",
    )
    return parser.parse_args(argv)


def main(
    argv: list[str] | None = None,
    env: Mapping[str, str] | None = None,
) -> int:
    args = parse_args(argv)
    environ = os.environ if env is None else env
    has_rust, has_fuzz, targets = detect_components(args.root)
    lines = format_outputs(has_rust, has_fuzz, targets)

    github_output = environ.get("GITHUB_OUTPUT", "")
    if github_output:
        with Path(github_output).open("a", encoding="utf-8") as fh:
            for line in lines:
                fh.write(f"{line}\n")
    else:
        for line in lines:
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
