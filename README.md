# unbak

**Open-source data intelligence & governed extraction platform** built in Rust and Apache Arrow: reads SQL Server `.bak` backups directly — **without SQL Server and without a restore** — alongside PostgreSQL sources, classifies sensitive data, enforces human-approved de-identification policies, and streams governed datasets into **ClickHouse** and **Apache Iceberg**.

> **Status:** Pre-release. All planned phases (**P0–P4**) are implemented and verified on `main` (see [docs/plan/status.md](docs/plan/status.md)); there is no packaged release yet.

---

## Why unbak?

- **Direct clean-room `.bak` decoding (no SQL Server required):** Decodes MTF 1.0 & `MSSQLBAK` v2 containers, `[MS-XCA]` XPRESS, SQL Server 2025 ZSTD (`ruzstd`), `ROW` & `PAGE` compression, and row-overflow/LOB chains directly into Apache Arrow batches at **313 MB/s E2E per core** (**2,540 / 2,540 cells byte-exact** vs SQL Server 2022 restore oracles); Columnstore segment decoding is retained in-crate and not yet wired into `MssqlBakSource`.
- **Selective I/O:** Reads only the pages and compressed chunks needed for selected tables (`IAM`/`PFS` + seek index — measured **1.7% of compressed chunks** on factory backups, vs ≤ 10% target) with mandatory projection pushdown so unselected columns and LOBs are never decoded.
- **Flat, bounded memory:** Every worker enforces a single FIFO-fair `ByteBudget` (`--memory-limit-bytes`) across decompression, record decoding, Arrow builders, and sink writes, scaling horizontally across stateless workers to sustain **10 TB in ≤ 2 hours** ([ADR 0010](docs/adr/0010-distributed-runs.md)).
- **Deny-by-default governance, granular RBAC & NIST Post-Quantum Cryptography:** Built-in HIPAA-18 and Secrets classifiers (plus custom rule packs), masked steward review, **four-eyes policy approval**, lower-environment guards on `phi.direct` / `free_text_possible_phi` / `secret` (forbidding `keep`, `cast`, `generalize`, `noise`, `find_and_replace`, `event_timestamps`, `keep_last > 4` on PHI, non-DP `categorical`/`continuous` on PHI — allowing DP `categorical` with `dp_min_category_count >= 15`, `dp_epsilon <= 2.0` and DP `continuous` with `min_partition_size >= 25`, `epsilon <= 2.0` on PHI while unconditionally forbidding `redact`, `categorical`, and `continuous` on `secret` — and validating `json_mask`, `xml_mask`, `html_mask`, `csv_mask`, and `regex_mask` fallbacks and leaf rules), **21 granular permissions** with custom roles & `deny`-wins per-user overrides, **end-to-end NIST FIPS 203 (`ML-KEM-768`) + FIPS 204 (`ML-DSA-65`)** credential transport, signed bearer tokens, browser-verifiable audit logs, and v1 `AES-256-GCM` envelope-encrypted keys ([ADR 0012](docs/adr/0012-rbac-permissions-and-pqc.md)), deterministic HMAC/FPE tokenization preserving cross-table FK joins, per-entity date shifting, realistic fakes (with linked `link_group` personas), path- and index-targeted JSON/XML/HTML/CSV semi-structured masking, Safe Harbor ZIP3 generalization, FK-graph subsetting with policy-scoped `virtual_foreign_keys`, and immutable per-run compliance reports with column lineage.
- **Modular sources & sinks (Goal G5):** Adding a new source or sink is a single crate implementing frozen v0 traits ([ADR 0011](docs/adr/0011-trait-contracts-v0.md)) with zero edits to `unbak-core` or `unbak-types` — proven by `crates/source-postgres`.
- **Memory-safe & clean-room:** `#![forbid(unsafe_code)]` across all 14 Rust workspace crates, pure-Rust classical & post-quantum crypto + compression (zero `openssl`, zero GPL/AGPL dependencies — [ADR 0007](docs/adr/0007-clean-room-licensing.md)), and **7 `cargo-fuzz` targets** running in CI.

