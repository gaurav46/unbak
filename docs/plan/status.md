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

## P1 · MVP Vertical Slice — **IN PROGRESS**

Parallel workstreams active on `main`:

- **W1.1 (`mssql-format`)**: `.bak` source v1 — selective IAM/PFS page filtering, `ROW` compression (`CD` records), row-overflow & in-row LOBs, fuzzy-page LSN measurement, bounded streaming channel.
- **W1.2 (`governance`)**: `unbak-keys` (AES-256-GCM envelope encryption), `unbak-policy` (deny-by-default compiler + row predicates), `unbak-deid` (tokenize/FPE, consistent fakes, per-entity date shift, redact/generalize, patient & member entity separation).
- **W1.3 (`governance`)**: `unbak-classify` (HIPAA-18 + secrets packs, SSN/Luhn/NPI/DOB/entropy/JWT/PEM profilers, `SampleMasker`).
- **W1.4 (`control-plane`)**: `unbak-server` (Axum + OpenAPI 3.1 + argon2 RBAC + four-eyes + hash-chained audit + partition lease queue), `unbak-worker`, `unbak-cli`, reversible Postgres migrations, `deploy/docker-compose.yml`.
- **W1.5 (`sink-engineer`)**: ClickHouse sink v1 multi-worker stage & swap hardening (`REPLACE PARTITION`, P1 control-plane integration).
- **W1.6 (`frontend`)**: `ui/` React + TS + Vite + TanStack Query/Table + OpenAPI generated types + Screens 1–6 + MSW + Vitest/Playwright smoke.
- **W1.7 & W1.8**: Full P1 E2E Compose demo, leak scan, and security review gate.
