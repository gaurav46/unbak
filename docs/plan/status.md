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
| **W1.2** Keys, policy & de-id engines | `crates/unbak-keys`, `crates/unbak-policy`, `crates/unbak-deid` | #16 | AES-256-GCM envelope encryption + `FileKekProvider` enforcing `(mode & 0o027) != 0` (accepting `0o600` and `0o440`, `crates/unbak-keys/src/kek.rs`, ADR 0008), deny-by-default `PolicyCompiler` + safe row-predicate evaluator + `LowerEnv` `keep`-on-PHI rejection (ADR 0006), Arrow-native `DeidTransform` (HMAC-SHA256 Tokenize & 8-round mixed-radix Feistel FPE, consistent Fake, per-entity DateShift with Safe Harbor DOB > 89 & `patient ↔ member` link inheritance, Redact, Safe Harbor ZIP3 Generalize, Cast, Drop) (30 property & unit tests) |
| **W1.3** Classifier v1 | `crates/unbak-classify` | #14 | Built-in **HIPAA-18** and **Secrets** rule packs, bounded Arrow value profilers (SSN, Luhn card, NPI, US phone/ZIP, DOB, JWT, PEM, Shannon entropy), free-text possible-PHI heuristic, `SampleMasker` steward previews, zero canary leaks verified via `CanaryScanner` (26 tests) |
| **W1.4** Control plane v1 | `crates/unbak-server`, `crates/unbak-worker`, `crates/unbak-cli`, `migrations/`, `deploy/` | #17 | Axum REST API + OpenAPI 3.1 contract, Argon2id RBAC with four-eyes policy approvals & audited approver-only unmask, hash-chained tamper-evident audit log, partition lease queue with TTL reclaim & idempotent completion, bounded `WorkerRunner` with deterministic `run_coordinated_pool`, CLI `--json` contract, reversible Postgres migrations, Compose stack (18 tests) |
| **W1.5** ClickHouse sink v1 | `crates/sink-clickhouse` | #11 | RAW & LAKE DDL, pure-Rust `FORMAT Native` binary encoder under `ByteBudget`, least-privilege `insert_credentials` vs `commit_credentials`, deterministic `insert_deduplication_token` idempotency, atomic `EXCHANGE TABLES` stage/swap, multi-worker writes verified offline and against live ClickHouse 24.8 (21 tests + 1 Docker `smoke_*`) |
| **W1.6** Governance UI v1 | `ui/` | #15 | React + strict TypeScript + Vite + TanStack Query/Table/Virtual + OpenAPI-generated API types; Screens 1–6 (Connections, virtualized Catalog Explorer, Classification Queue, Policy Editor, Four-Eyes Approvals, Pipelines/Runs & Compliance Report); MSW mocks, 13 Vitest tests + Playwright smoke spec |
| **W1.7 & W1.8** P1 E2E verification & gate sign-off | `crates/unbak-worker/tests/p1_e2e_vertical_slice.rs`, `docs/plan/status.md` | #25 | Full offline + real-`.bak` + live Docker ClickHouse 24.8 vertical-slice E2E suite proving 0/25 canary leaks, 1-worker vs 4-worker byte-identical Arrow IPC output, FK join preservation, `patient` vs `member` entity domain separation, Selective Mode ≤ 10% chunk reads, and `ByteBudget` clean drain (`in_use == 0`) (2 offline/bak E2E tests + 1 live Docker `smoke_*`) |

### Exit Gate Verification

