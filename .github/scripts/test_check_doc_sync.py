#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_doc_sync.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_doc_sync.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_doc_sync  # noqa: E402


def _write(root: Path, rel_path: str, content: str) -> None:
    target = root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def _create_valid_fixture(root: Path) -> None:
    """Build a minimal self-consistent repository fixture that passes all doc-sync checks."""
    _write(
        root,
        ".github/CODEOWNERS",
        "# Default owner\n"
        "* @maintainer\n"
        "/crates/source-*/ @maintainer\n"
        "/crates/unbak-server/src/auth.rs @maintainer\n"
        "/SECURITY.md @maintainer\n",
    )
    _write(root, "SECURITY.md", "# Security\n")
    _write(root, "crates/source-postgres/src/lib.rs", "// postgres\n")
    _write(root, "crates/unbak-server/src/auth.rs", "// auth\n")
    _write(
        root,
        "crates/unbak-server/src/main.rs",
        "struct ServerArgs {\n"
        '    #[arg(long, default_value = "127.0.0.1:8080")]\n'
        "    bind: String,\n"
        "    #[arg(\n"
        '        long = "cors-origin",\n'
        '        value_name = "ORIGIN"\n'
        "    )]\n"
        "    cors_origins: Vec<String>,\n"
        "    #[arg(long)]\n"
        "    allowed_backup_dir: Option<String>,\n"
        "}\n",
    )
    _write(
        root,
        "crates/unbak-worker/src/main.rs",
        "struct WorkerArgs {\n"
        "    #[arg(long)]\n"
        "    server_url: String,\n"
        "    #[arg(long)]\n"
        "    memory_limit_bytes: usize,\n"
        "    #[arg(\n"
        "        long,\n"
        "        default_value_t = 500\n"
        "    )]\n"
        "    poll_interval_ms: u64,\n"
        "}\n",
    )
    _write(root, "ui/src/screens/ConnectionsSnapshotsScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/SecurityAuditScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/UserManagementScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/LoginScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/SecurityAuditScreen.test.tsx", "export {};\n")
    _write(
        root,
        "ui/README.md",
        "# UI\n\n"
        "## Screens\n\n"
        "1. **Connections & Snapshots**: sources and sinks.\n"
        "2. **Users & Access**: users and roles.\n"
        "3. **Security & Audit**: PQC keys and audit verification.\n\n"
        "## Real-Time Updates\n\n"
        "All three screens stay synchronized across all 3 screens.\n",
    )
    _write(
        root,
        "docs/DEVELOPMENT.md",
        "### 5.2 The control-plane server\n\n"
        "```bash\n"
        "cargo run -p unbak-server -- --bind 127.0.0.1:8080 --cors-origin http://localhost:5173\n"
        "```\n\n"
        "Server flags: `--bind`, `--cors-origin`, `--allowed-backup-dir`.\n\n"
        "### 5.3 A worker\n\n"
        "```bash\n"
        "cargo run -p unbak-worker -- --server-url http://127.0.0.1:8080 --memory-limit-bytes 67108864\n"
        "```\n\n"
        "Use `--poll-interval-ms` to tune idle polling.\n",
    )
    _write(
        root,
        "crates/unbak-server/README.md",
        "# unbak-server\n\n"
        "Supports `--allowed-backup-dir` and `--cors-origin`.\n",
    )
    _write(
        root,
        "crates/unbak-worker/README.md",
        "# unbak-worker\n\n"
        "Supports `--memory-limit-bytes` and `--poll-interval-ms`.\n",
    )