---

## Application Walkthrough (Video)

Watch the full end-to-end walkthrough of the React + TypeScript + Vite Governance Console ([ui/](ui/README.md)) — **Data Steward → Approver (Four-Eyes) → Operator → Committed Run & Compliance Report** — recorded directly from the running application against synthetic demo fixtures (zero real PHI/PII):

https://github.com/user-attachments/assets/b380ece3-28f2-493b-baa6-6d3d5c76b6f5

**[▶ Download `docs/video/unbak-user-guide.mp4` (1080p H.264 MP4 · 1m 50s · 6.5 MB)](docs/video/unbak-user-guide.mp4)**

| Timestamp | Screen / Workflow | What's Shown |
|---|---|---|
| `0:00` | **Intro** | Direct `.bak` & PostgreSQL extraction without SQL Server |
| `0:11` | **Connections & Snapshots** | Registered `mssql-bak` / `postgres` sources, ClickHouse / Iceberg sinks, and full + differential `.bak` snapshots |
| `0:18` | **Catalog Explorer** | Virtualized 1,040-column grid (`WideClinicalRegistry`) with live column filtering & unsupported type flags |
| `0:27` | **Classification Queue** | HIPAA-18 & Secrets detector scores, server-masked samples (`***-**-4821`), steward accept |
| `0:35` | **Policy Editor** | Deny-by-default table/column allow-list, `patient`/`member` entity bindings, `tokenize`/`date_shift`/`null` transforms, row rules *(current UI also supports `json_mask`/`xml_mask`, `fake` `link_group`, and `virtual_foreign_keys`)* |
| `0:43` | **Light, Dark & System Themes** | Material 3 light (default) and dark themes, switchable from the header |
| `0:56` | **Approvals (Four-Eyes)** | Server-enforced dual control blocking self-approval, V2 → V3 policy diff, peer sign-off with audit comment |
| `1:19` | **Pipelines, Runs & Compliance** | Selective-mode dry-run plan, 4-partition distributed run to atomic commit, immutable Compliance Report (`Canary leak scan: passed`) & Column Lineage |
| `1:43` | **Quickstart** | Clone, test, and run commands |

<details>
<summary>Light, Dark and System Themes</summary>

The console uses a Material 3 theme seeded from teal. It opens in light mode; the Light / Dark / System switch in the header (and on the sign-in screen) changes it, and the choice is remembered in the browser.

![Classification Queue in the dark theme](docs/screenshots/08-dark-theme.png)

</details>

---

## Architecture

```text
               ┌───────────────────────── Control plane (unbak-server, Axum) ─────────────────────────┐
  React UI ───▶│ REST + OpenAPI │ catalog │ classification │ policies+approvals │ run planner │ audit │
  CLI ────────▶│        Postgres: metadata · encrypted keys · job/partition queue · Iceberg SQL catalog │
               └───────────────────────────────▲──────────────────────────────────────────────────────┘
                                               │ lease partitions, heartbeat, report stats/lineage
                      ┌────────────────────────┼────────────────────────┐
                      ▼                        ▼                        ▼
               ┌────────────┐           ┌────────────┐           ┌────────────┐
               │  worker 1  │           │  worker 2  │    …      │  worker N  │  sandboxed, zero-ingress
               │ Source ─▶ Select ─▶ De-id ─▶ Sink  (Arrow batches, per-worker ByteBudget)   │
               └────────────┘           └────────────┘           └────────────┘
                      │  range reads                                  │ parallel writes
   .bak / Postgres ───┘                                               └──▶ ClickHouse (stage + EXCHANGE)
                                                                           Apache Iceberg (Parquet/ZSTD + CAS)
```

> **Current runtime status:** The diagram above shows the target platform architecture. Today, `unbak-server` keeps its state in memory via `InMemoryStore` (data is lost on restart; Postgres-backed control-plane persistence is not yet wired up), and the standalone `unbak-worker` binary runs a no-op partition lease handler that acknowledges leased partitions with `noop-<id>` manifests and zero rows (the full decode → de-id → sink pipeline is exercised in `crates/unbak-worker/tests/`). See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for current local runtime details.

