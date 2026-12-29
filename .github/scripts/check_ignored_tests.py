#!/usr/bin/env python3
"""Verify test and benchmark hygiene across Rust crates.

In this repository:
- `#[ignore]` is reserved strictly for Docker and factory integration tests
  executed by `cargo test -- --ignored` (PR smoke and Nightly).
- Manual benchmarks, timing harnesses, and wall-clock p95/speedup/relative-timing
  assertions belong in `crates/<crate>/benches/` as `[[bench]]` targets with
  `harness = false` (executed in release mode by Nightly `benchmarks`), not in
  `#[test]` / `#[tokio::test]` functions.
"""

from __future__ import annotations

import re
import shlex
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CRATES_DIR = REPO_ROOT / "crates"
DEFAULT_CI_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "ci.yml"
SMOKE_TEST_PREFIX = "smoke_"

IGNORE_ATTR_START_RE = re.compile(r"^\s*#\[\s*ignore\b")
TEST_ATTR_START_RE = re.compile(r"^\s*#\[\s*(?:(?:core|std|tokio)::)?test(?:\b|\s*\()")
IGNORE_REASON_RE = re.compile(r'#\[\s*ignore\s*=\s*"((?:\\.|[^"\\])*)"\s*\]', re.DOTALL)
FN_DEF_RE = re.compile(
    r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
ATTR_LINE_RE = re.compile(r"^\s*#\[")

BENCH_NAME_RE = re.compile(
    r"(?:^|_)bench(?:mark)?s?(?:_|$)|latency_harness|timing_harness|(?:^|_)speedup(?:_|$)",
    re.IGNORECASE,
)
BENCH_REASON_RE = re.compile(
    r"\bbench(?:mark)?s?\b|\btiming\s+harness\b|\blatency\s+harness\b"
    r"|\bthroughput\b|\bperf(?:ormance)?\s+(?:bench|harness|test)\b",
    re.IGNORECASE,
)

# Wall-clock benchmark assertion patterns inside non-ignored #[test] / #[tokio::test] bodies.
# These target benchmark/perf assertions (percentiles, speedup ratios, relative elapsed/latency
# comparisons, and explicit benchmark/regression-budget elapsed guards) without flagging
# legitimate deterministic timeout, shutdown, cancellation, or retry-backoff tests.
PERCENTILE_ASSERT_RE = re.compile(
    r"\b[A-Za-z0-9_]*p(?:50|90|95|99)(?:_[A-Za-z0-9_]*)?\b\s*(?:<=?|<|>=?|>)"
)
SPEEDUP_ASSERT_RE = re.compile(
    r"\b[A-Za-z0-9_]*speedup[A-Za-z0-9_]*\b\s*(?:>=?|>|<=?|<)"
)
RELATIVE_TIMING_ASSERT_RE = re.compile(
    r"\b[A-Za-z0-9_]*(?:elapsed|latency|duration|dur)\b\s*(?:<=?|<|>=?|>)\s*"
    r"[A-Za-z0-9_]*(?:elapsed|latency|duration|dur)\b"
)
BENCH_ELAPSED_CONTEXT_RE = re.compile(
    r"\b(?:bench(?:mark)?|speedup|p95|p99|throughput|regression\s+budget|beat\s+legacy|outperform)\b",
    re.IGNORECASE,
)
ELAPSED_COMPARISON_RE = re.compile(
    r"\b[A-Za-z0-9_]*elapsed\b(?:\s*\(\s*\))?(?:\.as_[a-z0-9_]+\(\))?\s*(?:<=?|<)"
)

RUN_STEP_RE = re.compile(r"^(\s*)(?:-\s+)?run\s*:\s*(.*)$")
SHELL_SEPARATORS = {"&&", "||", ";"}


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


ASSERT_CALL_RE = re.compile(r"\bassert!\s*\(")


@dataclass
class _RustLexState:
    block_comment_depth: int = 0
    in_string: bool = False
    raw_string_hashes: int | None = None


def _strip_line_comment_and_strings(
    line: str, state: _RustLexState | None = None
) -> str:
    """Return line with Rust string/char literals and comments blanked.

    Maintains multi-line state (block comments, strings, raw strings) via `state`
    when scanning across lines, and preserves character offsets for code tokens.
    """
    if state is None:
        state = _RustLexState()
    out: list[str] = []
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]

        if state.block_comment_depth > 0:
            if ch == "/" and i + 1 < n and line[i + 1] == "*":
                state.block_comment_depth += 1
                out.append("  ")
                i += 2
                continue
            if ch == "*" and i + 1 < n and line[i + 1] == "/":
                state.block_comment_depth -= 1
                out.append("  ")
                i += 2
                continue
            out.append(" ")
            i += 1
            continue

        if state.raw_string_hashes is not None:
            hashes = state.raw_string_hashes
            if ch == '"' and line[i + 1 : i + 1 + hashes] == "#" * hashes:
                state.raw_string_hashes = None
                out.append(" " * (1 + hashes))
                i += 1 + hashes
                continue
            out.append(" ")
            i += 1
            continue

        if state.in_string:
            if ch == "\\" and i + 1 < n:
                out.append("  ")
                i += 2
                continue
            if ch == '"':
                state.in_string = False
            out.append(" ")
            i += 1
            continue

        if ch == "/" and i + 1 < n and line[i + 1] == "/":
            break
        if ch == "/" and i + 1 < n and line[i + 1] == "*":
            state.block_comment_depth = 1
            out.append("  ")
            i += 2
            continue

        # Raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
        if i == 0 or not (line[i - 1].isalnum() or line[i - 1] == "_"):
            raw_prefix_end: int | None = None
            if ch == "r":
                raw_prefix_end = i + 1
            elif ch in ("b", "c") and i + 1 < n and line[i + 1] == "r":
                raw_prefix_end = i + 2
            if raw_prefix_end is not None:
                k = raw_prefix_end
                while k < n and line[k] == "#":
                    k += 1
                if k < n and line[k] == '"':
                    state.raw_string_hashes = k - raw_prefix_end
                    out.append(" " * (k + 1 - i))
                    i = k + 1
                    continue

        if ch == '"':
            state.in_string = True
            out.append(" ")
            i += 1
            continue

        # Char literals ('a', '{', '\'', '\x7f', '\u{1F600}') without matching lifetimes ('a, 'static).
        if ch == "'":
            if i + 1 < n and line[i + 1] == "\\":
                j = i + 2
                if j < n:
                    j += 1
                while j < n and line[j] != "'":
                    j += 1
                if j < n and line[j] == "'":
                    out.append(" " * (j + 1 - i))
                    i = j + 1
                    continue
            elif i + 2 < n and line[i + 1] != "'" and line[i + 2] == "'":
                out.append("   ")
                i += 3
                continue

        out.append(ch)
        i += 1
    return "".join(out)


