# 2 · Architecture

## 2.1 Shape

```
               ┌───────────────────────── Control plane (unbak-server, Axum) ─────────────────────────┐
  React UI ───▶│ REST + OpenAPI │ catalog │ classification │ policies+approvals │ run planner │ audit │
  CLI ────────▶│        Postgres: metadata · encrypted keys · job/partition queue · Iceberg SQL catalog │
               └───────────────────────────────▲──────────────────────────────────────────────────────┘
                                               │ lease partitions, heartbeat, report stats/lineage
                      ┌────────────────────────┼────────────────────────┐
                      ▼                        ▼                        ▼
               ┌────────────┐           ┌────────────┐           ┌────────────┐
               │  worker 1  │           │  worker 2  │    …      │  worker N  │  k8s Jobs, sandboxed
               │ Source ─▶ Select ─▶ De-id ─▶ Sink  (Arrow batches, per-worker byte budget)   │
               └────────────┘           └────────────┘           └────────────┘
                      │  range reads                                  │ parallel writes
   .bak stripes on S3 / Azure / GCS / file ──┘                         └──▶ ClickHouse shards │ Iceberg data files
                                                                            commit once per run (coordinator)
```

- **Workers** are the only components that touch source bytes, decrypted pages and unmasked values.
  The server never sees row data, except for sampled values during classification. Those samples are
  produced by a worker job and stored masked unless an approver opens them.
- **Embedding:** a host system can (a) link `unbak-core` and the connector crates, (b) drive the
  `unbak` CLI with JSON in and out, or (c) implement the lease API so its own scheduler hands
  partitions to unbak workers. Adapters for specific hosts (for example an internal analytics
  platform) live in their own repositories, not in unbak ([ADR 0009](../adr/0009-open-source.md)).

## 2.2 Cargo workspace

```
crates/
  unbak-core/          traits (Source, Sink, Transform, KeyProvider), byte budget, pipeline runtime, partitions, checkpoints
  unbak-types/         logical type system + Arrow mapping; per-connector type mappers register here
  unbak-policy/        policy model, compiler (policy → projection + row predicate + transform plan)
  unbak-deid/          tokenize (HMAC-SHA256, 8-round mixed-radix Feistel FPE), fakers, date shift, generalize
  unbak-keys/          envelope encryption (AES-256-GCM + ML-KEM-768/ML-DSA-65 PQC): file KEK provider, DEK wrap/unwrap, safe zeroizing SecretBytes (#![forbid(unsafe_code)])
  unbak-classify/      name/type rules, value profilers (regex, Luhn, NPI, SSN, MRN, DOB…), scoring
  source-mssql-bak/    container (MSSQLBAK/MTF), XPRESS/ZSTD, encryption, pages, records, catalog, LOB, diff, PAGE, columnstore
  source-postgres/     PostgreSQL streaming PGCOPY binary codec (`PgCopyStreamDecoder`), projection/predicate pushdown, key-range partitioning
  sink-clickhouse/     Native format encoder, HTTP/TCP insert, stage + swap, dedup tokens, shard-aware writers
  sink-iceberg/        custom pure-Rust Iceberg v2 metadata & ZSTD Parquet writer (local PathBuf warehouse_root), LakeCatalog trait with InMemorySqlCatalog + canonical Postgres SQL queries, coordinator commit
  unbak-server/        Axum API, auth (local → OIDC), RBAC, run planner + partition queue (SKIP LOCKED leases), audit
  unbak-worker/        lease loop, sandbox profile, runs partitions, reports stats + lineage
  unbak-cli/           catalog, classify, plan (dry run), run, verify, lake views; JSON output for embedding
  unbak-testkit/       backup factory driver, oracle diff, synthetic PHI generator, leak scanner
ui/                    React + TS + Vite
deploy/                docker-compose.yml (dev), helm/ (prod, bootstrap secrets & worker login exchange)
fuzz/                  cargo-fuzz targets per decoder
```

Later crates are added in their phases: `source-mysql`, `source-cdc-*`, `sink-delta`, and KEK
providers for Vault, Azure Key Vault, AWS KMS and GCP KMS.

## 2.3 Plugin contracts (the modularity seam)

The traits below are illustrative and get fixed in P0 by ADR. Every connector is an in-process crate
behind a Cargo feature, registered in a `ConnectorRegistry`. Out-of-process plugins (Arrow Flight) are
a P5 option.

