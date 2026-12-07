# unbak

**Open-source data intelligence & governed extraction platform** built in Rust and Apache Arrow: reads SQL Server `.bak` backups directly — **without SQL Server and without a restore** — alongside PostgreSQL sources, classifies sensitive data, enforces human-approved de-identification policies, and streams governed datasets into **ClickHouse** and **Apache Iceberg**.

> **Status:** Pre-release. All planned phases (**P0–P4**) are implemented and verified on `main` (see [docs/plan/status.md](docs/plan/status.md)); there is no packaged release yet.

---

## Why unbak?

- **Direct clean-room `.bak` decoding (no SQL Server required):** Decodes MTF 1.0 & `MSSQLBAK` v2 containers, `[MS-XCA]` XPRESS, SQL Server 2025 ZSTD (`ruzstd`), Differential DCM overlays, AES-256 / TDE decryption, `ROW` & `PAGE` compression, row-overflow/LOB chains, and Columnstore segments directly into Apache Arrow batches at **313 MB/s E2E per core** (**2,540 / 2,540 cells byte-exact** vs SQL Server 2022 restore oracles).
- **Selective I/O:** Reads only the pages and compressed chunks needed for selected tables (`IAM`/`PFS` + seek index — measured **1.7% of compressed chunks** on factory backups, vs ≤ 10% target) with mandatory projection pushdown so unselected columns and LOBs are never decoded.
- **Flat, bounded memory:** Every worker enforces a single FIFO-fair `ByteBudget` (`--memory-limit`) across decompression, decryption, record decoding, Arrow builders, and sink writes, scaling horizontally across stateless workers to sustain **10 TB in ≤ 2 hours** ([ADR 0010](docs/adr/0010-distributed-runs.md)).
- **Deny-by-default governance & HIPAA-style de-identification:** Built-in HIPAA-18 and Secrets classifiers, masked steward review, **four-eyes policy approval**, lower-environment guards forbidding `keep` on `phi.direct` / `secret`, envelope-encrypted keys (`AES-256-GCM`), deterministic HMAC/FPE tokenization preserving cross-table FK joins, per-entity date shifting, realistic fakes, Safe Harbor ZIP3 generalization, and immutable per-run compliance reports with column lineage.
- **Modular sources & sinks (Goal G5):** Adding a new source or sink is a single crate implementing frozen v0 traits ([ADR 0011](docs/adr/0011-trait-contracts-v0.md)) with zero edits to `unbak-core` or `unbak-types` — proven by `crates/source-postgres`.
- **Memory-safe & clean-room:** `#![forbid(unsafe_code)]` across all 14 Rust workspace crates, pure-Rust crypto & compression (zero `openssl`, zero GPL/AGPL dependencies — [ADR 0007](docs/adr/0007-clean-room-licensing.md)), and **7 `cargo-fuzz` targets** running in CI.

---

## User Guide Video (1m 35s · 1080p)

Watch the full interactive end-to-end walkthrough — **Data Steward → Approver (Four-Eyes) → Operator → Committed Run & Compliance Report** — recorded directly from the running Governance Console against synthetic demo data:

[![Watch the unbak 1080p User Guide Walkthrough](docs/screenshots/user-guide-thumbnail.png)](docs/video/unbak-user-guide.mp4)

**[▶ Watch / Download `docs/video/unbak-user-guide.mp4` (1080p H.264 MP4 · 1m 35s · 7.0 MB)](docs/video/unbak-user-guide.mp4)**

<details>
<summary>Video Chapters</summary>

| Timestamp | Chapter |
|---|---|
| `0:00` | Intro — Direct `.bak` & PostgreSQL extraction without SQL Server |
| `0:08` | Connections & Snapshots (`mssql-bak`, `postgres`, ClickHouse, Iceberg) |
| `0:18` | Virtualized 1,040-Column Catalog Explorer (`WideClinicalRegistry`) |
| `0:28` | Masked-by-Default HIPAA-18 & Secrets Classification Queue |
| `0:37` | Deny-by-Default Policy Editor, Entity Bindings & Row Rules |
| `0:47` | Server-Enforced Four-Eyes Approvals & Policy Version Diffs |
| `1:06` | Dry-Run Plan, Distributed Run, Compliance Report & Column Lineage |
| `1:30` | Quickstart Commands |