### Worker Pipeline
`range read → decompress (XPRESS / ZSTD) → page route → record decode (columnstore unwired in MssqlBakSource) → Arrow batch → select / filter → de-id → encode (ClickHouse Native / Parquet ZSTD) → parallel write → single coordinator commit`

### Key Design Guarantees
- **Data/control-plane isolation:** Raw row data never streams through `unbak-server`; workers open zero inbound ports and pull leases over outbound HTTPS.
- **Granular RBAC, custom roles & four-eyes ([ADR 0012](docs/adr/0012-rbac-permissions-and-pqc.md)):** 21 colon-namespaced permissions, 5 seeded built-in roles (`viewer`, `data_steward`, `approver`, `operator`, `admin`), admin-managed custom roles, per-user `grant`/`deny` overrides (`deny` always wins), self-lockout / last-admin / instant session-revocation guardrails, and unconditional four-eyes enforcement (`author_id != approver_id`).
- **End-to-end NIST Post-Quantum Cryptography ([ADR 0012](docs/adr/0012-rbac-permissions-and-pqc.md)):** Browser-to-server `FIPS 203 ML-KEM-768 + HKDF-SHA256 + AES-256-GCM` credential encapsulation (zero plaintext passwords leave the browser), `FIPS 204 ML-DSA-65` signed bearer tokens (`unbak_pqt_...`) with SHA-256 revocation checks, and `SHA-256` hash-chained + `ML-DSA-65` signed audit logs verifiable independently in the browser.
- **Real-time multi-user sync & live notifications ([ADR 0013](docs/adr/0013-realtime-websockets-sharedworker.md)):** `GET /api/events/ws` streams RBAC-filtered, metadata-only control-plane events using in-band first-frame `ML-DSA-65` authentication (zero tokens in URLs), multiplexed inside a browser `SharedWorker` (`1` socket per signed-in user across tabs, with automatic direct-WebSocket fallback on iOS Safari), keeping all 14 authenticated screens updated live ([ui/README.md](ui/README.md)) with instant remote session revocation (`4401`) and live permission expansion (`profile_updated`).
- **Key management ([ADR 0008](docs/adr/0008-keys-in-metadata-db.md)):** Tokenization, fake-seed, and date-shift DEKs (and DB-stored connector credentials) are stored envelope-encrypted (v1 `AES-256-GCM`) in the metadata DB, wrapped by an external KEK mounted read-only (`UNBAK_KEK_FILE`) from an isolated secret store; connector credentials may also reference external secret stores (AWS Secrets Manager, Google Cloud Secret Manager, Azure Key Vault, HashiCorp Vault) via `crates/unbak-keys/src/external.rs` without storing ciphertext in the metadata DB.
- **Deterministic, idempotent loads:** Partition boundaries depend only on source data; 4 concurrent workers produce byte-identical output to 1 worker. ClickHouse uses deduplication tokens + atomic `EXCHANGE TABLES`; Iceberg uses run-scoped immutable Parquet files + compare-and-swap SQL catalog commits + DuckDB `iceberg_scan` views.

---

## Repository Layout

