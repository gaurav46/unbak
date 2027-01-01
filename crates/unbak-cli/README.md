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

Remote control-plane commands (aligned with `docs/api/openapi.json`; configure via `--server` /
`--profile` / `--workspace` / `--config` or `UNBAK_SERVER_URL`, `UNBAK_TOKEN`, `UNBAK_PROFILE`,
`UNBAK_WORKSPACE`, `UNBAK_CONFIG`):

- `unbak auth login|status|logout` and `unbak auth token create|list|revoke` — authenticate against
  a live `unbak-server`, manage named CLI profiles (`0600` permissions) with optional default
  workspace pinning (`--workspace <slug-or-uuid>`), and mint `unbak_pqt_` personal API tokens
  (optionally pinned to a single workspace via `--workspace <slug-or-uuid>`) persisted to
  `--output-file` or `--save-profile` without printing secrets.
- `unbak workspaces list|use <slug-or-uuid>` — list accessible workspaces and verify/save the
  active CLI profile's default workspace (sent automatically via `X-Unbak-Workspace`).
- `unbak connections list|get|create|update|delete` — manage source connections.
- `unbak sinks list|get|create|update|delete` — manage target sinks.
- `unbak policies list|get|create|update` and `unbak policies versions list|create|submit` — manage
  governance policies and draft versions (four-eyes approval remains enforced on `unbak-server`).
- `unbak pipelines list|get|create|update|delete|run` — manage pipelines and trigger runs.
- `unbak runs list|get|abort` — inspect and abort pipeline runs.
- `unbak keys list|get|create|delete` — manage envelope-encrypted secret references (metadata only).
  Server-generated purposes (`tokenization`, `date_shift`, `fake_seed`) generate random keys
  server-side; credential purposes (`connection_credential`, `sink_credential`,
  `ssh_tunnel_credential`, etc.) with `internal_envelope` storage require `--secret-file` or
  `--secret-stdin` (sealed client-side with ML-KEM-768 before upload) or an external
  `--storage-backend` with `--external-ref`.
- `unbak system status|readiness` — inspect live server status and governance readiness.
- `unbak mcp [--workspace <slug-or-uuid>] [--read-only] [--allow-tools ...] [--deny-tools ...] [--allow-destructive]` —
  run the built-in Model Context Protocol (MCP) JSON-RPC 2.0 stdio server for AI agents (Claude
  Desktop, Claude Code, Cursor, VS Code Copilot) using the active CLI profile or `UNBAK_TOKEN`.
  Workspace binding (`--workspace`, `UNBAK_WORKSPACE`, or profile workspace) is fixed for the
  lifetime of the MCP process and exposes read-only `list_workspaces` without workspace-mutation
  tools. Destructive (`delete_*`) tools are disabled by default, every tool carries MCP safety
  annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), high-risk
  identity/role/secret-mutation/unmask/approval endpoints are excluded, and `unbak-server` RBAC is
  enforced on every request.

## Invariants

- `#![forbid(unsafe_code)]`.
- `--json` outputs a versioned JSON envelope (`schema_version = "1"`) suitable for machine parsing
  by host orchestrators.
- Never prints or logs sensitive row values, passwords, tokens, or key material.
- Refuses HTTP redirects and non-loopback plain `http://` server URLs by default (pass
  `--allow-insecure-http` or `UNBAK_ALLOW_INSECURE_HTTP=1` to opt in with a stderr warning).
