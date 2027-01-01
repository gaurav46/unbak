#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_branch_protection.py and .github/required-checks.yml."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from typing import Any

import yaml

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_branch_protection as cbp  # noqa: E402


def _compliant_branch_payload() -> dict[str, Any]:
    return {
        "name": "main",
        "protected": True,
        "protection": {
            "enabled": True,
            "required_status_checks": {
                "enforcement_level": "non_admins",
                "contexts": [
                    "CI · required",
                    "PR title · Conventional Commits",
                    "No internal names",
                ],
                "checks": [
                    {"context": "CI · required", "app_id": 15368},
                    {"context": "PR title · Conventional Commits", "app_id": 15368},
                    {"context": "No internal names", "app_id": 15368},
                ],
            },
        },
    }


def _legacy_drifted_branch_payload() -> dict[str, Any]:
    """Snapshot matching the pre-fix live main settings (missing CI · required, 2 redundant checks)."""
    return {
        "name": "main",
        "protected": True,
        "protection": {
            "enabled": True,
            "required_status_checks": {
                "enforcement_level": "non_admins",
                "contexts": [
                    "Detect components",
                    "No internal names",
                    "Docs · deck up to date, links",
                    "PR title · Conventional Commits",
                ],
                "checks": [
                    {"context": "Detect components", "app_id": 15368},
                    {"context": "No internal names", "app_id": 15368},
                    {"context": "Docs · deck up to date, links", "app_id": 15368},
                    {"context": "PR title · Conventional Commits", "app_id": 15368},
                ],
            },
        },
    }


