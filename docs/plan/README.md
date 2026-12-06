# unbak plan

**unbak** turns database backups (and, later, live and replicated databases) into
governed, documented, optionally de-identified datasets in analytic stores.

It grows out of the *SI backup → ClickHouse export* design (November 2026): a Rust
agent that reads SQL Server `.bak` files directly, without a restore or a SQL Server
instance, and streams only the selected tables and columns into ClickHouse. unbak
keeps that engine design and generalizes it in three ways:

1. **Modular sources and sinks.** SQL Server `.bak` is the first source. Postgres,
   MySQL and replication/CDC sources plug into the same traits later. ClickHouse is
   the first sink. Iceberg tables (queried by DuckDB and other engines) are the second.
2. **A governance layer with a UI.** You choose which tables, columns and rows to
   export, classify PHI/PII and secrets, document the catalog, and approve policies
   before any data moves.
3. **De-identification** for lower (dev/QA) environments. It keeps joins, formats
   and intervals intact, so test data behaves like production data.

## Decisions taken (2026-12-06)

| Topic | Decision | ADR |
|---|---|---|
| Positioning | A standalone product (CLI, server, UI) whose Rust core can be embedded by other systems such as SI governor. | [0001](../adr/0001-standalone-embeddable.md) |
| Engine language | Rust, with Arrow `RecordBatch` as the interchange between sources, transforms and sinks. | [0002](../adr/0002-rust-arrow-core.md) |
| Control plane | Rust, Axum. The metadata store is a **database only** (Postgres) with versioning and an audit log. | [0003](../adr/0003-control-plane-axum-postgres.md) |
| Lake sink | Iceberg first (iceberg-rust). DuckDB is the reference query engine. Delta comes later behind the same trait. | [0004](../adr/0004-iceberg-first.md) |
| UI | React, TypeScript and Vite, with shadcn/ui and TanStack Query/Table. TS types are generated from OpenAPI. | [0005](../adr/0005-react-ui.md) |
| Data safety | **Deny by default.** A column or row is exported only if an approved policy allows it, and unselected columns are never decoded. | [0006](../adr/0006-deny-by-default.md) |
| Licensing | Apache-2.0. GPL sources are used as reading material only, never copied. `cargo-deny` enforces this. | [0007](../adr/0007-clean-room-licensing.md) |
| Detection | Rules plus value sampling produce *suggestions*. A human approves each one. | [03](03-governance-deid.md) |
| De-identification v1 | Deterministic tokenization, realistic consistent fakes, per-entity date shifting, and null/redact/generalize. | [03](03-governance-deid.md) |
| Lower-env targets | Analytic sinks only (ClickHouse and Iceberg). There is no write-back to OLTP databases in scope. | [03](03-governance-deid.md) |
| Deployment and auth | Docker Compose for development and k8s for production. Local users first, then OIDC and RBAC. | [02](02-architecture.md) |
| MVP | A thin vertical slice: uncompressed/XPRESS `.bak` → select and de-identify → ClickHouse, with a minimal UI. | [04](04-phases.md) |
| Agent workflow | Committed `.claude/agents/` roles, plus parallel cloud sessions per workstream (one branch and PR each). | [05](05-subagents.md) |

## Documents

1. [Goals, non-goals, success metrics](01-goals.md)
2. [Architecture](02-architecture.md): crates, plugin traits, pipeline, metadata model, deployment
3. [Governance and de-identification](03-governance-deid.md): classification, policies, row rules, de-identification, docs, lineage, compliance
4. [Phases, goals and exit criteria](04-phases.md)
5. [Subagents and the parallel workflow](05-subagents.md)
6. [Testing strategy](06-testing.md)
7. [Security](07-security.md)
8. [Risks and open questions](08-risks-open-questions.md)

## The ask, restated

- **P0 (go/no-go, ~8–11 person-weeks):** set up the workspace and the core traits, build
  the backup test factory, and decode one table byte-exact from our own XPRESS `.bak`
  samples, checked against a SQL Server restore.
- **P1 (MVP, ~30–40 pw):** the vertical slice, end to end, behind a minimal UI.
- **P2–P5:** governance depth and the Iceberg sink, `.bak` format depth, new sources, embedding.

All estimates are rough and get re-baselined at the P0 gate, the same way the original plan did.
