#!/usr/bin/env python3
"""Verify that every GitHub Actions workflow job declares a positive integer timeout-minutes."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"


def is_positive_int(value: Any) -> bool:
    """Return True iff value is an integer strictly greater than 0 (excluding bool)."""
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def collect_workflow_files(paths: list[Path]) -> tuple[list[Path], list[str]]:
    """Expand directories into sorted *.yml/*.yaml workflow files and validate paths."""
    files: list[Path] = []
    errors: list[str] = []
    for path in paths:
        if path.is_dir():
            matched = sorted(
                p for p in path.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
            )
            if not matched:
                errors.append(f"{path}: no .yml or .yaml workflow files found")
            files.extend(matched)
        elif path.is_file():
            files.append(path)
        else:
            errors.append(f"{path}: path does not exist")
    return files, errors


def check_workflow_file(path: Path) -> tuple[int, list[str]]:
    """Validate a single workflow file. Returns (job_count, errors)."""
    try:
        raw = path.read_text(encoding="utf-8")
        doc = yaml.safe_load(raw)
    except (OSError, yaml.YAMLError) as exc:
        return 0, [f"{path}: failed to parse YAML: {exc}"]

    if not isinstance(doc, dict):
        return 0, [f"{path}: workflow root must be a YAML mapping"]

    jobs = doc.get("jobs")
    if not isinstance(jobs, dict) or not jobs:
        return 0, [f"{path}: workflow must define a non-empty 'jobs' mapping"]

    errors: list[str] = []
    for job_id, job_cfg in jobs.items():
        if not isinstance(job_cfg, dict):
            errors.append(f"{path}: job '{job_id}' must be a YAML mapping")
            continue
        if "timeout-minutes" not in job_cfg:
            errors.append(
                f"{path}: job '{job_id}' is missing required 'timeout-minutes'"
            )
            continue
        timeout = job_cfg["timeout-minutes"]
        if not is_positive_int(timeout):
            errors.append(
                f"{path}: job '{job_id}' has invalid 'timeout-minutes': "
                f"expected a positive integer, got {timeout!r}"
            )
    return len(jobs), errors


def check_paths(paths: list[Path]) -> tuple[int, int, list[str]]:
    """Validate all workflow files under the given paths. Returns (file_count, job_count, errors)."""
    files, errors = collect_workflow_files(paths)
    total_jobs = 0
    for wf in files:
        job_count, file_errors = check_workflow_file(wf)
        total_jobs += job_count
        errors.extend(file_errors)
    return len(files), total_jobs, errors


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    targets = [Path(arg) for arg in args] if args else [DEFAULT_WORKFLOWS_DIR]
    file_count, job_count, errors = check_paths(targets)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print(
        f"Workflow timeout check passed: {file_count} workflow(s), {job_count} job(s) verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
