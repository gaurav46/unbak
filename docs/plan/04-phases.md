# 4 · Phases, goals, exit criteria

Effort is in person-weeks (pw), as rough ranges. The P0 gate re-baselines everything after it.
The workstreams within a phase run in parallel as cloud sessions (see [05](05-subagents.md)).

## P0 · Foundations and decoder spike (go/no-go) · ~9–12 pw

**Goal:** prove that we can decode `.bak` files byte-exact and at the throughput the scale target
needs, and fix the seams that every later workstream builds on.

| Workstream | Agent | Deliverables |
|---|---|---|
| W0.1 Workspace, CI, open-source scaffolding | `architect` | Cargo workspace, `unbak-core` traits v0 (partition-aware), `unbak-types`, ByteBudget, CI (fmt, clippy -D warnings, test, cargo-deny, cargo-audit, fuzz smoke), ADRs for the trait shapes, CONTRIBUTING, SECURITY.md (private disclosure), CODE_OF_CONDUCT, DCO check, issue and PR templates |
| W0.2 Backup factory v0 | `test-factory` | Testcontainers SQL Server 2022 (2017 and 2019 next) scripts that create schemas with every type, generate synthetic PHI rows, and produce `.bak` files (NONE and XPRESS compression) plus an oracle export (restore → canonical Arrow). These are the **public samples**, and no internal backup is used |
| W0.3 Decoder spike | `mssql-format` | Container → XPRESS → page → record → one table with fixed-length and variable-length types, compared byte-exact against the oracle. Decompression and decode throughput measured per core |
| W0.4 Pipeline skeleton | `sink-engineer` | `sink-clickhouse` writes Arrow batches as Native format into a stage table, with an end-to-end hello-world from a fake source |
| W0.5 Private scale measurement | `mssql-format` + a maintainer | Run the spike on real production backups in a private environment: compression ratio, the share of PAGE and columnstore, and throughput per core. Only aggregate numbers are published |

**Exit criteria (gate):**
- One table from factory XPRESS backups is byte-exact against the oracle, including NULLs, variable-length columns and the common types.
- Measured throughput per core, multiplied by a realistic worker count, reaches ~1.4 GB/s of compressed input (the 10 TB / 2 h target), or the gap and how to close it are written down.
- The traits are reviewed and frozen at v0 (ADR), and every crate compiles against them.
- CI is green on public runners with the fuzz targets running. The repo is ready to be made public.
- **No-go** if the record or page decode cannot be made exact within the spike budget. The fallback is restore-based ingest for `.bak`, keeping the rest of the platform.

## P1 · MVP vertical slice · ~30–40 pw

**Goal:** a steward can pick a backup, select and classify columns, approve a de-identifying policy,
and land the result in ClickHouse, all from the UI.