| Path | Purpose |
|---|---|
| [crates/unbak-types](crates/unbak-types/README.md) | 20 canonical `LogicalType`s (including 1D `List`), Arrow schema mapping, `TypeMapper` trait & `MssqlTypeMapper` |
| [crates/unbak-core](crates/unbak-core/README.md) | Frozen v0 traits (`Source`, `Sink`, `Transform`, `TypeMapper`, `KeyProvider`), FIFO `ByteBudget`, `SecretBytes`, `Projection`, `PartitionId` |
| [crates/source-mssql-bak](crates/source-mssql-bak/README.md) | Clean-room SQL Server `.bak` decoder (MTF/MSSQLBAK v2, XPRESS, ZSTD, `ROW`/`PAGE` compression, LOBs, Selective `IAM`/`PFS`, fuzzy LSN; Columnstore decoder retained in-crate, unwired in `MssqlBakSource`) |
| [crates/source-postgres](crates/source-postgres/README.md) | PostgreSQL `COPY ... FORMAT binary` (`PGCOPY`) source, logical replication WAL CDC (`wal_cdc.rs`, `pgoutput` with LSN checkpoints), type mapper, SQL-injection-safe pushdown, key-range partitions (proves Goal G5 with zero core edits) |
| [crates/sink-clickhouse](crates/sink-clickhouse/README.md) | Pure-Rust ClickHouse `FORMAT Native` encoder, RAW & LAKE DDL, least-privilege insert vs commit credentials, dedup tokens, atomic `EXCHANGE TABLES` |
| [crates/sink-iceberg](crates/sink-iceberg/README.md) | Apache Iceberg v2 sink with streaming Parquet 2.0 + ZSTD writes to local `warehouse_root`, run-scoped immutable snapshots, `InMemorySqlCatalog` + canonical Postgres CAS SQL queries, and DuckDB `iceberg_scan` views |
| [crates/unbak-classify](crates/unbak-classify/README.md) | HIPAA-18 & Secrets rule packs (plus custom rule packs), bounded value profilers (SSN, Luhn, NPI, DOB, entropy, JWT/PEM, free-text), and `SampleMasker` |
| [crates/unbak-keys](crates/unbak-keys/README.md) | v1 `AES-256-GCM` envelope encryption, `FileKekProvider` (`0o600`/`0o440`), external secret store references (`external.rs`: AWS Secrets Manager, Google Cloud Secret Manager, Azure Key Vault, HashiCorp Vault), pure-Rust NIST FIPS 203 `ML-KEM-768` & FIPS 204 `ML-DSA-65` |
| [crates/unbak-policy](crates/unbak-policy/README.md) | Deny-by-default policy compiler, bounded `RowPredicate`, `JsonPath`/`XPath` (`path.rs`), `constant_literal.rs`, `template.rs`, and `algebraic.rs` parsers, all 33 `ColumnRule` variants (including `character_substitution`, `integer_key`, `html_mask`, `csv_mask`, `find_and_replace`, `random_boolean`, `random_timestamp`, `algebraic`, `cross_table_sum`, `event_timestamps`, `continuous`, `geo`, `array_map`, and differential privacy `categorical`/`continuous` modes), `output_name` column aliasing, linked `fake` groups, `virtual_foreign_keys` subsetting & cross-table sum waves, WAL CDC config, lower-env guardrails on `phi.direct`/`free_text_possible_phi`/`secret` |
| [crates/unbak-deid](crates/unbak-deid/README.md) | Arrow-native de-identification (23 techniques): domain-separated HMAC & mixed-radix Feistel FPE tokenization, bijective `integer_key` cycle-walking Feistel FPE, consistent & `link_group`-linked fakes (22 kinds), per-entity date shifting, Safe Harbor ZIP3 generalization, redaction, `character_scramble`, keyed monoalphabetic `character_substitution`, JSON/XML/HTML/CSV semi-structured masking, `regex_mask`, `find_and_replace`, numeric `noise`, typed `constant`, `categorical` (with differential privacy) / `custom_categorical` sampling, `sequential_integer`, `random_number`, `random_boolean`, `random_timestamp`, `continuous` Gaussian synthesis (with DP), `template`, `algebraic`, `event_timestamps`, two-pass density-aware `geo` synthesis, and element-wise `array_map` |
| [crates/unbak-server](crates/unbak-server/README.md) | Axum REST & WebSocket (`/api/events/ws`) API + OpenAPI 3.1 (`docs/api/openapi.json`), granular 21-permission RBAC, user/role management, `ML-KEM-768` auth, OIDC SSO (`oidc.rs`), self-service signup, `ML-DSA-65` tokens & audit log, policy validation & stateless previews (including `json_mask`/`xml_mask`/`html_mask`/`csv_mask`, `find_and_replace`, `algebraic`, `cross_table_sum`, `event_timestamps`, `continuous`, `geo`, DP `categorical`/`continuous`, `link_group`, `virtual_foreign_keys`, `output_name`), multi-schedule IANA-timezone cron scheduler, schema drift gates, four-eyes approvals, outbound alert webhooks, partition & probe lease queues, Prometheus metrics listener (`metrics.rs`) |
| [crates/unbak-worker](crates/unbak-worker/README.md) | Bounded `WorkerRunner`, partition lease loop, Prometheus metrics listener (`metrics.rs`), multi-worker determinism & full vertical-slice E2E suite |
| [crates/unbak-cli](crates/unbak-cli/README.md) | `unbak` CLI (`catalog`, `plan`, `run`, `verify`, `lake views`, `openapi`, plus remote server commands `auth`, `connections`, `sinks`, `policies`, `pipelines`, `runs`, `keys`, `system`, `mcp`) with stable `--json` v1 contract |
| [crates/unbak-testkit](crates/unbak-testkit/README.md) | Synthetic backup factory driver, Arrow IPC oracle diffing, and fail-closed `CanaryScanner` |
| [ui/](ui/README.md) | React 19 + strict TypeScript + Vite 8 + Tailwind v4 Governance Console (14 authenticated screens + 4 public auth screens: `LoginScreen`, `InviteActivationScreen`, `PasswordResetScreen`, `OidcCallbackScreen`; `SharedWorker` WebSocket live sync & notifications, browser `ML-KEM-768` & `ML-DSA-65` — see [ui/README.md](ui/README.md)) |
| [migrations/](migrations/0001_initial_schema.up.sql) | Reversible Postgres schema (`0001_initial_schema`: core metadata, leases, append-only audit, Iceberg catalog; `0002_rbac_permissions_pqc`: granular RBAC, custom roles, PQC keys & signatures; `0003_pipeline_policy_bindings`: pipeline-to-policy binding constraints; `0004_lineage_edges_unique_index`: deduplicated per-run column lineage uniqueness; `0005_discovery_jobs`: async snapshot discovery job queue; `0006_audit_log_filter_indexes`: B-tree filter indexes on `audit_log`; `0007_runs_list_indexes`: composite runs list indexes; `0008_pipeline_delete_run_history`: nullable `runs.pipeline_id` preserving run history on pipeline deletion; `0009_pipeline_schedule_state`: UTC cron schedule state; `0010_schema_changes`: schema drift change records; `0011_custom_rule_packs`: custom classification rule packs; `0012_policy_archive`: soft-archive metadata (`archived_at`, `archived_by`) on `policies`; `0013_pipeline_failure_thresholds`: consecutive failure streak tracking, auto-disable metadata, and warning/auto-pause thresholds on `pipelines`; `0014_pipeline_schedule_timezone`: optional IANA `schedule_timezone` column on `pipelines`; `0015_run_logs`: `run_log_meta` and `run_logs` tables for bounded per-run structured execution logs; `0016_transform_presets`: `transform_presets` table for workspace-scoped custom column transform presets; `0017_discovery_jobs_cancelled_status`: allows `cancelled` as a terminal status on `discovery_jobs`; `0018_api_token_scopes_and_last_used`: permission-subset `scopes` and throttled `last_used_at` on `api_tokens`; `0019_run_partition_timing`: adds nullable `started_at` and `finished_at` timestamps on `run_partitions`; `0020_pipeline_post_job_scripts`: `post_job_scripts` on `pipelines`, `post_job` run status, `data_committed` flag, and `run_post_job_executions` table; `0021_partition_retry_backoff`: per-pipeline retry policy columns and `run_partitions.next_attempt_at` backoff index; `0022_pipeline_pre_run_freshness`: per-pipeline pre-run schema freshness toggle, limit, deferred discovery tracking, and `discovery_jobs.trigger_source`; `0023_pipeline_destination_naming`: per-pipeline destination namespace mode, format, table prefix, and snapshotted run destination targets; `0024_pipeline_tags`: workspace-managed color-coded pipeline tags and pipeline-tag associations; `0025_run_stage_timeline`: stage timeline timestamps, topological wave order, and bounded per-attempt history on `runs` and `run_partitions`; `0026_pipeline_execution_limits`: per-pipeline concurrency cap (`max_concurrent_partitions`), run/partition timeouts (`run_timeout_secs`, `partition_timeout_secs`), `runs.failure_reason`, and `run_partitions.leased_at`; `0027_table_watermarks`: per-pipeline committed table watermarks for incremental table sync mode; `0028_audit_log_status_and_error`: `status` (`succeeded`/`failed`), sanitized `error_message`, and `(status, seq)` filter index on `audit_log`; `0029_pipeline_memory_limit`: optional per-pipeline `memory_limit_bytes` override on `pipelines`; `0030_diagnostic_run_logs`: per-run `diagnostic_logging`, `diagnostic_expires_at`, `diagnostic_reason` columns on `runs` and envelope-encrypted `run_diagnostic_logs` table with 24-hour TTL; `0031_pipeline_destination_metadata_columns`: opt-in `include_destination_metadata_columns` toggle on `pipelines` and run snapshot on `runs`; `0032_external_secret_stores`: `storage_backend`, `external_ref`, and nullable envelope columns on `secrets` for AWS Secrets Manager, Google Cloud Secret Manager, Azure Key Vault, and HashiCorp Vault; `0033_worker_zones`: optional `worker_zone` routing columns on `connections`, `sinks`, `pipelines`, `runs`, `discovery_jobs`, and `probe_jobs`; `0034_policy_inheritance`: parent-child policy inheritance and override patches; `0035_pipeline_dead_letter_policy`: opt-in `dead_letter_policy` on `pipelines` and `runs`, value-free `rows_rejected` and `rejection_reasons` on `runs`, `run_partitions`, and `compliance_reports`, plus `dead_letter_artifacts` on `run_partitions` and `compliance_reports`; `0036_oauth_applications`: `oauth_applications` table and `api_tokens.oauth_application_id` for workspace OAuth2 machine-principal bearer tokens; `0037_user_groups`: `user_groups`, `user_group_roles`, and `user_group_members` tables for native user groups, RBAC role inheritance, and optional OIDC claim bindings; `0038_scim_provisioning`: `users.provisioning_source`, `users.scim_external_id`, `scim_tokens`, `scim_groups`, and `scim_group_members` tables for SCIM 2.0 Users and Groups provisioning; `0039_pipeline_backfill_new_columns`: opt-in `backfill_new_columns` flag on `pipelines` for automatic watermark reset when newly added columns require backfill; `0040_workspaces`: first-class workspaces, memberships, group bindings, and `workspace_id` ownership across tenant-scoped resources) |
| [deploy/](deploy/README.md) | Docker Compose dev stack + hardened production Kubernetes Helm chart ([deploy/helm/unbak/](deploy/helm/unbak/Chart.yaml)) |
| [testdata/factory/](testdata/README.md) | Ephemeral `--network none` SQL Server 2022 Docker synthetic `.bak` generator & canonical oracles |
| [fuzz/](fuzz/Cargo.toml) | 7 `cargo-fuzz` targets (`mssql_type_mapping`, `mssql_xpress`, `mssql_container`, `mssql_page_record`, `mssql_cd_record`, `mssql_page_compression`, `postgres_copy_binary`) |

