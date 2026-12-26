"""Shared parser for Rust clap `#[arg(...)]` `--long` CLI flags."""

from __future__ import annotations

import re
from pathlib import Path


def parse_clap_long_flags_from_source(
    source: str, struct_name: str, source_label: str = "<source>"
) -> set[str]:
    """Parse clap --long flags from a Rust struct definition."""
    match = re.search(
        rf"struct\s+{re.escape(struct_name)}\s*\{{(?P<body>.*?)\n\}}",
        source,
        re.DOTALL,
    )
    if not match:
        raise ValueError(f"could not locate struct {struct_name} in {source_label}")
    body = match.group("body")

    flags: set[str] = set()
    pending_args: list[str] = []
    collecting_arg: list[str] | None = None
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if collecting_arg is not None:
            collecting_arg.append(line)
            if ")]" in line:
                pending_args.append(" ".join(collecting_arg))
                collecting_arg = None
            continue
        if line.startswith("#[arg("):
            if ")]" in line:
                pending_args.append(line)
            else:
                collecting_arg = [line]
            continue
        if pending_args and not line.startswith("#[") and not line.startswith("//"):
            field_match = re.match(r"(?:pub\s+)?(?P<name>[a-zA-Z0-9_]+)\s*:", line)
            if field_match:
                combined_arg = " ".join(pending_args)
                explicit = re.search(r'long\s*=\s*"([^"]+)"', combined_arg)
                if explicit:
                    flags.add(f"--{explicit.group(1)}")
                elif re.search(r"\blong\b", combined_arg):
                    flags.add(f"--{field_match.group('name').replace('_', '-')}")
                pending_args.clear()
    if not flags:
        raise ValueError(f"no clap --long flags parsed from {struct_name} in {source_label}")
    return flags


def extract_clap_long_flags(main_rs: Path, struct_name: str) -> set[str]:
    """Read a Rust source file and extract all clap --long flags from struct_name."""
    return parse_clap_long_flags_from_source(
        main_rs.read_text(encoding="utf-8"), struct_name, str(main_rs)
    )
