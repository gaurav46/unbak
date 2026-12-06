# Phase Status & Gate Records

This document tracks phase gate decisions, measured benchmarks, and baseline adjustments across `unbak` milestones (per [05-subagents.md](05-subagents.md) §5.3).

---

## P0 · Foundations and Decoder Spike — **GO** (2026-12-06)

**Decision:** **GO** — all four P0 exit criteria passed on `main` with 100% green CI, zero security blockers, byte-exact decoding across real SQL Server 2022 backups, and single-core throughput meeting the 10 TB / 2 h scale target with a modest worker pool.

### Merged Deliverables

| Workstream | Crate / Scope | PR | Highlights |
|---|---|---|---|
| **W0.1** Workspace, traits v0, CI | `crates/unbak-types`, `crates/unbak-core`, `docs/adr/0011-trait-contracts-v0.md`, `fuzz/`, `.github/workflows/ci.yml` | #9 | Rust 1.100.0 workspace (`edition = "2024"`), `#![forbid(unsafe_code)]`, 19 `LogicalType`s + canonical `MssqlTypeMapper`, FIFO-fair `ByteBudget`, non-reallocating `SecretBytes`, scrubbed `Error::Arrow`, deny-by-default `Projection`, pinned SHA-256 `PartitionId` |
| **W0.2** Backup factory v0 & testkit | `testdata/factory/`, `crates/unbak-testkit` | #8, #10 | Ephemeral `--network none` SQL Server 2022 (`16.0.4315.2`) Docker generator producing `p0_none.bak` (3.33 MB MTF) and `p0_xpress.bak` (520 KB `MSSQLBAK` v2 XPRESS); restore-based canonical oracles (`dbo.p0_types_matrix` 30×24, `dbo.p0_synthetic_patients` 50×11, 25 planted synthetic canaries); Arrow IPC fixtures, byte-exact diff comparator, fail-closed `CanaryScanner` |
| **W0.3** Clean-room `.bak` decoder spike | `crates/source-mssql-bak`, `fuzz/`, `docs/formats/` | #12 | Clean-room `[MS-XCA]` §2.2 XPRESS LZ77+Huffman, MTF 1.0 + `MSSQLBAK` v2 framing, 8 KiB page & record decoder for all 24 P0 types, automatic catalog discovery from SQL Server internal system base tables (`boot (1:9)`, `sys.sysowners`, `sys.sysschobjs`, `sys.sysrowsets`, `sys.sysallocunits`, `sys.syscolpars`, `sys.sysrscols`), mandatory projection pushdown, 3 new fuzz targets, format specs |
| **W0.4** ClickHouse sink skeleton | `crates/sink-clickhouse` | #11 | `ClickHouseTypeMapper` (RAW & LAKE DDL), pure-Rust `FORMAT Native` binary encoder under `ByteBudget`, least-privilege `insert_credentials` vs `commit_credentials`, dedup-token idempotency, atomic `EXCHANGE TABLES` stage/swap, live Docker ClickHouse 24.8 round-trip |
| **W0.5** Scale measurement runbook | `crates/source-mssql-bak/benches/decode_throughput.rs`, this document | #12, #13 | Release throughput benchmark + private production measurement runbook below |

### Exit Gate Verification

| Gate Criterion | Result | Evidence |
|---|---|---|
| Byte-exact decode of factory NONE & XPRESS `.bak` vs SQL Server restore oracle | **PASS** | **2,540 / 2,540 cells (0 mismatches)** across `p0_none.bak` and `p0_xpress.bak` for both `dbo.p0_types_matrix` (30×24) and `dbo.p0_synthetic_patients` (50×11); projection pushdown, multi-partition union, and byte-identical re-reads verified |
| Single-core throughput vs 1.4 GB/s (10 TB / 2 h) target | **PASS** | **312.42 MB/s** XPRESS decompression and **303.10 MB/s** full E2E (XPRESS → MTF → Page → Record → Arrow) per core (`--release`, ~3% decode overhead). At 6.40× ratio: **47.35 MB/s** compressed/core → **30 cores** (4× 8-core workers) sustains 1.4 GB/s. At the 2.8× planning ratio: **~108 MB/s** compressed/core → **13–14 cores** |
| Trait contracts reviewed and frozen at v0 | **PASS** | [ADR 0011](../adr/0011-trait-contracts-v0.md) accepted; all 5 workspace crates compile cleanly against v0 traits |
| Public CI green with fuzz targets running | **PASS** | `Rust (fmt/clippy/test/doc)`, `cargo-deny`, `4× 60s Fuzz smoke` (`mssql_type_mapping`, `mssql_xpress`, `mssql_container`, `mssql_page_record`), `Integration smoke (Docker: SQL Server 2022 + ClickHouse 24.8)`, `Docs (deck + lychee)`, and `No internal names` all green |