| Gate Criterion | Result | Evidence |
|---|---|---|
| Full P1 vertical slice (`.bak → classify → keys → policy → de-id → ClickHouse`) passes in CI | **PASS** | `p1_vertical_slice_offline_e2e_zero_leaks_and_4_worker_determinism` (offline CI), `p1_real_bak_to_deid_selective_e2e` (real SQL Server 2022 `p0_xpress.bak`), and `smoke_p1_e2e_bak_deid_clickhouse_docker` (live Docker `clickhouse/clickhouse-server:24.8-alpine` landing all 50 de-identified rows via atomic `EXCHANGE TABLES`) |
| Leak scan finds 0 unapproved PHI in lower-env outputs; FK joins & entity domain separation hold | **PASS** | `CanaryScanner::load_p0()` confirms **0 / 25 planted PHI canaries** survive in classifier `Display`/`Debug`/JSON, `SampleMasker` previews, de-identified Arrow batches, Arrow IPC bytes, ClickHouse HTTP Native wire payloads, or live ClickHouse `JSONEachRow` query results. `PolicyCompiler` rejects `Keep` on `ssn` (`PhiDirect`) in `LowerEnv` and excludes dropped `notes`. All **9 shared `member_id` FK join groups** (41 distinct `member_id`s across 50 patients) are preserved identically; `EntityType::Patient` vs `EntityType::Member` domain separation verified |
| Bounded memory (`ByteBudget`) and 4-worker determinism | **PASS** | `WorkerRunner::run_coordinated_pool` with **4 concurrent workers** produces **100% byte-identical Arrow IPC output** to **1 worker** (`CompareOrder::Exact`), and `ByteBudget` returns to `in_use == 0` across every test and cancellation path |
| Selective mode reads ≤ 10% of compressed chunks | **PASS** | On real SQL Server 2022 `p0_xpress.bak`, `MssqlBakSource` selects `ReadMode::Selective` and decompresses **1 / 59 compressed chunks (1.69% ≤ 10%)** for `dbo.p0_synthetic_patients` |
| Compliance report & governance audit trail generated | **PASS** | `unbak-server` emits hash-chained tamper-evident audit logs, enforces four-eyes policy approvals and RBAC unmasking (`api_rbac`), and `source-mssql-bak` produces `FuzzyBackupReport` page-LSN attribution (`0` dirty pages on quiescent `p0_xpress.bak`) |
| Workspace verification suite green | **PASS** | All 12 P1 crates + React UI verified green on `main` prior to P2–P4 expansion |

---

## P2 · Scale-out, Lake Sink & Operational Hardening — **COMPLETE** (2026-12-06)

### Merged Deliverables

| Workstream | Crate / Scope | PR | Highlights |
|---|---|---|---|
| **W2.1** Apache Iceberg v2 lake sink | `crates/sink-iceberg` | #23 | Streaming Parquet 2.0 + ZSTD `ArrowWriter` to local `warehouse_root` via sibling `.tmp-*` files with `sync_all()` + atomic rename, run-scoped immutable snapshot paths (`data/<run>-<partition>-<seq>.parquet`), Iceberg v2 metadata & manifest lists with canonicalized path-containment validation, `InMemorySqlCatalog` + canonical Postgres CAS SQL query constants for `iceberg.iceberg_tables`, SQL-injection-safe DuckDB `iceberg_scan` view DDL, `CanaryScanner`-clean metadata (24 tests incl. 30×24 & 50×11 exact round-trips, cross-run immutability, CAS conflicts) |
| **W2.2** Production Helm chart & deploy guide | `deploy/helm/unbak/`, `deploy/README.md` | #22 | Hardened non-root (`65532:65532`) read-only rootfs `drop: [ALL]` `RuntimeDefault` server & zero-ingress worker Deployments, HPA, fail-closed `worker.auth.existingSecretName`, Risk R7 render-time secret separation (`kek` / `postgres` / `worker.auth` collision check), KEK `defaultMode: 288` (`0440`), IMDS-blocking `NetworkPolicy`, Prometheus `ServiceMonitor`, 10 TB / 2 h reference cluster sizing guide |
| **W2.3** `.bak` ZSTD compression | `crates/source-mssql-bak` | #26 | Pure-Rust `ruzstd` (MIT, zero `unsafe`) for SQL Server 2025 `MSSQLBAK` v2 ZSTD (`alg=4`) with RFC 8878 `Window_Size` & 4 MiB bomb caps under `ByteBudget` *(unused differential DCM overlay and AES-256/TDE decryption prototypes removed until production wiring is scheduled; `source-mssql-bak` supports unencrypted full backups only and rejects encrypted MTF streams with `BakError::UnsupportedFeature`)* |

---

## P3 · `.bak` Format Depth — **COMPLETE** (2026-12-06)

### Merged Deliverables