class CheckDocSyncTest(unittest.TestCase):
    def test_repo_passes(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Doc-sync contract check passed", proc.stdout)

    def test_valid_fixture_passes_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(root)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
            self.assertIn("4 CODEOWNERS rule(s)", proc.stdout)
            self.assertIn("3 UI screen(s)", proc.stdout)
            self.assertIn("3 server flag(s)", proc.stdout)
            self.assertIn("3 worker flag(s)", proc.stdout)

    def test_codeowners_missing_directory_pattern_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                ".github/CODEOWNERS",
                "* @maintainer\n"
                "/crates/unbak-server/src/auth/ @maintainer\n",
            )
            _, errors = check_doc_sync.check_codeowners(root)
            self.assertEqual(len(errors), 1)
            self.assertIn(".github/CODEOWNERS:2", errors[0])
            self.assertIn("/crates/unbak-server/src/auth/", errors[0])

    def test_codeowners_missing_file_pattern_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                ".github/CODEOWNERS",
                "* @maintainer\n"
                "/does-not-exist.toml @maintainer\n",
            )
            _, errors = check_doc_sync.check_codeowners(root)
            self.assertTrue(any("/does-not-exist.toml" in err for err in errors))

    def test_ui_readme_missing_security_audit_screen_and_stale_count_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Screens\n\n"
                "1. **Connections & Snapshots**: sources and sinks.\n"
                "2. **Users & Access**: users and roles.\n"
                "   - **Post-Quantum Security & Audit**: nested tab.\n\n"
                "## Real-Time Updates\n\n"
                "All two screens stay synchronized across all 2 screens.\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("SecurityAuditScreen.tsx" in err for err in errors),
                msg=f"expected missing SecurityAuditScreen.tsx error, got {errors}",
            )
            self.assertTrue(
                any("All two screens" in err for err in errors),
                msg=f"expected stale prose count error, got {errors}",
            )
            self.assertTrue(
                any("all 2 screens" in err for err in errors),
                msg=f"expected stale numeric count error, got {errors}",
            )

    def test_ui_readme_same_count_but_unmatched_screen_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Screens\n\n"
                "1. **Connections & Snapshots**: sources and sinks.\n"
                "2. **Users & Access**: users and roles.\n"
                "3. **Pipelines & Runs**: pipelines.\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("SecurityAuditScreen.tsx" in err for err in errors),
                msg=f"expected unmatched SecurityAuditScreen.tsx error, got {errors}",
            )

    def test_ui_readme_authenticated_and_total_screen_counts(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Screens\n\n"
                "Provides **3 authenticated screens** (4 screens total):\n\n"
                "1. **Connections & Snapshots**: sources and sinks.\n"
                "2. **Users & Access**: users and roles.\n"
                "3. **Security & Audit**: PQC keys and audit verification.\n\n"
                "## Real-Time Updates\n\n"
                "All 3 authenticated screens stay synchronized.\n",
            )
            count, errors = check_doc_sync.check_ui_screens(root)
            self.assertEqual(count, 3)
            self.assertEqual(errors, [])

            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Screens\n\n"
                "Provides **2 authenticated screens** (5 screens total):\n\n"
                "1. **Connections & Snapshots**: sources and sinks.\n"
                "2. **Users & Access**: users and roles.\n"
                "3. **Security & Audit**: PQC keys and audit verification.\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("2 authenticated screens" in err for err in errors),
                msg=f"expected stale authenticated count error, got {errors}",
            )
            self.assertTrue(
                any("5 screens total" in err for err in errors),
                msg=f"expected stale total count error, got {errors}",
            )

    def test_clap_parser_multiline_and_explicit_long(self) -> None:
        sample = """
struct SampleArgs {
    #[arg(
        long,
        default_value = "http://127.0.0.1:8080",
    )]
    server_url: String,

    #[arg(
        long = "cors-origin",
        value_name = "ORIGIN"
    )]
    cors_origins: Vec<String>,
}
"""
        parsed = check_doc_sync.parse_clap_long_flags_from_source(sample, "SampleArgs")
        self.assertEqual(parsed, {"--server-url", "--cors-origin"})

    def test_unknown_server_cli_flag_in_command_and_prose_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 5.2 The control-plane server\n\n"
                "```bash\n"
                "cargo run -p unbak-server -- --bind 127.0.0.1:8080 --bogus-server-flag\n"
                "```\n\n"
                "Server flags: `--bind`, `--phantom-flag`.\n",
            )
            _, _, errors = check_doc_sync.check_cli_flags(root)
            self.assertTrue(
                any("--bogus-server-flag" in err and "unbak-server" in err for err in errors),
                msg=f"expected --bogus-server-flag error, got {errors}",
            )
            self.assertTrue(
                any("--phantom-flag" in err and "unbak-server" in err for err in errors),
                msg=f"expected --phantom-flag error, got {errors}",
            )

    def test_unknown_worker_cli_flag_in_command_and_readme_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 5.3 A worker\n\n"
                "```bash\n"
                "cargo run -p unbak-worker -- --server-url http://127.0.0.1:8080 --stale-worker-flag 1\n"
                "```\n",
            )
            _write(
                root,
                "crates/unbak-worker/README.md",
                "# unbak-worker\n\nSupports `--removed-worker-flag`.\n",
            )
            _, _, errors = check_doc_sync.check_cli_flags(root)
            self.assertTrue(
                any("--stale-worker-flag" in err and "unbak-worker" in err for err in errors),
                msg=f"expected --stale-worker-flag error, got {errors}",
            )
            self.assertTrue(
                any("--removed-worker-flag" in err and "unbak-worker" in err for err in errors),
                msg=f"expected --removed-worker-flag error, got {errors}",
            )


if __name__ == "__main__":
    unittest.main()
