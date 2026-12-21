#!/usr/bin/env python3
"""Verify factual sync contracts across CODEOWNERS, UI screen docs, classification labels, legacy engine terms, and Rust CLI flags."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

CORE_CLI_DOC_PATHS = (
    "README.md",
    "docs/DEVELOPMENT.md",
    "docs/ci.md",
    "deploy/README.md",
    "crates/unbak-server/README.md",
    "crates/unbak-worker/README.md",
)

STANDARD_CLAP_FLAGS = frozenset({"--help", "--version"})

NUMBER_WORDS: dict[str, int] = {
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "eleven": 11,
    "twelve": 12,
}

SCREEN_COUNT_RE = re.compile(
    r"\b(?:all\s+)?(?P<count>\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:authenticated\s+)?screens\b",
    re.IGNORECASE,
)
DECK_TABLE_DATA_ROW_RE = re.compile(
    r"<tr(?![^>]*\bclass\s*=\s*[\"'][^\"']*\bhd\b)[^>]*>\s*<td\b",
    re.IGNORECASE,
)
BANNED_ENGINE_TERMS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bFF3-1\b", re.IGNORECASE), "8-round mixed-radix Feistel FPE"),
    (
        re.compile(r"\bDataFusion\b", re.IGNORECASE),
        "custom recursive-descent Apache Arrow predicate evaluator",
    ),
)
STALE_PROBE_DOC_PATHS = CORE_CLI_DOC_PATHS + (
    "deploy/docker-compose.yml",
    "docs/api/openapi.json",
)
STALE_SYNCHRONOUS_PROBE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bsynchronous\b[^.\n]{0,60}\btest\s+probes?\b", re.IGNORECASE),
    re.compile(r"\bsynchronous\s+probes?\b", re.IGNORECASE),
)
BACKTICK_FLAG_RE = re.compile(r"`(--[a-z][a-z0-9-]*)`")
RAW_FLAG_RE = re.compile(r"(?:^|\s)(--[a-z][a-z0-9-]*)(?:=|\s|$)")
CARGO_RUN_BIN_RE = re.compile(
    r"\bcargo\s+run\b[^#\n]*?\s(?:-p|--package)\s+(?P<bin>unbak-server|unbak-worker)\b[^#\n]*?\s--\s+(?P<rest>[^|;&\n]+)"
)
DIRECT_BIN_RE = re.compile(
    r"(?:^|[\s\"'])(?P<bin>unbak-server|unbak-worker)(?::[A-Za-z0-9._-]+)?\s+(?P<rest>--[^|;&\n]+)"
)


def glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Compile a gitignore/CODEOWNERS-style glob (where * does not cross /) to a regex."""
    i = 0
    n = len(pattern)
    parts: list[str] = ["^"]
    while i < n:
        ch = pattern[i]
        if ch == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                if i + 2 < n and pattern[i + 2] == "/":
                    parts.append("(?:.*/)?")
                    i += 3
                else:
                    parts.append(".*")
                    i += 2
            else:
                parts.append("[^/]*")
                i += 1
        elif ch == "?":
            parts.append("[^/]")
            i += 1
        else:
            parts.append(re.escape(ch))
            i += 1
    parts.append("$")
    return re.compile("".join(parts))


def collect_tracked_paths(repo_root: Path) -> tuple[list[str], set[str]]:
    """Return (tracked_files, tracked_dirs) as repo-relative POSIX paths."""
    files: list[str] = []
    if (repo_root / ".git").exists():
        proc = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=repo_root,
            capture_output=True,
            check=False,
        )
        if proc.returncode == 0:
            raw = proc.stdout.decode("utf-8", errors="surrogateescape")
            files = [p for p in raw.split("\0") if p]

    if not files:
        for dirpath, dirnames, filenames in os.walk(repo_root):
            dirnames[:] = [d for d in dirnames if d != ".git"]
            rel_dir = Path(dirpath).relative_to(repo_root)
            for name in filenames:
                rel = (rel_dir / name).as_posix()
                if rel.startswith("./"):
                    rel = rel[2:]
                files.append(rel)

    dirs: set[str] = set()
    for rel_file in files:
        parts = rel_file.split("/")
        for idx in range(1, len(parts)):
            dirs.add("/".join(parts[:idx]))
    return files, dirs


