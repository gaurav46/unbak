#!/usr/bin/env python3
"""Unit tests for .github/scripts/verify_migrations_roundtrip.py."""

from __future__ import annotations

import io
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import verify_migrations_roundtrip as vmr  # noqa: E402


def _write_migrations(migrations_dir: Path, files: dict[str, str]) -> None:
    migrations_dir.mkdir(parents=True, exist_ok=True)
    for name, content in files.items():
        (migrations_dir / name).write_text(content, encoding="utf-8")


class DiscoverMigrationPairsTests(unittest.TestCase):
    def test_discovers_paired_migrations_in_lexical_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            migrations_dir = Path(tmp) / "migrations"
            _write_migrations(
                migrations_dir,
                {
                    "0003_gamma.up.sql": "-- up 3\n",
                    "0003_gamma.down.sql": "-- down 3\n",
                    "0001_alpha.up.sql": "-- up 1\n",
                    "0001_alpha.down.sql": "-- down 1\n",
                    "0002_beta.up.sql": "-- up 2\n",
                    "0002_beta.down.sql": "-- down 2\n",
                },
            )
            pairs, errors = vmr.discover_migration_pairs(migrations_dir)
            self.assertEqual(errors, [])
            self.assertEqual(
                [p.stem for p in pairs],
                ["0001_alpha", "0002_beta", "0003_gamma"],
            )

    def test_fails_when_down_migration_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            migrations_dir = Path(tmp) / "migrations"
            _write_migrations(
                migrations_dir,
                {
                    "0001_alpha.up.sql": "-- up 1\n",
                    "0001_alpha.down.sql": "-- down 1\n",
                    "0002_beta.up.sql": "-- up 2\n",
                },
            )
            pairs, errors = vmr.discover_migration_pairs(migrations_dir)
            self.assertEqual(pairs, [])
            self.assertEqual(len(errors), 1)
            self.assertIn("0002_beta.up.sql", errors[0])
            self.assertIn("0002_beta.down.sql", errors[0])

    def test_fails_when_up_migration_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            migrations_dir = Path(tmp) / "migrations"
            _write_migrations(
                migrations_dir,
                {
                    "0001_alpha.up.sql": "-- up 1\n",
                    "0001_alpha.down.sql": "-- down 1\n",
                    "0002_orphan.down.sql": "-- down 2\n",
                },
            )
            pairs, errors = vmr.discover_migration_pairs(migrations_dir)
            self.assertEqual(pairs, [])
            self.assertEqual(len(errors), 1)
            self.assertIn("0002_orphan.down.sql", errors[0])
            self.assertIn("0002_orphan.up.sql", errors[0])

    def test_fails_on_empty_or_missing_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing_dir = Path(tmp) / "does_not_exist"
            pairs, errors = vmr.discover_migration_pairs(missing_dir)
            self.assertEqual(pairs, [])
            self.assertEqual(len(errors), 1)
            self.assertIn("does not exist", errors[0])

            empty_dir = Path(tmp) / "empty"
            empty_dir.mkdir()
            pairs, errors = vmr.discover_migration_pairs(empty_dir)
            self.assertEqual(pairs, [])
            self.assertEqual(len(errors), 1)
            self.assertIn("no *.up.sql or *.down.sql", errors[0])

    def test_real_repo_migrations_are_paired(self) -> None:
        pairs, errors = vmr.discover_migration_pairs(vmr.REPO_ROOT / "migrations")
        self.assertEqual(errors, [])
        self.assertGreaterEqual(len(pairs), 17)
        stems = [p.stem for p in pairs]
        self.assertEqual(stems, sorted(stems))


