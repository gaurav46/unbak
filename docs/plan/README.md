# unbak plan

**unbak** is an open-source (Apache-2.0) platform. It turns database backups (and, later, live and
replicated databases) into governed, documented, optionally de-identified datasets in analytic stores.

It grows out of an earlier design for exporting tables from SQL Server backups into ClickHouse: a
Rust agent that reads `.bak` files directly, without a restore or a SQL Server instance, and streams
only the selected tables and columns. unbak keeps that engine design and generalizes it in three ways:

1. **Modular sources and sinks.** SQL Server `.bak` is the first source. Postgres,
   MySQL and replication/CDC sources plug into the same traits later. ClickHouse is
   the first sink. Iceberg tables (queried by DuckDB and other engines) are the second.
2. **A governance layer with a UI.** You choose which tables, columns and rows to
   export, classify PHI/PII and secrets, document the catalog, and approve policies
   before any data moves.
3. **De-identification** for lower (dev/QA) environments. It keeps joins, formats
   and intervals intact, so test data behaves like production data.

## Decisions taken

| Topic | Decision | Where |
|---|---|---|
| Positioning | A standalone product (CLI, server, UI) whose Rust core other systems can embed. | [ADR 0001](../adr/0001-standalone-embeddable.md) |
| Licence and community | **Open source**, Apache-2.0. No internal names, data or backups in the repo. Host-specific adapters live outside it. | [ADR 0009](../adr/0009-open-source.md), [0007](../adr/0007-clean-room-licensing.md) |
| Engine language | Rust, with Arrow `RecordBatch` as the interchange between sources, transforms and sinks. | [ADR 0002](../adr/0002-rust-arrow-core.md) |
| Control plane | Rust, Axum. The metadata store is a **database only** (Postgres) with versioning and an audit log. | [ADR 0003](../adr/0003-control-plane-axum-postgres.md) |
| Keys | Stored **encrypted in the metadata DB** (envelope encryption). The master key is supplied outside the DB. Vault and KMS providers come later behind the same trait. | [ADR 0008](../adr/0008-keys-in-metadata-db.md) |
| Lake sink | Iceberg first (iceberg-rust), using the **SQL catalog in unbak's Postgres**. Object stores: S3-compatible, Azure Blob/ADLS Gen2, GCS and local filesystem. DuckDB is the reference reader. | [ADR 0004](../adr/0004-iceberg-first.md) |
| Scale target | **10 TB+ backups, full import in ≤ 2 hours.** One run is split into partitions that many workers lease in parallel. | [ADR 0010](../adr/0010-distributed-runs.md) |
| `.bak` format scope | Production sources produce native `.bak` files and use **PAGE compression and columnstore**, so both are committed scope (P3), not gated on a survey. | [04](04-phases.md) |
| UI | React, TypeScript and Vite, with shadcn/ui and TanStack Query/Table. TS types are generated from OpenAPI. | [ADR 0005](../adr/0005-react-ui.md) |
| Trait contracts | `Source`, `Sink`, `Transform`, `TypeMapper` and `KeyProvider` frozen at **v0**, partition-aware, with a mandatory projection, a per-worker `ByteBudget` and the canonical SQL Server → Arrow type mapping. | [ADR 0011](../adr/0011-trait-contracts-v0.md) |
| Data safety | **Deny by default.** A column or row is exported only if an approved policy allows it, and unselected columns are never decoded. | [ADR 0006](../adr/0006-deny-by-default.md) |
| Detection | Rules plus value sampling produce *suggestions*. A human approves each one. | [03](03-governance-deid.md) |
| Entity model | **Patient and member** are both first-class entity types, and policies bind each table and date column to one of them. | [03](03-governance-deid.md) |
| De-identification v1 | Deterministic tokenization, realistic consistent fakes, per-entity date shifting, and null/redact/generalize. | [03](03-governance-deid.md) |
| Lower-env targets | Analytic sinks only (ClickHouse and Iceberg). There is no write-back to OLTP databases in scope. | [03](03-governance-deid.md) |
| Deployment and auth | Docker Compose for development and k8s for production. Local users first, then OIDC and RBAC. | [02](02-architecture.md) |
| MVP | A thin vertical slice: uncompressed/XPRESS `.bak` → select and de-identify → ClickHouse, with a minimal UI. | [04](04-phases.md) |
| Agent workflow | Committed `.claude/agents/` roles, plus parallel cloud sessions per workstream (one branch and PR each). | [05](05-subagents.md) |

## Documents

1. [Goals, non-goals, success metrics](01-goals.md)
2. [Architecture](02-architecture.md): crates, plugin traits, distributed runs, metadata model, deployment
3. [Governance and de-identification](03-governance-deid.md): classification, policies, row rules, de-identification, docs, lineage, compliance
4. [Phases, goals and exit criteria](04-phases.md)
5. [Subagents and the parallel workflow](05-subagents.md)
6. [Testing strategy](06-testing.md)
7. [Security](07-security.md)
8. [Risks and open questions](08-risks-open-questions.md)
9. [Stakeholder deck](../deck/): open `docs/deck/unbak-plan.html` in a browser

## The ask, restated

- **P0 (go/no-go, ~9–12 person-weeks):** set up the workspace, the core traits and the open-source
  scaffolding, build the backup test factory, and decode one table byte-exact from factory-made
  XPRESS backups, checked against a SQL Server restore. Then measure throughput privately on real
  production backups, which are never committed, and check the result against the 10 TB / 2 h target.
- **P1 (MVP, ~30–40 pw):** the vertical slice, end to end, behind a minimal UI.
- **P2–P5:** distributed runs and the Iceberg sink, `.bak` format depth (PAGE, columnstore), new sources, embedding.

All estimates are rough and get re-baselined at the P0 gate.