def _find_fn_body_range(lines: list[str], fn_idx: int) -> tuple[int, int] | None:
    """Return (start_idx, end_idx) inclusive line indices for the `{ ... }` body of fn_idx."""
    num_lines = len(lines)
    depth = 0
    started = False
    start_idx = fn_idx
    lex_state = _RustLexState()
    for cur in range(fn_idx, num_lines):
        sanitized = _strip_line_comment_and_strings(lines[cur], lex_state)
        for ch in sanitized:
            if ch == "{":
                if not started:
                    started = True
                    start_idx = cur
                depth += 1
            elif ch == "}" and started:
                depth -= 1
                if depth == 0:
                    return start_idx, cur
            elif ch == ";" and not started:
                return None
    return None


def _find_wall_clock_bench_assertions(
    lines: list[str], body_start: int, body_end: int
) -> list[tuple[int, str]]:
    """Scan a test function body for wall-clock benchmark/p95/speedup assertions."""
    lex_state = _RustLexState()
    sanitized_body = [
        _strip_line_comment_and_strings(lines[cur], lex_state)
        for cur in range(body_start, body_end + 1)
    ]
    findings: list[tuple[int, str]] = []
    idx = body_start
    while idx <= body_end:
        code_line = sanitized_body[idx - body_start]
        match = ASSERT_CALL_RE.search(code_line)
        if not match:
            idx += 1
            continue

        assert_lineno = idx + 1
        # Collect the full assert!(...) expression across lines via paren depth.
        raw_parts: list[str] = []
        code_parts: list[str] = []
        paren_depth = 0
        pos_start = match.end() - 1  # points at '('
        cur = idx
        while cur <= body_end:
            c_line = sanitized_body[cur - body_start]
            slice_code = c_line[pos_start:] if cur == idx else c_line
            slice_raw = lines[cur][pos_start:] if cur == idx else lines[cur]
            code_parts.append(slice_code)
            raw_parts.append(slice_raw)
            for ch in slice_code:
                if ch == "(":
                    paren_depth += 1
                elif ch == ")":
                    paren_depth -= 1
                    if paren_depth == 0:
                        break
            if paren_depth == 0:
                break
            cur += 1

        code_expr = " ".join(code_parts)
        raw_expr = " ".join(raw_parts)

        reason: str | None = None
        if PERCENTILE_ASSERT_RE.search(code_expr):
            reason = "percentile latency assertion (p50/p90/p95/p99)"
        elif SPEEDUP_ASSERT_RE.search(code_expr):
            reason = "wall-clock speedup assertion"
        elif RELATIVE_TIMING_ASSERT_RE.search(code_expr):
            reason = "relative wall-clock elapsed/latency comparison"
        elif ELAPSED_COMPARISON_RE.search(code_expr) and BENCH_ELAPSED_CONTEXT_RE.search(raw_expr):
            reason = "wall-clock benchmark/regression-budget elapsed assertion"

        if reason is not None:
            findings.append((assert_lineno, reason))

        idx = cur + 1

    return findings