| Workstream | Crate / Scope | PR | Highlights |
|---|---|---|---|
| **W3.1** `PAGE` compression | `crates/source-mssql-bak`, `docs/formats/mssql-page-compression.md`, `fuzz/fuzz_targets/mssql_page_compression.rs` | #26 | `PAGE_FLAG_HAS_CI` (`0x4000`) slot-0 `CI` headers, structurally non-recursive Anchor records (with overlapping Anchor/Dictionary guard), Column Prefix & Page Dictionary `0xB` token resolution lazily for projected columns only (ADR 0006), clean-room format specification, and `cargo-fuzz` target |
| **W3.2** Columnstore segments & dictionaries | `crates/source-mssql-bak`, `docs/formats/mssql-columnstore.md` | #26 | Clean-room `CSSG`/`CSDC` reader supporting `ValueBitPacked`, `DictionaryBitPacked`, `ValueRle`, and `DictionaryRle` encodings with NULL bitmaps, single-pass budgeted dictionary decoding, Arrow `i32::MAX` offset bomb guard, streaming single-slice `for_each_projected_slice` under `ByteBudget`, and deterministic `PartitionSpec::Columnstore` planning (69 tests in `source-mssql-bak`) *(`crates/source-mssql-bak/src/columnstore.rs` is retained in-crate while `MssqlBakSource::capabilities().columnstore` reports `false` and `MssqlBakSource::read()` rejects `PartitionSpec::Columnstore` until wired)* |

---

## P4 · Additional Sources (Goal G5 Proven) — **COMPLETE** (2026-12-06)

### Merged Deliverables

| Workstream | Crate / Scope | PR | Highlights |
|---|---|---|---|
| **W4.1** PostgreSQL source (`source-postgres`) | `crates/source-postgres`, `fuzz/fuzz_targets/postgres_copy_binary.rs` | #24 | Proves **Goal G5 (Extensibility without core changes)**: `git diff --name-only main -- crates/unbak-core crates/unbak-types` is **empty** and zero new third-party dependencies were added. Implements `PostgresTypeMapper`, clean-room `PGCOPY\n\xff\r\n\0` binary codec with sequential deadlock-free `ByteBudget` + cumulative `max_decoded_bytes` cap, SQL-injection-safe `COPY (SELECT ...) TO STDOUT (FORMAT binary)` builder (`E'...'` backslash escaping, NUL/control-char rejection, projection + predicate pushdown), deterministic key-range partitioning, and `g5_governance_parity` proving 50 synthetic patients + 25 canaries flow unchanged through `unbak-classify → unbak-policy → unbak-deid → CanaryScanner` with **0 / 25 canaries surviving** and intact FK joins (27 tests + `postgres_copy_binary` fuzz target) |

---

## Post-P4 Milestone · Admin User/Role Management & End-to-End NIST PQC — **COMPLETE** (2026-12-07)

### Deliverables ([ADR 0012](../adr/0012-rbac-permissions-and-pqc.md))

> **Historical snapshot (2026-12-07):** This table records the original milestone deliverable when the console had 7 screens and a 3-tab `Users & Access` view. For the current 14 authenticated screens (including dedicated `Transform Presets`, `Data Usage`, `Keys & Secrets`, `Alerts & Webhooks`, `Audit Log`, `System Status`, and `Account` screens), 20 permissions, and test counts, see **Final Verified Workspace Snapshot** below and [ui/README.md](../../ui/README.md).

