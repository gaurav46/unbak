#!/usr/bin/env python3
"""Verify that #[ignore] tests are not manual benchmarks or timing harnesses.

In this repository, #[ignore] is reserved strictly for Docker and factory
integration tests executed by `cargo test -- --ignored` (PR smoke and Nightly).
Manual benchmarks and timing harnesses belong in `crates/<crate>/benches/` as
`[[bench]]` targets with `harness = false`.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CRATES_DIR = REPO_ROOT / "crates"

IGNORE_ATTR_START_RE = re.compile(r"^\s*#\[\s*ignore\b")
IGNORE_REASON_RE = re.compile(r'#\[\s*ignore\s*=\s*"((?:\\.|[^"\\])*)"\s*\]', re.DOTALL)
FN_DEF_RE = re.compile(
    r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
ATTR_LINE_RE = re.compile(r"^\s*#\[")

BENCH_NAME_RE = re.compile(
    r"(?:^|_)bench(?:mark)?s?(?:_|$)|latency_harness|timing_harness",
    re.IGNORECASE,
)
BENCH_REASON_RE = re.compile(
    r"\bbench(?:mark)?s?\b|\btiming\s+harness\b|\blatency\s+harness\b"
    r"|\bthroughput\b|\bperf(?:ormance)?\s+(?:bench|harness|test)\b",
    re.IGNORECASE,
)


def collect_rust_files(paths: list[Path]) -> tuple[list[Path], list[str]]:
    """Expand directories into sorted *.rs files and validate paths."""
    files: list[Path] = []
    errors: list[str] = []
    for path in paths:
        if path.is_dir():
            matched = sorted(
                p
                for p in path.rglob("*.rs")
                if p.is_file() and "target" not in p.parts
            )
            if not matched:
                errors.append(f"{path}: no .rs files found")
            files.extend(matched)
        elif path.is_file():
            files.append(path)
        else:
            errors.append(f"{path}: path does not exist")
    return files, errors


def _format_rel_path(path: Path) -> str:
    try:
        return path.resolve().relative_to(REPO_ROOT).as_posix()
    except ValueError:
        return path.as_posix()


def check_rust_file(path: Path) -> tuple[int, list[str]]:
    """Inspect a single Rust source file for #[ignore] benchmark/timing tests.

    Returns (ignored_test_count, errors).
    """
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        return 0, [f"{path}: failed to read file: {exc}"]

    lines = raw.splitlines()
    rel_path = _format_rel_path(path)
    errors: list[str] = []
    ignored_count = 0

    idx = 0
    num_lines = len(lines)
    in_block_comment = False

    while idx < num_lines:
        line = lines[idx]
        stripped = line.strip()

        if in_block_comment:
            if "*/" in stripped:
                in_block_comment = False
            idx += 1
            continue

        if stripped.startswith("/*"):
            if "*/" not in stripped[2:]:
                in_block_comment = True
            idx += 1
            continue

        if stripped.startswith("//"):
            idx += 1
            continue

        if IGNORE_ATTR_START_RE.match(line):
            attr_lineno = idx + 1
            attr_lines = [line]
            while "]" not in attr_lines[-1] and idx + 1 < num_lines:
                idx += 1
                attr_lines.append(lines[idx])
            attr_text = "\n".join(attr_lines)

            reason_match = IGNORE_REASON_RE.search(attr_text)
            reason = reason_match.group(1) if reason_match else ""

            # Look ahead past stacked attributes, doc comments, and blank lines to find `fn <name>`.
            fn_name: str | None = None
            look = idx + 1
            while look < num_lines:
                probe = lines[look]
                probe_stripped = probe.strip()
                if not probe_stripped or probe_stripped.startswith("//"):
                    look += 1
                    continue
                if ATTR_LINE_RE.match(probe):
                    while "]" not in lines[look] and look + 1 < num_lines:
                        look += 1
                    look += 1
                    continue
                fn_match = FN_DEF_RE.match(probe)
                if fn_match:
                    fn_name = fn_match.group(1)
                break

            ignored_count += 1
            bad_name = fn_name is not None and bool(BENCH_NAME_RE.search(fn_name))
            bad_reason = bool(reason) and bool(BENCH_REASON_RE.search(reason))
            if bad_name or bad_reason:
                label = fn_name or "<unknown fn>"
                details: list[str] = []
                if bad_name:
                    details.append(f"test name '{label}' looks like a benchmark or timing harness")
                if bad_reason:
                    details.append(f"ignore reason {reason!r} references a benchmark or timing harness")
                errors.append(
                    f"{rel_path}:{attr_lineno}: #[ignore] test '{label}' violates benchmark policy "
                    f"({'; '.join(details)}). Move manual benchmarks to crates/<crate>/benches/ "
                    "as a [[bench]] target with `harness = false`; #[ignore] is reserved for "
                    "Docker and factory integration tests."
                )

        idx += 1

    return ignored_count, errors


def check_paths(paths: list[Path]) -> tuple[int, int, list[str]]:
    """Validate all Rust files under the given paths. Returns (file_count, ignored_count, errors)."""
    files, errors = collect_rust_files(paths)
    total_ignored = 0
    for rs_file in files:
        ignored_count, file_errors = check_rust_file(rs_file)
        total_ignored += ignored_count
        errors.extend(file_errors)
    return len(files), total_ignored, errors


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    targets = [Path(arg) for arg in args] if args else [DEFAULT_CRATES_DIR]
    file_count, ignored_count, errors = check_paths(targets)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print(
        f"Ignored test policy check passed: {file_count} Rust file(s) scanned, "
        f"{ignored_count} #[ignore] test(s) verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
