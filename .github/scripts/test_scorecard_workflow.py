#!/usr/bin/env python3
"""Unit tests for .github/workflows/scorecard.yml OpenSSF Scorecard policy constraints."""

from __future__ import annotations

import copy
import unittest
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
SCORECARD_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "scorecard.yml"

FORBIDDEN_GLOBAL_KEYS = ("env", "defaults")
UPLOAD_ACTION_PREFIXES = (
    "actions/upload-artifact@",
    "github/codeql-action/upload-sarif@",
)


def _is_truthy_input(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() == "true"
    return False


def _is_always_condition(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    normalized = value.strip()
    return normalized in {"always()", "${{ always() }}"}


def validate_scorecard_workflow(data: Any) -> list[str]:
    """Validate OpenSSF Scorecard workflow restrictions and SHA-256 checkout settings."""
    errors: list[str] = []
    if not isinstance(data, dict):
        return ["workflow root must be a YAML mapping"]

    jobs = data.get("jobs")
    if not isinstance(jobs, dict) or not jobs:
        return ["workflow must define at least one job under 'jobs'"]

    publish_enabled = False
    scorecard_steps_found = 0
    checkout_steps_found = 0

    for job_id, job_cfg in jobs.items():
        if not isinstance(job_cfg, dict):
            errors.append(f"job '{job_id}' must be a YAML mapping")
            continue
        steps = job_cfg.get("steps")
        if not isinstance(steps, list):
            continue

        job_has_scorecard = False
        for idx, step in enumerate(steps):
            if not isinstance(step, dict):
                continue
            uses = step.get("uses")
            if not isinstance(uses, str):
                continue

            if uses.startswith("actions/checkout@"):
                checkout_steps_found += 1
                step_env = step.get("env")
                if not isinstance(step_env, dict) or step_env.get("GIT_DEFAULT_HASH") != "sha256":
                    errors.append(
                        f"job '{job_id}' step {idx} ({uses}) must set env.GIT_DEFAULT_HASH: sha256"
                    )

            if uses.startswith("ossf/scorecard-action@"):
                scorecard_steps_found += 1
                job_has_scorecard = True
                step_with = step.get("with")
                if isinstance(step_with, dict) and _is_truthy_input(
                    step_with.get("publish_results")
                ):
                    publish_enabled = True
                    if not _is_truthy_input(step_with.get("fail_on_publish_error")):
                        errors.append(
                            f"job '{job_id}' step {idx} ({uses}) sets publish_results: true "
                            "and must also set fail_on_publish_error: true"
                        )

        if job_has_scorecard:
            for idx, step in enumerate(steps):
                if not isinstance(step, dict):
                    continue
                uses = step.get("uses")
                if not isinstance(uses, str):
                    continue
                if uses.startswith(UPLOAD_ACTION_PREFIXES) and not _is_always_condition(
                    step.get("if")
                ):
                    errors.append(
                        f"job '{job_id}' step {idx} ({uses}) must set 'if: always()' "
                        "so SARIF artifacts still upload if Scorecard publishing fails"
                    )

    if scorecard_steps_found == 0:
        errors.append("workflow must include an ossf/scorecard-action step")
    if checkout_steps_found == 0:
        errors.append("workflow must include an actions/checkout step")

    if publish_enabled:
        for key in FORBIDDEN_GLOBAL_KEYS:
            if key in data:
                errors.append(
                    f"workflow-level '{key}' is forbidden when ossf/scorecard-action "
                    "sets publish_results: true"
                )
        for job_id, job_cfg in jobs.items():
            if not isinstance(job_cfg, dict):
                continue
            for key in FORBIDDEN_GLOBAL_KEYS:
                if key in job_cfg:
                    errors.append(
                        f"job '{job_id}' defines '{key}', which is forbidden when "
                        "ossf/scorecard-action sets publish_results: true"
                    )

    return errors


class ScorecardWorkflowTest(unittest.TestCase):
    def _load_scorecard_workflow(self) -> dict[str, Any]:
        with SCORECARD_WORKFLOW.open("r", encoding="utf-8") as handle:
            data = yaml.safe_load(handle)
        self.assertIsInstance(data, dict)
        return data

    def test_repo_scorecard_workflow_passes(self) -> None:
        data = self._load_scorecard_workflow()
        self.assertEqual(validate_scorecard_workflow(data), [])

    def test_top_level_env_or_defaults_rejected_when_publishing(self) -> None:
        base = self._load_scorecard_workflow()
        for key, value in (
            ("env", {"GIT_DEFAULT_HASH": "sha256"}),
            ("defaults", {"run": {"shell": "bash"}}),
        ):
            with self.subTest(key=key):
                mutated = copy.deepcopy(base)
                mutated[key] = value
                errors = validate_scorecard_workflow(mutated)
                self.assertTrue(
                    any(f"workflow-level '{key}' is forbidden" in e for e in errors),
                    msg=f"expected workflow-level {key} error, got {errors}",
                )

    def test_job_level_env_or_defaults_rejected_when_publishing(self) -> None:
        base = self._load_scorecard_workflow()
        for key, value in (
            ("env", {"GIT_DEFAULT_HASH": "sha256"}),
            ("defaults", {"run": {"shell": "bash"}}),
        ):
            with self.subTest(key=key):
                mutated = copy.deepcopy(base)
                mutated["jobs"]["analysis"][key] = value
                errors = validate_scorecard_workflow(mutated)
                self.assertTrue(
                    any(f"defines '{key}', which is forbidden" in e for e in errors),
                    msg=f"expected job-level {key} error, got {errors}",
                )

    def test_checkout_missing_git_default_hash_rejected(self) -> None:
        mutated = self._load_scorecard_workflow()
        checkout_step = mutated["jobs"]["analysis"]["steps"][0]
        checkout_step.pop("env", None)
        errors = validate_scorecard_workflow(mutated)
        self.assertTrue(
            any("must set env.GIT_DEFAULT_HASH: sha256" in e for e in errors),
            msg=f"expected checkout GIT_DEFAULT_HASH error, got {errors}",
        )

    def test_missing_fail_on_publish_error_rejected(self) -> None:
        mutated = self._load_scorecard_workflow()
        scorecard_step = mutated["jobs"]["analysis"]["steps"][1]
        scorecard_step["with"].pop("fail_on_publish_error", None)
        errors = validate_scorecard_workflow(mutated)
        self.assertTrue(
            any("must also set fail_on_publish_error: true" in e for e in errors),
            msg=f"expected fail_on_publish_error error, got {errors}",
        )

    def test_upload_steps_require_if_always(self) -> None:
        base = self._load_scorecard_workflow()
        for step_idx in (2, 3):
            with self.subTest(step_idx=step_idx):
                mutated = copy.deepcopy(base)
                mutated["jobs"]["analysis"]["steps"][step_idx].pop("if", None)
                errors = validate_scorecard_workflow(mutated)
                self.assertTrue(
                    any("must set 'if: always()'" in e for e in errors),
                    msg=f"expected if: always() error for step {step_idx}, got {errors}",
                )


if __name__ == "__main__":
    unittest.main()