### W0.5 · Private Scale Measurement Runbook (For Production Operators)

Because `unbak` is a public open-source repository (ADR 0009), real backups are never committed or tested in public CI. To validate production backup characteristics in a private, controlled environment:

1. Point `UNBAK_TESTDATA_CACHE` (or supply a local `.bak` path) on a dedicated, network-isolated machine with no outbound telemetry.
2. Run the release throughput benchmark:
   ```bash
   cargo bench -p source-mssql-bak --bench decode_throughput
   ```
3. Record **aggregate numbers only** (never table names, schemas, or row values):
   - Compression ratio (`decompressed_mtf_bytes / compressed_bak_bytes`)
   - Share of pages using `NONE`, `ROW`, `PAGE`, and `COLUMNSTORE` formats
   - Measured single-core compressed MB/s and decompressed MB/s
   - Estimated worker count: `ceil(1400 / measured_compressed_mb_per_sec_per_core)`

---

## P1 · MVP Vertical Slice — **COMPLETE (GO!)** (2026-12-06)

**Decision:** **GO** — all 12 Rust workspace crates and the React governance UI (`ui/`) are merged and verified end-to-end across the full `.bak → classify → envelope keys → LowerEnv policy → de-id → 4-worker pool → ClickHouse stage/swap` vertical slice, with **0 of 25 planted PHI canaries leaking** anywhere (classifier suggestions, `SampleMasker` previews, Arrow IPC batches, ClickHouse HTTP Native wire payloads, or live ClickHouse 24.8 landed table rows).

### Merged Deliverables

| Workstream | Crate / Scope | PR | Highlights |
|---|---|---|---|
| **W1.1** `.bak` source v1 | `crates/source-mssql-bak` | #18 | `ROW` compression (`CD` records), row-overflow & in-row LOB fragment reassembly with cycle detection and zero unselected fetches (ADR 0006), `IAM`/`PFS` Selective Mode with `0x2c` seek index skipping non-target compressed chunks, fuzzy-backup page-LSN measurement & per-table attribution, bounded `tokio::sync::mpsc` streaming under `ByteBudget` (47 tests) |
| **W1.2** Keys, policy & de-id engines | `crates/unbak-keys`, `crates/unbak-policy`, `crates/unbak-deid` | #16 | AES-256-GCM envelope encryption + strict `0o600` `FileKekProvider` (ADR 0008), deny-by-default `PolicyCompiler` + safe row-predicate evaluator + `LowerEnv` `keep`-on-PHI rejection (ADR 0006), Arrow-native `DeidTransform` (HMAC-SHA256 Tokenize & mixed-radix Feistel FPE, consistent Fake, per-entity DateShift with Safe Harbor DOB > 89 & `patient ↔ member` link inheritance, Redact, Safe Harbor ZIP3 Generalize, Cast, Drop) (30 property & unit tests) |
| **W1.3** Classifier v1 | `crates/unbak-classify` | #14 | Built-in **HIPAA-18** and **Secrets** rule packs, bounded Arrow value profilers (SSN, Luhn card, NPI, US phone/ZIP, DOB, JWT, PEM, Shannon entropy), free-text possible-PHI heuristic, `SampleMasker` steward previews, zero canary leaks verified via `CanaryScanner` (26 tests) |
| **W1.4** Control plane v1 | `crates/unbak-server`, `crates/unbak-worker`, `crates/unbak-cli`, `migrations/`, `deploy/` | #17 | Axum REST API + OpenAPI 3.1 contract, Argon2id RBAC with four-eyes policy approvals & audited approver-only unmask, hash-chained tamper-evident audit log, partition lease queue with TTL reclaim & idempotent completion, bounded `WorkerRunner` with deterministic `run_coordinated_pool`, CLI `--json` contract, reversible Postgres migrations, Compose stack (18 tests) |
| **W1.5** ClickHouse sink v1 | `crates/sink-clickhouse` | #11 | RAW & LAKE DDL, pure-Rust `FORMAT Native` binary encoder under `ByteBudget`, least-privilege `insert_credentials` vs `commit_credentials`, deterministic `insert_deduplication_token` idempotency, atomic `EXCHANGE TABLES` stage/swap, multi-worker writes verified offline and against live ClickHouse 24.8 (21 tests + 1 Docker `smoke_*`) |
| **W1.6** Governance UI v1 | `ui/` | #15 | React + strict TypeScript + Vite + TanStack Query/Table/Virtual + OpenAPI-generated API types; Screens 1–6 (Connections, virtualized Catalog Explorer, Classification Queue, Policy Editor, Four-Eyes Approvals, Pipelines/Runs & Compliance Report); MSW mocks, 13 Vitest tests + Playwright smoke spec |
| **W1.7 & W1.8** P1 E2E verification & gate sign-off | `crates/unbak-worker/tests/p1_e2e_vertical_slice.rs`, `docs/plan/status.md` | W1.7 (this PR) | Full offline + real-`.bak` + live Docker ClickHouse 24.8 vertical-slice E2E suite proving 0/25 canary leaks, 1-worker vs 4-worker byte-identical Arrow IPC output, FK join preservation, `patient` vs `member` entity domain separation, Selective Mode ≤ 10% chunk reads, and `ByteBudget` clean drain (`in_use == 0`) (2 offline/bak E2E tests + 1 live Docker `smoke_*`) |

