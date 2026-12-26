#!/usr/bin/env python3
"""Unit tests for .github/scripts/clap_flags.py."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import clap_flags  # noqa: E402


class ClapFlagsTest(unittest.TestCase):
    def test_multiline_implicit_and_explicit_long(self) -> None:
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
        parsed = clap_flags.parse_clap_long_flags_from_source(
            sample, "SampleArgs", "<multiline-test>"
        )
        self.assertEqual(parsed, {"--server-url", "--cors-origin"})

    def test_single_line_pub_fields_comments_and_other_attrs(self) -> None:
        sample = """
pub struct CliArgs {
    /// Listen address.
    #[arg(long, env = "UNBAK_BIND")]
    #[allow(dead_code)]
    pub bind_addr: String,

    #[arg(short = 'v')]
    verbose: bool,

    #[arg(long = "max-workers")]
    // Inline comment before field
    worker_count: usize,
}
"""
        parsed = clap_flags.parse_clap_long_flags_from_source(sample, "CliArgs")
        self.assertEqual(parsed, {"--bind-addr", "--max-workers"})

    def test_missing_struct_raises_value_error(self) -> None:
        with self.assertRaisesRegex(
            ValueError, r"could not locate struct MissingArgs in sample\.rs"
        ):
            clap_flags.parse_clap_long_flags_from_source(
                "struct OtherArgs { field: String }\n",
                "MissingArgs",
                "sample.rs",
            )

    def test_empty_flags_raises_value_error(self) -> None:
        sample = """
struct NoLongFlagsArgs {
    #[arg(short = 'v')]
    verbose: bool,

    positional: String,
}
"""
        with self.assertRaisesRegex(
            ValueError, r"no clap --long flags parsed from NoLongFlagsArgs in sample\.rs"
        ):
            clap_flags.parse_clap_long_flags_from_source(
                sample, "NoLongFlagsArgs", "sample.rs"
            )

    def test_extract_clap_long_flags_from_file(self) -> None:
        sample = """
struct FileArgs {
    #[arg(long)]
    database_url: String,

    #[arg(long = "listen-addr")]
    bind: String,
}
"""
        with tempfile.TemporaryDirectory() as tmpdir:
            source_path = Path(tmpdir) / "main.rs"
            source_path.write_text(sample, encoding="utf-8")
            parsed = clap_flags.extract_clap_long_flags(source_path, "FileArgs")
            self.assertEqual(parsed, {"--database-url", "--listen-addr"})

    def test_extract_repo_server_and_worker_args(self) -> None:
        server_flags = clap_flags.extract_clap_long_flags(
            REPO_ROOT / "crates" / "unbak-server" / "src" / "main.rs",
            "ServerArgs",
        )
        worker_flags = clap_flags.extract_clap_long_flags(
            REPO_ROOT / "crates" / "unbak-worker" / "src" / "main.rs",
            "WorkerArgs",
        )
        self.assertIn("--bind", server_flags)
        self.assertIn("--server-url", worker_flags)


if __name__ == "__main__":
    unittest.main()
