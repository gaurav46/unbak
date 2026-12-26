#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_workflow_pins.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_workflow_pins.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_workflow_pins  # noqa: E402

VALID_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1"


class CheckWorkflowPinsTest(unittest.TestCase):
    def test_repo_workflows_pass(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Workflow pin check passed", proc.stdout)

    def test_unpinned_tag_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "unpinned.yml"
            wf.write_text(
                "name: Unpinned\n"
                "on: pull_request\n"
                "jobs:\n"
                "  build:\n"
                "    runs-on: ubuntu-latest\n"
                "    timeout-minutes: 5\n"
                "    steps:\n"
                "      - uses: actions/checkout@v7\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(tmpdir)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("not pinned to a 40-character lowercase hex commit SHA", proc.stderr)

    def test_short_or_uppercase_sha_fails(self) -> None:
        bad_refs = [
            ("short_sha", "actions/checkout@3d3c42e5aac5"),
            ("uppercase_sha", f"actions/checkout@{VALID_SHA.upper()}"),
            ("missing_at", "actions/checkout"),
            ("branch", "actions/checkout@main"),
        ]
        for name, ref in bad_refs:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                wf = Path(tmpdir) / f"{name}.yml"
                wf.write_text(
                    f"name: Bad {name}\n"
                    "on: pull_request\n"
                    "jobs:\n"
                    "  build:\n"
                    "    runs-on: ubuntu-latest\n"
                    "    timeout-minutes: 5\n"
                    "    steps:\n"
                    f"      - uses: {ref} # v7\n",
                    encoding="utf-8",
                )
                _, errors = check_workflow_pins.check_workflow_file(wf)
                self.assertTrue(errors, msg=f"expected error for {name}={ref}")

    def test_missing_version_comment_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "no-comment.yml"
            wf.write_text(
                "name: NoComment\n"
                "on: pull_request\n"
                "jobs:\n"
                "  build:\n"
                "    runs-on: ubuntu-latest\n"
                "    timeout-minutes: 5\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA}\n",
                encoding="utf-8",
            )
            _, errors = check_workflow_pins.check_workflow_file(wf)
            self.assertTrue(any("missing a trailing version comment" in e for e in errors))

    def test_valid_pinned_subpath_and_local_actions_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "valid.yml"
            wf.write_text(
                "name: Valid\n"
                "on: pull_request\n"
                "jobs:\n"
                "  build:\n"
                "    runs-on: ubuntu-latest\n"
                "    timeout-minutes: 5\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA} # v7.0.1\n"
                f"      - uses: github/codeql-action/init@{VALID_SHA} # v4.39.6\n"
                "      - uses: ./local/action\n",
                encoding="utf-8",
            )
            file_count, uses_count, errors = check_workflow_pins.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertEqual(uses_count, 3)
            self.assertEqual(errors, [])

    def test_reusable_workflow_unpinned_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "reusable.yml"
            wf.write_text(
                "name: Reusable\n"
                "on: pull_request\n"
                "jobs:\n"
                "  call:\n"
                "    uses: org/repo/.github/workflows/ci.yml@v1\n",
                encoding="utf-8",
            )
            _, errors = check_workflow_pins.check_workflow_file(wf)
            self.assertTrue(
                any("not pinned to a 40-character lowercase hex commit SHA" in e for e in errors)
            )

    def test_invalid_yaml_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "broken.yml"
            wf.write_text("name: Broken\njobs:\n  build: [unclosed\n", encoding="utf-8")
            _, errors = check_workflow_pins.check_workflow_file(wf)
            self.assertTrue(any("failed to parse YAML" in e for e in errors))

    def test_composite_action_valid_passes_via_actions_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action_dir = Path(tmpdir) / "my-action"
            action_dir.mkdir()
            action = action_dir / "action.yml"
            action.write_text(
                "name: My composite action\n"
                "description: Test action\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                f"    - uses: actions/download-artifact@{VALID_SHA} # v8.0.2\n"
                "    - uses: ./other-local-action\n"
                "    - shell: bash\n"
                "      run: echo ok\n",
                encoding="utf-8",
            )
            # Non-action YAML in a subdirectory should be ignored.
            (action_dir / "fixture.yml").write_text("not_a_workflow: true\n", encoding="utf-8")
            file_count, uses_count, errors = check_workflow_pins.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertEqual(uses_count, 2)
            self.assertEqual(errors, [])

    def test_composite_action_unpinned_step_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action_dir = Path(tmpdir) / "bad-action"
            action_dir.mkdir()
            action = action_dir / "action.yml"
            action.write_text(
                "name: Bad composite action\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - uses: actions/download-artifact@v8\n",
                encoding="utf-8",
            )
            _, _, errors = check_workflow_pins.check_paths([Path(tmpdir)])
            self.assertTrue(
                any("not pinned to a 40-character lowercase hex commit SHA" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_composite_action_missing_version_comment_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action = Path(tmpdir) / "action.yml"
            action.write_text(
                "name: Missing comment action\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                f"    - uses: actions/download-artifact@{VALID_SHA}\n",
                encoding="utf-8",
            )
            _, errors = check_workflow_pins.check_workflow_file(action)
            self.assertTrue(
                any("missing a trailing version comment" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )


if __name__ == "__main__":
    unittest.main()
