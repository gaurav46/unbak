#!/usr/bin/env python3
"""Verify SQL migrations round-trip cleanly (down -> empty catalog -> up -> schema parity)."""

from __future__ import annotations

import argparse
import difflib
import os
import re
import subprocess
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_COMPOSE_REL = Path("deploy/docker-compose.yml")
DEFAULT_MIGRATIONS_REL = Path("migrations")
DEFAULT_SERVICE = "postgres"
DEFAULT_PG_USER = "unbak_dev"
DEFAULT_PG_DB = "unbak"

UP_SUFFIX = ".up.sql"
DOWN_SUFFIX = ".down.sql"

PG_DUMP_RESTRICT_LINE_RE = re.compile(r"^\\(?:un)?restrict(?:\s+.*)?$")

LEFTOVER_OBJECTS_SQL = """\
SELECT 'schema', nspname
FROM pg_namespace
WHERE nspname NOT IN ('public', 'pg_catalog', 'information_schema', 'pg_toast')
  AND nspname NOT LIKE 'pg_temp_%'
  AND nspname NOT LIKE 'pg_toast_temp_%'
UNION ALL
SELECT
  CASE c.relkind
    WHEN 'r' THEN 'table'
    WHEN 'p' THEN 'partitioned_table'
    WHEN 'v' THEN 'view'
    WHEN 'm' THEN 'materialized_view'
    WHEN 'S' THEN 'sequence'
    WHEN 'f' THEN 'foreign_table'
    ELSE 'relation'
  END,
  n.nspname || '.' || c.relname
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND n.nspname NOT LIKE 'pg_temp_%'
  AND n.nspname NOT LIKE 'pg_toast_temp_%'
  AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
UNION ALL
SELECT
  'function',
  n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND n.nspname NOT LIKE 'pg_temp_%'
  AND n.nspname NOT LIKE 'pg_toast_temp_%'
ORDER BY 1, 2;
"""


@dataclass(frozen=True)
class MigrationPair:
    """A matched forward/rollback SQL migration pair."""

    stem: str
    up_path: Path
    down_path: Path


@dataclass(frozen=True)
class CommandResult:
    """Captured result from executing a subprocess command."""

    returncode: int
    stdout: str
    stderr: str


CommandRunner = Callable[[list[str], str | None, Path], CommandResult]