---

## Quick Start

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the complete setup guide (including SHA-256 Git prerequisite, toolchain setup, and local stack instructions).

### 1. Build & Test the Rust Workspace

```bash
git clone https://github.com/gaurav46/unbak.git
cd unbak
cargo build --workspace --locked
cargo test --workspace --all-features --locked
```

### 2. Try the CLI (Standalone Demo Mode, No Services Required)

Standalone `catalog`, `plan`, and `run` execute local synthetic simulations (no real source files are read and no sink files are written) and require `--demo`. Local utility commands (`verify`, `openapi`, `lake views`) run without `--demo`.

```bash
cargo run -p unbak-cli -- --help
cargo run -p unbak-cli -- plan --demo --table dbo.patients --columns patient_id,status --partitions 4
cargo run -p unbak-cli -- --json run --demo --workers 2 --partitions 4
```

### 3. Run the Governance Console (Standalone Mock Mode)

```bash
cd ui && npm ci && npm run dev
```

Open `http://localhost:5173` and sign in with any synthetic mock account (`pat.viewer`, `alex.steward`, `morgan.approver`, `jordan.approver`, `riley.operator`, or `casey.admin`) using password `demo-password`. Browser sign-in and password forms use the Web Crypto API (`crypto.subtle`) for `ML-KEM-768` encryption, which browsers only expose in a secure context (HTTPS or `localhost`). If the dev server runs on a remote host, forward the port locally (`ssh -L 5173:localhost:5173 <host>`) and open `http://localhost:5173`, or serve the console behind HTTPS. Sign in as `casey.admin` to explore **Users & Access** (users, custom roles, granular permissions, and `ML-KEM-768` user provisioning), **Keys & Secrets** (envelope-encrypted tokenization keys, connector credentials, and PQC key rotation), **Alerts & Webhooks**, **Audit Log** (client-side `ML-DSA-65` audit verification), and **System Status** — see [ui/README.md](ui/README.md) for the full 14-screen and test suite reference — or open a second tab signed in as a different role to see real-time cross-tab updates, toast notifications, and live session revocation.

