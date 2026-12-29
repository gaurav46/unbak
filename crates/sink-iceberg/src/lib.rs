//! Apache Iceberg v2 lake sink connector for unbak (ADR 0004, ADR 0010).
//!
//! Provides:
//! - [`IcebergTypeMapper`] mapping all 19 canonical [`unbak_types::LogicalType`] variants to
//!   Apache Iceberg v2 primitive types with deterministic column field IDs (`1..=N`).
//! - [`LakeCatalog`] async trait and canonical Postgres `iceberg.iceberg_tables` SQL queries
//!   (plus `InMemorySqlCatalog` under the `test-support` Cargo feature or crate unit tests with
//!   exact compare-and-swap (CAS) commit semantics).
//! - [`TableMetadataV2`] and [`SnapshotManifest`] builders serialized atomically to
//!   `<location>/metadata/v<seq>-<hash>.metadata.json`.
//! - Rolling ZSTD-compressed Parquet writer ([`PartitionParquetWriter`], [`write_parquet_batch`])
//!   streaming deterministic run-scoped partition-keyed files
//!   (`data/<run_segment>-<partition_id>-<file_seq:06>.parquet`) under [`unbak_core::ByteBudget`].
//! - [`IcebergSink`] implementing [`unbak_core::Sink`] (`prepare` -> `write` -> `commit`/`abort`).
//! - Safe `DuckDB` view generator ([`render_duckdb_views_sql`], [`render_duckdb_views_from_catalog`]).

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod catalog;
pub mod duckdb;
pub mod metadata;
pub mod sink;
pub mod type_mapper;
pub mod writer;

#[cfg(any(test, feature = "test-support"))]
pub use catalog::InMemorySqlCatalog;
pub use catalog::{
    CatalogError, CatalogTableEntry, LakeCatalog, SQL_COMMIT_METADATA_CAS,
    SQL_CREATE_ICEBERG_SCHEMA, SQL_CREATE_ICEBERG_TABLES_DDL, SQL_CREATE_TABLE, SQL_LIST_TABLES,
    SQL_LOAD_TABLE,
};
pub use duckdb::{
    CliDuckDbExecutor, DuckDbSqlExecutor, DuckDbViewSpec, escape_sql_string_literal,
    render_duckdb_views_from_catalog, render_duckdb_views_sql,
};
pub use metadata::{
    ColumnMetric, DEFAULT_LAST_PARTITION_ID, DEFAULT_MAX_SNAPSHOT_LOG, DEFAULT_MAX_SNAPSHOTS,
    DEFAULT_METADATA_PREVIOUS_VERSIONS_MAX, DataFileEntry, DeltaManifest, ICEBERG_FORMAT_VERSION,
    ManifestFileRef, MetadataLogEntry, PROP_MAX_SNAPSHOT_LOG, PROP_MAX_SNAPSHOTS,
    PROP_METADATA_PREVIOUS_VERSIONS_MAX, PartitionFieldV2, PartitionSpecV2, SnapshotCommitParams,
    SnapshotLogEntry, SnapshotManifest, SnapshotTotals, SnapshotV2, SortFieldV2, SortOrderV2,
    TableMetadataV2, current_timestamp_ms, deterministic_snapshot_id, deterministic_table_uuid,
};
pub use sink::{
    DEFAULT_BATCH_BUDGET_BYTES, DEFAULT_MAX_DELTA_MANIFESTS, DEFAULT_MAX_ROW_GROUP_BYTES,
    DEFAULT_TARGET_FILE_SIZE_BYTES, IcebergConfig, IcebergSink, MAX_TARGET_FILE_SIZE_BYTES,
};
pub use type_mapper::{
    IcebergField, IcebergPrimitiveType, IcebergSchema, IcebergTypeMapper, MAX_IDENT_LEN,
    sanitize_run_id_segment, validate_ident,
};
pub use writer::{
    DEFAULT_ZSTD_LEVEL, MAX_ZSTD_LEVEL, MIN_ZSTD_LEVEL, PARQUET_WRITER_OVERHEAD_BYTES,
    ParquetWriteOptions, PartitionParquetWriter, PartitionParquetWriterOptions,
    deterministic_data_file_path, deterministic_data_file_rel_path, inspect_parquet_file,
    read_parquet_batches, write_parquet_batch,
};