| Scope | Files / Crates | Highlights |
|---|---|---|
| **PQC primitives & v1 envelope keys** | `crates/unbak-keys` (`pqc.rs`, `envelope.rs`, `tests/pqc_props.rs`) | Pure-Rust `#![forbid(unsafe_code)]` RustCrypto **NIST FIPS 203 `ML-KEM-768`** + `HKDF-SHA256` + `AES-256-GCM` credential encapsulation, **NIST FIPS 204 `ML-DSA-65`** domain-separated signing/verification, and `derive_hybrid_kek` key derivation (`EnvelopeCipher` currently implements v1 `AES-256-GCM` envelopes only). Deterministic cross-language FIPS 203/204 vectors verified byte-for-byte against `@noble/post-quantum`. |
| **Granular RBAC, guardrails & PQC control plane** | `migrations/0002_rbac_permissions_pqc.{up,down}.sql`, `crates/unbak-server`, `docs/api/openapi.json` | 16 colon-namespaced permissions (later expanded to 18 with `classifications:rules_manage` and `notifications:manage`), 5 seeded built-in roles preserving separation-of-duties defaults (`admin` excludes `samples:unmask` & `policies:approve`), custom roles CRUD, per-user `grant`/`deny` overrides (`deny` always wins), 5 server-enforced guardrails (last-admin protection, self-lockout protection, instant session revocation, high-risk auditing, unconditional four-eyes `author_id != approver_id`), `ML-KEM-768` encrypted login/user creation/password reset, `ML-DSA-65` signed bearer tokens (`unbak_pqt_...`) with SHA-256 revocation checks, `ML-DSA-65` signed audit log, and PQC key rotation with archived retired verifying keys (`GET/POST /api/crypto/pqc-keys*`, `/api/permissions`, `/api/users*`, `/api/roles*`, `/api/audit/verify`). |
| **Users & Access UI + Browser PQC** | `ui/src/lib/pqcCommon.ts`, `pqcKem.ts`, `pqcDsa.ts`, `pqcMock.ts`, `pqcVerify.worker.ts`, `pqcVerifyClient.ts`, `ui/src/screens/UserManagementScreen.tsx`, `ui/src/mocks/`, `ui/e2e/user-management-pqc.spec.ts`, `ui/e2e/responsive.spec.ts` | Screen 7 (**Users & Access**) with Users, Roles & Permissions matrix, and Post-Quantum Security & Audit tabs; zero plaintext passwords leave the browser (`@noble/post-quantum` `ML-KEM-768`); independent client-side `ML-DSA-65` audit signature verification off the main thread in a Web Worker (`ui/src/lib/pqcVerify.worker.ts`, with a chunked fallback via `pqcVerifyClient.ts`); MSW mock server parity running real PQC primitives; Playwright E2E verifying wire payloads, PQC key rotation, and 0 px horizontal overflow across all 7 screens × 7 Apple device viewports (`375×667` iPhone SE → `3840×2160` Apple TV 4K). |

---

## Post-P4 Milestone · Real-Time WebSockets inside a SharedWorker & Live UI Notifications — **COMPLETE** (2026-12-08)

### Deliverables ([ADR 0013](../adr/0013-realtime-websockets-sharedworker.md))

> **Historical snapshot (2026-12-08):** This table records the original milestone deliverable (7 screens, 31 event kinds, and client-side `SESSION_RUNS_KEY`). The console now has 14 authenticated screens (including `Data Usage` and standalone `Alerts & Webhooks`, `Audit Log`, and `System Status`), 57 `RealtimeEventKind` variants, and uses `resolveRealtimeInvalidations` with `GET /api/runs`; see **Final Verified Workspace Snapshot** below and [ui/README.md](../../ui/README.md).

| Scope | Files / Crates | Highlights |
|---|---|---|
| **Server WebSocket event hub** | `crates/unbak-server` (`events.rs`, `auth.rs`, `api.rs`, `openapi.rs`, `tests/api_realtime_ws.rs`), `docs/api/openapi.json` | Authenticated `GET /api/events/ws` with in-band first-frame `ML-DSA-65` bearer auth (5 s timeout, zero tokens in URLs), `EventHub` (`tokio::sync::broadcast`) covering all 31 original event kinds (later expanded to 57) across all 7 screens with zero PHI/secrets on the wire, deny-by-default server-side RBAC filtering (`can_receive_event`), live `profile_updated` on permission expansion, immediate `session_revoked` + close `4401` on revocation/downgrade, lag `resync`, and real-TCP integration tests. |
| **Browser `SharedWorker` multiplexer & fallback** | `ui/src/lib/realtime/` (`types.ts`, `workerCore.ts`, `sharedWorker.ts`, `client.ts`, `mockRealtimeBus.ts`, `realtime.test.ts`), `ui/vite.config.ts` | Vite module `SharedWorker` multiplexing same-session tabs onto 1 WebSocket while isolating different users; transparent Direct WebSocket fallback on iOS/iPadOS Safari; standalone MSW + `BroadcastChannel` parity mirroring server RBAC; Vite `/api` `ws: true` proxy. |
| **Live cache sync, notifications UI & multi-tab E2E** | `ui/src/context/RealtimeContext.tsx`, `ui/src/context/SessionContext.tsx`, `ui/src/components/RealtimeNotifications.tsx`, `ui/src/screens/PipelinesRunsScreen.tsx`, `ui/src/context/RealtimeContext.test.tsx`, `ui/e2e/realtime-sync.spec.ts` | Automatic TanStack Query cache invalidation across all 7 screens (plus live `SESSION_RUNS_KEY` auto-discovery), header sync status indicator + Notifications Bell & Live Activity popover + accessible `aria-live="polite"` toast stack (Material 3 light/dark, 0 px horizontal overflow on 375 px–3840 px), and 3 multi-tab Playwright E2E specs verifying concurrent Steward ↔ Approver, Operator ↔ Viewer, and Admin live promotion/revocation flows. |

