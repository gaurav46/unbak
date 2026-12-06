#!/usr/bin/env python3
"""unbak Backup Factory v0 (P0 / W0.2).

Spins up an ephemeral SQL Server 2022 Docker container, creates a compact
synthetic database (`unbak_p0_factory`), produces NONE and XPRESS `.bak`
files, restores `p0_xpress.bak` into `unbak_p0_oracle`, and exports
canonical deterministic oracle JSON files, planted canary metadata,
allocation diagnostics, and a SHA-256 manifest.

Standard library only; requires `docker` on PATH.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import secrets
import shutil
import signal
import string
import struct
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

DEFAULT_IMAGE = "mcr.microsoft.com/mssql/server:2022-latest"
DEFAULT_OUT_DIR = (
    Path(
        os.environ.get(
            "UNBAK_TESTDATA_CACHE",
            str(Path.home() / ".cache" / "unbak-testdata"),
        )
    )
    / "p0"
)
SCRIPT_DIR = Path(__file__).resolve().parent
SQL_DIR = SCRIPT_DIR / "sql"

TYPES_MATRIX_SCHEMA: list[dict[str, Any]] = [
    {"name": "id", "sql_type": "INT", "nullable": False, "encoding": "int32"},
    {"name": "col_bit", "sql_type": "BIT", "nullable": True, "encoding": "bool"},
    {"name": "col_tinyint", "sql_type": "TINYINT", "nullable": True, "encoding": "uint8"},
    {"name": "col_smallint", "sql_type": "SMALLINT", "nullable": True, "encoding": "int16"},
    {"name": "col_int", "sql_type": "INT", "nullable": True, "encoding": "int32"},
    {"name": "col_bigint", "sql_type": "BIGINT", "nullable": True, "encoding": "int64"},
    {"name": "col_real", "sql_type": "REAL", "nullable": True, "encoding": "float32"},
    {"name": "col_float", "sql_type": "FLOAT", "nullable": True, "encoding": "float64"},
    {"name": "col_decimal", "sql_type": "DECIMAL(18,4)", "nullable": True, "encoding": "decimal_string"},
    {"name": "col_numeric", "sql_type": "NUMERIC(10,2)", "nullable": True, "encoding": "decimal_string"},
    {"name": "col_money", "sql_type": "MONEY", "nullable": True, "encoding": "decimal_string"},
    {"name": "col_smallmoney", "sql_type": "SMALLMONEY", "nullable": True, "encoding": "decimal_string"},
    {"name": "col_char", "sql_type": "CHAR(10)", "nullable": True, "encoding": "string_fixed"},
    {"name": "col_varchar", "sql_type": "VARCHAR(100)", "nullable": True, "encoding": "string"},
    {"name": "col_nchar", "sql_type": "NCHAR(8)", "nullable": True, "encoding": "string_fixed"},
    {"name": "col_nvarchar", "sql_type": "NVARCHAR(100)", "nullable": True, "encoding": "string"},
    {"name": "col_binary", "sql_type": "BINARY(16)", "nullable": True, "encoding": "hex_0x"},
    {"name": "col_varbinary", "sql_type": "VARBINARY(64)", "nullable": True, "encoding": "hex_0x"},
    {"name": "col_uuid", "sql_type": "UNIQUEIDENTIFIER", "nullable": True, "encoding": "uuid_string"},
    {"name": "col_date", "sql_type": "DATE", "nullable": True, "encoding": "iso8601_date"},
    {"name": "col_time", "sql_type": "TIME(7)", "nullable": True, "encoding": "iso8601_time_7"},
    {"name": "col_datetime", "sql_type": "DATETIME", "nullable": True, "encoding": "iso8601_datetime_ms"},
    {"name": "col_smalldatetime", "sql_type": "SMALLDATETIME", "nullable": True, "encoding": "iso8601_datetime_s"},
    {"name": "col_datetime2", "sql_type": "DATETIME2(6)", "nullable": True, "encoding": "iso8601_datetime_us"},
]

PATIENTS_SCHEMA: list[dict[str, Any]] = [
    {"name": "patient_id", "sql_type": "INT", "nullable": False, "encoding": "int32"},
    {"name": "member_id", "sql_type": "INT", "nullable": False, "encoding": "int32"},
    {"name": "first_name", "sql_type": "NVARCHAR(50)", "nullable": False, "encoding": "string"},
    {"name": "last_name", "sql_type": "NVARCHAR(50)", "nullable": False, "encoding": "string"},
    {"name": "dob", "sql_type": "DATE", "nullable": False, "encoding": "iso8601_date"},
    {"name": "ssn", "sql_type": "CHAR(11)", "nullable": True, "encoding": "string_fixed"},
    {"name": "mrn", "sql_type": "VARCHAR(20)", "nullable": False, "encoding": "string"},
    {"name": "email", "sql_type": "VARCHAR(100)", "nullable": True, "encoding": "string"},
    {"name": "zip_code", "sql_type": "VARCHAR(10)", "nullable": True, "encoding": "string"},
    {"name": "notes", "sql_type": "VARCHAR(200)", "nullable": True, "encoding": "string"},
    {"name": "created_at", "sql_type": "DATETIME2(6)", "nullable": False, "encoding": "iso8601_datetime_us"},
]

QUERY_TYPES_MATRIX = """
SET NOCOUNT ON;
SELECT CAST((
    SELECT
        t.id,
        t.col_bit,
        t.col_tinyint,
        t.col_smallint,
        t.col_int,
        t.col_bigint,
        CASE WHEN t.col_real IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(40), t.col_real, 3) END AS col_real_str,
        CASE WHEN t.col_real IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(10), CAST(t.col_real AS VARBINARY(4)), 1) END AS col_real_hex,
        CASE WHEN t.col_float IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(40), t.col_float, 3) END AS col_float_str,
        CASE WHEN t.col_float IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(18), CAST(t.col_float AS VARBINARY(8)), 1) END AS col_float_hex,
        CASE WHEN t.col_decimal IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(40), t.col_decimal) END AS col_decimal,
        CASE WHEN t.col_numeric IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(40), t.col_numeric) END AS col_numeric,
        CASE WHEN t.col_money IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(40), t.col_money, 2) END AS col_money,
        CASE WHEN t.col_smallmoney IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(40), t.col_smallmoney, 2) END AS col_smallmoney,
        t.col_char,
        t.col_varchar,
        t.col_nchar,
        t.col_nvarchar,
        CASE WHEN t.col_binary IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(100), t.col_binary, 1) END AS col_binary,
        CASE WHEN t.col_varbinary IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(200), t.col_varbinary, 1) END AS col_varbinary,
        CASE WHEN t.col_uuid IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(36), t.col_uuid) END AS col_uuid,
        CASE WHEN t.col_date IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(10), t.col_date, 23) END AS col_date,
        CASE WHEN t.col_time IS NULL THEN NULL
             ELSE CONVERT(VARCHAR(16), t.col_time, 121) END AS col_time,
        CASE WHEN t.col_datetime IS NULL THEN NULL
             ELSE REPLACE(CONVERT(VARCHAR(23), t.col_datetime, 121), ' ', 'T') END AS col_datetime,
        CASE WHEN t.col_smalldatetime IS NULL THEN NULL
             ELSE REPLACE(CONVERT(VARCHAR(19), t.col_smalldatetime, 120), ' ', 'T') END AS col_smalldatetime,
        CASE WHEN t.col_datetime2 IS NULL THEN NULL
             ELSE REPLACE(CONVERT(VARCHAR(26), t.col_datetime2, 121), ' ', 'T') END AS col_datetime2
    FROM dbo.p0_types_matrix AS t
    WHERE t.id = outer_t.id
    FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
) AS NVARCHAR(MAX))
FROM dbo.p0_types_matrix AS outer_t
ORDER BY outer_t.id ASC;
"""

QUERY_PATIENTS = """
SET NOCOUNT ON;
SELECT CAST((
    SELECT
        p.patient_id,
        p.member_id,
        p.first_name,
        p.last_name,
        CONVERT(VARCHAR(10), p.dob, 23) AS dob,
        p.ssn,
        p.mrn,
        p.email,
        p.zip_code,
        p.notes,
        REPLACE(CONVERT(VARCHAR(26), p.created_at, 121), ' ', 'T') AS created_at
    FROM dbo.p0_synthetic_patients AS p
    WHERE p.patient_id = outer_p.patient_id
    FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
) AS NVARCHAR(MAX))
FROM dbo.p0_synthetic_patients AS outer_p
ORDER BY outer_p.patient_id ASC;
"""

QUERY_VERSION = """
SET NOCOUNT ON;
SELECT CAST((
    SELECT
        @@VERSION AS full_version,
        CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(128)) AS product_version,
        CAST(SERVERPROPERTY('ProductLevel') AS NVARCHAR(128)) AS product_level,
        CAST(SERVERPROPERTY('ProductUpdateLevel') AS NVARCHAR(128)) AS product_update_level,
        CAST(SERVERPROPERTY('Edition') AS NVARCHAR(128)) AS edition,
        CAST(SERVERPROPERTY('Collation') AS NVARCHAR(128)) AS server_collation
    FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
) AS NVARCHAR(MAX));
"""

QUERY_CATALOG_DIAGNOSTICS = """
SET NOCOUNT ON;
SELECT CAST((
    SELECT
        SCHEMA_NAME(t.schema_id) AS schema_name,
        t.name AS table_name,
        t.object_id,
        (
            SELECT
                c.column_id,
                c.name,
                ty.name AS sql_type,
                c.system_type_id,
                c.user_type_id,
                c.max_length,
                c.precision,
                c.scale,
                c.is_nullable,
                pc.leaf_offset,
                pc.leaf_null_bit,
                pc.leaf_bit_position,
                pc.max_inrow_length
            FROM sys.columns AS c
            INNER JOIN sys.types AS ty
                ON ty.user_type_id = c.user_type_id
            LEFT JOIN sys.partitions AS p0
                ON p0.object_id = t.object_id AND p0.index_id IN (0, 1)
            LEFT JOIN sys.system_internals_partition_columns AS pc
                ON pc.partition_id = p0.partition_id
               AND pc.partition_column_id = c.column_id
            WHERE c.object_id = t.object_id
            ORDER BY c.column_id
            FOR JSON PATH, INCLUDE_NULL_VALUES
        ) AS columns,
        (
            SELECT
                p.partition_id,
                p.index_id,
                p.hobt_id,
                p.rows,
                p.data_compression_desc,
                au.allocation_unit_id,
                au.type AS alloc_type,
                au.type_desc AS alloc_type_desc,
                au.total_pages,
                au.used_pages,
                au.data_pages,
                CONVERT(VARCHAR(20), siau.first_page, 1) AS first_page_hex,
                CONVERT(VARCHAR(20), siau.root_page, 1) AS root_page_hex,
                CONVERT(VARCHAR(20), siau.first_iam_page, 1) AS first_iam_page_hex
            FROM sys.partitions AS p
            INNER JOIN sys.allocation_units AS au
                ON au.container_id = p.hobt_id
            INNER JOIN sys.system_internals_allocation_units AS siau
                ON siau.allocation_unit_id = au.allocation_unit_id
            WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)
            ORDER BY p.index_id, au.type
            FOR JSON PATH, INCLUDE_NULL_VALUES
        ) AS partitions,
        (
            SELECT
                pa.allocated_page_file_id AS file_id,
                pa.allocated_page_page_id AS page_id,
                pa.page_type,
                pa.page_type_desc,
                pa.page_level,
                pa.allocation_unit_type_desc
            FROM sys.dm_db_database_page_allocations(
                DB_ID(), t.object_id, NULL, NULL, N'DETAILED'
            ) AS pa
            WHERE pa.is_allocated = 1
            ORDER BY pa.allocated_page_file_id, pa.allocated_page_page_id
            FOR JSON PATH, INCLUDE_NULL_VALUES
        ) AS allocated_pages
    FROM sys.tables AS t
    WHERE t.name IN (N'p0_types_matrix', N'p0_synthetic_patients')
    ORDER BY t.name
    FOR JSON PATH, INCLUDE_NULL_VALUES
) AS NVARCHAR(MAX));
"""


def generate_sa_password() -> str:
    """Generate an ephemeral strong password meeting SQL Server complexity rules."""
    alphabet = string.ascii_letters + string.digits
    body = "".join(secrets.choice(alphabet) for _ in range(20))
    return f"Unb4k!{body}9z"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def run_cmd(
    cmd: list[str],
    *,
    capture: bool = True,
    check: bool = True,
    stdin_text: str | None = None,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        input=stdin_text,
        text=True,
        capture_output=capture,
        check=check,
        env=env,
    )


def _docker_env(**extra: str) -> dict[str, str]:
    merged = os.environ.copy()
    merged.update(extra)
    return merged


def detect_sqlcmd(container_name: str) -> tuple[str, list[str]]:
    """Auto-detect sqlcmd path inside the SQL Server container."""
    candidates = [
        ("/opt/mssql-tools18/bin/sqlcmd", ["-C"]),
        ("/opt/mssql-tools/bin/sqlcmd", []),
    ]
    for path, extra_flags in candidates:
        res = run_cmd(
            ["docker", "exec", container_name, "test", "-x", path],
            check=False,
        )
        if res.returncode == 0:
            return path, extra_flags
    raise RuntimeError(
        f"Could not find sqlcmd inside container {container_name} "
        "(checked /opt/mssql-tools18/bin/sqlcmd and /opt/mssql-tools/bin/sqlcmd)"
    )


def wait_for_sql_server(
    container_name: str,
    sqlcmd_path: str,
    sqlcmd_flags: list[str],
    sa_password: str,
    timeout_s: int = 90,
) -> None:
    """Poll SQL Server until it accepts connections."""
    deadline = time.monotonic() + timeout_s
    last_err = ""
    cmd_env = _docker_env(SQLCMDPASSWORD=sa_password)
    while time.monotonic() < deadline:
        res = run_cmd(
            [
                "docker",
                "exec",
                "-e",
                "SQLCMDPASSWORD",
                container_name,
                sqlcmd_path,
                "-S",
                "127.0.0.1,1433",
                "-U",
                "sa",
                *sqlcmd_flags,
                "-b",
                "-Q",
                "SELECT 1;",
            ],
            check=False,
            env=cmd_env,
        )
        if res.returncode == 0:
            return
        last_err = (res.stderr or res.stdout).strip()
        time.sleep(1.5)
    raise TimeoutError(
        f"SQL Server in {container_name} did not become ready within {timeout_s}s. "
        f"Last output: {last_err}"
    )


def exec_sql_file(
    container_name: str,
    sqlcmd_path: str,
    sqlcmd_flags: list[str],
    sa_password: str,
    host_sql_path: Path,
) -> str:
    """Copy a SQL file into the container and execute it with sqlcmd -b."""
    container_sql_path = f"/tmp/{host_sql_path.name}"
    run_cmd(["docker", "cp", str(host_sql_path), f"{container_name}:{container_sql_path}"])
    res = run_cmd(
        [
            "docker",
            "exec",
            "-e",
            "SQLCMDPASSWORD",
            container_name,
            sqlcmd_path,
            "-S",
            "127.0.0.1,1433",
            "-U",
            "sa",
            *sqlcmd_flags,
            "-b",
            "-i",
            container_sql_path,
        ],
        check=False,
        env=_docker_env(SQLCMDPASSWORD=sa_password),
    )
    if res.returncode != 0:
        raise RuntimeError(
            f"SQL script {host_sql_path.name} failed (exit {res.returncode}):\n"
            f"STDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
        )
    return res.stdout


def query_json_lines(
    container_name: str,
    sqlcmd_path: str,
    sqlcmd_flags: list[str],
    sa_password: str,
    database: str,
    query: str,
) -> list[Any]:
    """Run a query returning one NVARCHAR(MAX) JSON value per row and parse each line.

    Uses `-y 0` (which suppresses column headers and disables variable-length
    truncation/wrapping) WITHOUT `-W` so trailing spaces inside JSON strings
    are never stripped.
    """
    res = run_cmd(
        [
            "docker",
            "exec",
            "-i",
            "-e",
            "SQLCMDPASSWORD",
            container_name,
            sqlcmd_path,
            "-S",
            "127.0.0.1,1433",
            "-U",
            "sa",
            "-d",
            database,
            *sqlcmd_flags,
            "-b",
            "-y",
            "0",
        ],
        stdin_text=query,
        check=False,
        env=_docker_env(SQLCMDPASSWORD=sa_password),
    )
    if res.returncode != 0:
        raise RuntimeError(
            f"SQL JSON query on [{database}] failed (exit {res.returncode}):\n"
            f"STDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
        )

    parsed: list[Any] = []
    for raw_line in res.stdout.splitlines():
        if not raw_line.strip():
            continue
        parsed.append(json.loads(raw_line))
    return parsed


def normalize_types_matrix_row(raw: dict[str, Any]) -> dict[str, Any]:
    """Convert SQL Server float helper columns into lossless canonical fields."""
    col_real: float | None = None
    if raw["col_real_hex"] is not None:
        raw_bytes = bytes.fromhex(raw["col_real_hex"][2:])
        # SQL Server CAST(REAL AS VARBINARY(4)) emits big-endian IEEE-754 bytes.
        col_real_from_hex = struct.unpack(">f", raw_bytes)[0]
        col_real_from_str = float(raw["col_real_str"])
        # Verify single-precision round-trip agreement between text and raw IEEE-754 bits.
        if struct.pack(">f", col_real_from_str) != raw_bytes:
            raise ValueError(
                f"REAL precision mismatch on id={raw['id']}: "
                f"hex={raw['col_real_hex']} ({col_real_from_hex!r}) vs str={raw['col_real_str']}"
            )
        # Format via 32-bit float round-trip string -> float for clean canonical JSON.
        col_real = float(f"{col_real_from_hex:.9g}")
        if struct.pack(">f", col_real) != raw_bytes:
            col_real = col_real_from_hex

    col_float: float | None = None
    if raw["col_float_hex"] is not None:
        raw_bytes = bytes.fromhex(raw["col_float_hex"][2:])
        col_float = struct.unpack(">d", raw_bytes)[0]
        col_float_from_str = float(raw["col_float_str"])
        if struct.pack(">d", col_float_from_str) != raw_bytes:
            raise ValueError(
                f"FLOAT precision mismatch on id={raw['id']}: "
                f"hex={raw['col_float_hex']} ({col_float!r}) vs str={raw['col_float_str']}"
            )

    return {
        "id": raw["id"],
        "col_bit": raw["col_bit"],
        "col_tinyint": raw["col_tinyint"],
        "col_smallint": raw["col_smallint"],
        "col_int": raw["col_int"],
        "col_bigint": raw["col_bigint"],
        "col_real": col_real,
        "col_float": col_float,
        "col_decimal": raw["col_decimal"],
        "col_numeric": raw["col_numeric"],
        "col_money": raw["col_money"],
        "col_smallmoney": raw["col_smallmoney"],
        "col_char": raw["col_char"],
        "col_varchar": raw["col_varchar"],
        "col_nchar": raw["col_nchar"],
        "col_nvarchar": raw["col_nvarchar"],
        "col_binary": raw["col_binary"],
        "col_varbinary": raw["col_varbinary"],
        "col_uuid": raw["col_uuid"],
        "col_date": raw["col_date"],
        "col_time": raw["col_time"],
        "col_datetime": raw["col_datetime"],
        "col_smalldatetime": raw["col_smalldatetime"],
        "col_datetime2": raw["col_datetime2"],
    }


def write_canonical_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    path.write_text(text, encoding="utf-8")


def build_canaries_doc(patient_rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Extract planted synthetic canary values (patient_id 1..5) for leak scanners."""
    canary_rows = [row for row in patient_rows if 1 <= row["patient_id"] <= 5]
    if len(canary_rows) != 5:
        raise ValueError(f"Expected 5 canary patient rows, got {len(canary_rows)}")

    entries: list[dict[str, Any]] = []
    exact_values: list[str] = []
    for row in canary_rows:
        pid = row["patient_id"]
        for col, kind in [
            ("ssn", "ssn"),
            ("mrn", "mrn"),
            ("email", "email"),
            ("first_name", "first_name"),
            ("last_name", "last_name"),
        ]:
            val = row[col]
            if not isinstance(val, str) or not val:
                raise ValueError(f"Missing canary value for patient_id={pid} col={col}")
            entries.append(
                {
                    "table": "dbo.p0_synthetic_patients",
                    "patient_id": pid,
                    "column": col,
                    "kind": kind,
                    "value": val,
                }
            )
            exact_values.append(val)

    return {
        "format_version": 1,
        "description": (
            "Planted 100% synthetic canary values in dbo.p0_synthetic_patients "
            "(rows 1..5). Lower-env outputs, logs, traces, metrics, and error "
            "messages MUST contain zero occurrences of these values."
        ),
        "canary_count": len(entries),
        "exact_values": exact_values,
        "entries": entries,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Generate P0 synthetic SQL Server 2022 .bak files and canonical restore-based oracles."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help=f"Output directory for .bak files, manifest, and oracle exports (default: {DEFAULT_OUT_DIR})",
    )
    parser.add_argument(
        "--oracle-dir",
        type=Path,
        default=None,
        help="Optional directory to also copy canonical oracle JSON files and canaries.json (e.g. testdata/factory/oracle)",
    )
    parser.add_argument(
        "--image",
        default=DEFAULT_IMAGE,
        help=f"SQL Server Docker image (default: {DEFAULT_IMAGE})",
    )
    parser.add_argument(
        "--keep-container",
        action="store_true",
        help="Leave the SQL Server container running after completion (for debugging only).",
    )
    args = parser.parse_args()

    out_dir: Path = args.out.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    container_name = f"unbak-factory-p0-{os.getpid()}-{secrets.token_hex(4)}"
    sa_password = generate_sa_password()

    def _handle_sigterm(_signum: int, _frame: Any) -> None:
        raise SystemExit(143)

    signal.signal(signal.SIGTERM, _handle_sigterm)

    print(f"[factory] Starting {args.image} as {container_name} ...")
    print(f"[factory] Output directory: {out_dir}")

    try:
        run_cmd(
            [
                "docker",
                "run",
                "-d",
                "--network",
                "none",
                "--name",
                container_name,
                "-e",
                "ACCEPT_EULA=Y",
                "-e",
                "MSSQL_PID=Developer",
                "-e",
                "MSSQL_SA_PASSWORD",
                args.image,
            ],
            env=_docker_env(MSSQL_SA_PASSWORD=sa_password),
        )

        sqlcmd_path, sqlcmd_flags = detect_sqlcmd(container_name)
        print(f"[factory] Detected sqlcmd: {sqlcmd_path} {' '.join(sqlcmd_flags)}")

        print("[factory] Waiting for SQL Server readiness ...")
        wait_for_sql_server(container_name, sqlcmd_path, sqlcmd_flags, sa_password)
        print("[factory] SQL Server is ready.")

        # Ensure backup directory exists inside the container (owned by mssql)
        run_cmd(["docker", "exec", container_name, "mkdir", "-p", "/var/opt/mssql/backup"])

        for sql_file in [
            SQL_DIR / "01_schema_and_data.sql",
            SQL_DIR / "02_backup.sql",
            SQL_DIR / "03_restore_oracle.sql",
        ]:
            print(f"[factory] Executing {sql_file.name} ...")
            out = exec_sql_file(
                container_name, sqlcmd_path, sqlcmd_flags, sa_password, sql_file
            )
            for line in out.strip().splitlines()[:12]:
                print(f"  {line}")

        # Copy generated .bak files out of the isolated container without host 0o777 mounts
        for bak_name in ("p0_none.bak", "p0_xpress.bak"):
            run_cmd(
                [
                    "docker",
                    "cp",
                    f"{container_name}:/var/opt/mssql/backup/{bak_name}",
                    str(out_dir / bak_name),
                ]
            )

        # Query SQL Server version metadata
        version_rows = query_json_lines(
            container_name, sqlcmd_path, sqlcmd_flags, sa_password, "master", QUERY_VERSION
        )
        version_info = version_rows[0]

        # Export canonical oracle rows from the RESTORED database [unbak_p0_oracle]
        print("[factory] Exporting canonical oracle JSON from restored [unbak_p0_oracle] ...")
        raw_matrix_rows = query_json_lines(
            container_name,
            sqlcmd_path,
            sqlcmd_flags,
            sa_password,
            "unbak_p0_oracle",
            QUERY_TYPES_MATRIX,
        )
        matrix_rows = [normalize_types_matrix_row(r) for r in raw_matrix_rows]

        patient_rows = query_json_lines(
            container_name,
            sqlcmd_path,
            sqlcmd_flags,
            sa_password,
            "unbak_p0_oracle",
            QUERY_PATIENTS,
        )

        # Export catalog/page allocation diagnostics from [unbak_p0_factory]
        diag_rows = query_json_lines(
            container_name,
            sqlcmd_path,
            sqlcmd_flags,
            sa_password,
            "unbak_p0_factory",
            QUERY_CATALOG_DIAGNOSTICS,
        )
        catalog_diagnostics = {
            "format_version": 1,
            "database": "unbak_p0_factory",
            "tables": diag_rows[0] if diag_rows else [],
        }

        types_oracle_doc = {
            "format_version": 1,
            "database": "unbak_p0_oracle",
            "source_backup": "p0_xpress.bak",
            "schema": "dbo",
            "table": "p0_types_matrix",
            "order_by": ["id"],
            "row_count": len(matrix_rows),
            "columns": TYPES_MATRIX_SCHEMA,
            "rows": matrix_rows,
        }

        patients_oracle_doc = {
            "format_version": 1,
            "database": "unbak_p0_oracle",
            "source_backup": "p0_xpress.bak",
            "schema": "dbo",
            "table": "p0_synthetic_patients",
            "order_by": ["patient_id"],
            "row_count": len(patient_rows),
            "columns": PATIENTS_SCHEMA,
            "rows": patient_rows,
        }

        canaries_doc = build_canaries_doc(patient_rows)

        types_oracle_path = out_dir / "p0_types_matrix.oracle.json"
        patients_oracle_path = out_dir / "p0_synthetic_patients.oracle.json"
        canaries_path = out_dir / "canaries.json"
        diag_path = out_dir / "catalog_diagnostics.json"

        write_canonical_json(types_oracle_path, types_oracle_doc)
        write_canonical_json(patients_oracle_path, patients_oracle_doc)
        write_canonical_json(canaries_path, canaries_doc)
        write_canonical_json(diag_path, catalog_diagnostics)

        # Build manifest with sizes and SHA-256 digests
        artifact_names = [
            "p0_none.bak",
            "p0_xpress.bak",
            "p0_types_matrix.oracle.json",
            "p0_synthetic_patients.oracle.json",
            "canaries.json",
            "catalog_diagnostics.json",
        ]
        artifacts: dict[str, dict[str, Any]] = {}
        for name in artifact_names:
            fpath = out_dir / name
            if not fpath.is_file():
                raise FileNotFoundError(f"Expected artifact not found: {fpath}")
            artifacts[name] = {
                "filename": name,
                "size_bytes": fpath.stat().st_size,
                "sha256": sha256_file(fpath),
            }

        image_digest_res = run_cmd(
            ["docker", "image", "inspect", "--format", "{{index .RepoDigests 0}}", args.image],
            check=False,
        )
        image_digest = (
            image_digest_res.stdout.strip() if image_digest_res.returncode == 0 else None
        )

        manifest = {
            "format_version": 1,
            "factory_version": "p0-v0",
            "image": args.image,
            "image_digest": image_digest,
            "sql_server": version_info,
            "tables": {
                "dbo.p0_types_matrix": {"row_count": len(matrix_rows)},
                "dbo.p0_synthetic_patients": {"row_count": len(patient_rows)},
            },
            "canary_count": canaries_doc["canary_count"],
            "artifacts": artifacts,
        }
        manifest_path = out_dir / "manifest.json"
        write_canonical_json(manifest_path, manifest)

        if args.oracle_dir is not None:
            oracle_dir: Path = args.oracle_dir.resolve()
            oracle_dir.mkdir(parents=True, exist_ok=True)
            for fname in [
                "p0_types_matrix.oracle.json",
                "p0_synthetic_patients.oracle.json",
                "canaries.json",
            ]:
                shutil.copy2(out_dir / fname, oracle_dir / fname)
            print(f"[factory] Copied canonical oracle JSON files to {oracle_dir}")

        print("[factory] Generation complete!")
        for name, meta in artifacts.items():
            print(f"  {name:36s}  {meta['size_bytes']:10d} bytes  sha256={meta['sha256']}")

        return 0
    finally:
        if not args.keep_container:
            print(f"[factory] Cleaning up container {container_name} ...")
            run_cmd(["docker", "rm", "-f", container_name], check=False)


if __name__ == "__main__":
    sys.exit(main())
