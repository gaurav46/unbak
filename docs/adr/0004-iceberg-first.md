# ADR 0004 · Iceberg first, with a SQL catalog in unbak's Postgres; DuckDB as reference reader

- Status: accepted (2026-12-06)

## Context
"DuckDB distributed" means open table-format tables on object storage that DuckDB (and other engines)
can query. An Iceberg table needs a catalog, the record of which metadata file is current, so commits
are atomic and readers can find tables.

## Decision
- `sink-iceberg` uses iceberg-rust with Parquet (ZSTD).
- **Catalog:** iceberg-rust's SQL catalog, stored in an `iceberg` schema in unbak's own Postgres.
  There is no extra service. Commits are a compare-and-swap of the table's metadata location, made
  once per run by the coordinator (ADR 0010).
- **Object stores at launch:** S3-compatible (AWS, MinIO, Ceph, R2), Azure Blob/ADLS Gen2, GCS and
  local filesystem, through one `object_store` URL per sink.
- **DuckDB access:** `unbak lake views` (and an API endpoint) emits a DuckDB script with one view per
  table over `iceberg_scan('<current metadata.json>')` plus storage secret stubs. DuckDB
  `iceberg_scan` is part of the round-trip test suite.
- A REST catalog endpoint and `sink-delta` are later options behind the `LakeCatalog` / lake-table abstraction.

## Consequences
- Engines that only speak the REST catalog can't discover tables by name until the REST endpoint
  exists. Generated views and metadata paths cover DuckDB in the meantime.
- The maturity of iceberg-rust's write path is a risk (R8). An early P2 spike has a defined fallback.

## Implementation status
`crates/sink-iceberg/src/lib.rs` does **not** depend on `iceberg-rust`. Instead, it implements a
custom pure-Rust Apache Iceberg v2 writer (`TableMetadataV2`, `SnapshotManifest`, and rolling
ZSTD-compressed Parquet files via the `parquet` crate under `ByteBudget`), the `LakeCatalog`
async trait, and DuckDB `iceberg_scan` view generation.

- **Storage:** `crates/sink-iceberg` currently writes only to local or mounted
  `warehouse_root: PathBuf` paths (via atomic temp-file writes with `sync_all()` and rename) and
  does not yet include `object_store` backends for S3, Azure, or GCS.
- **Catalog:** `crates/sink-iceberg` currently ships `InMemorySqlCatalog` alongside canonical
  Postgres `iceberg.iceberg_tables` compare-and-swap SQL query constants, without a live Postgres
  client driver. Cloud `object_store` backends and a live Postgres `LakeCatalog` driver remain
  accepted target design.