class StaticManifestValidationTest(unittest.TestCase):
    """Verify static validation of .github/required-checks.yml against workflows."""

    def test_repo_manifest_passes_static_validation(self) -> None:
        manifest, errors = cbp.load_manifest(cbp.DEFAULT_MANIFEST_PATH)
        self.assertEqual(errors, [])
        assert manifest is not None
        self.assertEqual(manifest.branch, "main")
        self.assertEqual(
            [c.context for c in manifest.required_checks],
            [
                "CI · required",
                "PR title · Conventional Commits",
                "No internal names",
            ],
        )
        self.assertTrue(all(c.app_id == 15368 for c in manifest.required_checks))
        self.assertEqual(
            [c.context for c in manifest.redundant_checks],
            ["Detect components", "Docs · deck up to date, links"],
        )

        wf_errors = cbp.validate_manifest_against_workflows(manifest, repo_root=REPO_ROOT)
        self.assertEqual(wf_errors, [])

    def test_main_static_mode_succeeds_on_repo(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main([])
        self.assertEqual(rc, 0, msg=stderr.getvalue())
        self.assertIn("Static required-checks validation passed", stdout.getvalue())

    def test_detects_renamed_workflow_job_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wf_dir = root / ".github" / "workflows"
            wf_dir.mkdir(parents=True)
            (wf_dir / "ci.yml").write_text(
                "jobs:\n  ci-required:\n    name: CI · renamed\n    runs-on: ubuntu-latest\n",
                encoding="utf-8",
            )
            manifest_path = root / ".github" / "required-checks.yml"
            manifest_path.write_text(
                "branch: main\n"
                "required_checks:\n"
                "  - context: CI · required\n"
                "    app_id: 15368\n"
                "    workflow: .github/workflows/ci.yml\n"
                "    job: ci-required\n",
                encoding="utf-8",
            )
            manifest, load_errors = cbp.load_manifest(manifest_path)
            self.assertEqual(load_errors, [])
            assert manifest is not None
            errors = cbp.validate_manifest_against_workflows(manifest, repo_root=root)
            self.assertEqual(len(errors), 1)
            self.assertIn("CI · renamed", errors[0])

    def test_detects_missing_workflow_and_missing_job(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wf_dir = root / ".github" / "workflows"
            wf_dir.mkdir(parents=True)
            (wf_dir / "ci.yml").write_text(
                "jobs:\n  other-job:\n    name: Other\n",
                encoding="utf-8",
            )
            manifest_path = root / ".github" / "required-checks.yml"
            manifest_path.write_text(
                "branch: main\n"
                "required_checks:\n"
                "  - context: Missing Job\n"
                "    app_id: 15368\n"
                "    workflow: .github/workflows/ci.yml\n"
                "    job: nonexistent\n"
                "  - context: Missing Workflow\n"
                "    app_id: 15368\n"
                "    workflow: .github/workflows/missing.yml\n"
                "    job: check\n",
                encoding="utf-8",
            )
            manifest, load_errors = cbp.load_manifest(manifest_path)
            self.assertEqual(load_errors, [])
            assert manifest is not None
            errors = cbp.validate_manifest_against_workflows(manifest, repo_root=root)
            self.assertEqual(len(errors), 2)
            self.assertTrue(any("not found in '.github/workflows/ci.yml'" in e for e in errors))
            self.assertTrue(any("does not exist" in e for e in errors))

    def test_rejects_invalid_manifest_schema_and_overlap(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            manifest_path = Path(tmpdir) / "required-checks.yml"
            manifest_path.write_text(
                "branch: main\n"
                "required_checks:\n"
                "  - context: CI · required\n"
                "    app_id: 15368\n"
                "    workflow: .github/workflows/ci.yml\n"
                "    job: ci-required\n"
                "  - context: CI · required\n"
                "    app_id: -1\n"
                "    workflow: ../escape.yml\n"
                "    job: ci-required\n"
                "redundant_checks:\n"
                "  - context: CI · required\n"
                "    reason: overlap\n",
                encoding="utf-8",
            )
            manifest, errors = cbp.load_manifest(manifest_path)
            self.assertIsNone(manifest)
            self.assertTrue(any("'app_id' must be a positive integer" in e for e in errors))
            self.assertTrue(any("relative path inside the repository" in e for e in errors))
            self.assertTrue(any("cannot be both required and redundant" in e for e in errors))


class LiveDriftCheckTest(unittest.TestCase):
    """Verify live GitHub branches/main and rulesets comparison logic."""

    def setUp(self) -> None:
        manifest, errors = cbp.load_manifest(cbp.DEFAULT_MANIFEST_PATH)
        assert manifest is not None and not errors
        self.manifest = manifest

    def test_passes_with_compliant_classic_branch_protection(self) -> None:
        errors, warnings = cbp.compare_live_protection(
            self.manifest,
            _compliant_branch_payload(),
            [],
        )
        self.assertEqual(errors, [])
        self.assertEqual(warnings, [])

    def test_fails_when_ci_required_is_omitted_and_redundant_checks_present(self) -> None:
        errors, _ = cbp.compare_live_protection(
            self.manifest,
            _legacy_drifted_branch_payload(),
            [],
        )
        self.assertTrue(any("missing required status check 'CI · required'" in e for e in errors))
        self.assertTrue(any("redundant status check 'Detect components'" in e for e in errors))
        self.assertTrue(
            any("redundant status check 'Docs · deck up to date, links'" in e for e in errors)
        )

    def test_fails_when_app_id_is_wrong_or_none(self) -> None:
        payload = _compliant_branch_payload()
        payload["protection"]["required_status_checks"]["checks"][0]["app_id"] = None
        errors, _ = cbp.compare_live_protection(self.manifest, payload, [])
        self.assertEqual(len(errors), 1)
        self.assertIn("wrong app_id", errors[0])
        self.assertIn("CI · required", errors[0])

    def test_fails_closed_when_legacy_contexts_lack_app_id_metadata(self) -> None:
        payload = {
            "name": "main",
            "protected": True,
            "protection": {
                "enabled": True,
                "required_status_checks": {
                    "contexts": [
                        "CI · required",
                        "PR title · Conventional Commits",
                        "No internal names",
                    ],
                },
            },
        }
        errors, _ = cbp.compare_live_protection(self.manifest, payload, [])
        self.assertEqual(len(errors), 3)
        for ctx in ("CI · required", "PR title · Conventional Commits", "No internal names"):
            self.assertTrue(
                any(ctx in e and "wrong app_id" in e and "app_id=unknown" in e for e in errors),
                msg=f"expected fail-closed app_id=unknown error for {ctx}, got {errors}",
            )

    def test_fails_closed_when_another_ruleset_has_mismatched_app_id(self) -> None:
        mismatched_ruleset = {
            "id": 99,
            "name": "extra-ruleset",
            "target": "branch",
            "enforcement": "active",
            "conditions": {"ref_name": {"include": ["refs/heads/main"], "exclude": []}},
            "rules": [
                {
                    "type": "required_status_checks",
                    "parameters": {
                        "required_status_checks": [
                            {"context": "CI · required", "integration_id": 99999},
                        ]
                    },
                }
            ],
        }
        errors, _ = cbp.compare_live_protection(
            self.manifest,
            _compliant_branch_payload(),
            [mismatched_ruleset],
        )
        self.assertEqual(len(errors), 1)
        self.assertIn("CI · required", errors[0])
        self.assertIn("wrong app_id", errors[0])
        self.assertIn("ruleset:extra-ruleset(app_id=99999)", errors[0])

    def test_fails_closed_when_legacy_contexts_paired_with_compliant_ruleset(self) -> None:
        legacy_payload = {
            "name": "main",
            "protected": True,
            "protection": {
                "enabled": True,
                "required_status_checks": {
                    "contexts": ["CI · required"],
                },
            },
        }
        compliant_ruleset = {
            "id": 42,
            "name": "main-protection",
            "target": "branch",
            "enforcement": "active",
            "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
            "rules": [
                {
                    "type": "required_status_checks",
                    "parameters": {
                        "required_status_checks": [
                            {"context": "CI · required", "integration_id": 15368},
                            {"context": "PR title · Conventional Commits", "integration_id": 15368},
                            {"context": "No internal names", "integration_id": 15368},
                        ]
                    },
                }
            ],
        }
        errors, _ = cbp.compare_live_protection(self.manifest, legacy_payload, [compliant_ruleset])
        self.assertEqual(len(errors), 1)
        self.assertIn("CI · required", errors[0])
        self.assertIn("branch_protection(app_id=unknown)", errors[0])

    def test_fetch_raises_value_error_on_non_dict_ruleset_detail(self) -> None:
        def fake_requester(
            method: str,
            url: str,
            token: str,
            timeout: int,
            payload: dict[str, Any] | None,
        ) -> Any:
            if url.endswith("/branches/main"):
                return {"name": "main", "protected": False}
            if "/rulesets?" in url:
                return [{"id": 7, "name": "main-rules", "target": "branch", "enforcement": "active"}]
            if url.endswith("/rulesets/7"):
                return ["unexpected-list"]
            raise AssertionError(f"unexpected URL: {url}")

        with self.assertRaisesRegex(ValueError, "expected JSON object from rulesets/7 API"):
            cbp.fetch_live_protection(
                api_url="https://api.github.com",
                repo="gaurav46/unbak",
                branch="main",
                token="read-only-test-token",
                requester=fake_requester,
            )

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--check-live"],
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "RUNNER_CHECK_TOKEN": "read-only-test-token",
                },
                requester=fake_requester,
            )
        self.assertEqual(rc, 1)
        self.assertIn("expected JSON object from rulesets/7 API", stderr.getvalue())

    def test_fetch_raises_value_error_when_rulesets_exceed_max_pages(self) -> None:
        def full_pages_requester(
            method: str,
            url: str,
            token: str,
            timeout: int,
            payload: dict[str, Any] | None,
        ) -> Any:
            if url.endswith("/branches/main"):
                return _compliant_branch_payload()
            if "/rulesets?" in url:
                return [
                    {"id": i, "name": f"r-{i}", "target": "tag", "enforcement": "disabled"}
                    for i in range(cbp.PER_PAGE)
                ]
            raise AssertionError(f"unexpected URL: {url}")

        with self.assertRaisesRegex(ValueError, f"MAX_PAGES={cbp.MAX_PAGES}"):
            cbp.fetch_live_protection(
                api_url="https://api.github.com",
                repo="gaurav46/unbak",
                branch="main",
                token="read-only-test-token",
                requester=full_pages_requester,
            )

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--check-live"],
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "RUNNER_CHECK_TOKEN": "read-only-test-token",
                },
                requester=full_pages_requester,
            )
        self.assertEqual(rc, 1)
        self.assertIn(f"MAX_PAGES={cbp.MAX_PAGES}", stderr.getvalue())

    def test_fetch_allows_partial_final_page_at_max_pages(self) -> None:
        def partial_last_page_requester(
            method: str,
            url: str,
            token: str,
            timeout: int,
            payload: dict[str, Any] | None,
        ) -> Any:
            if url.endswith("/branches/main"):
                return _compliant_branch_payload()
            if f"page={cbp.MAX_PAGES}" in url:
                return [{"id": 999, "name": "last", "target": "tag", "enforcement": "disabled"}]
            if "/rulesets?" in url:
                return [
                    {"id": i, "name": f"r-{i}", "target": "tag", "enforcement": "disabled"}
                    for i in range(cbp.PER_PAGE)
                ]
            raise AssertionError(f"unexpected URL: {url}")

        branch_data, rulesets = cbp.fetch_live_protection(
            api_url="https://api.github.com",
            repo="gaurav46/unbak",
            branch="main",
            token="read-only-test-token",
            requester=partial_last_page_requester,
        )
        self.assertEqual(branch_data["name"], "main")
        self.assertEqual(rulesets, [])

    def test_fails_when_branch_unprotected(self) -> None:
        errors, _ = cbp.compare_live_protection(
            self.manifest,
            {"name": "main", "protected": False},
            [],
        )
        self.assertTrue(any("is not protected" in e for e in errors))
        self.assertTrue(any("CI · required" in e for e in errors))

    def test_passes_with_active_branch_ruleset_targeting_default_branch(self) -> None:
        ruleset = {
            "id": 42,
            "name": "main-protection",
            "target": "branch",
            "enforcement": "active",
            "conditions": {
                "ref_name": {
                    "include": ["~DEFAULT_BRANCH"],
                    "exclude": [],
                }
            },
            "rules": [
                {
                    "type": "required_status_checks",
                    "parameters": {
                        "required_status_checks": [
                            {"context": "CI · required", "integration_id": 15368},
                            {"context": "PR title · Conventional Commits", "integration_id": 15368},
                            {"context": "No internal names", "integration_id": 15368},
                        ]
                    },
                }
            ],
        }
        errors, warnings = cbp.compare_live_protection(
            self.manifest,
            {"name": "main", "protected": False},
            [ruleset],
        )
        self.assertEqual(errors, [])
        self.assertEqual(warnings, [])

    def test_ignores_disabled_or_excluded_rulesets(self) -> None:
        disabled = {
            "id": 1,
            "name": "disabled-ruleset",
            "target": "branch",
            "enforcement": "disabled",
            "conditions": {"ref_name": {"include": ["refs/heads/main"], "exclude": []}},
            "rules": [
                {
                    "type": "required_status_checks",
                    "parameters": {
                        "required_status_checks": [
                            {"context": "CI · required", "integration_id": 15368},
                        ]
                    },
                }
            ],
        }
        excluded = {
            "id": 2,
            "name": "excluded-ruleset",
            "target": "branch",
            "enforcement": "active",
            "conditions": {
                "ref_name": {"include": ["~ALL"], "exclude": ["refs/heads/main"]}
            },
            "rules": [
                {
                    "type": "required_status_checks",
                    "parameters": {
                        "required_status_checks": [
                            {"context": "CI · required", "integration_id": 15368},
                        ]
                    },
                }
            ],
        }
        errors, _ = cbp.compare_live_protection(
            self.manifest,
            {"name": "main", "protected": False},
            [disabled, excluded],
        )
        self.assertTrue(any("is not protected" in e for e in errors))

    def test_extra_unlisted_check_warns_by_default_and_fails_with_strict_extra(self) -> None:
        payload = _compliant_branch_payload()
        payload["protection"]["required_status_checks"]["checks"].append(
            {"context": "DCO sign-off", "app_id": 15368}
        )
        errors, warnings = cbp.compare_live_protection(self.manifest, payload, [])
        self.assertEqual(errors, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("DCO sign-off", warnings[0])

        strict_errors, strict_warnings = cbp.compare_live_protection(
            self.manifest, payload, [], strict_extra=True
        )
        self.assertEqual(strict_warnings, [])
        self.assertEqual(len(strict_errors), 1)
        self.assertIn("DCO sign-off", strict_errors[0])

    def test_fetch_expands_ruleset_detail_when_summary_omits_rules(self) -> None:
        calls: list[tuple[str, str]] = []

        def fake_requester(
            method: str,
            url: str,
            token: str,
            timeout: int,
            payload: dict[str, Any] | None,
        ) -> Any:
            calls.append((method, url))
            if url.endswith("/branches/main"):
                return {"name": "main", "protected": False}
            if "/rulesets?" in url:
                return [{"id": 7, "name": "main-rules", "target": "branch", "enforcement": "active"}]
            if url.endswith("/rulesets/7"):
                return {
                    "id": 7,
                    "name": "main-rules",
                    "target": "branch",
                    "enforcement": "active",
                    "conditions": {"ref_name": {"include": ["refs/heads/main"], "exclude": []}},
                    "rules": [
                        {
                            "type": "required_status_checks",
                            "parameters": {
                                "required_status_checks": [
                                    {"context": "CI · required", "integration_id": 15368},
                                    {
                                        "context": "PR title · Conventional Commits",
                                        "integration_id": 15368,
                                    },
                                    {"context": "No internal names", "integration_id": 15368},
                                ]
                            },
                        }
                    ],
                }
            raise AssertionError(f"unexpected URL: {url}")

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--check-live"],
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "RUNNER_CHECK_TOKEN": "read-only-test-token",
                },
                requester=fake_requester,
            )
        self.assertEqual(rc, 0, msg=stderr.getvalue())
        self.assertIn("Live branch-protection drift check passed", stdout.getvalue())
        self.assertTrue(any(url.endswith("/rulesets/7") for _, url in calls))

    def test_check_live_skips_cleanly_when_token_absent(self) -> None:
        called = False

        def fail_if_called(*args: Any, **kwargs: Any) -> Any:
            nonlocal called
            called = True
            raise AssertionError("API should not be called when token is absent")

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--check-live"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak"},
                requester=fail_if_called,
            )
        self.assertEqual(rc, 0)
        self.assertFalse(called)
        self.assertIn("::notice::RUNNER_CHECK_TOKEN is not set", stdout.getvalue())

    def test_check_live_require_token_fails_when_token_absent(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--check-live", "--require-token"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak"},
            )
        self.assertEqual(rc, 1)
        self.assertIn("RUNNER_CHECK_TOKEN is not set", stderr.getvalue())

    def test_check_live_http_error_does_not_leak_token(self) -> None:
        secret_token = "ghp_super_secret_do_not_leak_12345"

        def failing_requester(*args: Any, **kwargs: Any) -> Any:
            raise urllib.error.HTTPError(
                "https://api.github.com/repos/gaurav46/unbak/branches/main",
                403,
                "Forbidden",
                hdrs=None,  # type: ignore[arg-type]
                fp=None,
            )

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--check-live"],
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "RUNNER_CHECK_TOKEN": secret_token,
                },
                requester=failing_requester,
            )
        self.assertEqual(rc, 1)
        combined = stdout.getvalue() + stderr.getvalue()
        self.assertIn("HTTP 403", combined)
        self.assertNotIn(secret_token, combined)