def _inspect_rust_file(path: Path) -> tuple[int, set[str], list[str]]:
    """Inspect a single Rust source file for #[ignore] benchmark/timing tests, smoke_ tests,
    and non-ignored #[test] / #[tokio::test] benchmark or wall-clock perf assertions.

    Returns (ignored_test_count, smoke_test_names, errors).
    """
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        return 0, set(), [f"{path}: failed to read file: {exc}"]

    lines = raw.splitlines()
    rel_path = _format_rel_path(path)
    is_bench_file = "benches" in path.parts
    errors: list[str] = []
    smoke_tests: set[str] = set()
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

        if IGNORE_ATTR_START_RE.match(line) or TEST_ATTR_START_RE.match(line):
            # Collect the full stacked attribute block preceding the target `fn`.
            block_start = idx
            has_ignore = False
            has_test = False
            ignore_lineno = idx + 1
            test_lineno = idx + 1
            ignore_reason = ""
            fn_name: str | None = None
            fn_idx: int | None = None

            look = idx
            while look < num_lines:
                probe = lines[look]
                probe_stripped = probe.strip()
                if not probe_stripped or probe_stripped.startswith("//"):
                    look += 1
                    continue
                if ATTR_LINE_RE.match(probe):
                    attr_start_lineno = look + 1
                    attr_lines = [probe]
                    while "]" not in attr_lines[-1] and look + 1 < num_lines:
                        look += 1
                        attr_lines.append(lines[look])
                    attr_text = "\n".join(attr_lines)
                    if IGNORE_ATTR_START_RE.match(probe):
                        has_ignore = True
                        ignore_lineno = attr_start_lineno
                        reason_match = IGNORE_REASON_RE.search(attr_text)
                        if reason_match:
                            ignore_reason = reason_match.group(1)
                    if TEST_ATTR_START_RE.match(probe):
                        has_test = True
                        test_lineno = attr_start_lineno
                    look += 1
                    continue
                fn_match = FN_DEF_RE.match(probe)
                if fn_match:
                    fn_name = fn_match.group(1)
                    fn_idx = look
                break

            if has_ignore:
                ignored_count += 1
                if fn_name is not None and fn_name.startswith(SMOKE_TEST_PREFIX):
                    smoke_tests.add(fn_name)

                bad_name = fn_name is not None and bool(BENCH_NAME_RE.search(fn_name))
                bad_reason = bool(ignore_reason) and bool(BENCH_REASON_RE.search(ignore_reason))
                if bad_name or bad_reason:
                    label = fn_name or "<unknown fn>"
                    details: list[str] = []
                    if bad_name:
                        details.append(f"test name '{label}' looks like a benchmark or timing harness")
                    if bad_reason:
                        details.append(
                            f"ignore reason {ignore_reason!r} references a benchmark or timing harness"
                        )
                    errors.append(
                        f"{rel_path}:{ignore_lineno}: #[ignore] test '{label}' violates benchmark policy "
                        f"({'; '.join(details)}). Move manual benchmarks to crates/<crate>/benches/ "
                        "as a [[bench]] target with `harness = false`; #[ignore] is reserved for "
                        "Docker and factory integration tests."
                    )
            elif has_test and not is_bench_file and fn_name is not None:
                if BENCH_NAME_RE.search(fn_name):
                    errors.append(
                        f"{rel_path}:{test_lineno}: test '{fn_name}' violates benchmark policy "
                        "(test name looks like a benchmark or timing harness). Move benchmarks to "
                        "crates/<crate>/benches/ as a [[bench]] target with `harness = false`."
                    )
                if fn_idx is not None:
                    body_range = _find_fn_body_range(lines, fn_idx)
                    if body_range is not None:
                        body_start, body_end = body_range
                        for assert_lineno, reason in _find_wall_clock_bench_assertions(
                            lines, body_start, body_end
                        ):
                            errors.append(
                                f"{rel_path}:{assert_lineno}: test '{fn_name}' violates benchmark policy "
                                f"({reason}). Keep functional/invariant assertions in `cargo test` and "
                                "move wall-clock performance benchmarks to crates/<crate>/benches/ as "
                                "a [[bench]] target with `harness = false`."
                            )

            idx = max(block_start + 1, look)
            continue

        idx += 1

    return ignored_count, smoke_tests, errors


