#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_workflow_timeouts.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_workflow_timeouts.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_workflow_timeouts  # noqa: E402


class CheckWorkflowTimeoutsTest(unittest.TestCase):
    def test_repo_workflows_pass(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Workflow timeout check passed", proc.stdout)

    def test_missing_timeout_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "missing.yml"
            wf.write_text(
                "name: Missing\n"
                "on: pull_request\n"
                "jobs:\n"
                "  build:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - run: echo ok\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(tmpdir)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("missing required 'timeout-minutes'", proc.stderr)

    def test_invalid_timeout_values_fail(self) -> None:
        invalid_cases = [
            ("zero", "0"),
            ("negative", "-5"),
            ("bool_true", "true"),
            ("bool_false", "false"),
            ("string", '"10"'),
            ("float", "10.5"),
            ("null", "null"),
            ("expression", "${{ 10 }}"),
        ]
        for name, raw_val in invalid_cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                wf = Path(tmpdir) / f"{name}.yml"
                wf.write_text(
                    f"name: Invalid {name}\n"
                    "on: pull_request\n"
                    "jobs:\n"
                    "  check:\n"
                    "    runs-on: ubuntu-latest\n"
                    f"    timeout-minutes: {raw_val}\n"
                    "    steps:\n"
                    "      - run: echo ok\n",
                    encoding="utf-8",
                )
                _, errors = check_workflow_timeouts.check_workflow_file(wf)
                self.assertTrue(
                    any("invalid 'timeout-minutes'" in e for e in errors),
                    msg=f"expected invalid timeout error for {name}={raw_val}, got {errors}",
                )

    def test_valid_fixture_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "valid.yml"
            wf.write_text(
                "name: Valid\n"
                "on: pull_request\n"
                "jobs:\n"
                "  lint:\n"
                "    runs-on: ubuntu-latest\n"
                "    timeout-minutes: 5\n"
                "    steps:\n"
                "      - run: echo ok\n",
                encoding="utf-8",
            )
            file_count, job_count, errors = check_workflow_timeouts.check_paths(
                [Path(tmpdir)]
            )
            self.assertEqual(file_count, 1)
            self.assertEqual(job_count, 1)
            self.assertEqual(errors, [])

    def test_invalid_yaml_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "broken.yml"
            wf.write_text("name: Broken\njobs:\n  build: [unclosed\n", encoding="utf-8")
            _, errors = check_workflow_timeouts.check_workflow_file(wf)
            self.assertTrue(any("failed to parse YAML" in e for e in errors))

    def test_empty_directory_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            _, _, errors = check_workflow_timeouts.check_paths([Path(tmpdir)])
            self.assertTrue(any("no .yml or .yaml workflow files found" in e for e in errors))


if __name__ == "__main__":
    unittest.main()