class NormalizationAndConfigTests(unittest.TestCase):
    def test_normalize_pg_dump_strips_pg19_restrict_lines(self) -> None:
        dump_a = (
            "-- PostgreSQL database dump\n"
            "\\restrict AbCdEf1234567890\n"
            "SET statement_timeout = 0;\n"
            "CREATE TABLE public.users (id uuid PRIMARY KEY);\n"
            "\\unrestrict AbCdEf1234567890\n"
        )
        dump_b = (
            "-- PostgreSQL database dump\r\n"
            "\\restrict ZyXwVu0987654321\r\n"
            "SET statement_timeout = 0;\r\n"
            "CREATE TABLE public.users (id uuid PRIMARY KEY);\r\n"
            "\\unrestrict ZyXwVu0987654321\r\n"
        )
        norm_a = vmr.normalize_pg_dump(dump_a)
        norm_b = vmr.normalize_pg_dump(dump_b)
        self.assertEqual(norm_a, norm_b)
        self.assertNotIn("\\restrict", norm_a)
        self.assertNotIn("\\unrestrict", norm_a)
        self.assertIn("CREATE TABLE public.users (id uuid PRIMARY KEY);", norm_a)

    def test_resolve_pg_config_honors_env_and_defaults(self) -> None:
        self.assertEqual(vmr.resolve_pg_config(env={}), ("unbak_dev", "unbak"))
        self.assertEqual(
            vmr.resolve_pg_config(env={"UNBAK_PG_USER": "custom_user", "UNBAK_PG_DB": "custom_db"}),
            ("custom_user", "custom_db"),
        )
        self.assertEqual(
            vmr.resolve_pg_config(
                user="cli_user",
                db="cli_db",
                env={"UNBAK_PG_USER": "custom_user", "UNBAK_PG_DB": "custom_db"},
            ),
            ("cli_user", "cli_db"),
        )


