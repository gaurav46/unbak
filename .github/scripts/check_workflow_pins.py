#!/usr/bin/env python3
"""Verify that every external GitHub Actions reference is pinned to a 40-char commit SHA."""

from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"
DEFAULT_ACTIONS_DIR = REPO_ROOT / ".github" / "actions"

SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
DOCKER_DIGEST_RE = re.compile(r"^docker://.+@sha256:[0-9a-f]{64}$")
USES_LINE_RE = re.compile(
    r"^\s*(?:-\s+)?uses:\s*(?P<ref>[^\s#]+)(?:\s+#\s*(?P<comment>\S.*))?\s*$"
)


def collect_workflow_files(paths: list[Path]) -> tuple[list[Path], list[str]]:
    """Expand directories into sorted workflow (*.yml/*.yaml) and composite action (*/action.yml|yaml) files."""
    files: list[Path] = []
    errors: list[str] = []
    for path in paths:
        if path.is_dir():
            direct = {
                p for p in path.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
            }
            nested_actions = {
                p
                for pattern in ("action.yml", "action.yaml")
                for p in path.rglob(pattern)
                if p.is_file()
            }
            matched = sorted(direct | nested_actions)
            if not matched:
                errors.append(f"{path}: no .yml or .yaml workflow or action files found")
            files.extend(matched)
        elif path.is_file():
            files.append(path)
        else:
            errors.append(f"{path}: path does not exist")
    return files, errors


def validate_uses_ref(ref: str) -> str | None:
    """Return an error message if a `uses:` value is not properly pinned, else None."""
    if ref.startswith("./"):
        return None
    if ref.startswith("docker://"):
        if DOCKER_DIGEST_RE.match(ref):
            return None
        return f"docker action '{ref}' must be pinned to a @sha256:<64-hex> digest"
    if "@" not in ref:
        return f"action '{ref}' is missing an '@' commit SHA reference"
    _, pinned_ref = ref.rsplit("@", 1)
    if not SHA40_RE.match(pinned_ref):
        return (
            f"action '{ref}' is not pinned to a 40-character lowercase hex commit SHA "
            f"(got {pinned_ref!r})"
        )
    return None


def _check_steps_uses(path: Path, scope: str, steps: list[Any]) -> tuple[int, list[str]]:
    """Validate all step `uses:` entries in a job or composite action step list."""
    errors: list[str] = []
    uses_count = 0
    for idx, step in enumerate(steps, start=1):
        if not isinstance(step, dict) or "uses" not in step:
            continue
        uses_count += 1
        step_uses: Any = step["uses"]
        if not isinstance(step_uses, str):
            errors.append(
                f"{path}: {scope} step {idx} has non-string 'uses': {step_uses!r}"
            )
            continue
        err = validate_uses_ref(step_uses)
        if err:
            errors.append(f"{path}: {scope} step {idx}: {err}")
    return uses_count, errors


def check_workflow_file(path: Path) -> tuple[int, list[str]]:
    """Validate a single workflow or composite action file. Returns (uses_count, errors)."""
    try:
        raw = path.read_text(encoding="utf-8")
        doc = yaml.safe_load(raw)
    except (OSError, yaml.YAMLError) as exc:
        return 0, [f"{path}: failed to parse YAML: {exc}"]

    if not isinstance(doc, dict):
        return 0, [f"{path}: workflow root must be a YAML mapping"]

    errors: list[str] = []
    uses_count = 0

    if "runs" in doc and "jobs" not in doc:
        runs = doc.get("runs")
        if not isinstance(runs, dict):
            return 0, [f"{path}: action 'runs' must be a YAML mapping"]
        if runs.get("using") == "composite":
            steps = runs.get("steps")
            if not isinstance(steps, list):
                return 0, [f"{path}: composite action must define a 'runs.steps' list"]
            step_uses_count, step_errors = _check_steps_uses(path, "composite action", steps)
            uses_count += step_uses_count
            errors.extend(step_errors)
    else:
        jobs = doc.get("jobs")
        if not isinstance(jobs, dict) or not jobs:
            return 0, [f"{path}: workflow must define a non-empty 'jobs' mapping"]

        for job_id, job_cfg in jobs.items():
            if not isinstance(job_cfg, dict):
                errors.append(f"{path}: job '{job_id}' must be a YAML mapping")
                continue

            job_uses: Any = job_cfg.get("uses")
            if job_uses is not None:
                uses_count += 1
                if not isinstance(job_uses, str):
                    errors.append(
                        f"{path}: job '{job_id}' has non-string 'uses': {job_uses!r}"
                    )
                else:
                    err = validate_uses_ref(job_uses)
                    if err:
                        errors.append(f"{path}: job '{job_id}': {err}")

            steps = job_cfg.get("steps")
            if not isinstance(steps, list):
                continue
            step_uses_count, step_errors = _check_steps_uses(path, f"job '{job_id}'", steps)
            uses_count += step_uses_count
            errors.extend(step_errors)

    # Verify trailing version comments on raw lines so Dependabot can track updates.
    for lineno, line in enumerate(raw.splitlines(), start=1):
        match = USES_LINE_RE.match(line)
        if not match:
            continue
        ref = match.group("ref").strip("\"'")
        comment = match.group("comment")
        if ref.startswith("./") or ref.startswith("docker://"):
            continue
        if validate_uses_ref(ref) is None and not comment:
            errors.append(
                f"{path}:{lineno}: pinned action '{ref}' is missing a trailing "
                "version comment (e.g. '# v1.2.3') for Dependabot"
            )

    return uses_count, errors


def check_paths(paths: list[Path]) -> tuple[int, int, list[str]]:
    """Validate all workflow and composite action files under the given paths. Returns (file_count, uses_count, errors)."""
    files, errors = collect_workflow_files(paths)
    total_uses = 0
    for wf in files:
        uses_count, file_errors = check_workflow_file(wf)
        total_uses += uses_count
        errors.extend(file_errors)
    return len(files), total_uses, errors


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args:
        targets = [Path(arg) for arg in args]
    else:
        targets = [DEFAULT_WORKFLOWS_DIR]
        if DEFAULT_ACTIONS_DIR.is_dir():
            targets.append(DEFAULT_ACTIONS_DIR)
    file_count, uses_count, errors = check_paths(targets)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print(
        f"Workflow pin check passed: {file_count} workflow/action file(s), {uses_count} action reference(s) verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
