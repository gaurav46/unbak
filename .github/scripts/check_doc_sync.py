#!/usr/bin/env python3
"""Verify factual sync contracts across CODEOWNERS, UI screen docs, classification labels, RBAC permissions, realtime events, PQC endpoints and AAD prefixes, legacy engine/crate terms, probe/webhook secret purposes, tracked server routes, deploy toolchain pins, Rust CLI flags, UI CI commands, PostgreSQL migrations, and workspace benchmarks."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

HELM_NOTES_REL_PATH = "deploy/helm/unbak/templates/NOTES.txt"

CORE_CLI_DOC_PATHS = (
    "README.md",
    "docs/DEVELOPMENT.md",
    "docs/ci.md",
    "deploy/README.md",
    "crates/unbak-server/README.md",
    "crates/unbak-worker/README.md",
    HELM_NOTES_REL_PATH,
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
    r"(?<![/\w-])(?:\*{0,2})(?:all\s+)?(?:\*{0,2})(?P<count>\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\*{0,2})\s+(?:authenticated\s+)?screens\b",
    re.IGNORECASE,
)
WORKSPACE_LAZY_SCREEN_RE = re.compile(
    r"\bconst\s+(?P<var>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*lazyWithRetry\s*\([^;]*?import\s*\(\s*['\"]\./screens/(?P<screen>[A-Za-z0-9_]+Screen)['\"]\s*\)",
    re.DOTALL,
)
STATIC_SCREEN_IMPORT_RE = re.compile(
    r"\bimport\s*\{(?P<names>[^}]+)\}\s*from\s*['\"]\./screens/(?P<screen>[A-Za-z0-9_]+Screen)['\"]",
    re.DOTALL,
)
ANY_SCREEN_IMPORT_RE = re.compile(r"['\"]\./screens/(?P<screen>[A-Za-z0-9_]+Screen)['\"]")
SCREEN_LOADERS_BLOCK_RE = re.compile(
    r"\bconst\s+SCREEN_LOADERS\b[^=]*=\s*\{(?P<body>.*?)\}\s*;",
    re.DOTALL,
)
SCREEN_LOADER_ENTRY_RE = re.compile(
    r"(?:['\"][^'\"]+['\"]|[A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?P<var>[A-Za-z_][A-Za-z0-9_]*)\s*(?:,|$)"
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
HELM_VALUES_REL_PATH = "deploy/helm/unbak/values.yaml"
BANNED_HELM_VALUES_TERMS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"\biceberg-rust\b", re.IGNORECASE),
        "unbak's LakeCatalog Iceberg v2 SQL catalog in crates/sink-iceberg",
    ),
    (
        re.compile(r"\bsqlx\b", re.IGNORECASE),
        "embedded raw SQL migrations in crates/unbak-server/src/sql.rs",
    ),
)
COMPOSE_RUSTUP_TOOLCHAIN_RE = re.compile(
    r"^\s*(?:-\s*)?RUSTUP_TOOLCHAIN\s*[:=]\s*(?P<raw>.*)$"
)
STALE_PROBE_DOC_PATHS = CORE_CLI_DOC_PATHS + (
    "deploy/docker-compose.yml",
    "docs/api/openapi.json",
)
STALE_SYNCHRONOUS_PROBE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bsynchronous\b[^.\n]{0,60}\btest\s+probes?\b", re.IGNORECASE),
    re.compile(r"\bsynchronous\s+probes?\b", re.IGNORECASE),
)
PROBE_SECRET_PURPOSE_DOC_PATHS: tuple[str, ...] = (
    "crates/unbak-server/README.md",
    "crates/unbak-worker/README.md",
)
WEBHOOK_SECRET_PURPOSE_DOC_PATHS: tuple[str, ...] = (
    "docs/adr/0012-rbac-permissions-and-pqc.md",
    "crates/unbak-server/README.md",
)
PQC_AAD_DOC_PATHS: tuple[str, ...] = (
    "docs/adr/0012-rbac-permissions-and-pqc.md",
    "crates/unbak-server/README.md",
    "ui/README.md",
)
KEY_EVENT_DOC_PATHS: tuple[str, ...] = (
    "docs/adr/0013-realtime-websockets-sharedworker.md",
    "crates/unbak-server/README.md",
)
TRACKED_SERVER_README_ROUTES: tuple[str, ...] = (
    "/api/pipelines/bulk-schedule",
    "/api/pipelines/{id}/clone",
    "/api/runs/{id}/retry-failed",
    "/api/notifications/channels",
    "/api/notifications/channels/{id}",
    "/api/notifications/channels/{id}/test",
    "/api/notifications/deliveries",
    "/api/notifications/deliveries/{id}/retry",
    "/api/policies/{id}/privacy-summary",
    "/api/transform-presets",
    "/api/transform-presets/{id}",
    "/api/runs/{id}/logs",
    "/api/runs/{id}/logs/download",
    "/api/worker/work/lease",
    "/api/worker/partitions/{id}/logs",
    "/api/keys/{id}",
    "/api/connections/credential-keys",
    "/api/governance/readiness",
    "/api/runs/{id}/post-job",
    "/api/runs/{id}/post-job/results",
)
BACKTICK_FLAG_RE = re.compile(r"`(--[a-z][a-z0-9-]*)`")
RAW_FLAG_RE = re.compile(r"(?:^|\s)(--[a-z][a-z0-9-]*)(?:=|\s|$)")
GO_TEMPLATE_DIRECTIVE_RE = re.compile(r"\{\{.*?\}\}", re.DOTALL)
NOTES_FLAG_RE = re.compile(r"(?:^|[\s,(/`])(--[a-z][a-z0-9-]*)(?:=|[,\s).:`]|$)")
CLI_FLAG_COUNT_RE = re.compile(
    r"`?(?P<bin>unbak-server|unbak-worker)`?\s*\(\s*(?P<count>\d+)\s+flags?\b",
    re.IGNORECASE,
)
NOTES_FLAG_COUNT_RE = re.compile(
    r"\bSupported\s+CLI\s+flags\s*\(\s*(?P<count>\d+)\s*\)",
    re.IGNORECASE,
)
CARGO_RUN_BIN_RE = re.compile(
    r"\bcargo\s+run\b[^#\n]*?\s(?:-p|--package)\s+(?P<bin>unbak-server|unbak-worker)\b[^#\n]*?\s--\s+(?P<rest>[^|;&\n]+)"
)
DIRECT_BIN_RE = re.compile(
    r"(?:^|[\s\"'])(?P<bin>unbak-server|unbak-worker)(?::[A-Za-z0-9._-]+)?\s+(?P<rest>--[^|;&\n]+)"
)
PERMISSION_COUNT_RE = re.compile(
    r"(?<![/\w-])(?:\*{0,2})(?P<count>[1-9]\d*)(?:\*{0,2})"
    r"(?:(?:\s+(?:colon-namespaced|granular(?:\s+RBAC)?|RBAC))?\s+permissions?\b|-permission\b)",
    re.IGNORECASE,
)
EVENT_COUNT_RE = re.compile(
    r"(?:\*{0,2})(?P<count>\d+)(?:\*{0,2})\s+(?:strongly\s+typed\s+)?(?:`?RealtimeEventKind`?\s+variants?|event\s+kinds?)\b",
    re.IGNORECASE,
)
PQC_ENDPOINT_COUNT_RE = re.compile(
    r"(?:\*{0,2})(?P<count>\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\*{0,2})"
    r"\s+(?:PQC-challenged\s+)?endpoints?\b",
    re.IGNORECASE,
)
ADR_ADDENDUM_HEADING_RE = re.compile(r"^##\s+Implementation\s+Updates\b", re.IGNORECASE)
STATUS_SNAPSHOT_HEADING_RE = re.compile(
    r"^##\s+Final\s+Verified\s+Workspace\s+Snapshot\b", re.IGNORECASE
)
JS_STRING_OR_COMMENT_RE = re.compile(
    r"""(?P<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(?P<comment>//[^\n]*|/\*.*?\*/)""",
    re.DOTALL,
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


def _check_screen_count_mentions_in_lines(
    rel_path: str, numbered_lines: list[tuple[int, str]], expected: int
) -> list[str]:
    """Check `<N> [authenticated] screens` prose mentions in numbered lines against expected count."""
    errors: list[str] = []
    for lineno, line in numbered_lines:
        for match in SCREEN_COUNT_RE.finditer(line):
            raw_count = match.group("count").lower()
            claimed = int(raw_count) if raw_count.isdigit() else NUMBER_WORDS[raw_count]
            if claimed != expected:
                errors.append(
                    f"{rel_path}:{lineno}: mentions '{match.group(0)}' "
                    f"but ui/src/AuthenticatedWorkspace.tsx wires {expected} authenticated screen components"
                )
    return errors


def _check_screen_count_mentions(rel_path: str, text: str, expected: int) -> list[str]:
    """Check all `<N> [authenticated] screens` prose mentions in a file against expected count."""
    numbered_lines = list(enumerate(text.splitlines(), start=1))
    return _check_screen_count_mentions_in_lines(rel_path, numbered_lines, expected)


def extract_authenticated_screens_from_source(
    source: str, source_label: str = "ui/src/AuthenticatedWorkspace.tsx"
) -> list[str]:
    """Parse authenticated `*Screen.tsx` components wired into SCREEN_LOADERS in AuthenticatedWorkspace.tsx."""
    cleaned = _strip_js_comments(source)
    var_to_screen: dict[str, str] = {}
    for match in WORKSPACE_LAZY_SCREEN_RE.finditer(cleaned):
        var_to_screen[match.group("var")] = f"{match.group('screen')}.tsx"
    for match in STATIC_SCREEN_IMPORT_RE.finditer(cleaned):
        screen_file = f"{match.group('screen')}.tsx"
        for raw_spec in match.group("names").split(","):
            spec = raw_spec.strip()
            if not spec or spec.startswith("type "):
                continue
            parts = re.split(r"\s+as\s+", spec)
            local_name = parts[-1].strip()
            if local_name:
                var_to_screen[local_name] = screen_file

    all_imported_screens = {
        f"{match.group('screen')}.tsx" for match in ANY_SCREEN_IMPORT_RE.finditer(cleaned)
    }

    loaders_match = SCREEN_LOADERS_BLOCK_RE.search(cleaned)
    if not loaders_match:
        raise ValueError(f"could not locate SCREEN_LOADERS in {source_label}")

    authenticated: set[str] = set()
    for line in loaders_match.group("body").splitlines():
        entry_match = SCREEN_LOADER_ENTRY_RE.search(line.strip())
        if not entry_match:
            continue
        var_name = entry_match.group("var")
        if var_name not in var_to_screen:
            raise ValueError(
                f"{source_label}: SCREEN_LOADERS entry '{var_name}' does not reference a ./screens/*Screen import"
            )
        authenticated.add(var_to_screen[var_name])

    if not authenticated:
        raise ValueError(f"no authenticated screen loaders found in SCREEN_LOADERS in {source_label}")

    unregistered = sorted(all_imported_screens - authenticated)
    if unregistered:
        raise ValueError(
            f"{source_label}: ./screens/*Screen import(s) not registered in SCREEN_LOADERS: {', '.join(unregistered)}"
        )

    return sorted(authenticated)


def extract_public_auth_screens_from_source(
    source: str, source_label: str = "ui/src/App.tsx"
) -> list[str]:
    """Parse public pre-auth `*Screen.tsx` components imported by ui/src/App.tsx."""
    cleaned = _strip_js_comments(source)
    public_screens = {
        f"{match.group('screen')}.tsx" for match in ANY_SCREEN_IMPORT_RE.finditer(cleaned)
    }
    if not public_screens:
        raise ValueError(f"no public auth ./screens/*Screen imports found in {source_label}")
    return sorted(public_screens)


def check_ui_screens(repo_root: Path) -> tuple[int, list[str]]:
    """Verify UI screen inventory and counts across README.md, ui/README.md, plan docs, status snapshot, and deck slides."""
    screens_dir = repo_root / "ui" / "src" / "screens"
    workspace_path = repo_root / "ui" / "src" / "AuthenticatedWorkspace.tsx"
    app_path = repo_root / "ui" / "src" / "App.tsx"
    readme_path = repo_root / "ui" / "README.md"
    root_readme_path = repo_root / "README.md"
    plan_path = repo_root / "docs" / "plan" / "03-governance-deid.md"
    status_path = repo_root / "docs" / "plan" / "status.md"
    deck_screens_path = repo_root / "docs" / "deck" / "source" / "slides" / "screens.html"
    errors: list[str] = []

    if not screens_dir.is_dir():
        return 0, [f"{screens_dir}: directory does not exist"]
    if not workspace_path.is_file():
        return 0, [f"{workspace_path}: file does not exist"]
    if not app_path.is_file():
        return 0, [f"{app_path}: file does not exist"]
    if not readme_path.is_file():
        return 0, [f"{readme_path}: file does not exist"]

    discovered_screens = sorted(
        p.name
        for p in screens_dir.iterdir()
        if p.is_file()
        and p.name.endswith("Screen.tsx")
        and not p.name.endswith(".test.tsx")
        and not p.name.endswith(".spec.tsx")
    )
    if not discovered_screens:
        return 0, [f"{screens_dir}: no *Screen.tsx components found"]

    try:
        screen_files = extract_authenticated_screens_from_source(
            workspace_path.read_text(encoding="utf-8"),
            "ui/src/AuthenticatedWorkspace.tsx",
        )
        public_auth_screens = extract_public_auth_screens_from_source(
            app_path.read_text(encoding="utf-8"),
            "ui/src/App.tsx",
        )
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    discovered_set = set(discovered_screens)
    auth_set = set(screen_files)
    public_set = set(public_auth_screens)

    overlap = sorted(auth_set & public_set)
    if overlap:
        errors.append(
            "ui/src/AuthenticatedWorkspace.tsx and ui/src/App.tsx both wire screen component(s): "
            + ", ".join(overlap)
        )

    missing_auth = sorted(auth_set - discovered_set)
    if missing_auth:
        errors.append(
            "ui/src/AuthenticatedWorkspace.tsx references missing screen file(s) in ui/src/screens/: "
            + ", ".join(missing_auth)
        )

    missing_public = sorted(public_set - discovered_set)
    if missing_public:
        errors.append(
            "ui/src/App.tsx references missing public auth screen file(s) in ui/src/screens/: "
            + ", ".join(missing_public)
        )

    unaccounted = sorted(discovered_set - auth_set - public_set)
    if unaccounted:
        errors.append(
            "ui/src/screens/ has screen component(s) not wired in ui/src/AuthenticatedWorkspace.tsx "
            "or ui/src/App.tsx: " + ", ".join(unaccounted)
        )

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
                f"but ui/src/AuthenticatedWorkspace.tsx wires {len(screen_files)} authenticated screen component(s) "
                f"({', '.join(screen_files)})"
            )

        for screen_file in screen_files:
            if not any(_screen_matches_entry(screen_file, entry) for entry in entries):
                errors.append(
                    f"ui/README.md: missing top-level '## Screens' entry for ui/src/screens/{screen_file}"
                )

    errors.extend(_check_screen_count_mentions("ui/README.md", readme_text, len(screen_files)))

    if not root_readme_path.is_file():
        errors.append("README.md: file does not exist")
    else:
        root_readme_text = root_readme_path.read_text(encoding="utf-8")
        errors.extend(_check_screen_count_mentions("README.md", root_readme_text, len(screen_files)))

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
                    f"{len(plan_entries)} screen(s), but ui/src/AuthenticatedWorkspace.tsx wires "
                    f"{len(screen_files)} authenticated screen component(s) "
                    f"({', '.join(screen_files)})"
                )
            for screen_file in screen_files:
                if not any(_screen_matches_entry(screen_file, entry) for entry in plan_entries):
                    errors.append(
                        f"docs/plan/03-governance-deid.md: missing '## 3.6 UI surfaces (React)' "
                        f"entry for ui/src/screens/{screen_file}"
                    )

    if not status_path.is_file():
        errors.append("docs/plan/status.md: file does not exist")
    else:
        snapshot_lines = _lines_in_status_snapshot(status_path.read_text(encoding="utf-8"))
        if snapshot_lines is None:
            errors.append(
                "docs/plan/status.md: missing '## Final Verified Workspace Snapshot' section"
            )
        else:
            errors.extend(
                _check_screen_count_mentions_in_lines(
                    "docs/plan/status.md", snapshot_lines, len(screen_files)
                )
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
                f"but ui/src/AuthenticatedWorkspace.tsx wires {len(screen_files)} authenticated screen component(s) "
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


def _extract_braced_block(source: str, header_re: re.Pattern[str]) -> str | None:
    """Return the inner text of the `{ ... }` block immediately following header_re."""
    match = header_re.search(source)
    if not match:
        return None
    brace_start = source.find("{", match.end() - 1)
    if brace_start == -1:
        return None

    depth = 0
    i = brace_start
    n = len(source)
    in_string = False
    while i < n:
        ch = source[i]
        if in_string:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_string = False
            i += 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            newline = source.find("\n", i + 2)
            if newline == -1:
                break
            i = newline + 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            end_comment = source.find("*/", i + 2)
            if end_comment == -1:
                break
            i = end_comment + 2
            continue
        if ch == '"':
            in_string = True
            i += 1
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return source[brace_start + 1 : i]
        i += 1
    return None


def extract_permissions_from_source(
    source: str, source_label: str = "<source>"
) -> list[str]:
    """Parse canonical wire strings for every variant in Permission::ALL."""
    impl_body = _extract_braced_block(source, re.compile(r"\bimpl\s+Permission\s*\{"))
    if impl_body is None:
        raise ValueError(f"could not locate impl Permission in {source_label}")

    all_match = re.search(
        r"pub\s+const\s+ALL\s*:\s*\[Self;\s*\d+\]\s*=\s*\[(?P<body>.*?)\];",
        impl_body,
        re.DOTALL,
    )
    if not all_match:
        raise ValueError(f"could not locate Permission::ALL in {source_label}")
    variants = re.findall(r"Self::([A-Za-z0-9_]+)", all_match.group("body"))
    if not variants:
        raise ValueError(f"no variants found in Permission::ALL in {source_label}")

    wire_by_variant: dict[str, str] = {}
    as_str_match = re.search(
        r"pub\s+const\s+fn\s+as_str\b.*?match\s+self\s*\{(?P<body>.*?)\}",
        impl_body,
        re.DOTALL,
    )
    if as_str_match:
        for var, wire in re.findall(
            r'Self::([A-Za-z0-9_]+)\s*=>\s*"([^"]+)"', as_str_match.group("body")
        ):
            wire_by_variant[var] = wire

    if len(wire_by_variant) < len(variants):
        enum_body = _extract_braced_block(
            source, re.compile(r"\bpub\s+enum\s+Permission\s*\{")
        )
        if enum_body is not None:
            for wire, var in re.findall(
                r'serde\([^)]*rename\s*=\s*"([^"]+)"[^)]*\)\s*\]\s*([A-Za-z0-9_]+)',
                enum_body,
                re.DOTALL,
            ):
                wire_by_variant.setdefault(var, wire)

    permissions: list[str] = []
    for var in variants:
        if var not in wire_by_variant:
            raise ValueError(
                f"could not determine wire string for Permission::{var} in {source_label}"
            )
        permissions.append(wire_by_variant[var])
    return permissions


def extract_realtime_event_kinds_from_source(
    source: str, source_label: str = "<source>"
) -> list[str]:
    """Parse canonical snake_case variant names from pub enum RealtimeEventKind."""
    enum_body = _extract_braced_block(
        source, re.compile(r"\bpub\s+enum\s+RealtimeEventKind\s*\{")
    )
    if enum_body is None:
        raise ValueError(f"could not locate pub enum RealtimeEventKind in {source_label}")

    cleaned = re.sub(r"//[^\n]*", "", enum_body)
    cleaned = re.sub(r"/\*.*?\*/", "", cleaned, flags=re.DOTALL)
    cleaned = re.sub(r"#\[[^\]]*\]", "", cleaned, flags=re.DOTALL)

    kinds: list[str] = []
    for raw_entry in cleaned.split(","):
        entry = raw_entry.strip()
        if not entry:
            continue
        ident_match = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)\b", entry)
        if ident_match:
            pascal = ident_match.group(1)
            snake = re.sub(r"(?<!^)(?=[A-Z])", "_", pascal).lower()
            kinds.append(snake)

    if not kinds:
        raise ValueError(f"no variants found in RealtimeEventKind in {source_label}")
    return kinds


