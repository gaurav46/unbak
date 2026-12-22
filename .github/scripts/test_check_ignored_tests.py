#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_ignored_tests.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_ignored_tests.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_ignored_tests  # noqa: E402


class CheckIgnoredTestsPolicyTest(unittest.TestCase):
    def test_repo_crates_pass(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Ignored test policy check passed", proc.stdout)

    def test_ignore_bench_function_name_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "sample.rs"
            src.write_text(
                "#[tokio::test]\n"
                '#[ignore = "manual run only"]\n'
                "async fn bench_range_read() {}\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(tmpdir)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("bench_range_read", proc.stderr)
            self.assertIn("crates/<crate>/benches/", proc.stderr)

    def test_ignore_benchmark_reason_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "sample.rs"
            src.write_text(
                "#[test]\n"
                '#[ignore = "throughput benchmark; run with --release"]\n'
                "fn check_deid_speed() {}\n",
                encoding="utf-8",
            )
            ignored_count, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(ignored_count, 1)
            self.assertEqual(len(errors), 1)
            self.assertIn("check_deid_speed", errors[0])
            self.assertIn("crates/<crate>/benches/", errors[0])

    def test_ignore_timing_harness_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "sample.rs"
            src.write_text(
                "#[tokio::test]\n"
                '#[ignore = "manual timing harness; no wall-clock assertions"]\n'
                "async fn list_runs_latency_harness_500() {}\n",
                encoding="utf-8",
            )
            ignored_count, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(ignored_count, 1)
            self.assertEqual(len(errors), 1)
            self.assertIn("list_runs_latency_harness_500", errors[0])

    def test_ignore_before_test_attribute_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "sample.rs"
            src.write_text(
                '#[ignore = "benchmark"]\n'
                "#[test]\n"
                "fn compare_latency() {}\n",
                encoding="utf-8",
            )
            ignored_count, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(ignored_count, 1)
            self.assertEqual(len(errors), 1)
            self.assertIn("compare_latency", errors[0])

    def test_docker_and_factory_ignore_tests_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "docker.rs"
            src.write_text(
                "#[tokio::test]\n"
                '#[ignore = "requires Docker (clickhouse/clickhouse-server:26.7-alpine); run in integration-smoke"]\n'
                "async fn smoke_clickhouse_native_roundtrip() {}\n\n"
                "#[test]\n"
                '#[ignore = "requires cached P0 .bak artifacts or Docker to run testdata/factory/generate.py"]\n'
                "fn smoke_factory_cache_present_or_generate() {}\n",
                encoding="utf-8",
            )
            file_count, ignored_count, errors = check_ignored_tests.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertEqual(ignored_count, 2)
            self.assertEqual(errors, [])

    def test_comments_and_non_ignored_helpers_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "helpers.rs"
            src.write_text(
                '// Note: do not use #[ignore = "benchmark"] here.\n'
                "fn bench_helper() {}\n",
                encoding="utf-8",
            )
            ignored_count, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(ignored_count, 0)
            self.assertEqual(errors, [])

    def test_empty_directory_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            _, _, errors = check_ignored_tests.check_paths([Path(tmpdir)])
            self.assertTrue(any("no .rs files found" in e for e in errors))


if __name__ == "__main__":
    unittest.main()
