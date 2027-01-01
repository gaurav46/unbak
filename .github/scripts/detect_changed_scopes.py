#!/usr/bin/env python3
"""Classify changed pull request paths into CI and CodeQL component scopes.

Uses only the Python 3 standard library. Emits scope booleans and compact JSON
``fuzz_targets`` to ``GITHUB_OUTPUT`` (or stdout when unset).

- On non-PR events (``push``, ``merge_group``, ``schedule``, ``workflow_dispatch``),
  enables every scope whose repository manifest exists on disk.
- On ``pull_request`` events, runs ``git diff --name-only "$BASE_SHA...$HEAD_SHA"``
  with ``GIT_DEFAULT_HASH=sha256`` and maps changed paths using the boundary rules
  established in ``.githooks/pre-push``.
- Falls back conservatively to all present scopes when ``BASE_SHA`` or ``HEAD_SHA``
  is missing, when ``git`` exits non-zero, or when a PR modifies shared workflow or
  classifier files.
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import subprocess
import sys
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import detect_fuzz_targets  # noqa: E402

SCOPE_NAMES: tuple[str, ...] = (
    "rust",
    "fuzz",
    "ui",
    "docs",
    "openapi",
    "helm",
    "workflows",
    "compose",
    "deploy_scripts",
    "python_sdk",
    "containers",
    "actions",
    "python",
    "go",
)

FULL_FALLBACK_PATHS: frozenset[str] = frozenset(
    {
        ".github/workflows/ci.yml",
        ".github/workflows/codeql.yml",
        ".github/scripts/detect_changed_scopes.py",
        ".github/scripts/detect_fuzz_targets.py",
    }
)

_RUST_AND_FUZZ_EXACT: frozenset[str] = frozenset(
    {
        "deny.toml",
        "Cargo.toml",
        "Cargo.lock",
        "rust-toolchain.toml",
        "clippy.toml",
        "rustfmt.toml",
    }
)

_RUST_AND_FUZZ_PREFIXES: tuple[str, ...] = (
    "crates/source-mssql-bak/",
    "crates/source-postgres/",
    "crates/unbak-core/",
    "crates/unbak-policy/",
    "crates/unbak-types/",
)

_DOCS_EXACT: frozenset[str] = frozenset(
    {
        ".github/CODEOWNERS",
        ".github/scripts/check_doc_sync.py",
        ".github/scripts/clap_flags.py",
        ".github/workflows/ci.yml",
        "ui/package.json",
        "ui/src/App.tsx",
        "ui/src/AuthenticatedWorkspace.tsx",
        "ui/vite.config.ts",
        "crates/unbak-core/src/classification.rs",
        "crates/unbak-server/src/api.rs",
        "crates/unbak-server/src/main.rs",
        "crates/unbak-server/src/models.rs",
        "crates/unbak-server/src/events.rs",
        "crates/unbak-server/src/store.rs",
        "crates/unbak-server/src/store_memory.rs",
        "crates/unbak-worker/src/main.rs",
        "Cargo.toml",
        "deploy/docker-compose.yml",
        "deploy/helm/unbak/values.yaml",
        "deploy/helm/unbak/templates/NOTES.txt",
        "rust-toolchain.toml",
        "docs/api/openapi.json",
    }
)

_DOCS_PREFIXES: tuple[str, ...] = (
    "docs/",
    "ui/src/screens/",
    "migrations/",
)

_OPENAPI_EXACT: frozenset[str] = frozenset(
    {
        "docs/api/openapi.json",
        "ui/src/api/openapi.json",
    }
)

_WORKFLOWS_EXACT: frozenset[str] = frozenset(
    {
        ".github/dependabot.yml",
        ".github/required-checks.yml",
        "Dockerfile",
        "Dockerfile.release",
        "deploy/docker-compose.yml",
        "rust-toolchain.toml",
        "Cargo.toml",
        "deploy/helm/unbak/Chart.yaml",
        "ui/package.json",
        "ui/package-lock.json",
        "python/unbak-sdk/pyproject.toml",
        "python/unbak-sdk/src/unbak_sdk/__init__.py",
        "python/apache-airflow-providers-unbak/pyproject.toml",
        "python/apache-airflow-providers-unbak/src/airflow/providers/unbak/__init__.py",
        "python/apache-airflow-providers-unbak/src/airflow/providers/unbak/get_provider_info.py",
        "python/dagster-unbak/pyproject.toml",
        "python/dagster-unbak/src/dagster_unbak/__init__.py",
    }
)

_WORKFLOWS_PREFIXES: tuple[str, ...] = (
    ".github/workflows/",
    ".github/actions/",
    ".github/scripts/",
    ".githooks/",
    "migrations/",
)

_HELM_EXACT: frozenset[str] = frozenset(
    {
        "crates/unbak-server/src/main.rs",
        "crates/unbak-worker/src/main.rs",
        ".github/scripts/clap_flags.py",
    }
)

_COMPOSE_EXACT: frozenset[str] = frozenset(
    {
        "deploy/docker-compose.yml",
        ".github/scripts/verify_migrations_roundtrip.py",
    }
)

_PYTHON_KNOWN_ROOTS: tuple[str, ...] = (
    ".github/scripts/",
    "deploy/",
    "docs/",
    "testdata/",
)


@dataclass(frozen=True)
class ScopeResult:
    """Resolved scope flags, fuzz targets, and diagnostic summary."""

    scopes: dict[str, bool]
    fuzz_targets: list[str]
    mode: str
    reason: str


def _normalize_path(raw_path: str) -> str:
    path = raw_path.strip().replace("\\", "/")
    while path.startswith("./"):
        path = path[2:]
    return path


def detect_present_scopes(root: Path) -> tuple[dict[str, bool], list[str]]:
    """Return ``(present_scopes, fuzz_targets)`` based on manifests on disk."""
    has_rust, has_fuzz, fuzz_targets = detect_fuzz_targets.detect_components(root)
    has_ui = (root / "ui" / "package.json").is_file()
    has_docs = (root / "docs").is_dir() or any(
        p.is_file() and p.suffix == ".md" for p in root.iterdir()
    )
    has_openapi = has_rust and any((root / rel_path).is_file() for rel_path in _OPENAPI_EXACT)
    has_helm = (
        (root / "deploy" / "helm" / "unbak" / "Chart.yaml").is_file()
        or (root / "deploy" / "helm" / "verify_render.py").is_file()
    )
    has_workflows = (root / ".github" / "workflows").is_dir()
    has_compose = (root / "deploy" / "docker-compose.yml").is_file()
    has_deploy_scripts = (root / "deploy" / "dev").is_dir()
    has_python_sdk = (
        (root / "python" / "pyproject.toml").is_file()
        or (root / "python" / "requirements-ci.txt").is_file()
    )
    has_containers = has_rust and (root / "Dockerfile").is_file()
    has_actions = (
        (root / ".github" / "workflows").is_dir()
        or (root / ".github" / "actions").is_dir()
    )
    has_python = (
        (root / "python").is_dir()
        or (root / ".github" / "scripts").is_dir()
        or (root / "deploy" / "dev").is_dir()
    )
    has_go = (root / "terraform-provider-unbak" / "go.mod").is_file()

    present = {
        "rust": has_rust,
        "fuzz": has_fuzz,
        "ui": has_ui,
        "docs": has_docs,
        "openapi": has_openapi,
        "helm": has_helm,
        "workflows": has_workflows,
        "compose": has_compose,
        "deploy_scripts": has_deploy_scripts,
        "python_sdk": has_python_sdk,
        "containers": has_containers,
        "actions": has_actions,
        "python": has_python,
        "go": has_go,
    }
    return present, fuzz_targets


def classify_paths(
    paths: Iterable[str],
    present: Mapping[str, bool],
) -> tuple[dict[str, bool], bool, str | None]:
    """Map changed repository paths to scopes bounded by ``present`` manifests.

    Returns ``(scopes, is_full_fallback, fallback_path)``.
    """
    normalized = [p for raw in paths if (p := _normalize_path(raw))]
    if not normalized:
        return {name: bool(present.get(name, False)) for name in SCOPE_NAMES}, True, None

    for path in normalized:
        if path in FULL_FALLBACK_PATHS:
            return {name: bool(present.get(name, False)) for name in SCOPE_NAMES}, True, path

    matched: dict[str, bool] = {name: False for name in SCOPE_NAMES}

    for path in normalized:
        path_matched = False

        # Rust and fuzz boundaries (mirroring .githooks/pre-push:L45-L56)
        if path.startswith("fuzz/"):
            matched["fuzz"] = True
            path_matched = True
        elif (
            path in _RUST_AND_FUZZ_EXACT
            or fnmatch.fnmatchcase(path, "crates/*/Cargo.toml")
            or path.startswith(_RUST_AND_FUZZ_PREFIXES)
        ):
            matched["rust"] = True
            matched["fuzz"] = True
            path_matched = True
        elif path.startswith(("crates/", "testdata/", "migrations/")) or path.endswith(".rs"):
            matched["rust"] = True
            path_matched = True

        if path.startswith(".github/actions/run-fuzz-target/"):
            matched["fuzz"] = True
            path_matched = True

        # UI boundary (.githooks/pre-push:L57-L61)
        if path.startswith("ui/"):
            matched["ui"] = True
            path_matched = True

        # Docs and doc-sync boundary (mirroring .githooks/pre-commit:56-85)
        if (
            path in _DOCS_EXACT
            or path.startswith(_DOCS_PREFIXES)
            or path.endswith(".md")
            or fnmatch.fnmatchcase(path, "crates/*/Cargo.toml")
        ):
            matched["docs"] = True
            path_matched = True

        # OpenAPI spec drift boundary (docs/api/openapi.json and ui/src/api/openapi.json)
        if path in _OPENAPI_EXACT:
            matched["openapi"] = True
            path_matched = True

        # Helm boundary (.githooks/pre-push:L87-L91)
        if path.startswith("deploy/helm/") or path in _HELM_EXACT:
            matched["helm"] = True
            path_matched = True

        # Workflows / policy / release-version / toolchain-sync boundary (.githooks/pre-push:L67-L81)
        if path in _WORKFLOWS_EXACT or path.startswith(_WORKFLOWS_PREFIXES):
            matched["workflows"] = True
            path_matched = True

        # Compose boundary (.githooks/pre-push:L82-L86 + migrations round-trip)
        if path in _COMPOSE_EXACT or path.startswith("migrations/"):
            matched["compose"] = True
            path_matched = True

        # Deploy scripts boundary
        if path.startswith("deploy/dev/"):
            matched["deploy_scripts"] = True
            path_matched = True

        # Python SDK boundary (python/ and OpenAPI spec consumed by contract tests)
        if path.startswith("python/") or path == "docs/api/openapi.json":
            matched["python_sdk"] = True
            path_matched = True

        # Containers boundary (Dockerfile / .dockerignore / Rust workspace changes)
        if path in {"Dockerfile", ".dockerignore"}:
            matched["containers"] = True
            path_matched = True

        # CodeQL Actions boundary
        if path.startswith((".github/workflows/", ".github/actions/")):
            matched["actions"] = True
            path_matched = True

        # Python boundary (SDK/orchestrators and .py files under known roots)
        if path.startswith("python/") or (
            path.endswith(".py") and path.startswith(_PYTHON_KNOWN_ROOTS)
        ):
            matched["python"] = True
            path_matched = True

        # Go / Terraform provider boundary
        if path.startswith("terraform-provider-unbak/"):
            matched["go"] = True
            path_matched = True

        if not path_matched:
            return {name: bool(present.get(name, False)) for name in SCOPE_NAMES}, True, path

    if matched["rust"]:
        matched["containers"] = True

    bounded = {
        name: bool(matched[name] and present.get(name, False))
        for name in SCOPE_NAMES
    }
    return bounded, False, None


def get_changed_paths_from_git(
    root: Path,
    base_sha: str,
    head_sha: str,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """Run ``git diff --name-only "$BASE_SHA...$HEAD_SHA"`` with SHA-256 enabled."""
    if base_sha.startswith("-") or head_sha.startswith("-"):
        raise ValueError("base_sha and head_sha must not start with '-'")
    git_env = dict(os.environ if env is None else env)
    git_env.setdefault("GIT_DEFAULT_HASH", "sha256")
    proc = subprocess.run(
        [
            "git",
            "-c",
            "core.quotepath=false",
            "diff",
            "--name-only",
            "--no-renames",
            f"{base_sha}...{head_sha}",
            "--",
        ],
        cwd=root,
        env=git_env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        detail = proc.stderr.strip() or f"exit code {proc.returncode}"
        raise RuntimeError(f"git diff failed ({detail})")
    return [line for line in proc.stdout.splitlines() if line.strip()]


def detect_scopes(
    root: Path,
    *,
    event_name: str,
    base_sha: str = "",
    head_sha: str = "",
    env: Mapping[str, str] | None = None,
) -> ScopeResult:
    """Resolve enabled scopes for the given GitHub Actions event."""
    present, discovered_fuzz_targets = detect_present_scopes(root)

    def _all_present(mode: str, reason: str) -> ScopeResult:
        return ScopeResult(
            scopes=dict(present),
            fuzz_targets=discovered_fuzz_targets if present["fuzz"] else [],
            mode=mode,
            reason=reason,
        )

    if event_name != "pull_request":
        return _all_present(
            mode="full",
            reason=f"Non-PR event '{event_name or 'unknown'}'; enabling all present scopes.",
        )

    clean_base = base_sha.strip()
    clean_head = head_sha.strip()
    if not clean_base or not clean_head:
        return _all_present(
            mode="fallback",
            reason="Missing BASE_SHA or HEAD_SHA on pull_request; falling back to all present scopes.",
        )
    if clean_base.startswith("-") or clean_head.startswith("-"):
        return _all_present(
            mode="fallback",
            reason="Invalid BASE_SHA or HEAD_SHA starting with '-'; falling back to all present scopes.",
        )

    try:
        changed_paths = get_changed_paths_from_git(root, clean_base, clean_head, env=env)
    except (OSError, RuntimeError, ValueError) as exc:
        return _all_present(
            mode="fallback",
            reason=f"Unable to compute git diff ({exc}); falling back to all present scopes.",
        )

    scopes, is_fallback, fallback_path = classify_paths(changed_paths, present)
    if is_fallback:
        if fallback_path in FULL_FALLBACK_PATHS:
            reason = (
                f"Shared workflow/classifier file '{fallback_path}' changed; "
                "enabling all present scopes."
            )
        elif fallback_path is not None:
            reason = (
                f"Unmatched path '{fallback_path}' changed; "
                "falling back conservatively to all present scopes."
            )
        else:
            reason = (
                "No changed paths returned by git diff; "
                "falling back conservatively to all present scopes."
            )
        return ScopeResult(
            scopes=scopes,
            fuzz_targets=discovered_fuzz_targets if scopes["fuzz"] else [],
            mode="fallback",
            reason=reason,
        )

    return ScopeResult(
        scopes=scopes,
        fuzz_targets=discovered_fuzz_targets if scopes["fuzz"] else [],
        mode="pr-scoped",
        reason=f"Classified {len(changed_paths)} changed path(s) for pull_request.",
    )


def format_outputs(result: ScopeResult) -> list[str]:
    """Format GitHub Actions step output lines."""
    targets_json = json.dumps(result.fuzz_targets, separators=(",", ":"))
    lines: list[str] = [
        f"rust={'true' if result.scopes['rust'] else 'false'}",
        f"fuzz={'true' if result.scopes['fuzz'] else 'false'}",
        f"fuzz_targets={targets_json}",
    ]
    for name in SCOPE_NAMES:
        if name in {"rust", "fuzz"}:
            continue
        lines.append(f"{name}={'true' if result.scopes[name] else 'false'}")
    return lines


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Classify changed pull request files into CI/CodeQL component scopes "
            "and write GitHub Actions step outputs."
        )
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=REPO_ROOT,
        help="Repository root directory (defaults to the repo containing this script).",
    )
    parser.add_argument(
        "--event-name",
        default=None,
        help="Override GITHUB_EVENT_NAME (e.g. pull_request, push, merge_group, schedule).",
    )
    parser.add_argument(
        "--base-sha",
        default=None,
        help="Override BASE_SHA for pull_request diffing.",
    )
    parser.add_argument(
        "--head-sha",
        default=None,
        help="Override HEAD_SHA for pull_request diffing.",
    )
    return parser.parse_args(argv)


def main(
    argv: list[str] | None = None,
    env: Mapping[str, str] | None = None,
) -> int:
    args = parse_args(argv)
    environ = os.environ if env is None else env

    event_name = (
        args.event_name
        if args.event_name is not None
        else environ.get("GITHUB_EVENT_NAME", "")
    )
    base_sha = args.base_sha if args.base_sha is not None else environ.get("BASE_SHA", "")
    head_sha = args.head_sha if args.head_sha is not None else environ.get("HEAD_SHA", "")

    result = detect_scopes(
        args.root,
        event_name=event_name,
        base_sha=base_sha,
        head_sha=head_sha,
        env=environ,
    )
    lines = format_outputs(result)

    enabled = [name for name in SCOPE_NAMES if result.scopes[name]]
    level = "warning" if result.mode == "fallback" and "Shared workflow" not in result.reason else "notice"
    print(f"::{level}::{result.reason} Enabled scopes: {', '.join(enabled) or 'none'}.")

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
