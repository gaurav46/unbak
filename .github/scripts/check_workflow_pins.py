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
ACTION_FILENAMES = {"action.yml", "action.yaml"}


def default_targets() -> list[Path]:
    """Return the default directories to validate in this repository."""
    targets = [DEFAULT_WORKFLOWS_DIR]
    if DEFAULT_ACTIONS_DIR.is_dir():
        targets.append(DEFAULT_ACTIONS_DIR)
    return targets


def _is_actions_dir(path: Path) -> bool:
    """Return True if path points to a .github/actions directory."""
    resolved = path.resolve()
    return resolved.name == "actions" and resolved.parent.name == ".github"


def collect_workflow_files(paths: list[Path]) -> tuple[list[Path], list[str]]:
    """Expand directories into sorted workflow (*.yml/*.yaml) and composite action (action.yml|yaml) files."""
    files: list[Path] = []
    errors: list[str] = []
    for path in paths:
        if path.is_dir():
            if _is_actions_dir(path):
                matched = sorted(
                    p
                    for p in path.rglob("*")
                    if p.is_file() and p.name in ACTION_FILENAMES
                )
                if not matched:
                    errors.append(f"{path}: no action.yml or action.yaml files found")
            else:
                direct = {
                    p for p in path.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
                }
                nested_actions = {
                    p
                    for pattern in ACTION_FILENAMES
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
        if not isinstance(step, dict):
            errors.append(f"{path}: {scope} step {idx} must be a YAML mapping")
            continue
        if "uses" not in step:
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


def _check_action_runs(path: Path, runs: Any) -> tuple[int, list[str]]:
    """Validate an action definition's `runs` mapping. Returns (uses_count, errors)."""
    if not isinstance(runs, dict):
        return 0, [f"{path}: action 'runs' must be a YAML mapping"]

    using = runs.get("using")
    if not isinstance(using, str) or not using.strip():
        return 0, [f"{path}: action 'runs.using' must be a non-empty string"]

    errors: list[str] = []
    uses_count = 0

    if using == "composite":
        steps = runs.get("steps")
        if not isinstance(steps, list):
            return 0, [f"{path}: composite action 'runs.steps' must be a YAML list"]
        uses_count, step_errors = _check_steps_uses(path, "composite action", steps)
        errors.extend(step_errors)
    elif using == "docker":
        image = runs.get("image")
        if not isinstance(image, str) or not image.strip():
            errors.append(f"{path}: docker action 'runs.image' must be a non-empty string")
        elif image.startswith("docker://"):
            uses_count += 1
            err = validate_uses_ref(image)
            if err:
                errors.append(f"{path}: docker action 'runs.image': {err}")

    return uses_count, errors


def check_workflow_file(path: Path) -> tuple[int, list[str]]:
    """Validate a single workflow or action file. Returns (uses_count, errors)."""
    try:
        raw = path.read_text(encoding="utf-8")
        doc = yaml.safe_load(raw)
    except (OSError, yaml.YAMLError) as exc:
        return 0, [f"{path}: failed to parse YAML: {exc}"]

    if not isinstance(doc, dict):
        return 0, [f"{path}: workflow/action root must be a YAML mapping"]

    has_jobs = "jobs" in doc
    has_runs = "runs" in doc
    if has_jobs and has_runs:
        return 0, [f"{path}: file cannot define both 'jobs' and 'runs'"]
    if not has_jobs and not has_runs:
        return 0, [
            f"{path}: file must define a non-empty 'jobs' mapping or an action 'runs' mapping"
        ]

    errors: list[str] = []
    uses_count = 0

    if has_runs:
        uses_count, run_errors = _check_action_runs(path, doc.get("runs"))
        errors.extend(run_errors)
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
    """Validate all workflow/action files under the given paths. Returns (file_count, uses_count, errors)."""
    files, errors = collect_workflow_files(paths)
    total_uses = 0
    for wf in files:
        uses_count, file_errors = check_workflow_file(wf)
        total_uses += uses_count
        errors.extend(file_errors)
    return len(files), total_uses, errors


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    targets = [Path(arg) for arg in args] if args else default_targets()
    file_count, uses_count, errors = check_paths(targets)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print(
        f"Workflow pin check passed: {file_count} workflow/action file(s), "
        f"{uses_count} action reference(s) verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