### 4. Run the Full Local Stack (Docker Compose)

Generate throwaway dev secrets (never reuse in staging/production — `.dev-secrets/` is git-ignored), create the local `.dev-backups/` folder (also git-ignored; holds factory-generated synthetic `.bak` files for local discovery and can be overridden via `UNBAK_BACKUPS_DIR`), and launch Postgres, ClickHouse, S3 object storage, `unbak-server`, sandboxed `unbak-worker`, and the UI wired to the live server:

> **Note:** In the current runtime, `unbak-server` stores state in memory via `InMemoryStore` (state resets on restart rather than persisting to Postgres), and `unbak-worker` executes a no-op lease handler that acknowledges leased partitions with `noop-<id>` manifests and zero rows. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for details.

```bash
mkdir -p .dev-secrets .dev-backups
if [ ! -f .dev-secrets/kek.json ]; then
  DEV_KEK_B64="$(openssl rand -base64 32)"
  printf '{"active_kek_id":"dev-kek-01","keys":{"dev-kek-01":"%s"}}\n' "$DEV_KEK_B64" > .dev-secrets/kek.json
fi
chmod 0400 .dev-secrets/kek.json
if [ ! -f .dev-secrets/admin-password ]; then
  openssl rand -base64 18 > .dev-secrets/admin-password
fi
chmod 0600 .dev-secrets/admin-password
if [ ! -f .dev-secrets/approver-password ]; then
  openssl rand -base64 18 > .dev-secrets/approver-password
fi
chmod 0600 .dev-secrets/approver-password
if [ ! -f .dev-secrets/worker-password ]; then
  openssl rand -base64 18 > .dev-secrets/worker-password
fi
chmod 0600 .dev-secrets/worker-password

docker compose -f deploy/docker-compose.yml --profile app --profile ui up
```