def _lines_before_adr_addenda(text: str) -> list[tuple[int, str]]:
    """Return 1-based (lineno, line) pairs before the first `## Implementation Updates` heading."""
    result: list[tuple[int, str]] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        if ADR_ADDENDUM_HEADING_RE.match(line):
            break
        result.append((lineno, line))
    return result


def _lines_in_status_snapshot(text: str) -> list[tuple[int, str]] | None:
    """Return 1-based (lineno, line) pairs inside `## Final Verified Workspace Snapshot`."""
    lines = text.splitlines()
    start_idx: int | None = None
    for idx, line in enumerate(lines):
        if STATUS_SNAPSHOT_HEADING_RE.match(line):
            start_idx = idx + 1
            break
    if start_idx is None:
        return None
    result: list[tuple[int, str]] = []
    for offset, line in enumerate(lines[start_idx:], start=start_idx + 1):
        if line.startswith("## "):
            break
        result.append((offset, line))
    return result


def _check_count_claims(
    rel_path: str,
    numbered_lines: list[tuple[int, str]],
    pattern: re.Pattern[str],
    expected: int,
    item_label: str,
    source_desc: str,
) -> list[str]:
    """Validate all count claims matching pattern in numbered_lines against expected."""
    errors: list[str] = []
    matched_any = False
    for lineno, line in numbered_lines:
        for match in pattern.finditer(line):
            matched_any = True
            raw_count = match.group("count").lower()
            claimed = int(raw_count) if raw_count.isdigit() else NUMBER_WORDS[raw_count]
            if claimed != expected:
                errors.append(
                    f"{rel_path}:{lineno}: mentions '{match.group(0)}' "
                    f"but {source_desc} defines {expected} {item_label}"
                )
    if not matched_any:
        errors.append(
            f"{rel_path}: missing {item_label} count claim (expected {expected})"
        )
    return errors


