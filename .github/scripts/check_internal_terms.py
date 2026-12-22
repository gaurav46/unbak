#!/usr/bin/env python3
"""Fail-closed guardrail checking tracked files and commit messages for internal terms."""

from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path


def _check_files(terms: str, cwd: Path | None = None) -> bool:
    """Scan tracked files with git grep. Return True iff clean."""
    try:
        proc = subprocess.run(
            ["git", "grep", "-lIiE", "-e", terms, "--", "."],
            cwd=cwd,
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        print(f"::error::Failed to execute git grep: {exc.strerror or exc}")
        return False

    if proc.returncode == 0:
        files = proc.stdout.decode("utf-8", errors="replace").strip()
        print("::error::Internal names found in these files (matches not printed):")
        if files:
            print(files)
        return False
    if proc.returncode == 1:
        return True

    print(
        f"::error::git grep failed with exit code {proc.returncode}; "
        "check INTERNAL_TERMS_REGEX and repository state"
    )
    return False


def _check_commit_messages(terms: str, base: str, cwd: Path | None = None) -> bool:
    """Scan commit messages in BASE..HEAD (or HEAD if BASE is empty). Return True iff clean."""
    rev_range = f"{base}..HEAD" if base else "HEAD"
    try:
        log_proc = subprocess.run(
            ["git", "log", "--format=%B", rev_range],
            cwd=cwd,
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        print(f"::error::Failed to execute git log: {exc.strerror or exc}")
        return False

    if log_proc.returncode != 0:
        print(
            f"::error::git log failed with exit code {log_proc.returncode}; "
            "check BASE commit range and repository state"
        )
        return False

    try:
        grep_proc = subprocess.run(
            ["grep", "-qiE", "-e", terms],
            input=log_proc.stdout,
            cwd=cwd,
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        print(f"::error::Failed to execute grep: {exc.strerror or exc}")
        return False

    if grep_proc.returncode == 0:
        print("::error::Internal names found in a commit message")
        return False
    if grep_proc.returncode == 1:
        return True

    print(
        f"::error::grep failed with exit code {grep_proc.returncode}; "
        "check INTERNAL_TERMS_REGEX"
    )
    return False


def check_internal_terms(
    terms: str,
    base: str = "",
    cwd: Path | None = None,
) -> int:
    """Run file and commit-message checks. Return 0 when clean/skipped, 1 otherwise."""
    if not terms:
        print("::notice::INTERNAL_TERMS_REGEX is not set; skipping")
        return 0

    files_clean = _check_files(terms, cwd=cwd)
    commits_clean = _check_commit_messages(terms, base, cwd=cwd)
    return 0 if (files_clean and commits_clean) else 1


def main(
    env: Mapping[str, str] | None = None,
    cwd: Path | None = None,
) -> int:
    environ = os.environ if env is None else env
    terms = environ.get("TERMS", "")
    base = environ.get("BASE", "")
    return check_internal_terms(terms=terms, base=base, cwd=cwd)


if __name__ == "__main__":
    sys.exit(main())