def resolve_pg_config(
    *,
    user: str | None = None,
    db: str | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[str, str]:
    """Resolve PostgreSQL user and database from args, UNBAK_PG_* env vars, or defaults."""
    environ = os.environ if env is None else env
    resolved_user = user or environ.get("UNBAK_PG_USER") or DEFAULT_PG_USER
    resolved_db = db or environ.get("UNBAK_PG_DB") or DEFAULT_PG_DB
    return resolved_user, resolved_db


def discover_migration_pairs(migrations_dir: Path) -> tuple[list[MigrationPair], list[str]]:
    """Discover all *.up.sql and *.down.sql files, verify 1:1 pairing, and sort lexically."""
    if not migrations_dir.is_dir():
        return [], [f"{migrations_dir}: migrations directory does not exist"]

    up_by_stem: dict[str, Path] = {}
    down_by_stem: dict[str, Path] = {}

    for path in sorted(migrations_dir.iterdir(), key=lambda p: p.name):
        if not path.is_file():
            continue
        if path.name.endswith(UP_SUFFIX):
            stem = path.name[: -len(UP_SUFFIX)]
            up_by_stem[stem] = path
        elif path.name.endswith(DOWN_SUFFIX):
            stem = path.name[: -len(DOWN_SUFFIX)]
            down_by_stem[stem] = path

    if not up_by_stem and not down_by_stem:
        return [], [f"{migrations_dir}: no *{UP_SUFFIX} or *{DOWN_SUFFIX} migration files found"]

    errors: list[str] = []
    up_stems = set(up_by_stem.keys())
    down_stems = set(down_by_stem.keys())

    for stem in sorted(up_stems - down_stems):
        errors.append(
            f"unpaired migration: {up_by_stem[stem].name} is missing matching {stem}{DOWN_SUFFIX}"
        )
    for stem in sorted(down_stems - up_stems):
        errors.append(
            f"unpaired migration: {down_by_stem[stem].name} is missing matching {stem}{UP_SUFFIX}"
        )

    if errors:
        return [], errors

    pairs = [
        MigrationPair(stem=stem, up_path=up_by_stem[stem], down_path=down_by_stem[stem])
        for stem in sorted(up_stems)
    ]
    return pairs, []


def normalize_pg_dump(dump_text: str) -> str:
    """Normalize pg_dump --schema-only output by stripping PostgreSQL 19 \\restrict/\\unrestrict lines."""
    normalized_lines = [
        line
        for line in dump_text.replace("\r\n", "\n").splitlines()
        if not PG_DUMP_RESTRICT_LINE_RE.match(line)
    ]
    if not normalized_lines:
        return ""
    return "\n".join(normalized_lines) + "\n"


def parse_leftover_objects(query_output: str) -> list[str]:
    """Parse `type|name` rows emitted by the leftover catalog query."""
    leftovers: list[str] = []
    for raw_line in query_output.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if "|" in line:
            obj_type, obj_name = line.split("|", 1)
            leftovers.append(f"{obj_type}: {obj_name}")
        else:
            leftovers.append(line)
    return leftovers


def diff_schemas(baseline: str, reapplied: str) -> str:
    """Return a unified diff between baseline and reapplied normalized schema snapshots."""
    if baseline == reapplied:
        return ""
    diff_lines = difflib.unified_diff(
        baseline.splitlines(keepends=True),
        reapplied.splitlines(keepends=True),
        fromfile="baseline (initdb)",
        tofile="reapplied (down -> up)",
    )
    return "".join(diff_lines)


def build_compose_exec_cmd(
    compose_file: str,
    service: str,
    inner_cmd: list[str],
) -> list[str]:
    """Build a `docker compose -f <compose_file> exec -T <service> ...` command."""
    return ["docker", "compose", "-f", compose_file, "exec", "-T", service, *inner_cmd]


def run_subprocess(cmd: list[str], stdin_text: str | None, cwd: Path) -> CommandResult:
    """Execute a subprocess command and capture stdout/stderr as UTF-8 text."""
    try:
        proc = subprocess.run(
            cmd,
            input=stdin_text,
            cwd=cwd,
            text=True,
            encoding="utf-8",
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        return CommandResult(returncode=127, stdout="", stderr=str(exc))
    return CommandResult(returncode=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)


def _format_command_failure(action: str, result: CommandResult) -> str:
    details = (result.stderr or result.stdout).strip()
    if details:
        return f"{action} failed (exit code {result.returncode}):\n{details}"
    return f"{action} failed (exit code {result.returncode})"


def _resolve_compose_arg(root: Path, compose_file: Path) -> str:
    try:
        return compose_file.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        return str(compose_file)


def verify_migrations_roundtrip(
    *,
    root: Path = REPO_ROOT,
    migrations_dir: Path | None = None,
    compose_file: Path | None = None,
    service: str = DEFAULT_SERVICE,
    pg_user: str | None = None,
    pg_db: str | None = None,
    env: Mapping[str, str] | None = None,
    runner: CommandRunner = run_subprocess,
) -> tuple[int, list[str]]:
    """Run the full migration round-trip verification against the Compose Postgres service.

    Returns (pair_count, errors).
    """
    resolved_migrations = (
        migrations_dir if migrations_dir is not None else root / DEFAULT_MIGRATIONS_REL
    )
    resolved_compose = (
        compose_file if compose_file is not None else root / DEFAULT_COMPOSE_REL
    )
    compose_arg = _resolve_compose_arg(root, resolved_compose)
    user, db = resolve_pg_config(user=pg_user, db=pg_db, env=env)

    pairs, pair_errors = discover_migration_pairs(resolved_migrations)
    if pair_errors:
        return 0, pair_errors

    dump_cmd = build_compose_exec_cmd(
        compose_arg,
        service,
        ["pg_dump", "--schema-only", "-U", user, "-d", db],
    )
    psql_cmd = build_compose_exec_cmd(
        compose_arg,
        service,
        ["psql", "-v", "ON_ERROR_STOP=1", "-X", "-U", user, "-d", db],
    )
    catalog_cmd = build_compose_exec_cmd(
        compose_arg,
        service,
        ["psql", "-v", "ON_ERROR_STOP=1", "-X", "-At", "-F", "|", "-U", user, "-d", db],
    )

    baseline_res = runner(dump_cmd, None, root)
    if baseline_res.returncode != 0:
        return len(pairs), [_format_command_failure("baseline pg_dump --schema-only", baseline_res)]
    baseline_schema = normalize_pg_dump(baseline_res.stdout)

    for pair in reversed(pairs):
        try:
            sql_text = pair.down_path.read_text(encoding="utf-8")
        except OSError as exc:
            return len(pairs), [f"failed to read {pair.down_path.name}: {exc}"]
        res = runner(psql_cmd, sql_text, root)
        if res.returncode != 0:
            return len(pairs), [
                _format_command_failure(f"down migration {pair.down_path.name}", res)
            ]

    catalog_res = runner(catalog_cmd, LEFTOVER_OBJECTS_SQL, root)
    if catalog_res.returncode != 0:
        return len(pairs), [
            _format_command_failure("post-rollback catalog verification query", catalog_res)
        ]

    leftovers = parse_leftover_objects(catalog_res.stdout)
    if leftovers:
        bullet_list = "\n".join(f"  - {item}" for item in leftovers)
        return len(pairs), [
            f"leftover database object(s) remain after rolling back all {len(pairs)} migration(s):\n"
            f"{bullet_list}"
        ]

    for pair in pairs:
        try:
            sql_text = pair.up_path.read_text(encoding="utf-8")
        except OSError as exc:
            return len(pairs), [f"failed to read {pair.up_path.name}: {exc}"]
        res = runner(psql_cmd, sql_text, root)
        if res.returncode != 0:
            return len(pairs), [
                _format_command_failure(f"up migration {pair.up_path.name}", res)
            ]

    reapplied_res = runner(dump_cmd, None, root)
    if reapplied_res.returncode != 0:
        return len(pairs), [
            _format_command_failure("reapplied pg_dump --schema-only", reapplied_res)
        ]
    reapplied_schema = normalize_pg_dump(reapplied_res.stdout)

    schema_diff = diff_schemas(baseline_schema, reapplied_schema)
    if schema_diff:
        return len(pairs), [
            "re-applied schema does not match baseline initdb schema:\n" + schema_diff
        ]

    return len(pairs), []


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Verify all migrations/*.down.sql and migrations/*.up.sql pairs round-trip "
            "cleanly against the Docker Compose postgres service."
        )
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=REPO_ROOT,
        help="Repository root directory (defaults to the repo containing this script).",
    )
    parser.add_argument(
        "--migrations-dir",
        type=Path,
        default=None,
        help="Path to the migrations directory (defaults to <root>/migrations).",
    )
    parser.add_argument(
        "--compose-file",
        type=Path,
        default=None,
        help="Path to the Docker Compose file (defaults to <root>/deploy/docker-compose.yml).",
    )
    parser.add_argument(
        "--service",
        default=DEFAULT_SERVICE,
        help=f"Docker Compose Postgres service name (default: {DEFAULT_SERVICE}).",
    )
    parser.add_argument(
        "--user",
        default=None,
        help=f"PostgreSQL user (defaults to $UNBAK_PG_USER or {DEFAULT_PG_USER}).",
    )
    parser.add_argument(
        "--db",
        default=None,
        help=f"PostgreSQL database (defaults to $UNBAK_PG_DB or {DEFAULT_PG_DB}).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    pair_count, errors = verify_migrations_roundtrip(
        root=args.root,
        migrations_dir=args.migrations_dir,
        compose_file=args.compose_file,
        service=args.service,
        pg_user=args.user,
        pg_db=args.db,
    )
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print(
        f"Migration round-trip check passed: {pair_count} migration pair(s) "
        "rolled back cleanly with zero leftover objects and identical re-applied schema."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