| Workstream | Agent | Scope |
|---|---|---|
| W1.1 `.bak` source v1 | `mssql-format` | Uncompressed and XPRESS backups, NONE/ROW data compression, the common types, in-row and row-overflow LOBs, catalog discovery, selective mode, PFS/IAM filtering, fuzzy-page measurement, sampling, **partition planning** |
| W1.2 Policy & de-id engine | `governance` | Policy model and compiler, row predicates (custom `unbak-policy` row-predicate parser and evaluator), all four de-id techniques, **patient and member entity types**, lower-env validation |
| W1.3 Classifier v1 | `governance` | Name and type rules, value profilers, the HIPAA-18 and secrets packs, scoring |
| W1.4 Control plane v1 | `control-plane` | Axum API + OpenAPI, Postgres schema and migrations, the run planner and partition queue with leases, the worker, **encrypted key store (KEK from file/env)**, local auth with basic roles, the audit log, the CLI |
| W1.5 ClickHouse sink v1 | `sink-engineer` | RAW mode DDL, stage → `REPLACE PARTITION`/`EXCHANGE TABLES`, dedup tokens, a least-privilege user, several workers writing into one stage |
| W1.6 UI v1 | `frontend` | Screens 1–6 from [03 §3.6](03-governance-deid.md#36-ui-surfaces-react) at minimum fidelity, with types generated from OpenAPI |
| W1.7 Test suites | `test-factory` | Oracle matrix for the P1 formats, sink round-trip, de-id property tests, the leak scanner, Playwright smoke |
| W1.8 Security review | `security-reviewer` | Threat model, review of the decoder and key paths, a fuzz corpus, PHI logging lint |

**Exit criteria:**
- The demo script passes on CI against the factory backups (a full end-to-end run with Compose).
- The leak scan finds 0 unapproved PHI in lower-env outputs. FK joins still hold after tokenization, for both patient and member.
- Peak memory stays within the per-worker budget on a 100 GB synthetic backup. Four workers on one run produce the same output as one.
- Selective mode reads ≤ 10% of the file for a 3-table selection.
- The compliance report is generated for every run.

## P2 · Scale-out, lake sink, governance depth · ~35–45 pw

- **Distributed runs at target scale**: streaming partitions per stripe and block range, cross-partition LOB fetch, an autoscaled worker pool, shard-aware ClickHouse writers, and chaos tests. Exit includes a 1 TB nightly run scaling linearly and a first 10 TB run.
- **Iceberg sink**: pure-Rust `parquet` writer (ZSTD), the **SQL catalog in unbak's Postgres**, object stores S3/Azure/GCS/local, a coordinator snapshot commit, partition spec from the policy, `unbak lake views` for DuckDB, and a DuckDB verification test.
- **Docs and lineage**: the data dictionary, a lineage graph, Markdown/HTML export.
- **Compliance**: hash-chained audit, report export, retention policies.
- **Auth**: OIDC, group-to-role mapping, four-eyes approvals.
- **Deployment**: a Helm chart, sandbox profile, Prometheus metrics and tracing (OpenTelemetry).
- **`.bak` breadth**: ZSTD backup compression (SQL 2025), differential backups (bitmap overlay), backup encryption AES-256, TDE. Certificates and passwords go in the encrypted key store.
- **ClickHouse LAKE-style mode**: Nullable non-PK columns and `_version`.

**Exit:** a 10 TB synthetic backup imports in ≤ 2 hours on the documented reference cluster. Iceberg
tables written by unbak are readable by DuckDB and one other engine with identical row counts and
checksums. OIDC works in staging. The encrypted and differential factory cases pass.

## P3 · `.bak` format depth · ~35–50 pw (committed scope)

Production sources use both of these, so neither is gated any more:

- **PAGE compression** (column prefix and page dictionary). This has to be reverse-engineered, and the factory makes it tractable.
- **Columnstore** segments and dictionaries, decoded in row slices within the byte budget, with partitioning per rowgroup.
- Sparse columns, XML/BinXML, CLR types (hierarchyid, geometry, geography) as RAW binary or decoded, and 3DES/AES-128/192 backup encryption.
- The full SQL Server 2017–2025 matrix, a long-running fuzz campaign, and tuning against G2–G4.
- An OpenMetadata/DataHub docs push.

PAGE and columnstore are the critical path to "every production table". Their workstreams can start
in late P1 against the factory, in parallel with P2.

## P4 · More sources (one crate each, ~10–20 pw per source)

- `source-postgres`: live snapshot through `COPY (SELECT …) TO STDOUT (FORMAT binary)` with projection and predicate pushdown, partitioned by key ranges. `pg_dump` custom format is optional.
- `source-mysql`: live snapshot. Dump-file reading is optional.
- **Replication/CDC**: SQL Server CDC/Change Tracking, Postgres logical replication (pgoutput), MySQL binlog. This needs the `ChangeBatch` envelope and sink `merge` support (ReplacingMergeTree, Iceberg equality deletes).
- Optional: an Iceberg REST catalog endpoint, `sink-delta`, and Vault/KMS KEK providers.

**Exit for each source:** the same governance and de-id suite passes unchanged (G5). Only the
connector-specific oracle tests are new.

## P5 · Embedding and ecosystem (optional)

- Stable embedding API (1.0) and connector SDK docs, so host-specific adapters can live in their own repos.
- An ADBC/Arrow Flight façade so DuckDB, Python and Java can query `.bak` files.
- An out-of-process connector protocol (Arrow Flight), if third-party connectors want it.

## Rough timeline (4–5 engineers plus agent-assisted workstreams)

| Phase | Calendar (likely) |
|---|---|
| P0 | 6–8 weeks |
| P1 | 10–12 weeks (PAGE/columnstore research starts in its second half) |
| P2 | 12–14 weeks |
| P3 | 12–16 weeks (overlaps P2 and P4) |
| P4 | 4–6 weeks per source |

These are planning figures, not commitments. Agent-assisted workstreams speed up the parallel
breadth (UI, API, sinks, tests). They do little for serial reverse-engineering (PAGE, columnstore),
which stays the critical path.