def check_rust_file(path: Path) -> tuple[int, list[str]]:
    """Inspect a single Rust source file for #[ignore] benchmark/timing tests.

    Returns (ignored_test_count, errors).
    """
    ignored_count, _, errors = _inspect_rust_file(path)
    return ignored_count, errors


def resolve_crate_name(rs_file: Path, crates_dir: Path) -> tuple[str | None, str | None]:
    """Resolve the Cargo package name for a Rust file under crates/<dir>/."""
    resolved_crates = crates_dir.resolve()
    resolved_file = rs_file.resolve()
    try:
        rel = resolved_file.relative_to(resolved_crates)
    except ValueError:
        return None, f"{rs_file}: file is not under crates directory {crates_dir}"

    if len(rel.parts) < 2:
        return None, f"{_format_rel_path(rs_file)}: expected file inside crates/<crate>/..."

    crate_dir = resolved_crates / rel.parts[0]
    manifest_path = crate_dir / "Cargo.toml"
    if not manifest_path.is_file():
        return None, f"{_format_rel_path(manifest_path)}: missing Cargo.toml for crate '{rel.parts[0]}'"

    try:
        with manifest_path.open("rb") as handle:
            manifest = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        return None, f"{_format_rel_path(manifest_path)}: failed to parse Cargo.toml: {exc}"

    package = manifest.get("package")
    pkg_name = package.get("name") if isinstance(package, dict) else None
    if not isinstance(pkg_name, str) or not pkg_name.strip():
        return None, f"{_format_rel_path(manifest_path)}: missing [package].name"

    return pkg_name.strip(), None


def discover_smoke_crates(crates_dir: Path) -> tuple[set[str], list[str]]:
    """Discover every crate package name under crates_dir defining an #[ignore] smoke_* test."""
    files, errors = collect_rust_files([crates_dir])
    smoke_crates: set[str] = set()
    crate_cache: dict[str, str | None] = {}
    resolved_crates = crates_dir.resolve()

    for rs_file in files:
        _, smoke_tests, file_errors = _inspect_rust_file(rs_file)
        errors.extend(file_errors)
        if not smoke_tests:
            continue

        try:
            crate_key = rs_file.resolve().relative_to(resolved_crates).parts[0]
        except (ValueError, IndexError):
            crate_key = str(rs_file)

        if crate_key in crate_cache:
            pkg_name = crate_cache[crate_key]
        else:
            pkg_name, err = resolve_crate_name(rs_file, crates_dir)
            crate_cache[crate_key] = pkg_name
            if err:
                errors.append(err)
                continue

        if pkg_name:
            smoke_crates.add(pkg_name)

    return smoke_crates, errors


