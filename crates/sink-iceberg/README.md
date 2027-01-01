# sink-iceberg

Apache Iceberg v2 lake destination connector for unbak implementing `unbak_core::Sink` and
`unbak_types::TypeMapper` (ADR 0004, ADR 0010).

## Purpose

- **`IcebergTypeMapper` (`type_mapper.rs`):** covers all 20 canonical `LogicalType` variants with
  deterministic Iceberg field IDs (`1..=N`) and strict identifier validation.
  `IcebergTypeMapper::to_iceberg_primitive` maps the 19 non-list scalar `LogicalType` variants into
  13 Apache Iceberg v2 primitive types (`boolean`, `int`, `long`, `float`, `double`,
  `decimal(P,S)`, `string`, `binary`, `fixed[N]`, `date`, `time`, `timestamp`, `uuid`), while
  `to_sink_ddl` adds 1D `list<<elem_type>>` mapping for `LogicalType::List` (rejecting nested
  lists). Both `LogicalType::TimestampMicrosecond` and `LogicalType::TimestampNanosecond` map to
  `IcebergPrimitiveType::Timestamp`; the `IcebergPrimitiveType::Timestamptz` enum variant is
  defined for Iceberg v2 completeness but is not emitted by `to_iceberg_primitive`.
  `IcebergTypeMapper::build_iceberg_schema` marks non-PK columns optional (`required: false`) for
  `WriteMode::Lake`, `WriteMode::Incremental`, and `WriteMode::FullRefreshAppend` (preserving
  source field nullability for `WriteMode::Raw`).
- **SQL Catalog (`catalog.rs`):** `LakeCatalog` async trait (`load_table`, `create_table`,
  `commit_metadata_cas`, `list_tables`) and canonical Postgres SQL queries targeting
  `iceberg.iceberg_tables` with compare-and-swap (CAS) metadata updates, plus
  `InMemorySqlCatalog` (implementing exact CAS conflict detection) behind the `test-support`
  Cargo feature (or crate unit tests). Downstream crates can enable `features = ["test-support"]`
  in `[dev-dependencies]` to use `InMemorySqlCatalog` in integration tests.
- **Iceberg v2 Metadata (`metadata.rs`):** builds Apache Iceberg v2 `metadata.json` documents
  (`format-version: 2`, `table-uuid`, `location`, `last-sequence-number`, `last-updated-ms`,
  `last-column-id`, `schemas`, `partition-specs`, `current-snapshot-id`, `snapshots`,
  `snapshot-log`, `metadata-log`) serialized atomically to
  `<location>/metadata/v<seq>-<hash>.metadata.json`. Companion snapshot manifests (`SnapshotManifest`)
  use two-tier immutable `DeltaManifest` files (`manifest-<snapshot_id>-v<sequence_number>.json`
  holding data-file paths, record counts, byte sizes, partition values, and data-safe column
  metrics) referenced by compact `ManifestFileRef` lists with periodic compaction (retaining
  backward compatibility for legacy inline `DataFileEntry` fixtures). Bounded metadata history
  retention is controlled via table properties `PROP_METADATA_PREVIOUS_VERSIONS_MAX`
  (`"write.metadata.previous-versions-max"`), `PROP_MAX_SNAPSHOTS`
  (`"history.expire.min-snapshots-to-keep"`), and `PROP_MAX_SNAPSHOT_LOG`
  (`"unbak.metadata.max-snapshot-log"`), all defaulting to `100`.
- **Rolling Parquet/ZSTD Writer (`writer.rs`):** `PartitionParquetWriter` streams multiple Arrow
  `RecordBatch`es per partition through one ZSTD-compressed `ArrowWriter` with Iceberg
  `PARQUET:field_id` metadata, rolling at `target_file_size_bytes` (default 128 MiB) to run-scoped
  deterministic partition-keyed paths (`data/<run_segment>-<partition_id>-<file_seq:06>.parquet`)
  under `unbak_core::ByteBudget`.
- **Iceberg Sink (`sink.rs`):** `IcebergSink` implementing `unbak_core::Sink` (`prepare` ->
  `write` -> `commit` / `abort` -> optional `execute_post_commit_sql`) with idempotent partition
  retries, mid-partition checkpoint resumption via `resolve_checkpoint_state` and
  `write_with_checkpoint` (validating `PartitionCheckpoint`, resuming
  `PartitionParquetWriter::with_initial_file_seq` from prior staged artifact counts and row/byte
  totals, and cleaning up prior staged files when `CheckpointTracker::was_fallback_reset()` is
  set), single-coordinator CAS commits, periodic two-tier `DeltaManifest` compaction triggered at
  `DEFAULT_MAX_DELTA_MANIFESTS` (`64`), duplicate-partition rejection, and clean `abort` rollback
  of uncommitted staged files. `IcebergConfig` exposes retention and compaction builder overrides
  (`with_max_delta_manifests`, `with_metadata_previous_versions_max`,
  `with_max_snapshots_retained`, `with_max_snapshot_log_entries`), plus opt-in
  `duckdb_post_job_enabled` (default `false`) and optional `duckdb_binary_path`; when disabled,
  `IcebergSink::execute_post_commit_sql` returns a data error, and when enabled it renders views
  from the catalog and runs the post-commit SQL script via `CliDuckDbExecutor`.