</details>

---

## Application Tour (Governance Console)

The React + TypeScript + Vite console ([ui/](ui/README.md)) talks to `unbak-server` over its OpenAPI-typed `/api` contract. All screenshots below are captured from the running console against synthetic demo fixtures (zero real PHI/PII).

### 1. Connections & Snapshots
Register backup/database sources (`mssql-bak`, `postgres`) and target sinks (`clickhouse`, `iceberg`), and browse discovered full/differential backup snapshots.

![Connections & Snapshots](docs/screenshots/02-connections-snapshots.png)

### 2. Catalog Explorer (1,000+ Column Virtualized Grid)
Inspect schemas, tables, row/size estimates, primary keys, unsupported native types, classifications, and column documentation. Wide tables (1,040+ columns) stay fluid via `@tanstack/react-table` + `@tanstack/react-virtual`.

![Catalog Explorer](docs/screenshots/03-catalog-explorer.png)

### 3. Classification Queue (Masked by Default)
Review automated HIPAA-18 & Secrets detector hits with match rates and confidence scores. Samples are server-masked by default; only users with the **Approver** role can trigger an audited, time-limited unmask with a justification.

![Classification Queue](docs/screenshots/04-classification-queue.png)

### 4. Policy Editor (Deny-by-Default)
Build immutable policy versions with table/column allow-lists, per-column de-identification rules (`keep`, `drop`, `null`, `redact`, `tokenize`, `fake`, `date_shift`, `generalize`, `cast`), entity bindings (`patient`, `member`), and row exclusion/conditional rules.

![Policy Editor](docs/screenshots/05-policy-editor.png)

### 5. Approvals (Server-Enforced Four-Eyes)
Review version-to-version policy diffs before promotion. The server blocks self-approval when the current Approver authored the policy version.

![Approvals (Four-Eyes)](docs/screenshots/06-approvals.png)

### 6. Pipelines, Runs & Compliance Reports
Dry-run execution plans (read mode, partition count, byte/row estimates), follow distributed partition execution to atomic commit, and inspect immutable compliance reports (canary leak scan status, fuzzy-page count, key versions, column rules, and column lineage).

![Pipelines, Runs & Compliance Report](docs/screenshots/07-pipelines-runs.png)

<details>
<summary>Sign-in Screen (Bearer Auth + RBAC)</summary>

![Sign in to unbak](docs/screenshots/01-login.png)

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

### Worker Pipeline
`range read → decompress (XPRESS / ZSTD) → decrypt (AES-256 / TDE) → page route → record / columnstore decode → Arrow batch → select / filter → de-id → encode (ClickHouse Native / Parquet ZSTD) → parallel write → single coordinator commit`

### Key Design Guarantees
- **Data/control-plane isolation:** Raw row data never streams through `unbak-server`; workers open zero inbound ports and pull leases over outbound HTTPS.
- **RBAC & four-eyes:** Five roles (`Viewer`, `Data Steward`, `Approver`, `Operator`, `Admin`). Policy authors cannot approve their own policy versions, and every unmask & approval is written to an append-only, SHA-256 hash-chained audit log.
- **Key management ([ADR 0008](docs/adr/0008-keys-in-metadata-db.md)):** Tokenization, fake-seed, and date-shift DEKs are stored envelope-encrypted (`AES-256-GCM`) in the metadata DB, wrapped by an external KEK mounted read-only (`UNBAK_KEK_FILE`) from an isolated secret store.
- **Deterministic, idempotent loads:** Partition boundaries depend only on source data; 4 concurrent workers produce byte-identical output to 1 worker. ClickHouse uses deduplication tokens + atomic `EXCHANGE TABLES`; Iceberg uses run-scoped immutable Parquet files + compare-and-swap SQL catalog commits + DuckDB `iceberg_scan` views.

---

## Repository Layout