def check_rbac_permissions(repo_root: Path) -> tuple[int, list[str]]:
    """Verify RBAC permission counts and names across ADRs, security plan, deck, and status snapshot."""
    models_rs = repo_root / "crates" / "unbak-server" / "src" / "models.rs"
    if not models_rs.is_file():
        return 0, [f"{models_rs}: file does not exist"]

    try:
        permissions = extract_permissions_from_source(
            models_rs.read_text(encoding="utf-8"), str(models_rs)
        )
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    expected = len(permissions)
    source_desc = "Permission::ALL in crates/unbak-server/src/models.rs"
    errors: list[str] = []

    adr_rel = "docs/adr/0012-rbac-permissions-and-pqc.md"
    adr_path = repo_root / adr_rel
    if not adr_path.is_file():
        errors.append(f"{adr_rel}: file does not exist")
    else:
        adr_lines = _lines_before_adr_addenda(adr_path.read_text(encoding="utf-8"))
        errors.extend(
            _check_count_claims(
                adr_rel, adr_lines, PERMISSION_COUNT_RE, expected, "RBAC permissions", source_desc
            )
        )
        adr_body = "\n".join(line for _, line in adr_lines)
        for perm in permissions:
            if f"`{perm}`" not in adr_body:
                errors.append(
                    f"{adr_rel}: missing permission '{perm}' (from {source_desc})"
                )

    for rel_path in ("docs/plan/07-security.md", "docs/deck/source/slides/screens.html"):
        doc_path = repo_root / rel_path
        if not doc_path.is_file():
            errors.append(f"{rel_path}: file does not exist")
            continue
        numbered = list(enumerate(doc_path.read_text(encoding="utf-8").splitlines(), start=1))
        errors.extend(
            _check_count_claims(
                rel_path, numbered, PERMISSION_COUNT_RE, expected, "RBAC permissions", source_desc
            )
        )

    status_rel = "docs/plan/status.md"
    status_path = repo_root / status_rel
    if not status_path.is_file():
        errors.append(f"{status_rel}: file does not exist")
    else:
        snapshot_lines = _lines_in_status_snapshot(status_path.read_text(encoding="utf-8"))
        if snapshot_lines is None:
            errors.append(
                f"{status_rel}: missing '## Final Verified Workspace Snapshot' section"
            )
        else:
            errors.extend(
                _check_count_claims(
                    status_rel,
                    snapshot_lines,
                    PERMISSION_COUNT_RE,
                    expected,
                    "RBAC permissions",
                    source_desc,
                )
            )

    return expected, errors


def check_realtime_events(repo_root: Path) -> tuple[int, list[str]]:
    """Verify RealtimeEventKind variant counts across ADR 0013 and status snapshot."""
    events_rs = repo_root / "crates" / "unbak-server" / "src" / "events.rs"
    if not events_rs.is_file():
        return 0, [f"{events_rs}: file does not exist"]

    try:
        event_kinds = extract_realtime_event_kinds_from_source(
            events_rs.read_text(encoding="utf-8"), str(events_rs)
        )
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    expected = len(event_kinds)
    source_desc = "RealtimeEventKind in crates/unbak-server/src/events.rs"
    errors: list[str] = []

    adr_rel = "docs/adr/0013-realtime-websockets-sharedworker.md"
    adr_path = repo_root / adr_rel
    if not adr_path.is_file():
        errors.append(f"{adr_rel}: file does not exist")
    else:
        adr_lines = _lines_before_adr_addenda(adr_path.read_text(encoding="utf-8"))
        errors.extend(
            _check_count_claims(
                adr_rel,
                adr_lines,
                EVENT_COUNT_RE,
                expected,
                "RealtimeEventKind variants",
                source_desc,
            )
        )

    status_rel = "docs/plan/status.md"
    status_path = repo_root / status_rel
    if not status_path.is_file():
        errors.append(f"{status_rel}: file does not exist")
    else:
        snapshot_lines = _lines_in_status_snapshot(status_path.read_text(encoding="utf-8"))
        if snapshot_lines is None:
            errors.append(
                f"{status_rel}: missing '## Final Verified Workspace Snapshot' section"
            )
        else:
            errors.extend(
                _check_count_claims(
                    status_rel,
                    snapshot_lines,
                    EVENT_COUNT_RE,
                    expected,
                    "RealtimeEventKind variants",
                    source_desc,
                )
            )

    return expected, errors


def check_key_realtime_events(repo_root: Path) -> tuple[int, list[str]]:
    """Verify every key_* variant in RealtimeEventKind is documented in ADR 0013 and server README."""
    events_rs = repo_root / "crates" / "unbak-server" / "src" / "events.rs"
    if not events_rs.is_file():
        return 0, [f"{events_rs}: file does not exist"]

    try:
        event_kinds = extract_realtime_event_kinds_from_source(
            events_rs.read_text(encoding="utf-8"), str(events_rs)
        )
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    key_events = [kind for kind in event_kinds if kind.startswith("key_")]
    if not key_events:
        return 0, [
            "crates/unbak-server/src/events.rs: no key_* variants found in RealtimeEventKind"
        ]

    errors: list[str] = []
    source_desc = "RealtimeEventKind in crates/unbak-server/src/events.rs"
    for rel_path in KEY_EVENT_DOC_PATHS:
        doc_path = repo_root / rel_path
        if not doc_path.is_file():
            errors.append(f"{rel_path}: file does not exist")
            continue
        raw_text = doc_path.read_text(encoding="utf-8")
        if rel_path.startswith("docs/adr/"):
            doc_text = "\n".join(line for _, line in _lines_before_adr_addenda(raw_text))
        else:
            doc_text = raw_text
        for event_name in key_events:
            if f"`{event_name}`" not in doc_text:
                errors.append(
                    f"{rel_path}: missing key realtime event '{event_name}' "
                    f"(from {source_desc})"
                )

    return len(key_events), errors


def extract_pqc_aad_prefixes_from_source(
    source: str, source_label: str = "<source>"
) -> list[str]:
    """Extract production PQC AAD prefixes (`<op>:` in `*aad* = format!(...)`) from a Rust file."""
    prod_source = re.split(r"\n\s*#\[cfg\(test\)\]\s*\n\s*mod\s+\w+", source, maxsplit=1)[0]
    cleaned = re.sub(r"//[^\n]*", "", prod_source)
    cleaned = re.sub(r"/\*.*?\*/", "", cleaned, flags=re.DOTALL)
    prefixes: list[str] = []
    seen: set[str] = set()
    for prefix in re.findall(
        r'\b\w*aad\w*\s*=\s*format!\(\s*"([a-z][a-z0-9_-]*\.[a-z][a-z0-9_.-]*):',
        cleaned,
    ):
        if prefix not in seen:
            seen.add(prefix)
            prefixes.append(prefix)
    return prefixes


