# unbak-cli

Command-line interface (`unbak`) with stable `--json` output for embedding (goal G9).

## Owner

`control-plane` agent (see `.claude/agents/control-plane.md`).

## Commands

Standalone Demo Mode commands (local synthetic simulations only — no real source files are read and
no sink files are written; require `--demo` and a valid `--source` connector kind such as
`mssql-bak` or `postgres`):

- `unbak catalog --demo` — inspect a synthetic demo catalog (schemas, tables, and columns).
- `unbak plan --demo` — dry-run deterministic synthetic read plan (`ReadMode`, `PartitionId`s, cost estimates, synthetic-mode warning).
- `unbak run --demo` — execute a local synthetic partitioned pipeline simulation across 1..N workers under a bounded `ByteBudget`.

Local utility commands (no `--demo` required):

- `unbak verify` — verify hash-chained audit logs (`audit_log`) or validate policy definitions
  against deny-by-default and lower-env `phi.direct` rules.
- `unbak openapi` — emit or write the OpenAPI 3.1.0 specification (`docs/api/openapi.json`).
- `unbak lake views` — generate DuckDB SQL views over Iceberg `iceberg_scan(...)` metadata.

## Invariants

- `#![forbid(unsafe_code)]`.
- `--json` outputs a versioned JSON envelope (`schema_version = "1"`) suitable for machine parsing
  by host orchestrators.
- Never prints or logs sensitive row values, passwords, tokens, or key material.