def _extract_job_block(workflow_text: str, job_name: str) -> list[str] | None:
    """Extract the indented lines belonging to a job under `jobs:` without PyYAML."""
    lines = workflow_text.splitlines()
    in_jobs = False
    job_indent: int | None = None
    job_pattern = re.compile(rf"^(\s+){re.escape(job_name)}\s*:\s*(?:#.*)?$")
    job_lines: list[str] = []

    for line in lines:
        stripped = line.strip()
        if not in_jobs:
            if re.match(r"^jobs\s*:\s*(?:#.*)?$", line):
                in_jobs = True
            continue

        if job_indent is None:
            if stripped and not stripped.startswith("#") and not line[0].isspace():
                return None
            match = job_pattern.match(line)
            if match:
                job_indent = len(match.group(1))
            continue

        if not stripped or stripped.startswith("#"):
            job_lines.append(line)
            continue

        indent = len(line) - len(line.lstrip(" "))
        if indent <= job_indent:
            break
        job_lines.append(line)

    return job_lines if job_indent is not None else None


def _extract_run_commands(job_lines: list[str]) -> list[str]:
    """Extract shell commands from `run:` steps within a YAML job block."""
    commands: list[str] = []
    idx = 0
    num_lines = len(job_lines)

    while idx < num_lines:
        line = job_lines[idx]
        match = RUN_STEP_RE.match(line)
        if not match:
            idx += 1
            continue

        key_indent = len(match.group(1))
        if line.lstrip().startswith("- "):
            key_indent += 2
        rhs = match.group(2).strip()

        if rhs and rhs[0] in ("|", ">") and re.match(r"^[|>][+-]?\d*(?:\s+#.*)?$", rhs):
            is_folded = rhs[0] == ">"
            block_lines: list[str] = []
            idx += 1
            while idx < num_lines:
                next_line = job_lines[idx]
                if not next_line.strip():
                    block_lines.append("")
                    idx += 1
                    continue
                next_indent = len(next_line) - len(next_line.lstrip(" "))
                if next_indent <= key_indent:
                    break
                block_lines.append(next_line.strip())
                idx += 1
            joiner = " " if is_folded else "\n"
            commands.append(joiner.join(block_lines).strip())
            continue

        if len(rhs) >= 2 and rhs[0] == rhs[-1] and rhs[0] in ("'", '"'):
            rhs = rhs[1:-1]
        if rhs:
            commands.append(rhs)
        idx += 1

    return commands


def _parse_cargo_test_packages(cmd: str) -> tuple[set[str], bool, bool]:
    """Parse `-p`/`--package` arguments from any `cargo test` invocation in a shell command.

    Returns (packages, found_cargo_test, uses_workspace).
    """
    normalized = re.sub(r"\\\r?\n", " ", cmd)
    packages: set[str] = set()
    found_cargo_test = False
    uses_workspace = False

    for raw_line in normalized.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        try:
            tokens = shlex.split(line, comments=True)
        except ValueError:
            continue

        segments: list[list[str]] = []
        current: list[str] = []
        for token in tokens:
            if token in SHELL_SEPARATORS:
                if current:
                    segments.append(current)
                    current = []
            else:
                current.append(token)
        if current:
            segments.append(current)

        for seg in segments:
            if len(seg) < 2 or seg[0] != "cargo":
                continue
            sub_idx = 1
            if sub_idx < len(seg) and seg[sub_idx].startswith("+"):
                sub_idx += 1
            if sub_idx >= len(seg) or seg[sub_idx] != "test":
                continue

            found_cargo_test = True
            arg_idx = sub_idx + 1
            while arg_idx < len(seg):
                arg = seg[arg_idx]
                if arg == "--":
                    break
                if arg in ("--workspace", "--all"):
                    uses_workspace = True
                elif arg in ("-p", "--package"):
                    if arg_idx + 1 < len(seg) and seg[arg_idx + 1] != "--":
                        packages.add(seg[arg_idx + 1])
                        arg_idx += 1
                elif arg.startswith("--package="):
                    pkg = arg.split("=", 1)[1]
                    if pkg:
                        packages.add(pkg)
                elif arg.startswith("-p="):
                    pkg = arg.split("=", 1)[1]
                    if pkg:
                        packages.add(pkg)
                arg_idx += 1

    return packages, found_cargo_test, uses_workspace