class RoundTripExecutionTests(unittest.TestCase):
    def test_executes_down_in_reverse_and_up_in_lexical_order_and_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_migrations(
                root / "migrations",
                {
                    "0001_init.up.sql": "-- UP 0001\n",
                    "0001_init.down.sql": "-- DOWN 0001\n",
                    "0002_idx.up.sql": "-- UP 0002\n",
                    "0002_idx.down.sql": "-- DOWN 0002\n",
                    "0003_logs.up.sql": "-- UP 0003\n",
                    "0003_logs.down.sql": "-- DOWN 0003\n",
                },
            )
            (root / "deploy").mkdir()
            (root / "deploy" / "docker-compose.yml").write_text("services: {}\n", encoding="utf-8")

            recorded_calls: list[tuple[list[str], str | None]] = []
            dump_count = 0

            def fake_runner(
                cmd: list[str], stdin_text: str | None, _cwd: Path
            ) -> vmr.CommandResult:
                nonlocal dump_count
                recorded_calls.append((cmd, stdin_text))
                if "pg_dump" in cmd:
                    dump_count += 1
                    token = f"Tok{dump_count}"
                    return vmr.CommandResult(
                        0,
                        f"\\restrict {token}\nCREATE TABLE public.t (id int);\n\\unrestrict {token}\n",
                        "",
                    )
                if "-At" in cmd:
                    return vmr.CommandResult(0, "", "")
                return vmr.CommandResult(0, "", "")

            pair_count, errors = vmr.verify_migrations_roundtrip(
                root=root,
                env={"UNBAK_PG_USER": "pg_ci", "UNBAK_PG_DB": "unbak_ci"},
                runner=fake_runner,
            )

            self.assertEqual(errors, [])
            self.assertEqual(pair_count, 3)

            # Expected sequence: baseline pg_dump, 3 downs (reverse), catalog check, 3 ups (lexical), second pg_dump.
            self.assertEqual(len(recorded_calls), 9)
            self.assertIn("pg_dump", recorded_calls[0][0])
            self.assertIn("pg_ci", recorded_calls[0][0])
            self.assertIn("unbak_ci", recorded_calls[0][0])
            self.assertEqual(
                [call[1] for call in recorded_calls[1:4]],
                ["-- DOWN 0003\n", "-- DOWN 0002\n", "-- DOWN 0001\n"],
            )
            self.assertIn("-At", recorded_calls[4][0])
            self.assertEqual(
                [call[1] for call in recorded_calls[5:8]],
                ["-- UP 0001\n", "-- UP 0002\n", "-- UP 0003\n"],
            )
            self.assertIn("pg_dump", recorded_calls[8][0])

            # Verify psql invocations always include ON_ERROR_STOP=1 and exec -T postgres.
            for cmd, _ in recorded_calls[1:8]:
                self.assertEqual(
                    cmd[:7],
                    [
                        "docker",
                        "compose",
                        "-f",
                        "deploy/docker-compose.yml",
                        "exec",
                        "-T",
                        "postgres",
                    ],
                )
                self.assertIn("ON_ERROR_STOP=1", cmd)

    def test_reports_failing_down_migration_filename_and_stderr(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_migrations(
                root / "migrations",
                {
                    "0001_init.up.sql": "-- UP 1\n",
                    "0001_init.down.sql": "-- DOWN 1\n",
                    "0002_bad.up.sql": "-- UP 2\n",
                    "0002_bad.down.sql": "DROP TABEL broken;\n",
                },
            )
            (root / "deploy").mkdir()
            (root / "deploy" / "docker-compose.yml").write_text("services: {}\n", encoding="utf-8")

            def fake_runner(
                cmd: list[str], stdin_text: str | None, _cwd: Path
            ) -> vmr.CommandResult:
                if "pg_dump" in cmd:
                    return vmr.CommandResult(0, "CREATE TABLE public.t (id int);\n", "")
                if stdin_text and "DROP TABEL" in stdin_text:
                    return vmr.CommandResult(
                        3, "", 'ERROR:  syntax error at or near "TABEL"'
                    )
                return vmr.CommandResult(0, "", "")

            _, errors = vmr.verify_migrations_roundtrip(root=root, env={}, runner=fake_runner)
            self.assertEqual(len(errors), 1)
            self.assertIn("0002_bad.down.sql", errors[0])
            self.assertIn('syntax error at or near "TABEL"', errors[0])

    def test_reports_leftover_catalog_objects_after_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_migrations(
                root / "migrations",
                {
                    "0001_init.up.sql": "-- UP 1\n",
                    "0001_init.down.sql": "-- DOWN 1\n",
                },
            )
            (root / "deploy").mkdir()
            (root / "deploy" / "docker-compose.yml").write_text("services: {}\n", encoding="utf-8")

            def fake_runner(
                cmd: list[str], _stdin_text: str | None, _cwd: Path
            ) -> vmr.CommandResult:
                if "pg_dump" in cmd:
                    return vmr.CommandResult(0, "CREATE TABLE public.t (id int);\n", "")
                if "-At" in cmd:
                    return vmr.CommandResult(
                        0,
                        "schema|iceberg\ntable|public.orphan_table\nfunction|public.stale_fn()\n",
                        "",
                    )
                return vmr.CommandResult(0, "", "")

            _, errors = vmr.verify_migrations_roundtrip(root=root, env={}, runner=fake_runner)
            self.assertEqual(len(errors), 1)
            self.assertIn("leftover database object(s)", errors[0])
            self.assertIn("schema: iceberg", errors[0])
            self.assertIn("table: public.orphan_table", errors[0])
            self.assertIn("function: public.stale_fn()", errors[0])

    def test_reports_unified_diff_on_schema_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_migrations(
                root / "migrations",
                {
                    "0001_init.up.sql": "-- UP 1\n",
                    "0001_init.down.sql": "-- DOWN 1\n",
                },
            )
            (root / "deploy").mkdir()
            (root / "deploy" / "docker-compose.yml").write_text("services: {}\n", encoding="utf-8")

            dump_calls = 0

            def fake_runner(
                cmd: list[str], _stdin_text: str | None, _cwd: Path
            ) -> vmr.CommandResult:
                nonlocal dump_calls
                if "pg_dump" in cmd:
                    dump_calls += 1
                    if dump_calls == 1:
                        return vmr.CommandResult(
                            0,
                            "CREATE TABLE public.users (id uuid PRIMARY KEY, email text);\n",
                            "",
                        )
                    return vmr.CommandResult(
                        0,
                        "CREATE TABLE public.users (id uuid PRIMARY KEY);\n",
                        "",
                    )
                return vmr.CommandResult(0, "", "")

            _, errors = vmr.verify_migrations_roundtrip(root=root, env={}, runner=fake_runner)
            self.assertEqual(len(errors), 1)
            self.assertIn("--- baseline (initdb)", errors[0])
            self.assertIn("+++ reapplied (down -> up)", errors[0])
            self.assertIn("-CREATE TABLE public.users (id uuid PRIMARY KEY, email text);", errors[0])
            self.assertIn("+CREATE TABLE public.users (id uuid PRIMARY KEY);", errors[0])

    def test_main_exits_nonzero_on_unpaired_migrations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_migrations(root / "migrations", {"0001_only_up.up.sql": "-- up\n"})
            stderr_buf = io.StringIO()
            with redirect_stderr(stderr_buf):
                rc = vmr.main(["--root", str(root)])
            self.assertEqual(rc, 1)
            self.assertIn("0001_only_up.up.sql", stderr_buf.getvalue())


if __name__ == "__main__":
    unittest.main()
