# ADR 0003 · Control plane: Rust/Axum with a Postgres metadata DB (DB-only policy store)

- Status: accepted (2026-12-06)

## Decision
`unbak-server` uses Axum, with sqlx migrations against Postgres and OpenAPI via utoipa. Policies,
classifications, docs, lineage and audit all live in the database. Policy versions are immutable rows.
YAML/JSON export and import exists for backup and environment promotion only. The job queue is a
Postgres table of run partitions with `FOR UPDATE SKIP LOCKED` leases, heartbeats and checkpoints
(ADR 0010). The same Postgres also holds encrypted keys (ADR 0008) and the Iceberg SQL catalog (ADR 0004),
each in its own schema.

## Consequences
- There is no git dependency for policy changes. Review happens in-app (diff plus four-eyes approval).
- Postgres is a hard dependency in every deployment, including dev Compose. Its availability and
  backups matter: it holds the lake catalog and the wrapped keys.

## Implementation status
`unbak-server` uses Axum (`axum`), but `crates/unbak-server/Cargo.toml` does **not** depend on
`sqlx`, `utoipa`, or a PostgreSQL driver yet. All 17 reversible PostgreSQL migration pairs
(`0001`–`0017`, from `0001_initial_schema` through `0017_discovery_jobs_cancelled_status` in `migrations/`) and
canonical SQL queries are embedded directly via `include_str!` in `crates/unbak-server/src/sql.rs`.
At runtime, `unbak-server` currently runs on `InMemoryStore` (wired in
`crates/unbak-server/src/main.rs` and implemented in `crates/unbak-server/src/store_memory.rs`),
while PostgreSQL runtime persistence remains planned. The OpenAPI 3.1.0 specification is generated
programmatically with `serde_json` in `crates/unbak-server/src/openapi.rs`.
