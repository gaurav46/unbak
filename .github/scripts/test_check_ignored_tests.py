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

    def _write_fake_workspace(
        self,
        root: Path,
        crates: dict[str, tuple[str, str]],
        workflow_cmd: str,
    ) -> tuple[Path, Path]:
        """Create synthetic crates/ and ci.yml files under root.

        crates maps directory name -> (package_name, rust_source).
        """
        crates_dir = root / "crates"
        for dir_name, (pkg_name, rust_src) in crates.items():
            crate_dir = crates_dir / dir_name
            (crate_dir / "tests").mkdir(parents=True, exist_ok=True)
            (crate_dir / "Cargo.toml").write_text(
                f'[package]\nname = "{pkg_name}"\nversion = "0.1.0"\nedition = "2024"\n',
                encoding="utf-8",
            )
            (crate_dir / "tests" / "smoke.rs").write_text(rust_src, encoding="utf-8")

        ci_workflow = root / "ci.yml"
        ci_workflow.write_text(
            "name: CI\n"
            "jobs:\n"
            "  rust:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - run: cargo test --workspace --all-features --locked\n"
            "  integration-smoke:\n"
            "    name: Integration smoke (Docker)\n"
            "    needs: detect\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            f"      - run: {workflow_cmd}\n"
            "  deny:\n"
            "    runs-on: ubuntu-latest\n",
            encoding="utf-8",
        )
        return crates_dir, ci_workflow

    def test_smoke_crate_parity_matching_crates_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            crates_dir, ci_workflow = self._write_fake_workspace(
                Path(tmpdir),
                {
                    "dir-alpha": (
                        "pkg-alpha",
                        '#[tokio::test]\n#[ignore = "requires Docker"]\nasync fn smoke_alpha() {}\n',
                    ),
                    "dir-beta": (
                        "pkg-beta",
                        '#[ignore = "requires Docker"]\n#[test]\nfn smoke_beta() {}\n',
                    ),
                    "dir-other": (
                        "pkg-other",
                        '#[test]\nfn smoke_not_ignored() {}\n'
                        '#[test]\n#[ignore = "nightly only"]\nfn nightly_full() {}\n',
                    ),
                },
                "cargo test -p pkg-alpha --package=pkg-beta --all-features --locked -- --ignored smoke_",
            )
            discovered, configured, errors = check_ignored_tests.check_smoke_crate_parity(
                crates_dir=crates_dir,
                ci_workflow=ci_workflow,
            )
            self.assertEqual(discovered, {"pkg-alpha", "pkg-beta"})
            self.assertEqual(configured, {"pkg-alpha", "pkg-beta"})
            self.assertEqual(errors, [])

    def test_smoke_crate_parity_missing_crate_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            crates_dir, ci_workflow = self._write_fake_workspace(
                Path(tmpdir),
                {
                    "alpha": (
                        "pkg-alpha",
                        '#[test]\n#[ignore = "requires Docker"]\nfn smoke_alpha() {}\n',
                    ),
                    "beta": (
                        "pkg-beta",
                        '#[tokio::test]\n#[ignore = "requires Docker"]\nasync fn smoke_beta() {}\n',
                    ),
                },
                "cargo test -p pkg-alpha --all-features --locked -- --ignored smoke_",
            )
            discovered, configured, errors = check_ignored_tests.check_smoke_crate_parity(
                crates_dir=crates_dir,
                ci_workflow=ci_workflow,
            )
            self.assertEqual(discovered, {"pkg-alpha", "pkg-beta"})
            self.assertEqual(configured, {"pkg-alpha"})
            self.assertEqual(len(errors), 1)
            self.assertIn("pkg-beta", errors[0])
            self.assertIn("-p pkg-beta", errors[0])

    def test_smoke_crate_parity_stale_crate_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            crates_dir, ci_workflow = self._write_fake_workspace(
                Path(tmpdir),
                {
                    "alpha": (
                        "pkg-alpha",
                        '#[test]\n#[ignore = "requires Docker"]\nfn smoke_alpha() {}\n',
                    ),
                    "beta": (
                        "pkg-beta",
                        '#[test]\n#[ignore = "nightly only"]\nfn full_beta_roundtrip() {}\n',
                    ),
                },
                "cargo test -p pkg-alpha -p pkg-beta --all-features --locked -- --ignored smoke_",
            )
            discovered, configured, errors = check_ignored_tests.check_smoke_crate_parity(
                crates_dir=crates_dir,
                ci_workflow=ci_workflow,
            )
            self.assertEqual(discovered, {"pkg-alpha"})
            self.assertEqual(configured, {"pkg-alpha", "pkg-beta"})
            self.assertEqual(len(errors), 1)
            self.assertIn("pkg-beta", errors[0])
            self.assertIn("stale", errors[0])

    def test_smoke_crate_parity_rejects_workspace_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            crates_dir, ci_workflow = self._write_fake_workspace(
                Path(tmpdir),
                {
                    "alpha": (
                        "pkg-alpha",
                        '#[test]\n#[ignore = "requires Docker"]\nfn smoke_alpha() {}\n',
                    ),
                },
                "cargo test --workspace --all-features --locked -- --ignored smoke_",
            )
            _, _, errors = check_ignored_tests.check_smoke_crate_parity(
                crates_dir=crates_dir,
                ci_workflow=ci_workflow,
            )
            self.assertTrue(any("--workspace" in err for err in errors))

    def test_live_ci_workflow_smoke_crates_match_repo(self) -> None:
        configured, workflow_errors = check_ignored_tests.extract_integration_smoke_packages(
            check_ignored_tests.DEFAULT_CI_WORKFLOW
        )
        self.assertEqual(workflow_errors, [])
        self.assertEqual(configured, {"sink-clickhouse", "unbak-testkit", "unbak-worker"})

        discovered, configured_after, parity_errors = check_ignored_tests.check_smoke_crate_parity(
            crates_dir=check_ignored_tests.DEFAULT_CRATES_DIR,
            ci_workflow=check_ignored_tests.DEFAULT_CI_WORKFLOW,
        )
        self.assertEqual(parity_errors, [])
        self.assertEqual(discovered, {"sink-clickhouse", "unbak-testkit", "unbak-worker"})
        self.assertEqual(configured_after, discovered)

    def test_non_ignored_benchmark_test_name_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "sample.rs"
            src.write_text(
                "#[tokio::test]\n"
                "async fn store_scaling_benchmark() {\n"
                "    assert_eq!(1, 1);\n"
                "}\n",
                encoding="utf-8",
            )
            ignored_count, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(ignored_count, 0)
            self.assertEqual(len(errors), 1)
            self.assertIn("store_scaling_benchmark", errors[0])
            self.assertIn("crates/<crate>/benches/", errors[0])

    def test_non_ignored_p95_and_speedup_assertions_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "sample.rs"
            src.write_text(
                "#[test]\n"
                "fn checks_indexed_lookup() {\n"
                "    let p95_latency = Duration::from_millis(5);\n"
                "    assert!(p95_latency < Duration::from_secs(1), \"p95 too slow\");\n"
                "    let speedup = 12.0;\n"
                "    assert!(speedup >= 10.0, \"expected >= 10x speedup\");\n"
                "    assert!(indexed_elapsed < legacy_elapsed, \"expected indexed faster\");\n"
                "}\n",
                encoding="utf-8",
            )
            ignored_count, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(ignored_count, 0)
            self.assertEqual(len(errors), 3)
            self.assertTrue(any("percentile latency" in e for e in errors))
            self.assertTrue(any("speedup" in e for e in errors))
            self.assertTrue(any("relative wall-clock" in e for e in errors))

    def test_non_ignored_benchmark_elapsed_budget_assertion_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "sample.rs"
            src.write_text(
                "#[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]\n"
                "async fn checks_large_schema() {\n"
                "    let elapsed = start.elapsed();\n"
                "    assert!(\n"
                "        elapsed < Duration::from_millis(250),\n"
                "        \"1000-table regression budget exceeded: {elapsed:?}\"\n"
                "    );\n"
                "}\n",
                encoding="utf-8",
            )
            _, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(len(errors), 1)
            self.assertIn("regression-budget", errors[0])

    def test_legitimate_timeout_and_cancellation_tests_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "timeout.rs"
            src.write_text(
                "#[tokio::test]\n"
                "async fn shutdown_cancels_in_flight_request_promptly() {\n"
                "    let cancel_start = Instant::now();\n"
                "    assert!(\n"
                "        cancel_start.elapsed() < Duration::from_secs(1),\n"
                "        \"shutdown cancellation took too long\"\n"
                "    );\n"
                "}\n",
                encoding="utf-8",
            )
            ignored_count, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(ignored_count, 0)
            self.assertEqual(errors, [])

    def test_benches_directory_is_exempt_from_non_ignored_checks(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            benches_dir = Path(tmpdir) / "benches"
            benches_dir.mkdir()
            src = benches_dir / "my_bench.rs"
            src.write_text(
                "#[test]\n"
                "fn bench_example() {\n"
                "    assert!(indexed_elapsed < legacy_elapsed);\n"
                "}\n",
                encoding="utf-8",
            )
            _, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(errors, [])

    def test_lexer_handles_raw_strings_char_literals_and_block_comments(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "lexer_edge_cases.rs"
            src.write_text(
                "#[test]\n"
                "fn handles_rust_syntax_literals() {\n"
                "    let raw = r#\"}\n"
                "    assert!(p95_ms < 50.0);\n"
                "    \"#;\n"
                "    let open_brace = '{';\n"
                "    let close_brace = '}';\n"
                "    let quote = '\\'';\n"
                "    /* outer /* nested } */ assert!(speedup >= 5.0); */\n"
                "    let s: &'static str = raw;\n"
                "    assert!(!s.is_empty() && open_brace != close_brace && quote == '\\'');\n"
                "    assert!(p95_ms < 10.0);\n"
                "}\n",
                encoding="utf-8",
            )
            _, errors = check_ignored_tests.check_rust_file(src)
            self.assertEqual(len(errors), 1)
            self.assertIn("lexer_edge_cases.rs:12", errors[0])
            self.assertIn("percentile latency assertion", errors[0])


if __name__ == "__main__":
    unittest.main()
