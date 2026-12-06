# 2 · Architecture

## 2.1 Shape

```
               ┌───────────────────────── Control plane (unbak-server, Axum) ─────────────────────────┐
  React UI ───▶│ REST + OpenAPI │ catalog │ classification │ policies+approvals │ jobs/leases │ audit  │
  CLI ────────▶│                         Postgres metadata DB (sqlx, migrations)                      │
               └───────────────────────────────▲──────────────────────────────────────────────────────┘
                                               │ lease job, heartbeat, report stats/lineage
                                ┌──────────────┴───────────────┐
                                │   Worker (unbak-worker)      │  k8s Job / compose service, sandboxed
                                │                              │
   .bak / pg / mysql / CDC ───▶ │ Source ─▶ Selector ─▶ De-id ─▶ Sink │ ───▶ ClickHouse │ Iceberg (+DuckDB)
                                │   Arrow RecordBatch stream,  │
                                │   one global byte budget     │
                                └──────────────────────────────┘
```

- **The worker** is the only component that touches source bytes, decrypted pages and unmasked values.
  The server never sees row data, except for sampled values during classification. Those samples are
  produced by a worker job and stored masked unless an approver opens them.
- **Embedding:** a host such as SI governor can (a) link `unbak-core` and the connector crates,
  (b) drive `unbak` CLI with JSON in and out, or (c) implement the lease API so its own scheduler hands
  jobs to unbak workers. This replaces governor's pull-agent protocol from the original plan.

## 2.2 Cargo workspace

```
crates/
  unbak-core/          traits (Source, Sink, Transform), byte budget, pipeline runtime, checkpoints, errors
  unbak-types/         logical type system + Arrow mapping; per-connector type mappers register here
  unbak-policy/        policy model, compiler (policy → projection + row predicate + transform plan)
  unbak-deid/          tokenize (HMAC, FF3-1 FPE), fakers, date shift, generalize; key provider trait
  unbak-classify/      name/type rules, value profilers (regex, Luhn, NPI, SSN, MRN, DOB…), scoring
  source-mssql-bak/    container (MSSQLBAK/MTF), XPRESS/ZSTD, encryption, pages, records, catalog, LOB, diff
  sink-clickhouse/     Native format encoder, HTTP/TCP insert, stage + swap, dedup tokens
  sink-iceberg/        iceberg-rust writer, Parquet, catalog client (REST first), commit protocol
  unbak-server/        Axum API, auth (local → OIDC), RBAC, job queue (Postgres SKIP LOCKED leases), audit
  unbak-worker/        lease loop, sandbox profile, runs pipelines, reports stats + lineage
  unbak-cli/           catalog, classify, plan (dry run), run, verify; JSON output for embedding
  unbak-testkit/       backup factory driver, oracle diff, synthetic PHI generator, leak scanner
ui/                    React + TS + Vite
deploy/                docker-compose.yml (dev), helm/ (prod)
fuzz/                  cargo-fuzz targets per decoder
```

Later crates are added in their phases: `source-postgres`, `source-mysql`, `source-cdc-*`, `sink-delta`.

## 2.3 Plugin contracts (the modularity seam)

The traits below are illustrative and get fixed in P0 by ADR. Every connector is an in-process crate
behind a Cargo feature, registered in a `ConnectorRegistry`. Out-of-process plugins (Arrow Flight) are
a P5 option and are not needed for the roadmap.