| Path | Purpose |
|---|---|
| [crates/unbak-types](crates/unbak-types/README.md) | 19 canonical `LogicalType`s, Arrow schema mapping, `TypeMapper` trait & `MssqlTypeMapper` |
| [crates/unbak-core](crates/unbak-core/README.md) | Frozen v0 traits (`Source`, `Sink`, `Transform`, `KeyProvider`), FIFO `ByteBudget`, `SecretBytes`, `Projection`, `PartitionId`, `ConnectorRegistry` |
| [crates/source-mssql-bak](crates/source-mssql-bak/README.md) | Clean-room SQL Server `.bak` decoder (MTF/MSSQLBAK v2, XPRESS, ZSTD, Differential DCM, AES-256/TDE, `ROW`/`PAGE` compression, LOBs, Selective `IAM`/`PFS`, Columnstore, fuzzy LSN) |
| [crates/source-postgres](crates/source-postgres/README.md) | PostgreSQL `COPY ... FORMAT binary` (`PGCOPY`) source, type mapper, SQL-injection-safe pushdown, key-range partitions (proves Goal G5 with zero core edits) |
| [crates/sink-clickhouse](crates/sink-clickhouse/README.md) | Pure-Rust ClickHouse `FORMAT Native` encoder, RAW & LAKE DDL, least-privilege insert vs commit credentials, dedup tokens, atomic `EXCHANGE TABLES` |
| [crates/sink-iceberg](crates/sink-iceberg/README.md) | Apache Iceberg v2 sink with streaming Parquet 2.0 + ZSTD writes, run-scoped immutable snapshots, CAS Postgres SQL catalog, and DuckDB `iceberg_scan` views |
| [crates/unbak-classify](crates/unbak-classify/README.md) | HIPAA-18 & Secrets rule packs, bounded value profilers (SSN, Luhn, NPI, DOB, entropy, JWT/PEM, free-text), and `SampleMasker` |
| [crates/unbak-keys](crates/unbak-keys/README.md) | `AES-256-GCM` envelope encryption, `FileKekProvider` (`0o600`/`0o440`), DEK wrap/unwrap & key rotation |
| [crates/unbak-policy](crates/unbak-policy/README.md) | Deny-by-default policy compiler, bounded `RowPredicate` parser/evaluator, lower-env guard rejecting `keep` on `phi.direct`/`secret` |
| [crates/unbak-deid](crates/unbak-deid/README.md) | Arrow-native de-identification: domain-separated HMAC & mixed-radix Feistel FPE tokenization, consistent fakes, per-entity date shifting, Safe Harbor ZIP3 generalization, redaction |
| [crates/unbak-server](crates/unbak-server/README.md) | Axum REST API + OpenAPI 3.1 (`docs/api/openapi.json`), Argon2id RBAC, four-eyes approvals, partition lease queue, hash-chained audit log |
| [crates/unbak-worker](crates/unbak-worker/README.md) | Bounded `WorkerRunner`, partition lease loop, multi-worker determinism & full vertical-slice E2E suite |
| [crates/unbak-cli](crates/unbak-cli/README.md) | `unbak` CLI (`catalog`, `plan`, `run`, `verify`, `lake views`, `openapi`) with stable `--json` v1 contract |
| [crates/unbak-testkit](crates/unbak-testkit/README.md) | Synthetic backup factory driver, Arrow IPC oracle diffing, and fail-closed `CanaryScanner` |
| [ui/](ui/README.md) | React 19 + strict TypeScript + Vite 6 + Tailwind v4 Governance Console |
| [migrations/](migrations/0001_initial_schema.up.sql) | Reversible 25-table Postgres schema (metadata, leases, append-only audit trigger, `iceberg` SQL catalog) |
| [deploy/](deploy/README.md) | Docker Compose dev stack + hardened production Kubernetes Helm chart ([deploy/helm/unbak/](deploy/helm/unbak/Chart.yaml)) |
| [testdata/factory/](testdata/README.md) | Ephemeral `--network none` SQL Server 2022 Docker synthetic `.bak` generator & canonical oracles |
| [fuzz/](fuzz/Cargo.toml) | 7 `cargo-fuzz` targets covering `.bak` container, XPRESS, pages/records, `ROW`/`PAGE` compression, columnstore, and `PGCOPY` |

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

### 2. Try the CLI (No Services Required)

```bash
cargo run -p unbak-cli -- --help
cargo run -p unbak-cli -- plan --table dbo.patients --columns patient_id,status --partitions 4
cargo run -p unbak-cli -- --json run --workers 2 --partitions 4
```

### 3. Run the Governance Console (Standalone Mock Mode)

```bash
cd ui && npm ci && npm run dev
```