def check_pqc_endpoints(repo_root: Path) -> tuple[int, list[str]]:
    """Verify PQC-challenged endpoint counts and AAD prefixes across ADR 0012, READMEs, and status."""
    api_rs = repo_root / "crates" / "unbak-server" / "src" / "api.rs"
    store_memory_rs = repo_root / "crates" / "unbak-server" / "src" / "store_memory.rs"

    missing_sources: list[str] = []
    if not api_rs.is_file():
        missing_sources.append(f"{api_rs}: file does not exist")
    if not store_memory_rs.is_file():
        missing_sources.append(f"{store_memory_rs}: file does not exist")
    if missing_sources:
        return 0, missing_sources

    try:
        api_prefixes = extract_pqc_aad_prefixes_from_source(
            api_rs.read_text(encoding="utf-8"), str(api_rs)
        )
        store_prefixes = extract_pqc_aad_prefixes_from_source(
            store_memory_rs.read_text(encoding="utf-8"), str(store_memory_rs)
        )
    except OSError as exc:
        return 0, [str(exc)]

    if not store_prefixes:
        return 0, [
            "crates/unbak-server/src/store_memory.rs: no PQC AAD prefixes found in production code"
        ]

    aad_prefixes: list[str] = []
    seen: set[str] = set()
    for prefix in (*api_prefixes, *store_prefixes):
        if prefix not in seen:
            seen.add(prefix)
            aad_prefixes.append(prefix)

    # Collapse multi-AAD operations (e.g. auth.change-password.current + .new) to one endpoint.
    endpoint_ops = {".".join(prefix.split(".")[:2]) for prefix in aad_prefixes}
    expected_endpoints = len(endpoint_ops)
    source_desc = (
        "PQC AAD prefixes in crates/unbak-server/src/api.rs and "
        "crates/unbak-server/src/store_memory.rs"
    )
    errors: list[str] = []

    for rel_path in PQC_AAD_DOC_PATHS:
        doc_path = repo_root / rel_path
        if not doc_path.is_file():
            errors.append(f"{rel_path}: file does not exist")
            continue
        raw_text = doc_path.read_text(encoding="utf-8")
        if rel_path == "docs/adr/0012-rbac-permissions-and-pqc.md":
            adr_lines = _lines_before_adr_addenda(raw_text)
            errors.extend(
                _check_count_claims(
                    rel_path,
                    adr_lines,
                    PQC_ENDPOINT_COUNT_RE,
                    expected_endpoints,
                    "PQC-challenged endpoints",
                    source_desc,
                )
            )
            doc_text = "\n".join(line for _, line in adr_lines)
        else:
            doc_text = raw_text

        for prefix in aad_prefixes:
            if f"`{prefix}:" not in doc_text:
                errors.append(
                    f"{rel_path}: missing PQC AAD prefix '{prefix}:' (from {source_desc})"
                )

    status_rel = "docs/plan/status.md"
    status_path = repo_root / status_rel
    if not status_path.is_file():
        errors.append(f"{status_rel}: file does not exist")
    else:
        snapshot_lines = _lines_in_status_snapshot(status_path.read_text(encoding="utf-8"))
        if snapshot_lines is None:
            errors.append(
                f"{status_rel}: missing '## Final Verified Workspace Snapshot' section"
            )
        else:
            errors.extend(
                _check_count_claims(
                    status_rel,
                    snapshot_lines,
                    PQC_ENDPOINT_COUNT_RE,
                    expected_endpoints,
                    "PQC-challenged endpoints",
                    source_desc,
                )
            )

    return expected_endpoints, errors


def check_banned_terms(repo_root: Path) -> tuple[int, list[str]]:
    """Reject superseded engine terms in plan docs, deck slides, and deploy/README.md (excluding docs/adr/), plus stale crate references in Helm values."""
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

    scanned = len(target_paths)
    helm_values = repo_root / HELM_VALUES_REL_PATH
    if helm_values.is_file():
        scanned += 1
        for lineno, line in enumerate(
            helm_values.read_text(encoding="utf-8").splitlines(), start=1
        ):
            for pattern, replacement in BANNED_ENGINE_TERMS:
                for match in pattern.finditer(line):
                    errors.append(
                        f"{HELM_VALUES_REL_PATH}:{lineno}: superseded engine term "
                        f"'{match.group(0)}' (use {replacement} instead)"
                    )
            for pattern, replacement in BANNED_HELM_VALUES_TERMS:
                for match in pattern.finditer(line):
                    errors.append(
                        f"{HELM_VALUES_REL_PATH}:{lineno}: stale crate reference "
                        f"'{match.group(0)}' (use {replacement} instead)"
                    )

    return scanned, errors


def _parse_yaml_scalar(raw: str) -> str:
    """Extract a simple scalar value from a YAML value expression, stripping quotes and inline comments."""
    val = raw.strip()
    if not val:
        return ""
    if val[0] in ("'", '"'):
        quote = val[0]
        end = val.find(quote, 1)
        if end != -1:
            return val[1:end]
        return val[1:].strip()
    if "#" in val:
        val = val.split("#", 1)[0].strip()
    return val


