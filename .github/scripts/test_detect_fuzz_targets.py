#!/usr/bin/env python3
"""Unit tests for .github/scripts/detect_fuzz_targets.py and fuzz workflow wiring."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "detect_fuzz_targets.py"
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import detect_fuzz_targets  # noqa: E402


class DetectFuzzTargetsTest(unittest.TestCase):
    def test_repo_detects_rust_fuzz_and_all_targets(self) -> None:
        has_rust, has_fuzz, targets = detect_fuzz_targets.detect_components(REPO_ROOT)
        self.assertTrue(has_rust)
        self.assertTrue(has_fuzz)
        self.assertEqual(
            targets,
            [
                "mssql_type_mapping",
                "mssql_xpress",
                "mssql_container",
                "mssql_page_record",
                "mssql_cd_record",
                "mssql_page_compression",
                "postgres_copy_binary",
            ],
        )

    def test_missing_manifests_emit_false_and_empty_array(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            has_rust, has_fuzz, targets = detect_fuzz_targets.detect_components(root)
            self.assertFalse(has_rust)
            self.assertFalse(has_fuzz)
            self.assertEqual(targets, [])
            self.assertEqual(
                detect_fuzz_targets.format_outputs(has_rust, has_fuzz, targets),
                ["rust=false", "fuzz=false", "fuzz_targets=[]"],
            )

    def test_rust_only_without_fuzz_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Cargo.toml").write_text("[workspace]\nmembers = []\n", encoding="utf-8")
            has_rust, has_fuzz, targets = detect_fuzz_targets.detect_components(root)
            self.assertTrue(has_rust)
            self.assertFalse(has_fuzz)
            self.assertEqual(targets, [])

    def test_fuzz_manifest_without_bins_emits_empty_array(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fuzz_dir = root / "fuzz"
            fuzz_dir.mkdir()
            (fuzz_dir / "Cargo.toml").write_text(
                '[package]\nname = "demo-fuzz"\nversion = "0.0.0"\n',
                encoding="utf-8",
            )
            has_rust, has_fuzz, targets = detect_fuzz_targets.detect_components(root)
            self.assertFalse(has_rust)
            self.assertTrue(has_fuzz)
            self.assertEqual(targets, [])

    def test_main_appends_compact_json_to_github_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Cargo.toml").write_text("[workspace]\n", encoding="utf-8")
            fuzz_dir = root / "fuzz"
            fuzz_dir.mkdir()
            (fuzz_dir / "Cargo.toml").write_text(
                '[package]\nname = "demo-fuzz"\n\n'
                '[[bin]]\nname = "alpha"\npath = "fuzz_targets/alpha.rs"\n\n'
                '[[bin]]\nname = "beta"\npath = "fuzz_targets/beta.rs"\n',
                encoding="utf-8",
            )
            out_file = root / "github_output"
            out_file.write_text("existing=value\n", encoding="utf-8")

            code = detect_fuzz_targets.main(
                argv=["--root", str(root)],
                env={"GITHUB_OUTPUT": str(out_file)},
            )
            self.assertEqual(code, 0)
            lines = out_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(
                lines,
                [
                    "existing=value",
                    "rust=true",
                    "fuzz=true",
                    'fuzz_targets=["alpha","beta"]',
                ],
            )
            self.assertEqual(json.loads(lines[3].split("=", 1)[1]), ["alpha", "beta"])

    def test_cli_prints_outputs_when_github_output_unset(self) -> None:
        env = os.environ.copy()
        env.pop("GITHUB_OUTPUT", None)
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        lines = proc.stdout.strip().splitlines()
        self.assertEqual(lines[0], "rust=true")
        self.assertEqual(lines[1], "fuzz=true")
        self.assertTrue(lines[2].startswith("fuzz_targets=["))
        self.assertNotIn(", ", lines[2])


class FuzzWorkflowContractTest(unittest.TestCase):
    def test_ci_and_nightly_use_shared_detect_script_and_composite_action(self) -> None:
        ci_doc = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8"))
        nightly_doc = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "nightly.yml").read_text(encoding="utf-8")
        )

        for name, doc, expected_script in (
            ("ci.yml", ci_doc, "python3 .github/scripts/detect_changed_scopes.py"),
            ("nightly.yml", nightly_doc, "python3 .github/scripts/detect_fuzz_targets.py"),
        ):
            detect_step = next(
                step for step in doc["jobs"]["detect"]["steps"] if step.get("id") == "d"
            )
            run_cmd = str(detect_step.get("run", ""))
            self.assertIn(expected_script, run_cmd, msg=name)
            self.assertNotIn("tomllib", run_cmd, msg=name)

        ci_fuzz = ci_doc["jobs"]["fuzz-smoke-target"]
        self.assertEqual(ci_fuzz["timeout-minutes"], 15)
        self.assertFalse(ci_fuzz["strategy"]["fail-fast"])
        self.assertEqual(ci_fuzz["steps"][0]["with"]["persist-credentials"], False)
        self.assertEqual(ci_fuzz["steps"][1]["uses"], "./.github/actions/run-fuzz-target")
        self.assertEqual(ci_fuzz["steps"][1]["with"]["target"], "${{ matrix.target }}")
        self.assertEqual(ci_fuzz["steps"][1]["with"]["max-total-time"], 60)
        self.assertEqual(
            ci_fuzz["steps"][1]["with"]["artifact-name"],
            "fuzz-artifacts-${{ matrix.target }}",
        )
        self.assertEqual(ci_fuzz["steps"][1]["with"]["retention-days"], 14)

        nightly_fuzz = nightly_doc["jobs"]["fuzz-long"]
        self.assertEqual(nightly_fuzz["timeout-minutes"], 45)
        self.assertFalse(nightly_fuzz["strategy"]["fail-fast"])
        self.assertEqual(nightly_fuzz["steps"][0]["with"]["persist-credentials"], False)
        self.assertEqual(nightly_fuzz["steps"][1]["uses"], "./.github/actions/run-fuzz-target")
        self.assertEqual(nightly_fuzz["steps"][1]["with"]["target"], "${{ matrix.target }}")
        self.assertEqual(nightly_fuzz["steps"][1]["with"]["max-total-time"], 600)
        self.assertEqual(
            nightly_fuzz["steps"][1]["with"]["artifact-name"],
            "fuzz-crashes-${{ matrix.target }}",
        )
        self.assertEqual(nightly_fuzz["steps"][1]["with"]["retention-days"], 30)


if __name__ == "__main__":
    unittest.main()