Open `http://localhost:5173` and sign in with any synthetic mock account (`pat.viewer`, `alex.steward`, `morgan.approver`, `jordan.approver`, `riley.operator`, or `casey.admin`) using password `demo-password`.

### 4. Run the Full Local Stack (Docker Compose)

Generate throwaway dev secrets (never reuse in staging/production — `.dev-secrets/` is git-ignored) and launch Postgres, ClickHouse, S3 object storage, `unbak-server`, sandboxed `unbak-worker`, and the UI wired to the live server:

```bash
mkdir -p .dev-secrets
DEV_KEK_B64="$(openssl rand -base64 32)"
printf '{"active_kek_id":"dev-kek-01","keys":{"dev-kek-01":"%s"}}\n' "$DEV_KEK_B64" > .dev-secrets/kek.json
chmod 0400 .dev-secrets/kek.json
openssl rand -base64 18 > .dev-secrets/admin-password && chmod 0600 .dev-secrets/admin-password

docker compose -f deploy/docker-compose.yml --profile app --profile ui up
```

### 5. Production Kubernetes (Helm)

See [deploy/README.md](deploy/README.md) for the hardened Helm chart ([deploy/helm/unbak/](deploy/helm/unbak/Chart.yaml)), Risk R7 secret separation, KEK rotation, IMDS-blocking `NetworkPolicy`, and the **10 TB / 2 h** reference cluster sizing guide.

---

## Quality, Benchmarks & Verification

| Metric | Measured Result |
|---|---|
| **Oracle accuracy** | **2,540 / 2,540 cells (0 mismatches)** across real SQL Server 2022 NONE & XPRESS backups |
| **Single-core throughput** | **312.4 MB/s** XPRESS decompression · **312.8 MB/s** full E2E (`--release`) → ~30 cores for 1.4 GB/s (10 TB / 2 h) |
| **Selective read ratio** | **1.7%** of compressed chunks read (`1 / 59` on factory `p0_xpress.bak`; target ≤ 10%) |
| **Canary leak scan** | **0 / 25** planted PHI canaries survive across `.bak → de-id → live ClickHouse 24.8` and `Postgres → de-id` |
| **Rust test coverage** | **95.4% lines** (`31,736 / 33,279` across all 14 crates; every crate ≥ 93.2%) · **93.4% regions** |
| **UI test coverage** | **99.75% lines** · **98.79% statements** · **99.73% functions** · **91.79% branches** (88 Vitest tests + Playwright E2E) |
| **Fuzzing & supply chain** | **7 `cargo-fuzz` targets × 60 s** green in CI · `cargo deny check` green (zero `openssl`, zero GPL/AGPL) |

---

## Documentation Index

- **Getting Started & Dev Guide:** [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
- **Project Plan & Gate Records:** [docs/plan/README.md](docs/plan/README.md) · [Goals](docs/plan/01-goals.md) · [Architecture](docs/plan/02-architecture.md) · [Governance & De-ID](docs/plan/03-governance-deid.md) · [Phases](docs/plan/04-phases.md) · [Testing](docs/plan/06-testing.md) · [Security](docs/plan/07-security.md) · [Status & Benchmarks](docs/plan/status.md)
- **Clean-Room Binary Format Specs:** [docs/formats/README.md](docs/formats/README.md) (`MTF`/`MSSQLBAK` v2, XPRESS, Pages/Records, `ROW`, `PAGE`, Columnstore)
- **Architecture Decision Records:** [docs/adr/](docs/adr/) (`0001`–`0011`)
- **Deployment & Sizing:** [deploy/README.md](deploy/README.md)
- **UI Console & API Contract:** [ui/README.md](ui/README.md) · [docs/api/openapi.json](docs/api/openapi.json)
- **Contributing, Guidelines & CI:** [CONTRIBUTING.md](CONTRIBUTING.md) · [docs/CODING_GUIDELINES.md](docs/CODING_GUIDELINES.md) · [docs/ci.md](docs/ci.md) · [SECURITY.md](SECURITY.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Presentation Deck:** [docs/deck/](docs/deck/)
- **Agent Roles & Conventions:** [.claude/agents/](.claude/agents/) · [CLAUDE.md](CLAUDE.md)

---

Licensed under the [Apache License 2.0](LICENSE).