Once the stack is up, open `http://localhost:5173` and sign in as `admin` using the password generated in `.dev-secrets/admin-password` (for example, `cat .dev-secrets/admin-password`), or as `approver` using `.dev-secrets/approver-password` to test four-eyes policy approval. The Step 3 mock credentials (`casey.admin` / `demo-password`) do not work here because Compose runs the UI with `VITE_USE_MOCKS=false`, which connects to the live server and hides the mock login hint banner. When running Docker Compose on a remote host, do not open the UI over a plain LAN HTTP IP (browsers disable `crypto.subtle` on non-localhost HTTP); instead, use HTTPS or forward the port with `ssh -L 5173:localhost:5173 <host>` and open `http://localhost:5173`. To generate fresh dev secrets later, delete `.dev-secrets/` and rerun the commands above.

### 5. Production Kubernetes (Helm)

See [deploy/README.md](deploy/README.md) for the hardened Helm chart ([deploy/helm/unbak/](deploy/helm/unbak/Chart.yaml)), Risk R7 secret separation, KEK rotation, IMDS-blocking `NetworkPolicy`, and the **10 TB / 2 h** reference cluster sizing guide.

---

## Quality, Benchmarks & Verification

| Metric | Measured Result |
|---|---|
| **Oracle accuracy** | **2,540 / 2,540 cells (0 mismatches)** across real SQL Server 2022 NONE & XPRESS backups |
| **Single-core throughput** | **312.4 MB/s** XPRESS decompression · **312.8 MB/s** full E2E (`--release`) → ~30 cores for 1.4 GB/s (10 TB / 2 h) |
| **Selective read ratio** | **1.7%** of compressed chunks read (`1 / 59` on factory `p0_xpress.bak`; target ≤ 10%) |
| **Canary leak scan** | **0 / 25** planted PHI canaries survive across `.bak → de-id → live ClickHouse 26.7-alpine` and `Postgres → de-id` |
| **Rust test suite & coverage** | Unit, integration, real-TCP WebSocket RBAC/revocation, and cross-language FIPS 203/204 PQC tests across all 14 workspace crates, plus Docker-backed `smoke_*` integration tests — run `cargo test --workspace --all-features --locked` and `cargo test --workspace --all-features --locked -- --ignored smoke_` |
| **UI test suite & E2E** | Vitest unit/contract suite and Playwright E2E suite (governance flows, ML-KEM-768/ML-DSA-65 security & admin screens, self-service password change & logout, multi-tab real-time sync & live revocation, responsive layout and accessibility checks across all 14 authenticated screens — see [ui/README.md](ui/README.md)) — run `cd ui && npm test` and `cd ui && npm run test:e2e` |
| **Fuzzing & supply chain** | **7 `cargo-fuzz` targets × 60 s** green in CI · `cargo deny check` green (zero `openssl`, zero GPL/AGPL) |