def check_deploy_toolchain_sync(repo_root: Path) -> tuple[int, list[str]]:
    """Verify RUSTUP_TOOLCHAIN in deploy/docker-compose.yml matches [toolchain].channel in rust-toolchain.toml."""
    toolchain_path = repo_root / "rust-toolchain.toml"
    compose_path = repo_root / "deploy" / "docker-compose.yml"

    if not toolchain_path.is_file():
        return 0, [f"{toolchain_path}: file does not exist"]
    if not compose_path.is_file():
        return 0, [f"{compose_path}: file does not exist"]

    try:
        toolchain_data = tomllib.loads(toolchain_path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        return 0, [f"rust-toolchain.toml: failed to parse TOML ({exc})"]

    toolchain_section = toolchain_data.get("toolchain")
    expected_channel = (
        toolchain_section.get("channel")
        if isinstance(toolchain_section, dict)
        else None
    )
    if not isinstance(expected_channel, str) or not expected_channel.strip():
        return 0, ["rust-toolchain.toml: missing non-empty [toolchain].channel"]
    expected_channel = expected_channel.strip()

    errors: list[str] = []
    checked = 0
    for lineno, raw_line in enumerate(
        compose_path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = COMPOSE_RUSTUP_TOOLCHAIN_RE.match(raw_line)
        if not match:
            continue
        checked += 1
        actual = _parse_yaml_scalar(match.group("raw"))
        if actual != expected_channel:
            errors.append(
                f"deploy/docker-compose.yml:{lineno}: RUSTUP_TOOLCHAIN is '{actual}' "
                f"but rust-toolchain.toml pins channel '{expected_channel}'"
            )

    if checked == 0:
        errors.append("deploy/docker-compose.yml: missing RUSTUP_TOOLCHAIN entry")

    return checked, errors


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


def _strip_go_template_directives(text: str) -> str:
    """Remove Go template directives ({{ ... }}) while preserving line numbers."""
    return GO_TEMPLATE_DIRECTIVE_RE.sub(
        lambda match: "\n" * match.group(0).count("\n"),
        text,
    )


def _check_explicit_cli_flag_counts(
    rel_path: str,
    lineno: int,
    line: str,
    expected_counts: dict[str, int],
) -> list[str]:
    errors: list[str] = []
    for match in CLI_FLAG_COUNT_RE.finditer(line):
        binary = match.group("bin").lower()
        documented = int(match.group("count"))
        expected = expected_counts[binary]
        if documented != expected:
            errors.append(
                f"{rel_path}:{lineno}: {binary} CLI flag count mismatch "
                f"(documented {documented}, expected {expected})"
            )
    return errors


def check_cli_flags_in_helm_notes(
    rel_path: str,
    text: str,
    server_flags: set[str],
    worker_flags: set[str],
) -> list[str]:
    """Validate documented unbak-server and unbak-worker CLI flags and counts in Helm NOTES.txt."""
    errors: list[str] = []
    allowed_by_bin = {
        "unbak-server": server_flags | STANDARD_CLAP_FLAGS,
        "unbak-worker": worker_flags | STANDARD_CLAP_FLAGS,
    }
    expected_counts = {
        "unbak-server": len(server_flags),
        "unbak-worker": len(worker_flags),
    }

    cleaned = _strip_go_template_directives(text)
    active_bin: str | None = None

    for lineno, line in enumerate(cleaned.splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            active_bin = None
            continue

        if re.match(r"^\d+\.\s+", stripped):
            active_bin = None
        elif stripped.startswith("- "):
            if re.match(r"^-\s+Active\s+worker\s+flags\s*:", stripped, re.IGNORECASE):
                active_bin = "unbak-worker"
            elif re.match(
                r"^-\s+Control\s+plane\s*\(\s*unbak-server\s*\)\s*:",
                stripped,
                re.IGNORECASE,
            ):
                active_bin = "unbak-server"
            elif re.match(
                r"^-\s+Worker\s+pool\s*\(\s*unbak-worker\s*\)\s*:",
                stripped,
                re.IGNORECASE,
            ):
                active_bin = "unbak-worker"
            else:
                active_bin = None

        errors.extend(
            _check_explicit_cli_flag_counts(rel_path, lineno, line, expected_counts)
        )

        if active_bin is None:
            continue

        for match in NOTES_FLAG_COUNT_RE.finditer(line):
            documented = int(match.group("count"))
            expected = expected_counts[active_bin]
            if documented != expected:
                errors.append(
                    f"{rel_path}:{lineno}: {active_bin} CLI flag count mismatch "
                    f"(documented {documented}, expected {expected})"
                )

        for match in NOTES_FLAG_RE.finditer(line):
            flag = match.group(1)
            if flag not in allowed_by_bin[active_bin]:
                errors.append(
                    f"{rel_path}:{lineno}: unknown {active_bin} CLI flag '{flag}' "
                    f"(allowed: {', '.join(sorted(allowed_by_bin[active_bin] - STANDARD_CLAP_FLAGS))})"
                )

    return errors


def check_cli_flags_in_doc(
    rel_path: str,
    text: str,
    server_flags: set[str],
    worker_flags: set[str],
) -> list[str]:
    """Validate documented unbak-server and unbak-worker CLI flags in a single doc or Helm notes file."""
    if rel_path == HELM_NOTES_REL_PATH:
        return check_cli_flags_in_helm_notes(rel_path, text, server_flags, worker_flags)

    errors: list[str] = []
    allowed_by_bin = {
        "unbak-server": server_flags | STANDARD_CLAP_FLAGS,
        "unbak-worker": worker_flags | STANDARD_CLAP_FLAGS,
    }
    expected_counts = {
        "unbak-server": len(server_flags),
        "unbak-worker": len(worker_flags),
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

        if not in_code_block:
            errors.extend(
                _check_explicit_cli_flag_counts(
                    rel_path, lineno, line, expected_counts
                )
            )

        # 1. Check explicit command invocations anywhere (fenced or inline)
        matched_cmd = False
        for cmd_re in (CARGO_RUN_BIN_RE, DIRECT_BIN_RE):
            for match in cmd_re.finditer(line):
                if cmd_re is DIRECT_BIN_RE and re.search(
                    r"(?:^|\s)(?:-p|--package)\s+$", line[: match.start("bin")]
                ):
                    continue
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


def extract_allowed_credential_secret_purposes_from_source(
    source: str, source_label: str = "<source>"
) -> list[str]:
    """Parse string literals from ALLOWED_CREDENTIAL_SECRET_PURPOSES in store.rs."""
    match = re.search(
        r"pub\s+const\s+ALLOWED_CREDENTIAL_SECRET_PURPOSES\s*:\s*&\[&str\]\s*=\s*&\[(?P<body>.*?)\];",
        source,
        re.DOTALL,
    )
    if not match:
        raise ValueError(
            f"could not locate ALLOWED_CREDENTIAL_SECRET_PURPOSES in {source_label}"
        )
    cleaned = re.sub(r"//[^\n]*", "", match.group("body"))
    cleaned = re.sub(r"/\*.*?\*/", "", cleaned, flags=re.DOTALL)
    purposes = re.findall(r'"([^"]+)"', cleaned)
    if not purposes:
        raise ValueError(
            f"no purposes found in ALLOWED_CREDENTIAL_SECRET_PURPOSES in {source_label}"
        )
    return purposes


def check_probe_secret_purposes(repo_root: Path) -> tuple[int, list[str]]:
    """Verify server and worker READMEs list every purpose in ALLOWED_CREDENTIAL_SECRET_PURPOSES."""
    store_rs = repo_root / "crates" / "unbak-server" / "src" / "store.rs"
    if not store_rs.is_file():
        return 0, [f"{store_rs}: file does not exist"]

    try:
        purposes = extract_allowed_credential_secret_purposes_from_source(
            store_rs.read_text(encoding="utf-8"), str(store_rs)
        )
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    errors: list[str] = []
    source_desc = "ALLOWED_CREDENTIAL_SECRET_PURPOSES in crates/unbak-server/src/store.rs"
    for rel_path in PROBE_SECRET_PURPOSE_DOC_PATHS:
        doc_path = repo_root / rel_path
        if not doc_path.is_file():
            errors.append(f"{rel_path}: file does not exist")
            continue
        doc_text = doc_path.read_text(encoding="utf-8")
        for purpose in purposes:
            if f"`{purpose}`" not in doc_text:
                errors.append(
                    f"{rel_path}: missing allowed credential secret purpose '{purpose}' "
                    f"(from {source_desc})"
                )

    return len(purposes), errors


def extract_allowed_webhook_secret_purposes_from_source(
    source: str, source_label: str = "<source>"
) -> list[str]:
    """Parse string literals from ALLOWED_WEBHOOK_SECRET_PURPOSES in store.rs."""
    match = re.search(
        r"pub\s+const\s+ALLOWED_WEBHOOK_SECRET_PURPOSES\s*:\s*&\[&str\]\s*=\s*&\[(?P<body>.*?)\];",
        source,
        re.DOTALL,
    )
    if not match:
        raise ValueError(
            f"could not locate ALLOWED_WEBHOOK_SECRET_PURPOSES in {source_label}"
        )
    cleaned = re.sub(r"//[^\n]*", "", match.group("body"))
    cleaned = re.sub(r"/\*.*?\*/", "", cleaned, flags=re.DOTALL)
    purposes = re.findall(r'"([^"]+)"', cleaned)
    if not purposes:
        raise ValueError(
            f"no purposes found in ALLOWED_WEBHOOK_SECRET_PURPOSES in {source_label}"
        )
    return purposes


def check_webhook_secret_purposes(repo_root: Path) -> tuple[int, list[str]]:
    """Verify ADR 0012 and server README list every purpose in ALLOWED_WEBHOOK_SECRET_PURPOSES."""
    store_rs = repo_root / "crates" / "unbak-server" / "src" / "store.rs"
    if not store_rs.is_file():
        return 0, [f"{store_rs}: file does not exist"]

    try:
        purposes = extract_allowed_webhook_secret_purposes_from_source(
            store_rs.read_text(encoding="utf-8"), str(store_rs)
        )
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    errors: list[str] = []
    source_desc = "ALLOWED_WEBHOOK_SECRET_PURPOSES in crates/unbak-server/src/store.rs"
    for rel_path in WEBHOOK_SECRET_PURPOSE_DOC_PATHS:
        doc_path = repo_root / rel_path
        if not doc_path.is_file():
            errors.append(f"{rel_path}: file does not exist")
            continue
        doc_text = doc_path.read_text(encoding="utf-8")
        for purpose in purposes:
            if f"`{purpose}`" not in doc_text:
                errors.append(
                    f"{rel_path}: missing allowed webhook secret purpose '{purpose}' "
                    f"(from {source_desc})"
                )

    return len(purposes), errors


def extract_registered_routes_from_source(
    source: str, source_label: str = "<source>"
) -> set[str]:
    """Parse Axum `.route(\"...\", ...)` paths registered in api.rs."""
    cleaned = re.sub(r"//[^\n]*", "", source)
    cleaned = re.sub(r"/\*.*?\*/", "", cleaned, flags=re.DOTALL)
    routes = set(re.findall(r'\.route\(\s*"([^"]+)"', cleaned))
    if not routes:
        raise ValueError(f"no .route(...) registrations found in {source_label}")
    return routes


def check_server_readme_routes(repo_root: Path) -> tuple[int, list[str]]:
    """Verify crates/unbak-server/README.md documents all tracked server and worker API routes."""
    api_rs = repo_root / "crates" / "unbak-server" / "src" / "api.rs"
    readme_rel = "crates/unbak-server/README.md"
    readme_path = repo_root / readme_rel

    if not api_rs.is_file():
        return 0, [f"{api_rs}: file does not exist"]
    if not readme_path.is_file():
        return 0, [f"{readme_rel}: file does not exist"]

    try:
        api_source = api_rs.read_text(encoding="utf-8")
        registered_routes = extract_registered_routes_from_source(api_source, str(api_rs))
    except (OSError, ValueError) as exc:
        return 0, [str(exc)]

    readme_text = readme_path.read_text(encoding="utf-8")
    errors: list[str] = []
    for route in TRACKED_SERVER_README_ROUTES:
        if route not in registered_routes:
            errors.append(
                f"crates/unbak-server/src/api.rs: tracked route '{route}' is not registered"
            )
            continue
        route_re = re.compile(
            rf"(?<![A-Za-z0-9_/\-{{}}]){re.escape(route)}(?![A-Za-z0-9_/\-{{}}])"
        )
        if not route_re.search(readme_text):
            errors.append(
                f"{readme_rel}: missing tracked route '{route}' "
                "(registered in crates/unbak-server/src/api.rs)"
            )

    if "include_partitions" in api_source and "include_partitions" not in readme_text:
        errors.append(
            f"{readme_rel}: missing query option 'include_partitions' "
            "(supported by GET /api/runs in crates/unbak-server/src/api.rs)"
        )

    return len(TRACKED_SERVER_README_ROUTES), errors


def _strip_js_comments(source: str) -> str:
    """Remove JS/TS // and /* ... */ comments while preserving quoted string literals."""
    return JS_STRING_OR_COMMENT_RE.sub(lambda m: m.group("str") or "", source)


def _strip_yaml_comment(line: str) -> str:
    """Remove an unquoted # comment from a single YAML line."""
    in_single = False
    in_double = False
    for idx, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx]
    return line


def _extract_markdown_subsection(
    text: str, heading_re: re.Pattern[str]
) -> tuple[int, str] | None:
    """Return (start_line_1based, section_body) for the first Markdown heading matching heading_re."""
    lines = text.splitlines()
    start_idx: int | None = None
    heading_level = 0
    in_code_block = False
    for idx, line in enumerate(lines):
        stripped = line.lstrip()
        if stripped.startswith("```"):
            in_code_block = not in_code_block
            continue
        if not in_code_block and heading_re.match(line):
            start_idx = idx + 1
            heading_level = len(line) - len(line.lstrip("#"))
            break
    if start_idx is None:
        return None
    body_lines: list[str] = []
    in_code_block = False
    for line in lines[start_idx:]:
        stripped = line.lstrip()
        if stripped.startswith("```"):
            in_code_block = not in_code_block
        elif not in_code_block and stripped.startswith("#"):
            level = len(stripped) - len(stripped.lstrip("#"))
            if level <= heading_level and len(stripped) > level and stripped[level] == " ":
                break
        body_lines.append(line)
    return start_idx + 1, "\n".join(body_lines)


def _vite_api_proxy_requires_cors_origin(vite_source: str) -> bool:
    """Return True iff ui/vite.config.ts sets changeOrigin: true and ws: true on the /api proxy."""
    clean = _strip_js_comments(vite_source)
    proxy_body = _extract_braced_block(clean, re.compile(r"\bproxy\s*:\s*\{"))
    if proxy_body is None:
        return False
    api_proxy_body = _extract_braced_block(
        proxy_body, re.compile(r"""['"]/api['"]\s*:\s*\{""")
    )
    if api_proxy_body is None:
        return False
    has_change_origin = bool(re.search(r"\bchangeOrigin\s*:\s*true\b", api_proxy_body))
    has_ws = bool(re.search(r"\bws\s*:\s*true\b", api_proxy_body))
    return has_change_origin and has_ws


def _extract_compose_service_block(compose_text: str, service_name: str) -> str | None:
    """Extract the comment-stripped YAML block for services.<service_name> using stdlib only."""
    in_services = False
    service_indent: int | None = None
    body_lines: list[str] = []

    for raw_line in compose_text.splitlines():
        clean = _strip_yaml_comment(raw_line).rstrip()
        if not clean.strip():
            continue
        indent = len(clean) - len(clean.lstrip(" "))
        stripped = clean.strip()

        if not in_services:
            if indent == 0 and stripped == "services:":
                in_services = True
            continue

        if indent == 0:
            break

        if service_indent is None:
            if stripped == f"{service_name}:":
                service_indent = indent
            continue

        if indent <= service_indent:
            break
        body_lines.append(clean)

    return "\n".join(body_lines) if service_indent is not None else None


def _compose_service_command_has_flag(service_block: str | None, flag: str) -> bool:
    """Return True iff the service's YAML command: field includes the given CLI flag."""
    if not service_block:
        return False
    lines = service_block.splitlines()
    cmd_indent: int | None = None
    cmd_parts: list[str] = []
    for line in lines:
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if cmd_indent is None:
            if stripped.startswith("command:"):
                cmd_indent = indent
                rest = stripped[len("command:") :].strip()
                if rest:
                    cmd_parts.append(rest)
            continue
        if indent <= cmd_indent:
            break
        cmd_parts.append(stripped)
    if not cmd_parts:
        return False
    command_text = "\n".join(cmd_parts)
    flag_re = re.compile(
        rf"(?:^|[\s\"'\[,-]){re.escape(flag)}(?:=|\s|\"|'|,|\]|$)"
    )
    return bool(flag_re.search(command_text))


def check_ui_proxy_cors_docs(repo_root: Path) -> tuple[int, list[str]]:
    """Verify live-server Vite proxy and Docker Compose --cors-origin docs match code/config."""
    vite_path = repo_root / "ui" / "vite.config.ts"
    compose_path = repo_root / "deploy" / "docker-compose.yml"
    ui_readme_path = repo_root / "ui" / "README.md"
    dev_doc_path = repo_root / "docs" / "DEVELOPMENT.md"
    deploy_readme_path = repo_root / "deploy" / "README.md"

    errors: list[str] = []
    if not vite_path.is_file():
        return 0, [f"{vite_path}: file does not exist"]
    if not compose_path.is_file():
        return 0, [f"{compose_path}: file does not exist"]

    doc_files = [
        ("ui/README.md", ui_readme_path),
        ("docs/DEVELOPMENT.md", dev_doc_path),
        ("deploy/README.md", deploy_readme_path),
    ]
    checked_docs = 0
    for rel_path, path in doc_files:
        if path.is_file():
            checked_docs += 1
        else:
            errors.append(f"{rel_path}: file does not exist")
    if errors:
        return checked_docs, errors

    vite_source = vite_path.read_text(encoding="utf-8")
    compose_source = compose_path.read_text(encoding="utf-8")
    if not _vite_api_proxy_requires_cors_origin(vite_source):
        return checked_docs, errors

    ui_readme_text = ui_readme_path.read_text(encoding="utf-8")
    dev_doc_text = dev_doc_path.read_text(encoding="utf-8")
    deploy_readme_text = deploy_readme_path.read_text(encoding="utf-8")

    # 1. Native live-server proxy sections must mention --cors-origin
    ui_scripts = _extract_markdown_section(ui_readme_text, "Scripts")
    ui_compose_paragraphs: list[str] = []
    if ui_scripts is None:
        errors.append("ui/README.md: missing '## Scripts' section")
    else:
        _, scripts_body = ui_scripts
        paragraphs = [p.strip() for p in re.split(r"\n\s*\n", scripts_body) if p.strip()]
        native_paragraphs = [
            p for p in paragraphs if "docker-compose.yml" not in p.lower()
        ]
        ui_compose_paragraphs = [
            p for p in paragraphs if "docker-compose.yml" in p.lower()
        ]
        if "--cors-origin" not in "\n\n".join(native_paragraphs):
            errors.append(
                "ui/README.md: '## Scripts' live-server proxy section must document "
                "'--cors-origin' because ui/vite.config.ts sets changeOrigin: true and ws: true on /api"
            )

    dev_ui_section = _extract_markdown_subsection(
        dev_doc_text, re.compile(r"^###\s+.*\bThe UI\b", re.IGNORECASE)
    )
    if dev_ui_section is None:
        errors.append("docs/DEVELOPMENT.md: missing '### 5.4 The UI' section")
    elif "--cors-origin" not in dev_ui_section[1]:
        errors.append(
            "docs/DEVELOPMENT.md: '### 5.4 The UI' live-server proxy section must document "
            "'--cors-origin' because ui/vite.config.ts sets changeOrigin: true and ws: true on /api"
        )

    # 2. Docker Compose --cors-origin status must match deploy/docker-compose.yml
    server_block = _extract_compose_service_block(compose_source, "unbak-server")
    ui_block = _extract_compose_service_block(compose_source, "ui")
    compose_ui_proxies = ui_block is not None and bool(
        re.search(r"\bVITE_API_PROXY_TARGET\b", ui_block)
    )
    if not compose_ui_proxies:
        return checked_docs, errors

    compose_server_has_cors = _compose_service_command_has_flag(
        server_block, "--cors-origin"
    )

    deploy_compose_section = _extract_markdown_subsection(
        deploy_readme_text, re.compile(r"^##\s+.*Docker Compose", re.IGNORECASE)
    )
    dev_compose_section = _extract_markdown_subsection(
        dev_doc_text,
        re.compile(r"^####\s+The whole stack in containers\b", re.IGNORECASE),
    )

    compose_doc_targets: list[tuple[str, str, str | None]] = [
        (
            "deploy/README.md",
            "## 1. Local Development Stack (Docker Compose)",
            deploy_compose_section[1] if deploy_compose_section is not None else None,
        ),
        (
            "docs/DEVELOPMENT.md",
            "#### The whole stack in containers",
            dev_compose_section[1] if dev_compose_section is not None else None,
        ),
        (
            "ui/README.md",
            "## Scripts (Compose ui profile)",
            "\n\n".join(ui_compose_paragraphs) if ui_compose_paragraphs else None,
        ),
    ]

    for rel_path, section_label, body in compose_doc_targets:
        if body is None:
            errors.append(f"{rel_path}: missing '{section_label}' section")
            continue
        has_cors_mention = "--cors-origin" in body
        has_403_mention = bool(re.search(r"\b403\b", body))
        if not compose_server_has_cors:
            if not has_cors_mention:
                errors.append(
                    f"{rel_path}: '{section_label}' must note that deploy/docker-compose.yml "
                    "omits '--cors-origin' on unbak-server"
                )
            if not has_403_mention:
                errors.append(
                    f"{rel_path}: '{section_label}' must note the HTTP 403 WebSocket upgrade "
                    "caveat while deploy/docker-compose.yml omits '--cors-origin'"
                )
        elif has_403_mention:
            errors.append(
                f"{rel_path}: '{section_label}' still mentions HTTP 403 even though "
                "deploy/docker-compose.yml passes '--cors-origin' to unbak-server"
            )

    return checked_docs, errors


_NPM_CI_CMD_RE = re.compile(
    r"(?:^|&&|\|\||;)\s*(npm\s+(?:ci|test|run\s+[A-Za-z0-9:._-]+))(?=\s|$|\\|&&|\|\||;)"
)
_YAML_BLOCK_SCALAR_RE = re.compile(r"^[|>][+-]?\d*$")
_YAML_RUN_KEY_RE = re.compile(r"^(?:-\s+)?run:\s*(.*)$")


def _extract_workflow_job_block(workflow_text: str, job_name: str) -> str | None:
    """Extract the raw YAML block for jobs.<job_name> using stdlib only."""
    in_jobs = False
    job_indent: int | None = None
    body_lines: list[str] = []

    for raw_line in workflow_text.splitlines():
        clean = _strip_yaml_comment(raw_line).rstrip()
        if not clean.strip():
            if job_indent is not None:
                body_lines.append("")
            continue
        indent = len(clean) - len(clean.lstrip(" "))
        stripped = clean.strip()

        if not in_jobs:
            if indent == 0 and stripped == "jobs:":
                in_jobs = True
            continue

        if indent == 0:
            break

        if job_indent is None:
            if stripped == f"{job_name}:":
                job_indent = indent
            continue

        if indent <= job_indent:
            break
        body_lines.append(raw_line)

    return "\n".join(body_lines) if job_indent is not None else None


def _extract_job_steps_lines(job_block: str) -> list[str]:
    """Extract the raw lines belonging to the job's steps: sequence."""
    steps_indent: int | None = None
    steps_lines: list[str] = []

    for raw_line in job_block.splitlines():
        clean = _strip_yaml_comment(raw_line).rstrip()
        if not clean.strip():
            if steps_indent is not None:
                steps_lines.append("")
            continue
        indent = len(clean) - len(clean.lstrip(" "))
        stripped = clean.strip()

        if steps_indent is None:
            if stripped == "steps:":
                steps_indent = indent
            continue

        if indent < steps_indent or (
            indent == steps_indent and not stripped.startswith("-")
        ):
            break
        steps_lines.append(raw_line)

    return steps_lines


def _strip_shell_quotes_and_comments(line: str) -> str:
    """Strip single/double-quoted string contents and unquoted # comments from a shell line."""
    out: list[str] = []
    i = 0
    in_single = False
    in_double = False
    while i < len(line):
        ch = line[i]
        if in_single:
            if ch == "'":
                in_single = False
        elif in_double:
            if ch == "\\" and i + 1 < len(line):
                i += 1
            elif ch == '"':
                in_double = False
        else:
            if ch == "'":
                in_single = True
                out.append(" ")
            elif ch == '"':
                in_double = True
                out.append(" ")
            elif ch == "#":
                break
            else:
                out.append(ch)
        i += 1
    return "".join(out)


def _extract_job_npm_commands(job_block: str) -> list[str]:
    """Extract npm check commands (npm ci, npm test, npm run <script>) from a job's steps."""
    steps_lines = _extract_job_steps_lines(job_block)
    run_lines: list[str] = []
    in_block_scalar = False
    run_indent: int | None = None

    for raw_line in steps_lines:
        if in_block_scalar and run_indent is not None:
            if not raw_line.strip():
                continue
            indent = len(raw_line) - len(raw_line.lstrip(" "))
            if indent > run_indent:
                run_lines.append(raw_line)
                continue
            in_block_scalar = False
            run_indent = None

        clean = _strip_yaml_comment(raw_line).rstrip()
        if not clean.strip():
            continue
        indent = len(clean) - len(clean.lstrip(" "))
        stripped = clean.strip()

        match = _YAML_RUN_KEY_RE.match(stripped)
        if not match:
            continue
        val = match.group(1).strip()
        if _YAML_BLOCK_SCALAR_RE.match(val):
            in_block_scalar = True
            run_indent = indent
        elif val:
            if (len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"')):
                val = val[1:-1]
            run_lines.append(val)

    commands: list[str] = []
    seen: set[str] = set()
    for shell_line in run_lines:
        unquoted = _strip_shell_quotes_and_comments(shell_line)
        for cmd_match in _NPM_CI_CMD_RE.finditer(unquoted):
            cmd = " ".join(cmd_match.group(1).split())
            if cmd not in seen:
                seen.add(cmd)
                commands.append(cmd)
    return commands


def check_ui_ci_commands(repo_root: Path) -> tuple[int, list[str]]:
    """Verify UI CI npm commands in ci.yml exist in ui/package.json and are documented in docs/ci.md and ui/README.md."""
    ci_path = repo_root / ".github" / "workflows" / "ci.yml"
    pkg_path = repo_root / "ui" / "package.json"
    ci_doc_path = repo_root / "docs" / "ci.md"
    ui_readme_path = repo_root / "ui" / "README.md"

    errors: list[str] = []
    for rel_path, path in (
        (".github/workflows/ci.yml", ci_path),
        ("ui/package.json", pkg_path),
        ("docs/ci.md", ci_doc_path),
        ("ui/README.md", ui_readme_path),
    ):
        if not path.is_file():
            errors.append(f"{rel_path}: file does not exist")
    if errors:
        return 0, errors

    try:
        pkg_data = json.loads(pkg_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return 0, [f"ui/package.json: invalid JSON ({exc})"]

    scripts = pkg_data.get("scripts") if isinstance(pkg_data, dict) else None
    if not isinstance(scripts, dict):
        return 0, ["ui/package.json: missing or invalid 'scripts' object"]

    ci_text = ci_path.read_text(encoding="utf-8")
    commands: list[str] = []
    cmd_jobs: dict[str, list[str]] = {}
    job_errors: list[str] = []
    for job_name in ("ui-checks", "ui-unit", "ui-e2e"):
        job_block = _extract_workflow_job_block(ci_text, job_name)
        if job_block is None:
            job_errors.append(
                f".github/workflows/ci.yml: missing 'jobs.{job_name}' block"
            )
            continue
        job_commands = _extract_job_npm_commands(job_block)
        if not job_commands:
            job_errors.append(
                f".github/workflows/ci.yml: extracted zero npm commands from 'jobs.{job_name}'"
            )
            continue
        for cmd in job_commands:
            if cmd not in cmd_jobs:
                cmd_jobs[cmd] = [job_name]
                commands.append(cmd)
            elif job_name not in cmd_jobs[cmd]:
                cmd_jobs[cmd].append(job_name)
    if job_errors:
        return 0, job_errors

    for cmd in commands:
        jobs_label = ", ".join(cmd_jobs[cmd])
        if cmd.startswith("npm run "):
            script_name = cmd[len("npm run ") :]
            if script_name not in scripts:
                errors.append(
                    f"ui/package.json: missing script '{script_name}' required by "
                    f".github/workflows/ci.yml {jobs_label} job ('{cmd}')"
                )
        elif cmd == "npm test" and "test" not in scripts:
            errors.append(
                f"ui/package.json: missing script 'test' required by "
                f".github/workflows/ci.yml {jobs_label} job ('npm test')"
            )

    ci_doc_text = ci_doc_path.read_text(encoding="utf-8")
    ci_ui_section = _extract_markdown_subsection(
        ci_doc_text, re.compile(r"^###\s+UI\b", re.IGNORECASE)
    )
    if ci_ui_section is None:
        errors.append("docs/ci.md: missing '### UI' section")
    else:
        _, ci_ui_body = ci_ui_section
        for cmd in commands:
            cmd_re = re.compile(
                rf"(?:^|[\s`]){re.escape(cmd)}(?:$|[\s`,;])", re.MULTILINE
            )
            if not cmd_re.search(ci_ui_body):
                errors.append(
                    f"docs/ci.md: '### UI' is missing UI CI command '{cmd}' "
                    "from .github/workflows/ci.yml"
                )

    ui_readme_text = ui_readme_path.read_text(encoding="utf-8")
    ui_scripts_section = _extract_markdown_section(ui_readme_text, "Scripts")
    if ui_scripts_section is None:
        errors.append("ui/README.md: missing '## Scripts' section")
    else:
        _, ui_scripts_body = ui_scripts_section
        for cmd in commands:
            cmd_re = re.compile(
                rf"(?:^|[\s`]){re.escape(cmd)}(?:$|[\s`,;])", re.MULTILINE
            )
            if not cmd_re.search(ui_scripts_body):
                errors.append(
                    f"ui/README.md: '## Scripts' is missing UI CI command '{cmd}' "
                    "from .github/workflows/ci.yml"
                )

    return len(commands), errors


MIGRATION_STEM_RE = re.compile(r"^(?P<num>\d{4})_[a-z0-9_]+$")
BACKTICK_MIGRATION_STEM_RE = re.compile(r"`(\d{4}_[a-z0-9_]+)`")
MIGRATION_PAIR_COUNT_RE = re.compile(
    r"\b(?P<count>\d+)\s+reversible\s+PostgreSQL\s+migration\s+pairs\b",
    re.IGNORECASE,
)
MIGRATION_RANGE_RE = re.compile(r"`(?P<start>\d{4})`\s*[–-]\s*`(?P<end>\d{4})`")
README_MIGRATIONS_ROW_RE = re.compile(r"^\|\s*\[migrations/\]\([^)]+\)\s*\|")
DEV_MIGRATIONS_ROW_RE = re.compile(r"^\|\s*`migrations/`\s*\|")
STATUS_MIGRATIONS_ROW_RE = re.compile(r"^\|\s*Metadata DB migrations\b[^|]*\|")


def _find_matching_line(
    numbered_lines: list[tuple[int, str]], pattern: re.Pattern[str]
) -> tuple[int, str] | None:
    for lineno, line in numbered_lines:
        if pattern.match(line):
            return lineno, line
    return None


def _check_enumerated_migrations_row(
    rel_path: str,
    lineno: int,
    row_line: str,
    row_label: str,
    up_stems: list[str],
    up_set: set[str],
) -> list[str]:
    errors: list[str] = []
    listed = set(BACKTICK_MIGRATION_STEM_RE.findall(row_line))
    for stem in up_stems:
        if stem not in listed:
            errors.append(
                f"{rel_path}:{lineno}: {row_label} is missing migration '{stem}' (from migrations/)"
            )
    for stale in sorted(listed - up_set):
        errors.append(
            f"{rel_path}:{lineno}: {row_label} references unknown migration '{stale}' "
            "(not in migrations/)"
        )
    return errors


def check_migrations(repo_root: Path) -> tuple[int, list[str]]:
    """Verify PostgreSQL migration pairs in migrations/ stay in sync with core Markdown docs."""
    migrations_dir = repo_root / "migrations"
    if not migrations_dir.is_dir():
        return 0, ["migrations: directory does not exist"]

    up_stems = sorted(
        p.name[: -len(".up.sql")] for p in migrations_dir.glob("*.up.sql") if p.is_file()
    )
    down_stems = sorted(
        p.name[: -len(".down.sql")] for p in migrations_dir.glob("*.down.sql") if p.is_file()
    )
    if not up_stems:
        return 0, ["migrations: no *.up.sql migration files found"]

    errors: list[str] = []
    up_set = set(up_stems)
    down_set = set(down_stems)

    for stem in sorted(up_set - down_set):
        errors.append(f"migrations/{stem}.up.sql: missing matching {stem}.down.sql")
    for stem in sorted(down_set - up_set):
        errors.append(f"migrations/{stem}.down.sql: missing matching {stem}.up.sql")

    for stem in up_stems:
        if not MIGRATION_STEM_RE.match(stem):
            errors.append(
                f"migrations/{stem}.up.sql: unexpected migration stem '{stem}' "
                "(expected NNNN_name)"
            )

    expected_count = len(up_stems)
    first_stem = up_stems[0]
    last_stem = up_stems[-1]
    first_match = MIGRATION_STEM_RE.match(first_stem)
    last_match = MIGRATION_STEM_RE.match(last_stem)
    first_num = first_match.group("num") if first_match else first_stem[:4]
    last_num = last_match.group("num") if last_match else last_stem[:4]

    for rel_path, row_re, table_label in (
        ("README.md", README_MIGRATIONS_ROW_RE, "Repository Layout table"),
        ("docs/DEVELOPMENT.md", DEV_MIGRATIONS_ROW_RE, "Repository tour table"),
    ):
        doc_path = repo_root / rel_path
        if not doc_path.is_file():
            errors.append(f"{rel_path}: file does not exist")
            continue
        numbered = list(enumerate(doc_path.read_text(encoding="utf-8").splitlines(), start=1))
        found = _find_matching_line(numbered, row_re)
        if found is None:
            errors.append(f"{rel_path}: missing migrations/ row in {table_label}")
            continue
        row_lineno, row_line = found
        errors.extend(
            _check_enumerated_migrations_row(
                rel_path, row_lineno, row_line, "migrations/ row", up_stems, up_set
            )
        )

    adr_rel = "docs/adr/0003-control-plane-axum-postgres.md"
    adr_path = repo_root / adr_rel
    if not adr_path.is_file():
        errors.append(f"{adr_rel}: file does not exist")
    else:
        adr_text = adr_path.read_text(encoding="utf-8")
        section = _extract_markdown_section(adr_text, "Implementation status")
        if section is None:
            errors.append(f"{adr_rel}: missing '## Implementation status' section")
        else:
            section_start, section_body = section
            numbered_section = list(
                enumerate(section_body.splitlines(), start=section_start)
            )
            matched_count = False
            for lineno, line in numbered_section:
                for match in MIGRATION_PAIR_COUNT_RE.finditer(line):
                    matched_count = True
                    claimed = int(match.group("count"))
                    if claimed != expected_count:
                        errors.append(
                            f"{adr_rel}:{lineno}: mentions '{match.group(0)}' "
                            f"but migrations/ defines {expected_count} reversible migration pairs"
                        )
            if not matched_count:
                errors.append(
                    f"{adr_rel}: missing reversible PostgreSQL migration pair count claim "
                    f"(expected {expected_count})"
                )

            matched_range = False
            for lineno, line in numbered_section:
                for match in MIGRATION_RANGE_RE.finditer(line):
                    matched_range = True
                    if (match.group("start"), match.group("end")) != (first_num, last_num):
                        errors.append(
                            f"{adr_rel}:{lineno}: mentions migration range '{match.group(0)}' "
                            f"but migrations/ spans `{first_num}`–`{last_num}`"
                        )
            if not matched_range:
                errors.append(
                    f"{adr_rel}: missing migration range claim "
                    f"(expected `{first_num}`–`{last_num}`)"
                )

            boundary_stems = (first_stem,) if first_stem == last_stem else (first_stem, last_stem)
            for stem in boundary_stems:
                if f"`{stem}`" not in section_body:
                    errors.append(
                        f"{adr_rel}: '## Implementation status' is missing migration '{stem}' "
                        "(from migrations/)"
                    )

    status_rel = "docs/plan/status.md"
    status_path = repo_root / status_rel
    if not status_path.is_file():
        errors.append(f"{status_rel}: file does not exist")
    else:
        snapshot_lines = _lines_in_status_snapshot(status_path.read_text(encoding="utf-8"))
        if snapshot_lines is None:
            errors.append(
                f"{status_rel}: missing '## Final Verified Workspace Snapshot' section"
            )
        else:
            found = _find_matching_line(snapshot_lines, STATUS_MIGRATIONS_ROW_RE)
            if found is None:
                errors.append(
                    f"{status_rel}: missing 'Metadata DB migrations' row in "
                    "'## Final Verified Workspace Snapshot'"
                )
            else:
                row_lineno, row_line = found
                matched_range = False
                for match in MIGRATION_RANGE_RE.finditer(row_line):
                    matched_range = True
                    if (match.group("start"), match.group("end")) != (first_num, last_num):
                        errors.append(
                            f"{status_rel}:{row_lineno}: mentions migration range "
                            f"'{match.group(0)}' but migrations/ spans "
                            f"`{first_num}`–`{last_num}`"
                        )
                if not matched_range:
                    errors.append(
                        f"{status_rel}:{row_lineno}: Metadata DB migrations row is missing "
                        f"migration range (expected `{first_num}`–`{last_num}`)"
                    )
                errors.extend(
                    _check_enumerated_migrations_row(
                        status_rel,
                        row_lineno,
                        row_line,
                        "Metadata DB migrations row",
                        up_stems,
                        up_set,
                    )
                )

    return expected_count, errors


BENCHMARKS_SECTION_HEADING_RE = re.compile(r"^###\s+6\.5\s+Benchmarks\b.*$")
CARGO_BENCH_CMD_RE = re.compile(
    r"^\s*cargo\s+bench\s+(?:-p|--package)\s+(?P<crate>[A-Za-z0-9_-]+)"
    r"\s+--bench\s+(?P<bench>[A-Za-z0-9_-]+)(?:\s|$)"
)


def check_workspace_benchmarks(repo_root: Path) -> tuple[int, list[str]]:
    """Verify every workspace [[bench]] target is documented in docs/DEVELOPMENT.md section 6.5."""
    errors: list[str] = []
    root_manifest_path = repo_root / "Cargo.toml"
    if not root_manifest_path.is_file():
        return 0, ["Cargo.toml: file does not exist"]

    try:
        root_manifest = tomllib.loads(root_manifest_path.read_text(encoding="utf-8"))
    except tomllib.TOMLDecodeError as exc:
        return 0, [f"Cargo.toml: failed to parse TOML: {exc}"]

    workspace = root_manifest.get("workspace")
    members = workspace.get("members") if isinstance(workspace, dict) else None
    if not isinstance(members, list) or not all(isinstance(m, str) for m in members):
        return 0, ["Cargo.toml: missing or invalid [workspace].members list"]

    expected: set[tuple[str, str]] = set()
    for member in members:
        member_dirs: list[Path]
        if any(ch in member for ch in "*?["):
            member_dirs = sorted(p for p in repo_root.glob(member) if p.is_dir())
        else:
            member_dirs = [repo_root / member]
        for member_dir in member_dirs:
            manifest_path = member_dir / "Cargo.toml"
            rel_manifest = manifest_path.relative_to(repo_root).as_posix()
            if not manifest_path.is_file():
                errors.append(f"{rel_manifest}: workspace member manifest does not exist")
                continue
            try:
                manifest = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
            except tomllib.TOMLDecodeError as exc:
                errors.append(f"{rel_manifest}: failed to parse TOML: {exc}")
                continue
            package = manifest.get("package")
            crate_name = package.get("name") if isinstance(package, dict) else None
            if not isinstance(crate_name, str) or not crate_name:
                errors.append(f"{rel_manifest}: missing [package].name")
                continue
            benches = manifest.get("bench", [])
            if not isinstance(benches, list):
                errors.append(f"{rel_manifest}: invalid [[bench]] table")
                continue
            for entry in benches:
                bench_name = entry.get("name") if isinstance(entry, dict) else None
                if not isinstance(bench_name, str) or not bench_name:
                    errors.append(f"{rel_manifest}: [[bench]] entry is missing 'name'")
                    continue
                expected.add((crate_name, bench_name))

    dev_rel = "docs/DEVELOPMENT.md"
    dev_path = repo_root / dev_rel
    if not dev_path.is_file():
        errors.append(f"{dev_rel}: file does not exist")
        return len(expected), errors

    dev_text = dev_path.read_text(encoding="utf-8")
    section = _extract_markdown_subsection(dev_text, BENCHMARKS_SECTION_HEADING_RE)
    if section is None:
        errors.append(f"{dev_rel}: missing '### 6.5 Benchmarks' section")
        return len(expected), errors

    start_line, section_body = section
    documented_entries: list[tuple[int, str, str]] = []
    in_code_block = False
    for offset, line in enumerate(section_body.splitlines()):
        stripped = line.lstrip()
        if stripped.startswith("```"):
            in_code_block = not in_code_block
            continue
        if not in_code_block:
            continue
        match = CARGO_BENCH_CMD_RE.match(line)
        if match:
            documented_entries.append(
                (start_line + offset, match.group("crate"), match.group("bench"))
            )

    documented_set = {(crate, bench) for _, crate, bench in documented_entries}
    for crate, bench in sorted(expected - documented_set):
        errors.append(
            f"{dev_rel}: section '### 6.5 Benchmarks' is missing workspace benchmark "
            f"`cargo bench -p {crate} --bench {bench}`"
        )
    for lineno, crate, bench in documented_entries:
        if (crate, bench) not in expected:
            errors.append(
                f"{dev_rel}:{lineno}: documents stale benchmark "
                f"`cargo bench -p {crate} --bench {bench}` "
                "(not declared as a workspace [[bench]] target)"
            )

    return len(expected), errors


def check_repo(repo_root: Path) -> tuple[dict[str, int], list[str]]:
    """Run all doc-sync contract checks against repo_root. Returns (stats, errors)."""
    errors: list[str] = []

    codeowners_rules, codeowners_errors = check_codeowners(repo_root)
    errors.extend(codeowners_errors)

    ui_screens, ui_errors = check_ui_screens(repo_root)
    errors.extend(ui_errors)

    classification_labels, label_errors = check_classification_labels(repo_root)
    errors.extend(label_errors)

    rbac_permissions, rbac_errors = check_rbac_permissions(repo_root)
    errors.extend(rbac_errors)

    realtime_events, realtime_errors = check_realtime_events(repo_root)
    errors.extend(realtime_errors)

    key_realtime_events, key_event_errors = check_key_realtime_events(repo_root)
    errors.extend(key_event_errors)

    pqc_endpoints, pqc_endpoint_errors = check_pqc_endpoints(repo_root)
    errors.extend(pqc_endpoint_errors)

    banned_term_docs, banned_term_errors = check_banned_terms(repo_root)
    errors.extend(banned_term_errors)

    stale_probe_docs, stale_probe_errors = check_stale_probe_docs(repo_root)
    errors.extend(stale_probe_errors)

    probe_secret_purposes, probe_purpose_errors = check_probe_secret_purposes(repo_root)
    errors.extend(probe_purpose_errors)

    webhook_secret_purposes, webhook_purpose_errors = check_webhook_secret_purposes(repo_root)
    errors.extend(webhook_purpose_errors)

    tracked_server_routes, server_route_errors = check_server_readme_routes(repo_root)
    errors.extend(server_route_errors)

    deploy_toolchain_pins, deploy_toolchain_errors = check_deploy_toolchain_sync(repo_root)
    errors.extend(deploy_toolchain_errors)

    server_flags, worker_flags, cli_errors = check_cli_flags(repo_root)
    errors.extend(cli_errors)

    ui_proxy_cors_docs, ui_proxy_cors_errors = check_ui_proxy_cors_docs(repo_root)
    errors.extend(ui_proxy_cors_errors)

    ui_ci_commands, ui_ci_errors = check_ui_ci_commands(repo_root)
    errors.extend(ui_ci_errors)

    migrations, migration_errors = check_migrations(repo_root)
    errors.extend(migration_errors)

    workspace_benchmarks, benchmark_errors = check_workspace_benchmarks(repo_root)
    errors.extend(benchmark_errors)

    stats = {
        "codeowners_rules": codeowners_rules,
        "ui_screens": ui_screens,
        "classification_labels": classification_labels,
        "rbac_permissions": rbac_permissions,
        "realtime_events": realtime_events,
        "key_realtime_events": key_realtime_events,
        "pqc_endpoints": pqc_endpoints,
        "banned_term_docs": banned_term_docs,
        "stale_probe_docs": stale_probe_docs,
        "probe_secret_purposes": probe_secret_purposes,
        "webhook_secret_purposes": webhook_secret_purposes,
        "tracked_server_routes": tracked_server_routes,
        "deploy_toolchain_pins": deploy_toolchain_pins,
        "server_flags": server_flags,
        "worker_flags": worker_flags,
        "ui_proxy_cors_docs": ui_proxy_cors_docs,
        "ui_ci_commands": ui_ci_commands,
        "migrations": migrations,
        "workspace_benchmarks": workspace_benchmarks,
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
        f"{stats['rbac_permissions']} RBAC permission(s), "
        f"{stats['realtime_events']} realtime event kind(s), "
        f"{stats['key_realtime_events']} key realtime event(s), "
        f"{stats['pqc_endpoints']} PQC-challenged endpoint(s), "
        f"{stats['banned_term_docs']} doc file(s) scanned for legacy engine/crate terms, "
        f"{stats['stale_probe_docs']} file(s) scanned for stale synchronous probe wording, "
        f"{stats['probe_secret_purposes']} probe secret purpose(s), "
        f"{stats['webhook_secret_purposes']} webhook secret purpose(s), "
        f"{stats['tracked_server_routes']} tracked server route(s), "
        f"{stats['deploy_toolchain_pins']} deploy toolchain pin(s), "
        f"{stats['server_flags']} server flag(s), "
        f"{stats['worker_flags']} worker flag(s), "
        f"{stats['ui_proxy_cors_docs']} UI proxy CORS doc(s), "
        f"{stats['ui_ci_commands']} UI CI command(s), "
        f"{stats['migrations']} migration(s), "
        f"{stats['workspace_benchmarks']} workspace benchmark(s) verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