```rust
#[async_trait]
pub trait Source: Send + Sync {
    fn kind(&self) -> &'static str;                       // "mssql-bak", "postgres", "mysql-binlog"
    async fn discover(&self, ctx: &Ctx) -> Result<Catalog>;           // schemas, tables, columns, PKs, FKs, stats
    async fn sample(&self, ctx: &Ctx, req: SampleRequest) -> Result<SendableBatchStream>; // for classification
    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> Result<ReadPlan>;   // cost, mode, warnings, PARTITIONS
    async fn read(&self, ctx: &Ctx, part: &Partition) -> Result<SendableBatchStream>; // one leased partition
    fn capabilities(&self) -> SourceCaps;  // projection/predicate pushdown, partitionable, incremental/CDC
}

#[async_trait]
pub trait Sink: Send + Sync {
    fn kind(&self) -> &'static str;                       // "clickhouse", "iceberg"
    async fn prepare(&self, ctx: &Ctx, schema: &TargetSchema, mode: WriteMode) -> Result<StageHandle>; // once per run
    async fn write(&self, ctx: &Ctx, h: &StageHandle, part: &Partition, batches: SendableBatchStream)
        -> Result<PartitionWrite>;                        // many workers in parallel; returns files/blocks written
    async fn commit(&self, ctx: &Ctx, h: StageHandle, writes: Vec<PartitionWrite>) -> Result<CommitInfo>; // once
    async fn abort(&self, ctx: &Ctx, h: StageHandle) -> Result<()>;
    fn type_mapper(&self) -> &dyn TypeMapper;            // logical type → sink DDL, per target mode
}

pub trait Transform: Send + Sync {   // de-id ops, row filters, casts; operate on Arrow batches
    fn output_schema(&self, input: &SchemaRef) -> Result<SchemaRef>;
    fn apply(&self, batch: RecordBatch) -> Result<RecordBatch>;
}
```

Key rules:

- **Projection pushdown is mandatory.** The policy compiler produces the minimal column set, and
  sources must not decode unselected columns (LOBs included). This applies the deny-by-default rule
  at the I/O layer.
- **Row predicates** are evaluated on Arrow batches by the custom safe recursive-descent evaluator
  in `unbak-policy` (`crates/unbak-policy/src/predicate.rs`). Sources that can push them down (live
  SQL sources) say so in `SourceCaps`.
- **Logical type system** (`unbak-types`): each source maps native types to logical types, and each
  sink maps logical types to DDL. That avoids N×M mappers.
- **Incremental and CDC (P4):** `SourceCaps::incremental` plus a `ChangeBatch` (op, LSN or position)
  envelope. Sinks declare `merge` support: ReplacingMergeTree with `_version` for ClickHouse, and
  merge-on-read deletes for Iceberg.

## 2.4 Distributed runs (10 TB in ≤ 2 h)

See [ADR 0010](../adr/0010-distributed-runs.md). A run is **planned once and executed by many workers**:

1. **Plan** (one worker, leased like any job). Read the backup's header, the seek index and the
   catalog/allocation pages. Choose the read mode. Emit **partitions** into the Postgres queue:
   - *Streaming mode* (large share of the DB): one partition per (stripe, compressed-block range),
     sized at about 1–4 GB. Every compressed block decodes on its own, and every page header names
     its allocation unit, so partitions are independent.
   - *Selective mode* (a few tables): one partition per (table, extent range), drawn from IAM chains.
   - *Columnstore*: one partition per (table, rowgroup range).
2. **Execute** (N workers). Each worker leases a partition with `FOR UPDATE SKIP LOCKED`, does
   range reads from object storage, and decodes, filters, de-identifies and writes under its own byte
   budget. It records a `PartitionWrite`: ClickHouse block ids or Iceberg data-file manifests.
3. **Commit** (the coordinator, once). ClickHouse: swap stage partitions into place. Iceberg: one
   snapshot commit that appends every data file, via a compare-and-swap on the SQL catalog row.

Partition boundaries depend only on the data, so a re-leased partition rewrites the same blocks and
files, and dedup tokens and file names make retries idempotent. Pages that span partitions (LOB
chains, row-overflow) are resolved by a bounded cross-partition LOB fetch, not by re-reading.

## 2.5 Pipeline runtime (inside one worker)

`range read → decompress → decrypt → page route → record decode → column build (Arrow) → select/filter → de-id → encode (Native / Parquet) → insert / write file`

- One `ByteBudget` token allocator per worker covers read-ahead, decompressed blocks, column
  builders and in-flight writes. Queues are bounded, so a slow sink throttles the readers.
- Data-dependent block boundaries, and checkpoints per partition in Postgres.

