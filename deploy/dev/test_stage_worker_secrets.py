#!/usr/bin/env python3
"""Unit tests for deploy/dev/stage_worker_secrets.py (standard library only)."""

from __future__ import annotations

import contextlib
import io
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import stage_worker_secrets  # noqa: E402


class StageWorkerSecretsTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self._tmpdir.name)
        self.password_file = self.root / "admin-password"
        self.kek_file = self.root / "kek.json"
        self.output_dir = self.root / "out"
        self.current_owner = f"{os.getuid()}:{os.getgid()}"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_stages_kek_and_password_with_mode_0400(self) -> None:
        password_value = "synthetic-dev-pass-123"
        kek_bytes = b'{"active_kek_id":"dev-kek-01","keys":{"dev-kek-01":"AAAA"}}\n'
        self.password_file.write_text(f"{password_value}\r\n", encoding="utf-8")
        self.kek_file.write_bytes(kek_bytes)

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc = stage_worker_secrets.main(
                [
                    "--password-file",
                    str(self.password_file),
                    "--kek-file",
                    str(self.kek_file),
                    "--output-dir",
                    str(self.output_dir),
                    "--owner",
                    self.current_owner,
                ]
            )

        self.assertEqual(rc, 0)
        staged_kek = self.output_dir / "kek.json"
        staged_password = self.output_dir / "password"
        self.assertEqual(staged_kek.read_bytes(), kek_bytes)
        self.assertEqual(staged_password.read_bytes(), password_value.encode("utf-8"))
        self.assertEqual(stat.S_IMODE(staged_kek.stat().st_mode), 0o400)
        self.assertEqual(stat.S_IMODE(staged_password.stat().st_mode), 0o400)
        self.assertFalse((self.output_dir / "token").exists())
        self.assertNotIn(password_value, stderr.getvalue())
        self.assertNotIn("AAAA", stderr.getvalue())

    def test_chowns_staged_files_to_requested_owner(self) -> None:
        self.password_file.write_text("dev-pass\n", encoding="utf-8")
        self.kek_file.write_bytes(b'{"active_kek_id":"k1","keys":{"k1":"BBBB"}}\n')

        for owner_arg, expected in (
            ("65532:65532", (65532, 65532)),
            ("65532", (65532, 65532)),
        ):
            with self.subTest(owner=owner_arg):
                out_dir = self.root / f"out-{owner_arg.replace(':', '-')}"
                with (
                    mock.patch.object(stage_worker_secrets.os, "fchown") as mock_fchown,
                    contextlib.redirect_stderr(io.StringIO()),
                ):
                    rc = stage_worker_secrets.main(
                        [
                            "--password-file",
                            str(self.password_file),
                            "--kek-file",
                            str(self.kek_file),
                            "--output-dir",
                            str(out_dir),
                            "--owner",
                            owner_arg,
                        ]
                    )

                self.assertEqual(rc, 0)
                self.assertEqual(mock_fchown.call_count, 2)
                for call in mock_fchown.call_args_list:
                    self.assertEqual((call.args[1], call.args[2]), expected)

    def test_rejects_empty_or_newline_only_password_file(self) -> None:
        self.kek_file.write_bytes(b'{"active_kek_id":"k1","keys":{"k1":"CCCC"}}\n')
        for content in ("", "\n", "\r\n"):
            with self.subTest(content=repr(content)):
                self.password_file.write_text(content, encoding="utf-8")
                with self.assertRaises(SystemExit) as ctx:
                    stage_worker_secrets.main(
                        [
                            "--password-file",
                            str(self.password_file),
                            "--kek-file",
                            str(self.kek_file),
                            "--output-dir",
                            str(self.output_dir),
                            "--owner",
                            self.current_owner,
                        ]
                    )
                self.assertIn("is empty", str(ctx.exception))
                self.assertFalse((self.output_dir / "password").exists())
                self.assertFalse((self.output_dir / "kek.json").exists())

    def test_rejects_empty_or_whitespace_kek_file(self) -> None:
        self.password_file.write_text("dev-pass\n", encoding="utf-8")
        for content in (b"", b"   \n\t\r\n"):
            with self.subTest(content=repr(content)):
                self.kek_file.write_bytes(content)
                with self.assertRaises(SystemExit) as ctx:
                    stage_worker_secrets.main(
                        [
                            "--password-file",
                            str(self.password_file),
                            "--kek-file",
                            str(self.kek_file),
                            "--output-dir",
                            str(self.output_dir),
                            "--owner",
                            self.current_owner,
                        ]
                    )
                self.assertIn("is empty", str(ctx.exception))
                self.assertFalse((self.output_dir / "password").exists())
                self.assertFalse((self.output_dir / "kek.json").exists())

    def test_removes_stale_token_file_and_overwrites_existing_0400_files(self) -> None:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        stale_token = self.output_dir / "token"
        stale_token.write_bytes(b"expired-static-token")
        os.chmod(stale_token, 0o400)

        existing_password = self.output_dir / "password"
        existing_password.write_bytes(b"old-pass")
        os.chmod(existing_password, 0o400)

        existing_kek = self.output_dir / "kek.json"
        existing_kek.write_bytes(b"old-kek")
        os.chmod(existing_kek, 0o400)

        self.password_file.write_text("new-pass\n", encoding="utf-8")
        self.kek_file.write_bytes(b'{"active_kek_id":"k2","keys":{"k2":"DDDD"}}\n')

        with contextlib.redirect_stderr(io.StringIO()):
            rc = stage_worker_secrets.main(
                [
                    "--password-file",
                    str(self.password_file),
                    "--kek-file",
                    str(self.kek_file),
                    "--output-dir",
                    str(self.output_dir),
                    "--owner",
                    self.current_owner,
                ]
            )

        self.assertEqual(rc, 0)
        self.assertFalse(stale_token.exists())
        self.assertEqual(existing_password.read_bytes(), b"new-pass")
        self.assertEqual(
            existing_kek.read_bytes(),
            b'{"active_kek_id":"k2","keys":{"k2":"DDDD"}}\n',
        )
        self.assertEqual(stat.S_IMODE(existing_password.stat().st_mode), 0o400)
        self.assertEqual(stat.S_IMODE(existing_kek.stat().st_mode), 0o400)


if __name__ == "__main__":
    unittest.main()