```rust
#[async_trait]
pub trait Source: Send + Sync {
    fn kind(&self) -> &'static str;                       // "mssql-bak", "postgres", "mysql-binlog"
    async fn discover(&self, ctx: &Ctx) -> Result<Catalog>;           // schemas, tables, columns, PKs, FKs, stats
    async fn sample(&self, ctx: &Ctx, req: SampleRequest) -> Result<SendableBatchStream>; // for classification
    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> Result<ReadPlan>;                  // cost, mode, warnings
    async fn read(&self, ctx: &Ctx, plan: ReadPlan) -> Result<Vec<PartitionStream>>;       // parallel partitions
    fn capabilities(&self) -> SourceCaps;  // projection pushdown, predicate pushdown, incremental/CDC, snapshot LSN
}

#[async_trait]
pub trait Sink: Send + Sync {
    fn kind(&self) -> &'static str;                       // "clickhouse", "iceberg"
    async fn prepare(&self, ctx: &Ctx, schema: &TargetSchema, mode: WriteMode) -> Result<StageHandle>;
    async fn write(&self, ctx: &Ctx, h: &StageHandle, batches: PartitionStream) -> Result<WriteStats>;
    async fn commit(&self, ctx: &Ctx, h: StageHandle) -> Result<CommitInfo>;  // swap partition / Iceberg snapshot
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
- **Row predicates** are DataFusion physical expressions evaluated on Arrow batches. Sources that can
  push them down (live SQL sources) say so in `SourceCaps`.
- **Logical type system** (`unbak-types`): each source maps native types to logical types, and each
  sink maps logical types to DDL. That avoids N×M mappers. The SQL Server → ClickHouse RAW/LAKE matrix
  from the original plan becomes `mssql→logical` plus `logical→clickhouse(mode)`.
- **Incremental and CDC (P4):** `SourceCaps::incremental` plus a `ChangeBatch` (op, LSN or position)
  envelope. Sinks declare `merge` support: ReplacingMergeTree with `_version` for ClickHouse, and
  merge-on-read deletes for Iceberg.

## 2.4 Pipeline runtime

This carries over from the original plan, with Arrow between the stages:

`fetch → decompress → decrypt → page route → record decode → column build (Arrow) → select/filter → de-id → encode (Native / Parquet) → insert/commit`

- One `ByteBudget` token allocator covers read-ahead, decompressed blocks, column builders and
  in-flight inserts. Queues are bounded, so a slow sink throttles the readers.
- Two read modes for `.bak`: **selective** (seek index plus catalog plus allocation pages plus the
  selected extents) below roughly 25% of the database, and **streaming** (one pass) above that.
- Block boundaries depend only on the data, so dedup tokens and Iceberg file names stay stable
  across retries.
- Checkpoints go to the metadata DB through the worker lease, so a run can resume per partition.

## 2.5 Metadata model (Postgres)

| Area | Tables (sketch) |
|---|---|
| Connections | `connection` (kind, config JSON, `secret_ref`, never values), `sink` |
| Catalog | `source_snapshot` (backup set / LSN), `catalog_table`, `catalog_column` (versioned per snapshot), `catalog_fk` |
| Docs | `doc_entry` (object, description, owner, tags), `glossary_term` |
| Classification | `classification_suggestion` (detector, score, evidence hash), `classification` (approved label, approver, version) |
| Policy | `policy`, `policy_version` (immutable, state: draft → in_review → approved → retired), `column_rule`, `row_rule`, `entity_key` |
| Pipelines | `pipeline` (source + policy version + sink + target mode + schedule), `run`, `run_partition`, `run_stats` |
| Lineage | `lineage_edge` (src column → rule → dst column, per run) |
| Governance | `approval`, `audit_log` (append-only, hash-chained), `sample_access` |
| Keys | `key_ref` (provider, key id, version, purpose: tokenize / date-shift / spill), never the material |
| Auth | `user`, `role_binding`, `api_token` |

You chose a database-only policy store. Policy versions are immutable rows, and the UI diffs between them.
A YAML/JSON **export and import** of a policy version is still provided for backup and for promoting
a policy between environments, but the database is the source of truth.

## 2.6 Deployment

- **Dev:** `deploy/docker-compose.yml` runs Postgres, ClickHouse, MinIO, an Iceberg REST catalog
  (Lakekeeper or Polaris, decided in P2), unbak-server, unbak-worker and the UI dev server.
- **Prod:** a Helm chart. The server is a Deployment. Workers are k8s Jobs per run (or a worker pool
  for small runs), with a read-only root, no inbound port, CPU/memory/ephemeral-disk limits, and their
  own identity for key and blob access.
- **Auth:** local users with argon2 password hashes and sessions in P1. OIDC (Entra ID/Okta) and
  group-to-role mapping in P2.

## 2.7 What is reused from the original plan

The format research (container, XPRESS, page and record layouts, the type matrix), the byte budget,
the two read modes, fuzzy-backup measurement, stage-and-swap loading, key handling, and the backup
test factory are all reused as designed. What changes is that governor-specific pieces (SiTypeMapper
reuse, governor leases, LAKE swap via governor) become an **embedding adapter** (phase P5), and unbak's
own server takes over the control-plane role.