---

## Documentation Index

- **Getting Started & Dev Guide:** [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
- **Project Plan & Gate Records:** [docs/plan/README.md](docs/plan/README.md) · [Goals](docs/plan/01-goals.md) · [Architecture](docs/plan/02-architecture.md) · [Governance & De-ID](docs/plan/03-governance-deid.md) · [Phases](docs/plan/04-phases.md) · [Testing](docs/plan/06-testing.md) · [Security](docs/plan/07-security.md) · [Status & Benchmarks](docs/plan/status.md)
- **Clean-Room Binary Format Specs:** [docs/formats/README.md](docs/formats/README.md) (`MTF`/`MSSQLBAK` v2, XPRESS, Pages/Records, `ROW`, `PAGE`, Columnstore)
- **Architecture Decision Records:** [docs/adr/](docs/adr/) (`0001`–`0013`)
- **Deployment & Sizing:** [deploy/README.md](deploy/README.md)
- **UI Console & API Contract:** [ui/README.md](ui/README.md) · [docs/api/openapi.json](docs/api/openapi.json)
- **Contributing, Guidelines & CI:** [CONTRIBUTING.md](CONTRIBUTING.md) · [docs/CODING_GUIDELINES.md](docs/CODING_GUIDELINES.md) · [docs/ci.md](docs/ci.md) · [SECURITY.md](SECURITY.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Presentation Deck:** [docs/deck/](docs/deck/)
- **Agent Roles & Conventions:** [.claude/agents/](.claude/agents/) · [CLAUDE.md](CLAUDE.md)

---

Licensed under the [Apache License 2.0](LICENSE).