def codeowners_pattern_matches(
    raw_pattern: str, tracked_files: list[str], tracked_dirs: set[str]
) -> bool:
    """Return True iff a CODEOWNERS path pattern matches at least one tracked file or directory."""
    if raw_pattern == "*":
        return bool(tracked_files)

    dir_only = raw_pattern.endswith("/")
    trimmed = raw_pattern.rstrip("/")
    anchored = raw_pattern.startswith("/") or ("/" in trimmed)
    core = trimmed.lstrip("/")
    if not core:
        return bool(tracked_files)

    regex = glob_to_regex(core)

    if dir_only:
        if anchored:
            return any(regex.match(d) for d in tracked_dirs)
        return any(
            regex.match(d) or regex.match(d.rsplit("/", 1)[-1]) for d in tracked_dirs
        )

    if anchored:
        return any(regex.match(f) for f in tracked_files) or any(
            regex.match(d) for d in tracked_dirs
        )

    return any(
        regex.match(f) or regex.match(f.rsplit("/", 1)[-1]) for f in tracked_files
    ) or any(regex.match(d) or regex.match(d.rsplit("/", 1)[-1]) for d in tracked_dirs)


def check_codeowners(repo_root: Path) -> tuple[int, list[str]]:
    """Validate that every non-comment pattern in .github/CODEOWNERS matches tracked content."""
    codeowners_path = repo_root / ".github" / "CODEOWNERS"
    if not codeowners_path.is_file():
        return 0, [f"{codeowners_path}: file does not exist"]

    tracked_files, tracked_dirs = collect_tracked_paths(repo_root)
    errors: list[str] = []
    rule_count = 0

    for lineno, raw_line in enumerate(
        codeowners_path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        pattern = stripped.split()[0]
        rule_count += 1
        if not codeowners_pattern_matches(pattern, tracked_files, tracked_dirs):
            errors.append(
                f".github/CODEOWNERS:{lineno}: pattern '{pattern}' matches no tracked files or directories"
            )

    if rule_count == 0:
        errors.append(".github/CODEOWNERS: no ownership rules found")
    return rule_count, errors


def _normalize_word(word: str) -> str:
    lower = word.lower()
    if len(lower) > 3 and lower.endswith("s"):
        return lower[:-1]
    return lower


def _camel_tokens(component_stem: str) -> list[str]:
    stem = component_stem[:-6] if component_stem.endswith("Screen") else component_stem
    parts = re.findall(r"[A-Z][a-z0-9]*|[a-z0-9]+", stem)
    return [_normalize_word(p) for p in parts if p]


def _extract_markdown_section(text: str, heading: str) -> tuple[int, str] | None:
    """Return (start_line_1based, section_body) for a `## <heading>` section, or None."""
    lines = text.splitlines()
    heading_re = re.compile(rf"^##\s+{re.escape(heading)}\s*$")
    start_idx: int | None = None
    for idx, line in enumerate(lines):
        if heading_re.match(line):
            start_idx = idx + 1
            break
    if start_idx is None:
        return None
    body_lines: list[str] = []
    for line in lines[start_idx:]:
        if line.startswith("## "):
            break
        body_lines.append(line)
    return start_idx + 1, "\n".join(body_lines)


def _screen_matches_entry(screen_file: str, entry_line: str) -> bool:
    """Return True iff a `*Screen.tsx` component matches a top-level `## Screens` list item."""
    stem = Path(screen_file).stem
    if screen_file in entry_line or stem in entry_line:
        return True

    title_match = re.match(r"^\d+\.\s+\*\*(?P<title>[^*]+)\*\*", entry_line.strip())
    title = title_match.group("title") if title_match else entry_line
    title_tokens = {_normalize_word(w) for w in re.findall(r"[A-Za-z0-9]+", title)}
    screen_tokens = _camel_tokens(stem)
    if not screen_tokens:
        return False

    matched = sum(1 for tok in screen_tokens if tok in title_tokens)
    if matched == len(screen_tokens):
        return True
    # Allow a single distinctive token match when the component name adds a suffix like "Management"
    # (e.g. UserManagementScreen.tsx -> "Users & Access").
    generic_suffixes = {"management", "view", "page", "console", "panel"}
    non_generic = [tok for tok in screen_tokens if tok not in generic_suffixes]
    return bool(non_generic) and all(tok in title_tokens for tok in non_generic)


def _check_screen_count_mentions(rel_path: str, text: str, expected: int) -> list[str]:
    """Check all `<N> [authenticated] screens` prose mentions in a file against expected count."""
    errors: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        for match in SCREEN_COUNT_RE.finditer(line):
            raw_count = match.group("count").lower()
            claimed = int(raw_count) if raw_count.isdigit() else NUMBER_WORDS[raw_count]
            if claimed != expected:
                errors.append(
                    f"{rel_path}:{lineno}: mentions '{match.group(0)}' "
                    f"but ui/src/screens/ has {expected} authenticated screen components"
                )
    return errors


def check_ui_screens(repo_root: Path) -> tuple[int, list[str]]:
    """Verify UI screen inventory and counts across ui/README.md, plan docs, and deck slides."""
    screens_dir = repo_root / "ui" / "src" / "screens"
    readme_path = repo_root / "ui" / "README.md"
    plan_path = repo_root / "docs" / "plan" / "03-governance-deid.md"
    deck_screens_path = repo_root / "docs" / "deck" / "source" / "slides" / "screens.html"
    errors: list[str] = []

    if not screens_dir.is_dir():
        return 0, [f"{screens_dir}: directory does not exist"]
    if not readme_path.is_file():
        return 0, [f"{readme_path}: file does not exist"]

    screen_files = sorted(
        p.name
        for p in screens_dir.iterdir()
        if p.is_file()
        and p.name.endswith("Screen.tsx")
        and not p.name.endswith(".test.tsx")
        and not p.name.endswith(".spec.tsx")
        and p.name != "LoginScreen.tsx"
    )
    if not screen_files:
        return 0, [f"{screens_dir}: no *Screen.tsx components found"]

    readme_text = readme_path.read_text(encoding="utf-8")
    section = _extract_markdown_section(readme_text, "Screens")
    if section is None:
        errors.append("ui/README.md: missing '## Screens' section")
    else:
        _, section_body = section
        entries = [
            line.strip()
            for line in section_body.splitlines()
            if re.match(r"^\d+\.\s+", line)
        ]

        if len(entries) != len(screen_files):
            errors.append(
                f"ui/README.md: '## Screens' lists {len(entries)} screen(s), "
                f"but ui/src/screens/ defines {len(screen_files)} authenticated screen component(s) "
                f"({', '.join(screen_files)})"
            )

        for screen_file in screen_files:
            if not any(_screen_matches_entry(screen_file, entry) for entry in entries):
                errors.append(
                    f"ui/README.md: missing top-level '## Screens' entry for ui/src/screens/{screen_file}"
                )

    errors.extend(_check_screen_count_mentions("ui/README.md", readme_text, len(screen_files)))

    if not plan_path.is_file():
        errors.append("docs/plan/03-governance-deid.md: file does not exist")
    else:
        plan_text = plan_path.read_text(encoding="utf-8")
        errors.extend(
            _check_screen_count_mentions(
                "docs/plan/03-governance-deid.md", plan_text, len(screen_files)
            )
        )
        plan_section = _extract_markdown_section(plan_text, "3.6 UI surfaces (React)")
        if plan_section is None:
            errors.append(
                "docs/plan/03-governance-deid.md: missing '## 3.6 UI surfaces (React)' section"
            )
        else:
            _, plan_body = plan_section
            plan_entries = [
                line.strip()
                for line in plan_body.splitlines()
                if re.match(r"^\d+\.\s+", line)
            ]
            if len(plan_entries) != len(screen_files):
                errors.append(
                    f"docs/plan/03-governance-deid.md: '## 3.6 UI surfaces (React)' lists "
                    f"{len(plan_entries)} screen(s), but ui/src/screens/ defines "
                    f"{len(screen_files)} authenticated screen component(s) "
                    f"({', '.join(screen_files)})"
                )
            for screen_file in screen_files:
                if not any(_screen_matches_entry(screen_file, entry) for entry in plan_entries):
                    errors.append(
                        f"docs/plan/03-governance-deid.md: missing '## 3.6 UI surfaces (React)' "
                        f"entry for ui/src/screens/{screen_file}"
                    )

    if not deck_screens_path.is_file():
        errors.append("docs/deck/source/slides/screens.html: file does not exist")
    else:
        deck_text = deck_screens_path.read_text(encoding="utf-8")
        errors.extend(
            _check_screen_count_mentions(
                "docs/deck/source/slides/screens.html", deck_text, len(screen_files)
            )
        )
        deck_rows = DECK_TABLE_DATA_ROW_RE.findall(deck_text)
        if len(deck_rows) != len(screen_files):
            errors.append(
                f"docs/deck/source/slides/screens.html: lists {len(deck_rows)} screen row(s), "
                f"but ui/src/screens/ defines {len(screen_files)} authenticated screen component(s) "
                f"({', '.join(screen_files)})"
            )

    return len(screen_files), errors


def extract_classification_labels_from_source(
    source: str, source_label: str = "<source>"
) -> list[str]:
    """Parse canonical wire strings for every variant in ClassificationLabel::ALL."""
    all_match = re.search(
        r"pub\s+const\s+ALL\s*:\s*\[Self;\s*\d+\]\s*=\s*\[(?P<body>.*?)\];",
        source,
        re.DOTALL,
    )
    if not all_match:
        raise ValueError(f"could not locate ClassificationLabel::ALL in {source_label}")
    variants = re.findall(r"Self::([A-Za-z0-9_]+)", all_match.group("body"))
    if not variants:
        raise ValueError(f"no variants found in ClassificationLabel::ALL in {source_label}")

    wire_by_variant: dict[str, str] = {}
    as_str_match = re.search(
        r"pub\s+const\s+fn\s+as_str\b.*?match\s+self\s*\{(?P<body>.*?)\}",
        source,
        re.DOTALL,
    )
    if as_str_match:
        for var, wire in re.findall(
            r'Self::([A-Za-z0-9_]+)\s*=>\s*"([^"]+)"', as_str_match.group("body")
        ):
            wire_by_variant[var] = wire

    if len(wire_by_variant) < len(variants):
        for wire, var in re.findall(
            r'serde\([^)]*rename\s*=\s*"([^"]+)"[^)]*\)\s*\]\s*([A-Za-z0-9_]+)',
            source,
            re.DOTALL,
        ):
            wire_by_variant.setdefault(var, wire)

    labels: list[str] = []
    for var in variants:
        if var not in wire_by_variant:
            raise ValueError(
                f"could not determine wire string for ClassificationLabel::{var} in {source_label}"
            )
        labels.append(wire_by_variant[var])
    return labels


def check_classification_labels(repo_root: Path) -> tuple[int, list[str]]:
    """Verify docs/plan/03-governance-deid.md lists every variant in ClassificationLabel::ALL."""
    classification_rs = repo_root / "crates" / "unbak-core" / "src" / "classification.rs"
    plan_path = repo_root / "docs" / "plan" / "03-governance-deid.md"

    if not classification_rs.is_file():
        return 0, [f"{classification_rs}: file does not exist"]
    if not plan_path.is_file():
        return 0, [f"{plan_path}: file does not exist"]

    try:
        labels = extract_classification_labels_from_source(
            classification_rs.read_text(encoding="utf-8"), str(classification_rs)
        )
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    lines = plan_path.read_text(encoding="utf-8").splitlines()
    labels_lineno: int | None = None
    paragraph_lines: list[str] = []
    for idx, line in enumerate(lines):
        if labels_lineno is None:
            if line.startswith("Labels:"):
                labels_lineno = idx + 1
                paragraph_lines.append(line)
        else:
            if not line.strip() or line.startswith("#"):
                break
            paragraph_lines.append(line)

    if labels_lineno is None:
        return len(labels), [
            "docs/plan/03-governance-deid.md: missing 'Labels:' classification inventory"
        ]

    paragraph = "\n".join(paragraph_lines)
    errors: list[str] = []
    for label in labels:
        if f"`{label}`" not in paragraph:
            errors.append(
                f"docs/plan/03-governance-deid.md:{labels_lineno}: missing classification label "
                f"'{label}' (from ClassificationLabel::ALL in crates/unbak-core/src/classification.rs)"
            )
    return len(labels), errors


def check_banned_terms(repo_root: Path) -> tuple[int, list[str]]:
    """Reject superseded engine terms in plan docs, deck slides, and deploy/README.md (excluding docs/adr/)."""
    target_paths: list[Path] = []
    plan_dir = repo_root / "docs" / "plan"
    if plan_dir.is_dir():
        target_paths.extend(sorted(plan_dir.glob("*.md")))
    slides_dir = repo_root / "docs" / "deck" / "source" / "slides"
    if slides_dir.is_dir():
        target_paths.extend(sorted(slides_dir.glob("*.html")))
    deploy_readme = repo_root / "deploy" / "README.md"
    if deploy_readme.is_file():
        target_paths.append(deploy_readme)

    errors: list[str] = []
    for path in target_paths:
        rel_path = path.relative_to(repo_root).as_posix()
        for lineno, line in enumerate(
            path.read_text(encoding="utf-8").splitlines(), start=1
        ):
            for pattern, replacement in BANNED_ENGINE_TERMS:
                for match in pattern.finditer(line):
                    errors.append(
                        f"{rel_path}:{lineno}: superseded engine term '{match.group(0)}' "
                        f"(use {replacement} instead)"
                    )
    return len(target_paths), errors


def parse_clap_long_flags_from_source(
    source: str, struct_name: str, source_label: str = "<source>"
) -> set[str]:
    """Parse clap --long flags from a Rust struct using the deploy/helm/verify_render.py pattern."""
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


def _extract_flags_from_rest(rest: str) -> list[str]:
    return [m.group(1) for m in RAW_FLAG_RE.finditer(rest)]


def check_cli_flags_in_doc(
    rel_path: str,
    text: str,
    server_flags: set[str],
    worker_flags: set[str],
) -> list[str]:
    """Validate documented unbak-server and unbak-worker CLI flags in a single Markdown file."""
    errors: list[str] = []
    allowed_by_bin = {
        "unbak-server": server_flags | STANDARD_CLAP_FLAGS,
        "unbak-worker": worker_flags | STANDARD_CLAP_FLAGS,
    }

    lines = text.splitlines()
    in_code_block = False
    active_prose_bin: str | None = None
    active_section_bin: str | None = None

    for lineno, line in enumerate(lines, start=1):
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code_block = not in_code_block
            active_prose_bin = None
            continue

        # Track dedicated server/worker subsections in docs/DEVELOPMENT.md
        if not in_code_block and stripped.startswith("### "):
            lower_heading = stripped.lower()
            if "control-plane server" in lower_heading or "unbak-server" in lower_heading:
                active_section_bin = "unbak-server"
            elif "a worker" in lower_heading or "unbak-worker" in lower_heading:
                active_section_bin = "unbak-worker"
            else:
                active_section_bin = None

        # 1. Check explicit command invocations anywhere (fenced or inline)
        matched_cmd = False
        for cmd_re in (CARGO_RUN_BIN_RE, DIRECT_BIN_RE):
            for match in cmd_re.finditer(line):
                matched_cmd = True
                binary = match.group("bin")
                for flag in _extract_flags_from_rest(match.group("rest")):
                    if flag not in allowed_by_bin[binary]:
                        errors.append(
                            f"{rel_path}:{lineno}: unknown {binary} CLI flag '{flag}' "
                            f"(allowed: {', '.join(sorted(allowed_by_bin[binary] - STANDARD_CLAP_FLAGS))})"
                        )
        if matched_cmd or in_code_block:
            continue

        # 2. Determine prose context for backticked `--flag` references
        if not stripped:
            active_prose_bin = None
            continue

        prose_bin: str | None = None
        if rel_path == "crates/unbak-server/README.md":
            prose_bin = "unbak-server"
        elif rel_path == "crates/unbak-worker/README.md":
            prose_bin = "unbak-worker"
        elif re.search(r"\bServer flags\s*:", line):
            prose_bin = "unbak-server"
            active_prose_bin = "unbak-server"
        elif re.search(r"\bWorker flags\s*:", line):
            prose_bin = "unbak-worker"
            active_prose_bin = "unbak-worker"
        elif re.search(r"`unbak-server`\s*\([^)]*flags", line, re.IGNORECASE):
            prose_bin = "unbak-server"
        elif re.search(r"`unbak-worker`\s*\([^)]*flags", line, re.IGNORECASE):
            prose_bin = "unbak-worker"
        elif active_prose_bin is not None:
            prose_bin = active_prose_bin
        elif rel_path == "docs/DEVELOPMENT.md" and active_section_bin is not None:
            prose_bin = active_section_bin

        if prose_bin is not None:
            for flag in BACKTICK_FLAG_RE.findall(line):
                if flag not in allowed_by_bin[prose_bin]:
                    errors.append(
                        f"{rel_path}:{lineno}: unknown {prose_bin} CLI flag '{flag}' "
                        f"(allowed: {', '.join(sorted(allowed_by_bin[prose_bin] - STANDARD_CLAP_FLAGS))})"
                    )

    return errors


def check_cli_flags(repo_root: Path) -> tuple[int, int, list[str]]:
    """Parse ServerArgs and WorkerArgs clap flags and validate core Markdown guides."""
    server_main = repo_root / "crates" / "unbak-server" / "src" / "main.rs"
    worker_main = repo_root / "crates" / "unbak-worker" / "src" / "main.rs"
    errors: list[str] = []

    if not server_main.is_file():
        return 0, 0, [f"{server_main}: file does not exist"]
    if not worker_main.is_file():
        return 0, 0, [f"{worker_main}: file does not exist"]

    try:
        server_flags = extract_clap_long_flags(server_main, "ServerArgs")
        worker_flags = extract_clap_long_flags(worker_main, "WorkerArgs")
    except (OSError, ValueError) as exc:
        return 0, 0, [str(exc)]

    for rel_path in CORE_CLI_DOC_PATHS:
        doc_path = repo_root / rel_path
        if not doc_path.is_file():
            continue
        errors.extend(
            check_cli_flags_in_doc(
                rel_path,
                doc_path.read_text(encoding="utf-8"),
                server_flags,
                worker_flags,
            )
        )

    return len(server_flags), len(worker_flags), errors


def check_stale_probe_docs(repo_root: Path) -> tuple[int, list[str]]:
    """Reject stale synchronous test probe wording in core Markdown docs, Compose, and OpenAPI."""
    errors: list[str] = []
    scanned = 0

    for rel_path in STALE_PROBE_DOC_PATHS:
        path = repo_root / rel_path
        if not path.is_file():
            continue
        scanned += 1
        for lineno, line in enumerate(
            path.read_text(encoding="utf-8").splitlines(), start=1
        ):
            for pattern in STALE_SYNCHRONOUS_PROBE_PATTERNS:
                match = pattern.search(line)
                if match:
                    errors.append(
                        f"{rel_path}:{lineno}: stale synchronous probe phrasing '{match.group(0)}' "
                        "(describe control-plane pre-flight and worker-dispatched probes instead)"
                    )
                    break

    return scanned, errors


def check_repo(repo_root: Path) -> tuple[dict[str, int], list[str]]:
    """Run all doc-sync contract checks against repo_root. Returns (stats, errors)."""
    errors: list[str] = []

    codeowners_rules, codeowners_errors = check_codeowners(repo_root)
    errors.extend(codeowners_errors)

    ui_screens, ui_errors = check_ui_screens(repo_root)
    errors.extend(ui_errors)

    classification_labels, label_errors = check_classification_labels(repo_root)
    errors.extend(label_errors)

    banned_term_docs, banned_term_errors = check_banned_terms(repo_root)
    errors.extend(banned_term_errors)

    stale_probe_docs, stale_probe_errors = check_stale_probe_docs(repo_root)
    errors.extend(stale_probe_errors)

    server_flags, worker_flags, cli_errors = check_cli_flags(repo_root)
    errors.extend(cli_errors)

    stats = {
        "codeowners_rules": codeowners_rules,
        "ui_screens": ui_screens,
        "classification_labels": classification_labels,
        "banned_term_docs": banned_term_docs,
        "stale_probe_docs": stale_probe_docs,
        "server_flags": server_flags,
        "worker_flags": worker_flags,
    }
    return stats, errors


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) > 1:
        print(
            "Usage: check_doc_sync.py [repo_root]",
            file=sys.stderr,
        )
        return 2
    target_root = Path(args[0]).resolve() if args else REPO_ROOT
    if not target_root.is_dir():
        print(f"ERROR: {target_root}: repository root does not exist", file=sys.stderr)
        return 1

    stats, errors = check_repo(target_root)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    print(
        "Doc-sync contract check passed: "
        f"{stats['codeowners_rules']} CODEOWNERS rule(s), "
        f"{stats['ui_screens']} UI screen(s), "
        f"{stats['classification_labels']} classification label(s), "
        f"{stats['banned_term_docs']} doc file(s) scanned for legacy engine terms, "
        f"{stats['stale_probe_docs']} file(s) scanned for stale synchronous probe wording, "
        f"{stats['server_flags']} server flag(s), "
        f"{stats['worker_flags']} worker flag(s) verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