class OperatorApplyModeTest(unittest.TestCase):
    """Verify explicit human-only --apply mode and guardrails."""

    def test_apply_refuses_to_run_in_github_actions(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--apply"],
                env={
                    "GITHUB_ACTIONS": "true",
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "GH_ADMIN_TOKEN": "token",
                },
            )
        self.assertEqual(rc, 1)
        self.assertIn("disabled inside GitHub Actions", stderr.getvalue())

    def test_apply_dry_run_prints_payload_without_calling_api(self) -> None:
        def fail_if_called(*args: Any, **kwargs: Any) -> Any:
            raise AssertionError("dry-run must not call GitHub API")

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--apply", "--dry-run"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak"},
                requester=fail_if_called,
            )
        self.assertEqual(rc, 0, msg=stderr.getvalue())
        output = stdout.getvalue()
        self.assertIn(
            "DRY RUN: PATCH https://api.github.com/repos/gaurav46/unbak/branches/main/protection/required_status_checks",
            output,
        )
        json_part = output.split("\n", 2)[2]
        parsed = json.loads(json_part)
        self.assertEqual(
            parsed,
            {
                "checks": [
                    {"context": "CI · required", "app_id": 15368},
                    {"context": "PR title · Conventional Commits", "app_id": 15368},
                    {"context": "No internal names", "app_id": 15368},
                ]
            },
        )

    def test_apply_sends_patch_and_verifies_live_state(self) -> None:
        requests_made: list[tuple[str, str, dict[str, Any] | None]] = []

        def fake_requester(
            method: str,
            url: str,
            token: str,
            timeout: int,
            payload: dict[str, Any] | None,
        ) -> Any:
            requests_made.append((method, url, payload))
            if method == "PATCH":
                return {"checks": payload["checks"] if payload else []}
            if url.endswith("/branches/main"):
                return _compliant_branch_payload()
            if "/rulesets?" in url:
                return []
            raise AssertionError(f"unexpected request: {method} {url}")

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = cbp.main(
                ["--apply"],
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "GH_ADMIN_TOKEN": "admin-test-token",
                },
                requester=fake_requester,
            )
        self.assertEqual(rc, 0, msg=stderr.getvalue())
        self.assertEqual(requests_made[0][0], "PATCH")
        self.assertTrue(
            requests_made[0][1].endswith(
                "/repos/gaurav46/unbak/branches/main/protection/required_status_checks"
            )
        )
        self.assertEqual(
            requests_made[0][2],
            {
                "checks": [
                    {"context": "CI · required", "app_id": 15368},
                    {"context": "PR title · Conventional Commits", "app_id": 15368},
                    {"context": "No internal names", "app_id": 15368},
                ]
            },
        )
        self.assertIn("Post-apply verification passed", stdout.getvalue())