- **DuckDB View Generator & Post-Job Executor (`duckdb.rs`):** renders safe
  `CREATE OR REPLACE VIEW "<ns>_<table>" AS SELECT * FROM iceberg_scan('<current_metadata_json>');`
  SQL scripts with strict identifier validation and single-quote escaping, and defines the
  `DuckDbSqlExecutor` async trait alongside the default `CliDuckDbExecutor` (invoking the
  configured `duckdb_binary_path`, or `"duckdb"` by default, in isolated `:memory:` mode with
  `-bail`, no shell interpolation, `kill_on_drop(true)`, and `sanitize_sql_error` error scrubbing).

## Invariants

- `#![forbid(unsafe_code)]` and `#![warn(clippy::pedantic)]`; zero `unwrap()`, `expect()`, or
  `panic!` on library paths; checked arithmetic on all size, row, sequence, and counter updates.
- **Bounded memory:** when opening a rolling Parquet file while holding zero permits,
  `PartitionParquetWriter` atomically acquires the file's full row-group working-set reservation
  `effective_max_row_group_bytes + PARQUET_WRITER_OVERHEAD_BYTES + batch_array_bytes` whenever it
  fits in `budget_capacity` (or acquires `reserve_bytes` plus non-blocking available headroom when
  it exceeds `budget_capacity`, avoiding deadlocks with upstream bounded-channel producers) from
  `unbak_core::ByteBudget` before initializing `ArrowWriter`, keeps that reservation across batches
  until the file rolls or finishes (moving every `BudgetPermit` into the persistent `spawn_blocking`
  worker — `PersistentWorker` running `run_parquet_worker` — so dropping or cancelling an async
  future mid-write never releases permits before the blocking thread frees its buffers), and never
  calls blocking `acquire_cancellable` while holding an active permit. This eliminates
  both hold-and-wait ABBA deadlocks across concurrent partitions and reserve-after-allocate
  regressions; all permits are released cleanly on completion, error, or cancellation. When sharing
  a worker `ByteBudget` with an upstream bounded-channel producer (such as `WorkerRunner`), size
  `(channel_capacity + 1) * max_batch_bytes + effective_max_row_group_bytes + PARQUET_WRITER_OVERHEAD_BYTES + max_batch_bytes <= worker_byte_budget`
  (with defaults `16 MiB` `max_row_group_bytes`, `channel_capacity = 8`, and `4 MiB` batches:
  `36 MiB + 16 MiB + 4 KiB + 4 MiB = 56 MiB + 4 KiB <= 64 MiB`).
- **Data safety (ADR 0009):** never logs, returns in errors, or persists raw row/cell values in
  metadata or column metrics. Column metrics record only counts and sizes (never min/max value
  bounds).
- **Idempotent retries & snapshot immutability (ADR 0010):** Parquet data file names are pure
  functions of `(run_id, partition_id, file_seq)` and are streamed atomically via temp file +
  `sync_all()` + rename, so same-run partition retries overwrite the exact same path with
  byte-identical output while distinct runs never overwrite previously committed immutable snapshot
  files. In both `WriteMode::Incremental` and `WriteMode::FullRefreshAppend`, each run chains a
  new append snapshot onto the table's current snapshot via `with_appended_snapshot` without
  overwriting prior snapshot history. For `WriteMode::Incremental`, delivery is at-least-once if a
  failure occurs after `IcebergSink::commit` succeeds and before the control-plane watermark
  advances, meaning a replayed delta run will append another Parquet snapshot containing duplicate
  rows until downstream compaction or query-time deduplication. By contrast,
  `WriteMode::FullRefreshAppend` appends full-refresh snapshots on each run without watermark
  replay semantics.
- **Atomic coordinator commits (ADR 0004):** table metadata advances only via a single
  compare-and-swap on `iceberg.iceberg_tables`; concurrent conflicting commits fail cleanly
  without corrupting committed table state.

## Owner

`sink-engineer` (`.claude/agents/sink-engineer.md`).