def extract_integration_smoke_packages(ci_workflow: Path) -> tuple[set[str], list[str]]:
    """Extract the configured `-p`/`--package` crate names from `integration-smoke` in ci.yml."""
    rel_path = _format_rel_path(ci_workflow)
    try:
        workflow_text = ci_workflow.read_text(encoding="utf-8")
    except OSError as exc:
        return set(), [f"{rel_path}: failed to read workflow: {exc}"]

    job_lines = _extract_job_block(workflow_text, "integration-smoke")
    if job_lines is None:
        return set(), [f"{rel_path}: could not find 'integration-smoke' job under 'jobs:'"]

    commands = _extract_run_commands(job_lines)
    configured: set[str] = set()
    found_cargo_test = False
    uses_workspace = False

    for cmd in commands:
        pkgs, is_cargo_test, is_workspace = _parse_cargo_test_packages(cmd)
        if is_cargo_test:
            found_cargo_test = True
            configured.update(pkgs)
            if is_workspace:
                uses_workspace = True

    errors: list[str] = []
    if not found_cargo_test:
        errors.append(
            f"{rel_path}: could not find a `cargo test` command in the 'integration-smoke' job"
        )
    elif uses_workspace:
        errors.append(
            f"{rel_path}: 'integration-smoke' uses `--workspace`/`--all` instead of explicit `-p <crate>` flags"
        )
    elif not configured:
        errors.append(
            f"{rel_path}: 'integration-smoke' `cargo test` command specifies no `-p`/`--package` crate flags"
        )

    return configured, errors


def check_smoke_crate_parity(
    crates_dir: Path = DEFAULT_CRATES_DIR,
    ci_workflow: Path = DEFAULT_CI_WORKFLOW,
    discovered_crates: set[str] | None = None,
) -> tuple[set[str], set[str], list[str]]:
    """Verify `integration-smoke` `-p`/`--package` crates match all crates defining `#[ignore] smoke_*` tests."""
    errors: list[str] = []
    if discovered_crates is None:
        discovered, discover_errors = discover_smoke_crates(crates_dir)
        errors.extend(discover_errors)
    else:
        discovered = set(discovered_crates)

    configured, workflow_errors = extract_integration_smoke_packages(ci_workflow)
    errors.extend(workflow_errors)
    if workflow_errors:
        return discovered, configured, errors

    rel_workflow = _format_rel_path(ci_workflow)
    missing = sorted(discovered - configured)
    extra = sorted(configured - discovered)

    if missing:
        flags = " ".join(f"-p {crate}" for crate in missing)
        errors.append(
            f"{rel_workflow}: 'integration-smoke' is missing smoke_ crate(s): {', '.join(missing)} "
            f"(add `{flags}` to the `integration-smoke` `cargo test` command)"
        )
    if extra:
        flags = " ".join(f"-p {crate}" for crate in extra)
        errors.append(
            f"{rel_workflow}: 'integration-smoke' includes stale crate(s) with no #[ignore] smoke_ tests: "
            f"{', '.join(extra)} (remove `{flags}` from the `integration-smoke` `cargo test` command)"
        )

    return discovered, configured, errors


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
    check_parity = not args
    targets = [Path(arg) for arg in args] if args else [DEFAULT_CRATES_DIR]

    files, errors = collect_rust_files(targets)
    total_ignored = 0
    smoke_crates: set[str] = set()
    crate_cache: dict[str, str | None] = {}
    resolved_crates = DEFAULT_CRATES_DIR.resolve()

    for rs_file in files:
        ignored_count, smoke_tests, file_errors = _inspect_rust_file(rs_file)
        total_ignored += ignored_count
        errors.extend(file_errors)
        if check_parity and smoke_tests:
            try:
                crate_key = rs_file.resolve().relative_to(resolved_crates).parts[0]
            except (ValueError, IndexError):
                crate_key = str(rs_file)
            if crate_key in crate_cache:
                pkg_name = crate_cache[crate_key]
            else:
                pkg_name, err = resolve_crate_name(rs_file, DEFAULT_CRATES_DIR)
                crate_cache[crate_key] = pkg_name
                if err:
                    errors.append(err)
                    continue
            if pkg_name:
                smoke_crates.add(pkg_name)

    if check_parity:
        _, _, parity_errors = check_smoke_crate_parity(
            crates_dir=DEFAULT_CRATES_DIR,
            ci_workflow=DEFAULT_CI_WORKFLOW,
            discovered_crates=smoke_crates,
        )
        errors.extend(parity_errors)

    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    suffix = (
        f", {len(smoke_crates)} integration-smoke crate(s) in sync"
        if check_parity
        else ""
    )
    print(
        f"Ignored test policy check passed: {len(files)} Rust file(s) scanned, "
        f"{total_ignored} #[ignore] test(s) verified{suffix}."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
