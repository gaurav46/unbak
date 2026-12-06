# 4 · Phases, goals, exit criteria

Effort is in person-weeks (pw), as rough ranges. The P0 gate re-baselines everything after it.
The workstreams within a phase run in parallel as cloud sessions (see [05](05-subagents.md)).

## P0 · Foundations and decoder spike (go/no-go) · ~8–11 pw

**Goal:** prove that we can decode our own `.bak` files byte-exact, and fix the seams that every later
workstream builds on.

| Workstream | Agent | Deliverables |
|---|---|---|
| W0.1 Workspace & CI | `architect` | Cargo workspace, `unbak-core` traits v0, `unbak-types`, ByteBudget, CI (fmt, clippy -D warnings, test, cargo-deny, cargo-audit, fuzz smoke), ADRs 0008+ for the trait shapes |
| W0.2 Backup factory v0 | `test-factory` | Testcontainers SQL Server 2022 (2017 and 2019 next) scripts that create schemas with every type, generate synthetic PHI rows, and produce `.bak` files (NONE and XPRESS compression) plus an oracle export (restore → canonical CSV/Arrow) |
| W0.3 Decoder spike | `mssql-format` | Container → XPRESS → page → record → one table with fixed-length and variable-length types, compared byte-exact against the oracle. Measured throughput per core and the compression ratio on a real payer backup |
| W0.4 Pipeline skeleton | `sink-engineer` | `sink-clickhouse` writes Arrow batches as Native format into a stage table, with an end-to-end hello-world from a fake source |

**Exit criteria (gate):**
- One table from our XPRESS samples is byte-exact against the oracle, including NULLs, variable-length columns and the common types.
- The traits are reviewed and frozen at v0 (ADR), and every crate compiles against them.
- CI is green with the fuzz targets running.
- The throughput and memory numbers are measured, and P1 is re-estimated.
- **No-go** if the record or page decode cannot be made exact within the spike budget. The fallback is restore-based ingest for `.bak`, keeping the rest of the platform.

## P1 · MVP vertical slice · ~30–40 pw

**Goal:** a steward can pick a backup, select and classify columns, approve a de-identifying policy,
and land the result in ClickHouse, all from the UI.

| Workstream | Agent | Scope |
|---|---|---|
| W1.1 `.bak` source v1 | `mssql-format` | Uncompressed and XPRESS backups, NONE/ROW data compression, the common types, in-row and row-overflow LOBs, catalog discovery, selective mode, PFS/IAM filtering, fuzzy-page measurement, sampling |
| W1.2 Policy & de-id engine | `governance` | Policy model and compiler, row predicates (DataFusion expressions), all four de-id techniques, the KeyProvider (file + Vault), lower-env validation |
| W1.3 Classifier v1 | `governance` | Name and type rules, value profilers, the HIPAA-18 and secrets packs, scoring |
| W1.4 Control plane v1 | `control-plane` | Axum API + OpenAPI, Postgres schema and migrations, the job queue with leases, the worker, local auth with basic roles, the audit log, the CLI |
| W1.5 ClickHouse sink v1 | `sink-engineer` | RAW mode DDL, stage → `REPLACE PARTITION`/`EXCHANGE TABLES`, dedup tokens, a least-privilege user |
| W1.6 UI v1 | `frontend` | Screens 1–6 from [03 §3.6](03-governance-deid.md#36-ui-surfaces-react) at minimum fidelity, with types generated from OpenAPI |
| W1.7 Test suites | `test-factory` | Oracle matrix for the P1 formats, sink round-trip, de-id property tests, the leak scanner, Playwright smoke |
| W1.8 Security review | `security-reviewer` | Threat model, review of the decoder and key paths, a fuzz corpus, PHI logging lint |

**Exit criteria:**
- The demo script passes on CI against the factory backups (a full end-to-end run with Compose).
- The leak scan finds 0 unapproved PHI in lower-env outputs. FK joins still hold after tokenization.
- Peak memory stays within the budget on a 100 GB synthetic backup.
- Selective mode reads ≤ 10% of the file for a 3-table selection.
- The compliance report is generated for every run.

## P2 · Lake sink, governance depth, production readiness · ~30–40 pw

- **Iceberg sink**: iceberg-rust with Parquet (ZSTD), a REST catalog (Lakekeeper or Polaris, decided by ADR), snapshot commits, partition spec from policy, and a DuckDB verification test (`iceberg_scan`).
- **Docs and lineage**: the data dictionary, a lineage graph, Markdown/HTML export.
- **Compliance**: hash-chained audit, report export, retention policies.
- **Auth**: OIDC, group-to-role mapping, four-eyes approvals.
- **Deployment**: a Helm chart, k8s Job workers, sandbox profile, Prometheus metrics and tracing (OpenTelemetry).
- **`.bak` breadth**: streaming mode, ZSTD backup compression (SQL 2025), differential backups (bitmap overlay), backup encryption AES-256, TDE.
- **ClickHouse LAKE-style mode**: Nullable non-PK columns and `_version`, so the output matches what a live sync would produce.

**Exit:** Iceberg tables written by unbak are readable by DuckDB and one other engine (Spark or Trino)
with identical row counts and checksums. OIDC works in staging. The encrypted and differential factory
cases pass.

## P3 · `.bak` format depth · ~30–45 pw (gated by survey)

- PAGE compression (prefix and dictionary). This has to be reverse-engineered, and the factory makes it tractable.
- Columnstore segments. **This goes ahead only if the payer survey shows they are used.**
- Sparse columns, XML/BinXML, CLR types (hierarchyid, geometry, geography) as RAW binary or decoded, and 3DES/AES-128/192 backup encryption.
- The full SQL Server 2017–2025 matrix, a long-running fuzz campaign, and performance tuning against the goals in [01](01-goals.md).
- An OpenMetadata/DataHub docs push.

## P4 · More sources (one crate each, ~10–20 pw per source)

- `source-postgres`: live snapshot through `COPY (SELECT …) TO STDOUT (FORMAT binary)` with projection and predicate pushdown. `pg_dump` custom format is optional.
- `source-mysql`: live snapshot. Dump-file reading is optional.
- **Replication/CDC**: SQL Server CDC/Change Tracking, Postgres logical replication (pgoutput), MySQL binlog. This needs the `ChangeBatch` envelope and sink `merge` support (ReplacingMergeTree, Iceberg equality deletes).
- `sink-delta` behind the lake trait, if needed.

**Exit for each source:** the same governance and de-id suite passes unchanged (G4). Only the
connector-specific oracle tests are new.

## P5 · Embedding and ecosystem (optional)

- A SI governor adapter: governor leases jobs to unbak workers, LAKE swap semantics, `_version` from governor.
- An ADBC/Arrow Flight façade so DuckDB, Python and Java can query `.bak` files (as Phase 4 of the original plan proposed).
- Out-of-process connector protocol (Arrow Flight), if third-party connectors are wanted.

## Rough timeline (4–5 engineers plus agent-assisted workstreams)

| Phase | Calendar (likely) |
|---|---|
| P0 | 6–8 weeks |
| P1 | 10–12 weeks |
| P2 | 10–12 weeks |
| P3 | 10–14 weeks (overlaps P4) |
| P4 | 4–6 weeks per source |

These are planning figures, not commitments. Agent-assisted workstreams speed up the parallel
breadth (UI, API, sinks, tests). They do little for serial reverse-engineering, which stays the
critical path.