## 2.6 Metadata model (Postgres)

| Area | Tables (sketch) |
|---|---|
| Connections | `connection` (kind, config JSON, `secret_id`), `sink`, `object_store` (S3/Azure/GCS/file) |
| Keys and secrets | `secret` (purpose, **wrapped ciphertext**, wrapped DEK, KEK id, algorithm, version, created_by), never plaintext ([ADR 0008](../adr/0008-keys-in-metadata-db.md)) |
| Catalog | `source_snapshot` (backup set / LSN), `catalog_table`, `catalog_column` (versioned per snapshot), `catalog_fk` |
| Docs | `doc_entry` (object, description, owner, tags), `glossary_term` |
| Classification | `classification_suggestion` (detector, score, evidence hash), `classification` (approved label, approver, version) |
| Entities | `entity_type` (patient, member…), `entity_binding` (table → entity type → key column or FK path) |
| Policy | `policy`, `policy_version` (immutable, state: draft → in_review → approved → retired), `column_rule`, `row_rule` |
| Runs | `pipeline` (source + policy version + sink + target mode + schedule), `run`, `run_partition` (lease, attempts, checkpoint, write manifest), `run_stats` |
| Lineage | `lineage_edge` (src column → rule → dst column, per run) |
| Governance | `approval`, `audit_log` (append-only, hash-chained), `sample_access` |
| Iceberg | `iceberg_tables`, `iceberg_namespace_properties` (the `LakeCatalog` SQL catalog schema in its own Postgres schema) |
| Auth | `user`, `role_binding`, `api_token` |

You chose a database-only policy store. Policy versions are immutable rows, and the UI diffs between them.
A YAML/JSON **export and import** of a policy version is still provided for backup and for promoting
a policy between environments, but the database is the source of truth.

## 2.7 Lake sink: Iceberg with a SQL catalog

- The catalog is `sink-iceberg`'s `LakeCatalog` SQL catalog, stored in a dedicated `iceberg` schema
  in unbak's Postgres. There is no extra service to run.
- Data and metadata files go to any object store: S3-compatible (AWS, MinIO, Ceph, R2), Azure
  Blob/ADLS Gen2, GCS, or a local or mounted path. One `object_store` URL per sink.
- **How DuckDB finds the tables:** `unbak lake views` writes a DuckDB SQL script (and
  `GET /api/lake/{sink}/duckdb.sql` returns the same) that creates one view per table over
  `iceberg_scan('<current metadata.json>')`, plus the storage secret stubs. Other engines (Spark,
  Trino) can use the same SQL catalog through their JDBC catalog support.
- A REST catalog endpoint, so engines can discover tables by name, is a later option (P4+). It sits
  behind the same `LakeCatalog` trait and is not needed for the roadmap.

> **Current implementation status:** The bullets above describe the target architecture. Today,
> `crates/sink-iceberg` writes only to local or mounted `warehouse_root: PathBuf` paths (no
> `object_store` backends yet) and ships `InMemorySqlCatalog` alongside canonical Postgres
> `iceberg.iceberg_tables` compare-and-swap SQL query constants (no live Postgres driver yet).
> S3/Azure/GCS `object_store` URLs and a live Postgres `LakeCatalog` driver are target
> architecture; see [crates/sink-iceberg/README.md](../../crates/sink-iceberg/README.md) and
> [ADR 0004](../adr/0004-iceberg-first.md).

## 2.8 Deployment

- **Dev:** `deploy/docker-compose.yml` runs Postgres, ClickHouse, an S3-compatible object store
  (RustFS), unbak-server, a worker and the UI dev server.
- **Prod:** a Helm chart. The server is a Deployment. Workers run as an autoscaled pool (or k8s Jobs
  per run) with a read-only root, no inbound port, CPU/memory/ephemeral-disk limits, and their own
  identity for object-store access. The KEK is mounted as a secret file into the server and the workers.
- **Auth:** local users with argon2 password hashes and sessions in P1. OIDC and group-to-role mapping in P2.
- **Artifacts:** static binaries (Linux x86_64/arm64, macOS, Windows for the CLI), signed container
  images, a Helm chart, and crates on crates.io for embedding.

## 2.9 What is reused from the original design

The format research (container, XPRESS, page and record layouts, the type matrix), the byte budget,
the two read modes, fuzzy-backup measurement, stage-and-swap loading, key handling discipline, and the
backup test factory are reused as designed. Host-specific integration became the generic embedding
API, and unbak's own server took over the control-plane role.