### Exit Gate Verification

| Gate Criterion | Result | Evidence |
|---|---|---|
| Full P1 vertical slice (`.bak → classify → keys → policy → de-id → ClickHouse`) passes in CI | **PASS** | `p1_vertical_slice_offline_e2e_zero_leaks_and_4_worker_determinism` (offline CI), `p1_real_bak_to_deid_selective_e2e` (real SQL Server 2022 `p0_xpress.bak`), and `smoke_p1_e2e_bak_deid_clickhouse_docker` (live Docker `clickhouse/clickhouse-server:24.8-alpine` landing all 50 de-identified rows via atomic `EXCHANGE TABLES`) |
| Leak scan finds 0 unapproved PHI in lower-env outputs; FK joins & entity domain separation hold | **PASS** | `CanaryScanner::load_p0()` confirms **0 / 25 planted PHI canaries** survive in classifier `Display`/`Debug`/JSON, `SampleMasker` previews, de-identified Arrow batches, Arrow IPC bytes, ClickHouse HTTP Native wire payloads, or live ClickHouse `JSONEachRow` query results. `PolicyCompiler` rejects `Keep` on `ssn` (`PhiDirect`) in `LowerEnv` and excludes dropped `notes`. All **9 shared `member_id` FK join groups** (41 distinct `member_id`s across 50 patients) are preserved identically; `EntityType::Patient` vs `EntityType::Member` domain separation verified |
| Bounded memory (`ByteBudget`) and 4-worker determinism | **PASS** | `WorkerRunner::run_coordinated_pool` with **4 concurrent workers** produces **100% byte-identical Arrow IPC output** to **1 worker** (`CompareOrder::Exact`), and `ByteBudget` returns to `in_use == 0` across every test and cancellation path |
| Selective mode reads ≤ 10% of compressed chunks | **PASS** | On real SQL Server 2022 `p0_xpress.bak`, `MssqlBakSource` selects `ReadMode::Selective` and decompresses **1 / 59 compressed chunks (1.69% ≤ 10%)** for `dbo.p0_synthetic_patients` |
| Compliance report & governance audit trail generated | **PASS** | `unbak-server` emits hash-chained tamper-evident audit logs, enforces four-eyes policy approvals and RBAC unmasking (`api_rbac`), and `source-mssql-bak` produces `FuzzyBackupReport` page-LSN attribution (`0` dirty pages on quiescent `p0_xpress.bak`) |
| Workspace verification suite green | **PASS** | **200 Rust tests passed** (195 unit/property/integration/E2E + 5 doc-tests) + **3 Docker `smoke_*` tests passed** (`0 failed`) across all 12 workspace crates (`cargo fmt`, `cargo clippy --all-targets --all-features --locked -- -D warnings`, `RUSTDOCFLAGS="-D warnings" cargo doc`, `cargo deny check`, `lychee --offline`, zero internal names) + 13 UI Vitest tests & Playwright smoke spec |

---

## Upcoming Phases

| Phase | Status | Target Scope |
|---|---|---|
| **P2 · Scale-out, Lake Sink & Governance Depth** | **NEXT** | Distributed streaming partitions & 1 TB / 10 TB scale runs, Apache Iceberg sink (`iceberg-rust` + Postgres SQL catalog + DuckDB verification), OIDC auth, Helm chart & OpenTelemetry, ZSTD/differential/encrypted `.bak` support, ClickHouse LAKE mode |
| **P3 · `.bak` Format Depth** | **PLANNED** | `PAGE` compression (column prefix & page dictionary), Columnstore rowgroups, sparse/XML/CLR types, 3DES/AES-128/192 backup encryption, full SQL Server 2017–2025 oracle matrix |
| **P4 · Additional Sources & CDC** | **PLANNED** | `source-postgres`, `source-mysql`, CDC/Change Tracking / logical replication with `ChangeBatch` merge support, Vault/KMS KEK providers |