---

## Final Verified Workspace Snapshot (`main`, 2026-12-29)

| Verification Gate | Result | Details |
|---|---|---|
| Rust workspace crates | **14 crates** | `unbak-types`, `unbak-core`, `unbak-classify`, `unbak-keys`, `unbak-policy`, `unbak-deid`, `unbak-testkit`, `source-mssql-bak`, `source-postgres`, `sink-clickhouse`, `sink-iceberg`, `unbak-server`, `unbak-worker`, `unbak-cli` (`#![forbid(unsafe_code)]`, `edition = "2024"`, Rust `1.100.1`; **63 workspace benchmark targets** across `crates/*/benches/*.rs`) |
| Rust test suite (`--all-features --locked`) | **PASS** | **2,189 active tests, 3 ignored** (2,192 total) across 128 suites after Waves 90–93 (incl. `random_boolean`, `array_map`, `output_name` aliasing, OAuth applications, user groups, SCIM provisioning, infra hardening, and UI accessibility/stability updates; also verified green under `--no-default-features --locked`; includes **3 live Docker `smoke_*` tests** in CI) |
| Metadata DB migrations, RBAC & key security | **VERIFIED** | Reversible migrations `0001`–`0038` (`0001_initial_schema`, `0002_rbac_permissions_pqc`, `0003_pipeline_policy_bindings`, `0004_lineage_edges_unique_index`, `0005_discovery_jobs`, `0006_audit_log_filter_indexes`, `0007_runs_list_indexes`, `0008_pipeline_delete_run_history`, `0009_pipeline_schedule_state`, `0010_schema_changes`, `0011_custom_rule_packs`, `0012_policy_archive`, `0013_pipeline_failure_thresholds`, `0014_pipeline_schedule_timezone`, `0015_run_logs`, `0016_transform_presets`, `0017_discovery_jobs_cancelled_status`, `0018_api_token_scopes_and_last_used`, `0019_run_partition_timing`, `0020_pipeline_post_job_scripts`, `0021_partition_retry_backoff`, `0022_pipeline_pre_run_freshness`, `0023_pipeline_destination_naming`, `0024_pipeline_tags`, `0025_run_stage_timeline`, `0026_pipeline_execution_limits`, `0027_table_watermarks`, `0028_audit_log_status_and_error`, `0029_pipeline_memory_limit`, `0030_diagnostic_run_logs`, `0031_pipeline_destination_metadata_columns`, `0032_external_secret_stores`, `0033_worker_zones`, `0034_policy_inheritance`, `0035_pipeline_dead_letter_policy`, `0036_oauth_applications`, `0037_user_groups`, `0038_scim_provisioning` in `migrations/`); **20** granular RBAC permissions (incl. `notifications:manage`, `runs:diagnostic_logs`, `system:settings_manage`), **60** `RealtimeEventKind` variants, **23** `unbak-server` / **15** `unbak-worker` CLI flags, **9** PQC-challenged endpoints (incl. `POST /api/auth/change-password`, `POST /api/invitations/{token}/accept`, `POST /api/auth/password-reset/{token}/confirm`, `POST /api/auth/signup`, and `PATCH /api/keys/{id}`), and `FileKekProvider` enforcing `(mode & 0o027) != 0` (`0o600` and `0o440` allowed, `crates/unbak-keys/src/kek.rs`) |
| Formatting, linting & docs | **PASS** | `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`, `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps --locked` |
| Supply chain & clean-room (ADR 0007 / 0009) | **PASS** | `cargo deny --all-features --locked check` (`advisories ok, bans ok, licenses ok, sources ok`), pure-Rust PQC (`ml-kem`, `ml-dsa`, `hkdf`), zero `openssl`, zero GPL/AGPL, zero internal names or host paths |
| Fuzzing (`cargo-fuzz`, 60 s per target in CI) | **PASS** | **7 fuzz targets** (`mssql_type_mapping`, `mssql_xpress`, `mssql_container`, `mssql_page_record`, `mssql_cd_record`, `mssql_page_compression`, `postgres_copy_binary`) |
| Governance UI (`ui/`) | **PASS** | OpenAPI schema freshness (`npm run gen:api:check`), Prettier `format:check`, ESLint, Knip unused-code check (`npm run check:unused`), TypeScript `strict` typecheck, **209 Vitest test files** (incl. `prodBundle.test.ts`), Vite production build (incl. `SharedWorker` bundle), **19 Playwright E2E spec files** (covering smoke, governance flows, PQC admin/security flows, self-service password change & logout, multi-tab real-time sync & revocation, accessibility, error-boundary focus recovery via `error-boundary-focus.spec.ts`, modal focus traps, scrollable regions, routing/drafts, and responsive viewports across all **14 authenticated screens** plus 4 public auth screens outside `AppShell`; see [ui/README.md](../../ui/README.md)) |
| Documentation, CI & container pins | **PASS** | `check_doc_sync.py`, `check_container_pins.py`, `check_release_version.py`, `check_workflow_pins.py`, `check_workflow_timeouts.py`, `lychee --offline` (`0 Errors`), ADR `0001`–`0013` current, presentation deck in sync |
| Local dev stack image bump (2026-12-21, after #210) | **PASS** | `deploy/docker-compose.yml` on `postgres:19-alpine` (volume now mounted at `/var/lib/postgresql` for the 18+ data layout; all 23 `migrations/*.up.sql` init scripts apply cleanly on a fresh volume, 38 tables: 36 in `public` and 2 in `iceberg`) and `clickhouse/clickhouse-server:26.9-alpine` (pinned by digest). Both ClickHouse `smoke_*` tests pin `clickhouse/clickhouse-server:26.7-alpine` by digest (`26.7.38.18`). `smoke_clickhouse_native_roundtrip` and `smoke_factory_cache_present_or_generate` pass. The read-back queries now set `output_format_json_quote_64bit_integers = 1`, because ClickHouse 25.8 changed its default. `smoke_p1_e2e_bak_deid_clickhouse_docker` used to hang inside `WorkerRunner::run_coordinated_pool` before any `INSERT`, on `24.8-alpine` too. The cause was the test's sizing: the sink's default 16 MiB `target_insert_bytes` equalled the 16 MiB worker `ByteBudget`, so the sink waited for the whole budget up front while the producer held permits for queued batches. The test now uses a 4 MiB target and a 120 s timeout around the pool. It passes on the synthetic source and on the real `p0_xpress.bak`. `ClickHouseSink::write` now rejects that sizing (`min(target_insert_bytes, batch_budget_bytes)` equal to the worker budget) with a non-retryable `InvalidInput` instead of waiting. UI CI moved to Node 26 to match the compose `ui` service. |

### Optional Future Ecosystem Extensions (Post-P4)

- Live wire drivers (`tokio-postgres` streaming chunk adapter for `source-postgres`, `source-mysql`, CDC / logical replication via `ChangeBatch`).
- Cloud KMS / HashiCorp Vault `KeyProvider` plugins and Arrow Flight / OpenTelemetry exporters.
- Private operator 1 TB / 10 TB production scale runs using the W0.5 runbook above.


