# ADR 0003 · Control plane: Rust/Axum with a Postgres metadata DB (DB-only policy store)

- Status: accepted (2026-12-06)

## Decision
`unbak-server` uses Axum, with sqlx migrations against Postgres and OpenAPI via utoipa. Policies,
classifications, docs, lineage and audit all live in the database. Policy versions are immutable rows.
YAML/JSON export and import exists for backup and environment promotion only. The job queue is a
Postgres table with `FOR UPDATE SKIP LOCKED` leases, heartbeats and checkpoints.

## Consequences
- There is no git dependency for policy changes. Review happens in-app (diff plus four-eyes approval).
- Postgres is a hard dependency in every deployment, including dev Compose.
