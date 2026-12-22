#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_internal_terms.py."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_internal_terms.py"


def _run_git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test User",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            *args,
        ],
        cwd=repo,
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def _init_repo(repo: Path) -> str:
    _run_git(repo, "init")
    (repo / "README.md").write_text("public documentation\n", encoding="utf-8")
    _run_git(repo, "add", "README.md")
    _run_git(repo, "commit", "-m", "chore: initial public commit")
    return _run_git(repo, "rev-parse", "HEAD")


def _run_script(
    cwd: Path,
    *,
    terms: str | None = None,
    base: str | None = None,
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env.pop("TERMS", None)
    env.pop("BASE", None)
    if terms is not None:
        env["TERMS"] = terms
    if base is not None:
        env["BASE"] = base
    return subprocess.run(
        [sys.executable, str(SCRIPT_PATH)],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


class CheckInternalTermsTest(unittest.TestCase):
    def test_empty_or_unset_terms_skips_with_notice(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            base_sha = _init_repo(repo)
            for label, terms in (("unset", None), ("empty", "")):
                with self.subTest(case=label):
                    proc = _run_script(repo, terms=terms, base=base_sha)
                    self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
                    self.assertIn(
                        "::notice::INTERNAL_TERMS_REGEX is not set; skipping",
                        proc.stdout,
                    )
                    self.assertNotIn("::error::", proc.stdout)

    def test_clean_repo_passes_with_and_without_base(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            base_sha = _init_repo(repo)
            (repo / "notes.txt").write_text("clean synthetic note\n", encoding="utf-8")
            _run_git(repo, "add", "notes.txt")
            _run_git(repo, "commit", "-m", "docs: add clean note")

            for label, base in (("without_base", None), ("with_base", base_sha)):
                with self.subTest(case=label):
                    proc = _run_script(
                        repo,
                        terms="secretcorp|project-alpha",
                        base=base,
                    )
                    self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
                    self.assertNotIn("::error::", proc.stdout)

    def test_file_match_fails_and_prints_only_filename(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            base_sha = _init_repo(repo)
            secret_term = "Forb1ddenToken"
            (repo / "leak.txt").write_text(
                f"line mentioning {secret_term.upper()} inline\n",
                encoding="utf-8",
            )
            _run_git(repo, "add", "leak.txt")
            _run_git(repo, "commit", "-m", "chore: add file")

            proc = _run_script(
                repo,
                terms=f"{secret_term}|other-term",
                base=base_sha,
            )
            self.assertEqual(proc.returncode, 1)
            self.assertIn(
                "::error::Internal names found in these files (matches not printed):",
                proc.stdout,
            )
            self.assertIn("leak.txt", proc.stdout)
            combined = proc.stdout + proc.stderr
            self.assertNotIn(secret_term, combined)
            self.assertNotIn(secret_term.upper(), combined)
            self.assertNotIn("line mentioning", combined)

    def test_commit_message_match_fails_without_leaking_content(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            base_sha = _init_repo(repo)
            secret_term = "InternalCodename"
            (repo / "clean.txt").write_text("all clear\n", encoding="utf-8")
            _run_git(repo, "add", "clean.txt")
            _run_git(
                repo,
                "commit",
                "-m",
                f"chore: update config for {secret_term.lower()}",
            )

            proc = _run_script(repo, terms=secret_term, base=base_sha)
            self.assertEqual(proc.returncode, 1)
            self.assertIn(
                "::error::Internal names found in a commit message",
                proc.stdout,
            )
            combined = proc.stdout + proc.stderr
            self.assertNotIn(secret_term, combined)
            self.assertNotIn(secret_term.lower(), combined)

    def test_commit_message_match_fails_without_base(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            _init_repo(repo)
            secret_term = "InternalCodename"
            (repo / "clean.txt").write_text("all clear\n", encoding="utf-8")
            _run_git(repo, "add", "clean.txt")
            _run_git(
                repo,
                "commit",
                "-m",
                f"chore: update config for {secret_term.lower()}",
            )
            (repo / "followup.txt").write_text("still clear\n", encoding="utf-8")
            _run_git(repo, "add", "followup.txt")
            _run_git(repo, "commit", "-m", "docs: add clean follow-up")

            for label, base in (("unset", None), ("empty", "")):
                with self.subTest(case=label):
                    proc = _run_script(repo, terms=secret_term, base=base)
                    self.assertEqual(proc.returncode, 1)
                    self.assertIn(
                        "::error::Internal names found in a commit message",
                        proc.stdout,
                    )
                    combined = proc.stdout + proc.stderr
                    self.assertNotIn(secret_term, combined)
                    self.assertNotIn(secret_term.lower(), combined)

    def test_reports_both_file_and_commit_violations_in_one_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            base_sha = _init_repo(repo)
            secret_term = "AcmePrivate"
            (repo / "bad.txt").write_text(f"{secret_term}\n", encoding="utf-8")
            _run_git(repo, "add", "bad.txt")
            _run_git(repo, "commit", "-m", f"chore: mention {secret_term}")

            proc = _run_script(repo, terms=secret_term, base=base_sha)
            self.assertEqual(proc.returncode, 1)
            self.assertIn(
                "::error::Internal names found in these files (matches not printed):",
                proc.stdout,
            )
            self.assertIn("bad.txt", proc.stdout)
            self.assertIn(
                "::error::Internal names found in a commit message",
                proc.stdout,
            )
            combined = proc.stdout + proc.stderr
            self.assertNotIn(secret_term, combined)

    def test_invalid_regex_fails_closed_without_leaking_pattern(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            base_sha = _init_repo(repo)
            (repo / "clean.txt").write_text("clean\n", encoding="utf-8")
            _run_git(repo, "add", "clean.txt")
            _run_git(repo, "commit", "-m", "chore: clean commit")

            invalid_pattern = "[unclosed-secret-regex"

            proc_no_base = _run_script(repo, terms=invalid_pattern)
            self.assertEqual(proc_no_base.returncode, 1)
            self.assertIn("::error::git grep failed with exit code", proc_no_base.stdout)
            self.assertNotIn(invalid_pattern, proc_no_base.stdout + proc_no_base.stderr)

            proc_with_base = _run_script(repo, terms=invalid_pattern, base=base_sha)
            self.assertEqual(proc_with_base.returncode, 1)
            self.assertIn(
                "::error::git grep failed with exit code",
                proc_with_base.stdout,
            )
            self.assertIn(
                "::error::grep failed with exit code",
                proc_with_base.stdout,
            )
            self.assertNotIn(
                invalid_pattern,
                proc_with_base.stdout + proc_with_base.stderr,
            )

    def test_invalid_base_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            _init_repo(repo)

            proc = _run_script(
                repo,
                terms="secretcorp",
                base="0000000000000000000000000000000000000000",
            )
            self.assertEqual(proc.returncode, 1)
            self.assertIn("::error::git log failed with exit code", proc.stdout)
            self.assertNotIn("secretcorp", proc.stdout + proc.stderr)

    def test_non_git_directory_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            non_repo = Path(tmpdir)
            (non_repo / "file.txt").write_text("hello\n", encoding="utf-8")

            proc = _run_script(non_repo, terms="secretcorp")
            self.assertEqual(proc.returncode, 1)
            self.assertIn("::error::git grep failed with exit code", proc.stdout)
            self.assertNotIn("secretcorp", proc.stdout + proc.stderr)


if __name__ == "__main__":
    unittest.main()