class WorkflowWiringTest(unittest.TestCase):
    """Verify ci.yml and nightly.yml wire the static and read-only drift checks safely."""

    def test_ci_workflows_job_runs_static_check_and_ci_required_keeps_14_jobs(self) -> None:
        ci_doc = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text("utf-8"))
        workflows_steps = ci_doc["jobs"]["workflows"]["steps"]
        run_scripts = "\n".join(step.get("run", "") for step in workflows_steps)
        self.assertIn("python3 .github/scripts/check_branch_protection.py", run_scripts)
        self.assertNotIn("--apply", run_scripts)

        ci_required_needs = ci_doc["jobs"]["ci-required"]["needs"]
        self.assertEqual(
            ci_required_needs,
            [
                "detect",
                "rust-gate",
                "deny-gate",
                "fuzz-smoke",
                "ui",
                "docs-gate",
                "integration-smoke",
                "helm",
                "workflows",
                "compose",
                "deploy-scripts",
                "python-sdk",
                "terraform-and-openapi",
                "containers",
            ],
        )

    def test_nightly_runs_read_only_branch_protection_drift_check(self) -> None:
        nightly_doc = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "nightly.yml").read_text("utf-8")
        )
        self.assertEqual(nightly_doc.get("permissions"), {"contents": "read"})
        job = nightly_doc["jobs"]["branch-protection-drift"]
        self.assertNotIn("permissions", job)
        self.assertIsInstance(job.get("timeout-minutes"), int)
        self.assertGreater(job["timeout-minutes"], 0)
        steps_text = "\n".join(step.get("run", "") for step in job["steps"])
        self.assertIn("python3 .github/scripts/check_branch_protection.py --check-live", steps_text)
        self.assertNotIn("--apply", steps_text)
        drift_step = next(s for s in job["steps"] if "check_branch_protection.py" in s.get("run", ""))
        self.assertEqual(
            drift_step.get("env", {}).get("RUNNER_CHECK_TOKEN"),
            "${{ secrets.RUNNER_CHECK_TOKEN }}",
        )


if __name__ == "__main__":
    unittest.main()
