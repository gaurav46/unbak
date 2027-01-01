//! Apache Iceberg v2 [`Sink`] implementation with ZSTD Parquet writes under
//! [`unbak_core::ByteBudget`], deterministic idempotent partition retries, single-coordinator CAS
//! commits on [`LakeCatalog`], and clean `abort` rollback (ADR 0004, ADR 0010).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use arrow_schema::{Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use unbak_core::{
    CommitInfo, Ctx, DestinationNamingConfig, DestinationSinkKind, Error, MAX_BUDGET_CAPACITY,
    Partition, PartitionId, PartitionWrite, PostCommitSqlOutcome, PostCommitSqlRequest, Result,
    SendableBatchStream, Sink, StageHandle, TableId, TargetSchema, TypeMapper, WriteMode,
    resolve_destination_target, validate_commit_writes, validate_post_commit_sql,
};
use unbak_types::LOGICAL_TYPE_METADATA_KEY;

use crate::catalog::{CatalogError, CatalogTableEntry, LakeCatalog};
use crate::duckdb::{
    CliDuckDbExecutor, DuckDbSqlExecutor, DuckDbViewSpec, render_duckdb_views_sql,
};
use crate::metadata::{
    DEFAULT_MAX_SNAPSHOT_LOG, DEFAULT_MAX_SNAPSHOTS, DEFAULT_METADATA_PREVIOUS_VERSIONS_MAX,
    DataFileEntry, DeltaManifest, ICEBERG_FORMAT_VERSION, ManifestFileRef, PROP_MAX_SNAPSHOT_LOG,
    PROP_MAX_SNAPSHOTS, PROP_METADATA_PREVIOUS_VERSIONS_MAX, SnapshotCommitParams,
    SnapshotManifest, SnapshotTotals, TableMetadataV2, current_timestamp_ms,
    deterministic_snapshot_id, deterministic_table_uuid, parse_snapshot_totals, sum_file_stats,
};
use crate::type_mapper::{
    IcebergSchema, IcebergTypeMapper, sanitize_run_id_segment, validate_ident,
};
use crate::writer::{
    DEFAULT_ZSTD_LEVEL, MAX_ZSTD_LEVEL, MIN_ZSTD_LEVEL, PartitionParquetWriter,
    PartitionParquetWriterOptions, inspect_parquet_file,
};

/// Default per-batch Parquet encode budget cap (64 MiB).
pub const DEFAULT_BATCH_BUDGET_BYTES: usize = 64 * 1024 * 1024;

/// Default target encoded Parquet file size before rolling (128 MiB).
pub const DEFAULT_TARGET_FILE_SIZE_BYTES: u64 = 128 * 1024 * 1024;

/// Maximum allowed target encoded Parquet file size (4 GiB).
pub const MAX_TARGET_FILE_SIZE_BYTES: u64 = 4 * 1024 * 1024 * 1024;

/// Default maximum buffered Parquet row-group size in bytes (16 MiB).
///
/// Sized so default [`IcebergConfig`] + default `WorkerRunner` (`64 MiB` `ByteBudget`,
/// `channel_capacity = 8`, `4 MiB` batches) satisfies the shared-budget sizing invariant:
/// `(channel_capacity + 1) * max_batch_bytes + max_row_group_bytes + PARQUET_WRITER_OVERHEAD_BYTES + max_batch_bytes <= worker_byte_budget`
/// (`36 MiB + 16 MiB + 4 KiB + 4 MiB = 56 MiB + 4 KiB <= 64 MiB`) with ~8 MiB headroom.
pub const DEFAULT_MAX_ROW_GROUP_BYTES: usize = 16 * 1024 * 1024;

/// Default maximum number of immutable delta manifest references in a [`SnapshotManifest`]
/// before triggering periodic manifest-list compaction.
pub const DEFAULT_MAX_DELTA_MANIFESTS: usize = 64;

/// Maximum number of blocking worker tasks used to inspect uncached Parquet artifacts
/// concurrently during distributed [`IcebergSink::commit`].
const MAX_COMMIT_INSPECT_CONCURRENCY: usize = 16;

fn commit_inspect_concurrency() -> usize {
    std::thread::available_parallelism()
        .map_or(4, std::num::NonZeroUsize::get)
        .clamp(1, MAX_COMMIT_INSPECT_CONCURRENCY)
}

/// Configuration for [`IcebergSink`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IcebergConfig {
    /// Root warehouse directory on local or mounted object storage.
    pub warehouse_root: PathBuf,
    /// Fallback Iceberg namespace used when [`TableId::schema`] is empty.
    pub default_namespace: String,
    /// ZSTD compression level applied to Parquet data files (`1..=22`, default `3`).
    pub zstd_level: i32,
    /// Maximum per-batch memory reservation in bytes (enforced alongside `ctx.budget()`).
    pub batch_budget_bytes: usize,
    /// Target encoded Parquet file size in bytes before rolling (`1..=4 GiB`, default `128 MiB`).
    pub target_file_size_bytes: u64,
    /// Maximum buffered Parquet row-group size in bytes (`1..=MAX_BUDGET_CAPACITY`, default `16 MiB`).
    ///
    /// When opening a rolling Parquet file, [`PartitionParquetWriter`] atomically reserves
    /// `effective_max_row_group_bytes + PARQUET_WRITER_OVERHEAD_BYTES + batch_array_bytes` while
    /// holding zero permits whenever that fits in `ctx.budget().capacity()` (or `reserve_bytes`
    /// plus non-blocking available headroom when it exceeds `budget_capacity`, avoiding deadlocks
    /// with upstream bounded-channel producers) and keeps that reservation until the file rolls or
    /// finishes, eliminating hold-and-wait deadlocks across concurrent partitions. Callers sharing
    /// a worker [`unbak_core::ByteBudget`] with an upstream bounded-channel producer (such as
    /// `WorkerRunner`) should size
    /// `(channel_capacity + 1) * max_batch_bytes + effective_max_row_group_bytes + PARQUET_WRITER_OVERHEAD_BYTES + max_batch_bytes <= worker_byte_budget`
    /// so producer channel permits and the active Parquet writer reservation coexist without
    /// backpressure stalls.
    pub max_row_group_bytes: usize,
    /// Whether `DuckDB` post-commit SQL execution is enabled for this Iceberg sink (default `false`).
    pub duckdb_post_job_enabled: bool,
    /// Optional path to the `duckdb` CLI binary used when `duckdb_post_job_enabled` is `true`.
    pub duckdb_binary_path: Option<PathBuf>,
    /// Maximum number of delta manifests referenced by a snapshot manifest list before periodic
    /// compaction merges them into a single compacted manifest (`>= 1`, default `64`).
    pub max_delta_manifests: usize,
    /// Maximum number of previous metadata file entries retained in `metadata-log` (written to
    /// table property `write.metadata.previous-versions-max`, default `100`).
    pub metadata_previous_versions_max: usize,
    /// Maximum number of snapshots retained in `snapshots` (`>= 1`, default `100`).
    pub max_snapshots_retained: usize,
    /// Maximum number of entries retained in `snapshot-log` (`>= 1`, default `100`).
    pub max_snapshot_log_entries: usize,
}

impl IcebergConfig {
    /// Construct an [`IcebergConfig`] with default ZSTD level (`3`), 64 MiB batch budget, 128 MiB
    /// target file size, 16 MiB max row-group size, `DuckDB` post-commit execution disabled, and
    /// default manifest/metadata retention bounds.
    pub fn new(warehouse_root: impl Into<PathBuf>, default_namespace: impl Into<String>) -> Self {
        Self {
            warehouse_root: warehouse_root.into(),
            default_namespace: default_namespace.into(),
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: DEFAULT_BATCH_BUDGET_BYTES,
            target_file_size_bytes: DEFAULT_TARGET_FILE_SIZE_BYTES,
            max_row_group_bytes: DEFAULT_MAX_ROW_GROUP_BYTES,
            duckdb_post_job_enabled: false,
            duckdb_binary_path: None,
            max_delta_manifests: DEFAULT_MAX_DELTA_MANIFESTS,
            metadata_previous_versions_max: DEFAULT_METADATA_PREVIOUS_VERSIONS_MAX,
            max_snapshots_retained: DEFAULT_MAX_SNAPSHOTS,
            max_snapshot_log_entries: DEFAULT_MAX_SNAPSHOT_LOG,
        }
    }

    /// Enable or disable `DuckDB` post-commit SQL execution against committed Iceberg views.
    #[must_use]
    pub const fn with_duckdb_post_job_enabled(mut self, enabled: bool) -> Self {
        self.duckdb_post_job_enabled = enabled;
        self
    }

    /// Override the `duckdb` CLI binary path used by the default [`CliDuckDbExecutor`].
    #[must_use]
    pub fn with_duckdb_binary_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.duckdb_binary_path = Some(path.into());
        self
    }

    /// Override the Parquet ZSTD compression level (`1..=22`).
    #[must_use]
    pub const fn with_zstd_level(mut self, level: i32) -> Self {
        self.zstd_level = level;
        self
    }

    /// Override the maximum per-batch byte budget ceiling.
    #[must_use]
    pub const fn with_batch_budget_bytes(mut self, bytes: usize) -> Self {
        self.batch_budget_bytes = bytes;
        self
    }

    /// Override the target encoded Parquet file size in bytes before rolling.
    #[must_use]
    pub const fn with_target_file_size_bytes(mut self, bytes: u64) -> Self {
        self.target_file_size_bytes = bytes;
        self
    }

    /// Override the maximum buffered Parquet row-group size in bytes.
    #[must_use]
    pub const fn with_max_row_group_bytes(mut self, bytes: usize) -> Self {
        self.max_row_group_bytes = bytes;
        self
    }

    /// Override the delta manifest count threshold that triggers periodic manifest compaction.
    #[must_use]
    pub const fn with_max_delta_manifests(mut self, max: usize) -> Self {
        self.max_delta_manifests = max;
        self
    }

    /// Override the maximum number of previous metadata entries retained in `metadata-log`.
    #[must_use]
    pub const fn with_metadata_previous_versions_max(mut self, max: usize) -> Self {
        self.metadata_previous_versions_max = max;
        self
    }

    /// Override the maximum number of snapshots retained in `snapshots` (`>= 1`).
    #[must_use]
    pub const fn with_max_snapshots_retained(mut self, max: usize) -> Self {
        self.max_snapshots_retained = max;
        self
    }

    /// Override the maximum number of entries retained in `snapshot-log` (`>= 1`).
    #[must_use]
    pub const fn with_max_snapshot_log_entries(mut self, max: usize) -> Self {
        self.max_snapshot_log_entries = max;
        self
    }
}

#[derive(Debug)]
struct StageMeta {
    namespace: String,
    table: String,
    target_table: TableId,
    table_location: PathBuf,
    arrow_schema: Arc<Schema>,
    iceberg_schema: IcebergSchema,
    base_metadata_location: String,
}

#[derive(Debug, Default)]
struct StageMutable {
    staged_files: BTreeMap<PartitionId, Arc<[DataFileEntry]>>,
    created_paths: BTreeSet<PathBuf>,
    collision_candidates: BTreeSet<PathBuf>,
    finalized: bool,
}

struct CommitStageSnapshot {
    staged_files: BTreeMap<PartitionId, Arc<[DataFileEntry]>>,
    has_collision_candidates: bool,
}

#[derive(Debug)]
struct StageEntry {
    meta: Arc<StageMeta>,
    mutable: Mutex<StageMutable>,
}

/// Partition-aware Apache Iceberg v2 [`Sink`] writing ZSTD Parquet data files under
/// [`unbak_core::ByteBudget`] and publishing snapshots atomically via a single compare-and-swap
/// commit on [`LakeCatalog`].
pub struct IcebergSink {
    config: IcebergConfig,
    catalog: Arc<dyn LakeCatalog>,
    type_mapper: IcebergTypeMapper,
    stages: RwLock<HashMap<String, Arc<StageEntry>>>,
    #[cfg(test)]
    duckdb_executor: Option<Arc<dyn DuckDbSqlExecutor>>,
}

impl std::fmt::Debug for IcebergSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IcebergSink")
            .field("config", &self.config)
            .field("catalog_name", &self.catalog.catalog_name())
            .finish_non_exhaustive()
    }
}

impl IcebergSink {
    /// Construct and validate a new [`IcebergSink`] backed by `catalog`.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `warehouse_root` is empty, `default_namespace` fails
    /// identifier validation, `zstd_level` is outside `1..=22`, `batch_budget_bytes` is zero or
    /// exceeds [`MAX_BUDGET_CAPACITY`], `target_file_size_bytes` is zero or exceeds
    /// [`MAX_TARGET_FILE_SIZE_BYTES`], or `max_row_group_bytes` is zero or exceeds
    /// [`MAX_BUDGET_CAPACITY`].
    pub fn new(config: IcebergConfig, catalog: Arc<dyn LakeCatalog>) -> Result<Self> {
        if config.warehouse_root.as_os_str().is_empty() {
            return Err(Error::data(
                "IcebergSink::new",
                "warehouse_root must not be empty",
            ));
        }
        validate_ident(&config.default_namespace, "default_namespace")?;
        if !(MIN_ZSTD_LEVEL..=MAX_ZSTD_LEVEL).contains(&config.zstd_level) {
            return Err(Error::data(
                "IcebergSink::new",
                format!(
                    "zstd_level ({}) must be in {MIN_ZSTD_LEVEL}..={MAX_ZSTD_LEVEL}",
                    config.zstd_level
                ),
            ));
        }
        if config.batch_budget_bytes == 0 || config.batch_budget_bytes > MAX_BUDGET_CAPACITY {
            return Err(Error::data(
                "IcebergSink::new",
                format!(
                    "batch_budget_bytes ({}) must be in 1..={MAX_BUDGET_CAPACITY}",
                    config.batch_budget_bytes
                ),
            ));
        }
        if config.target_file_size_bytes == 0
            || config.target_file_size_bytes > MAX_TARGET_FILE_SIZE_BYTES
        {
            return Err(Error::data(
                "IcebergSink::new",
                format!(
                    "target_file_size_bytes ({}) must be in 1..={MAX_TARGET_FILE_SIZE_BYTES}",
                    config.target_file_size_bytes
                ),
            ));
        }
        if config.max_row_group_bytes == 0 || config.max_row_group_bytes > MAX_BUDGET_CAPACITY {
            return Err(Error::data(
                "IcebergSink::new",
                format!(
                    "max_row_group_bytes ({}) must be in 1..={MAX_BUDGET_CAPACITY}",
                    config.max_row_group_bytes
                ),
            ));
        }
        if config.max_delta_manifests == 0 {
            return Err(Error::data(
                "IcebergSink::new",
                "max_delta_manifests must be at least 1",
            ));
        }
        if config.max_snapshots_retained == 0 {
            return Err(Error::data(
                "IcebergSink::new",
                "max_snapshots_retained must be at least 1",
            ));
        }
        if config.max_snapshot_log_entries == 0 {
            return Err(Error::data(
                "IcebergSink::new",
                "max_snapshot_log_entries must be at least 1",
            ));
        }

        Ok(Self {
            config,
            catalog,
            type_mapper: IcebergTypeMapper,
            stages: RwLock::new(HashMap::new()),
            #[cfg(test)]
            duckdb_executor: None,
        })
    }

    /// Attach a custom [`DuckDbSqlExecutor`] used when `config.duckdb_post_job_enabled` is `true`.
    #[cfg(test)]
    #[must_use]
    fn with_duckdb_executor(mut self, executor: Arc<dyn DuckDbSqlExecutor>) -> Self {
        self.duckdb_executor = Some(executor);
        self
    }

    /// Borrow the sink's configuration.
    #[must_use]
    pub const fn config(&self) -> &IcebergConfig {
        &self.config
    }

    /// Borrow the underlying [`LakeCatalog`].
    #[must_use]
    pub fn catalog(&self) -> &Arc<dyn LakeCatalog> {
        &self.catalog
    }

    /// Resolve a [`TableId`] and optional [`DestinationNamingConfig`] into validated Iceberg
    /// `(namespace, table)` identifiers.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if the naming config or resolved identifiers fail strict
    /// validation or exceed `MAX_IDENT_LEN`.
    pub fn resolve_namespace_and_table_with_naming(
        &self,
        table: &TableId,
        naming: Option<&DestinationNamingConfig>,
    ) -> Result<(String, String)> {
        let resolved = resolve_destination_target(
            table,
            naming,
            &self.config.default_namespace,
            DestinationSinkKind::Iceberg,
        )?;
        validate_ident(&resolved.namespace, "namespace")?;
        validate_ident(&resolved.table, "table")?;
        Ok((resolved.namespace, resolved.table))
    }

    /// Return the root filesystem path for `(namespace, table)` inside `warehouse_root` after
    /// strictly validating both identifiers against path traversal and SQL injection.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `namespace` or `table` fails [`validate_ident`].
    pub fn table_location(&self, namespace: &str, table: &str) -> Result<PathBuf> {
        validate_ident(namespace, "namespace")?;
        validate_ident(table, "table")?;
        Ok(self.config.warehouse_root.join(namespace).join(table))
    }

    fn get_stage(&self, stage_id: &str) -> Result<Arc<StageEntry>> {
        let guard = self
            .stages
            .read()
            .map_err(|_| Error::bug("IcebergSink stages read lock poisoned"))?;
        guard.get(stage_id).cloned().ok_or_else(|| {
            Error::data(
                "IcebergSink",
                format!("unknown or already finalized stage handle `{stage_id}`"),
            )
        })
    }

    fn record_written_file(
        &self,
        stage_id: &str,
        file_path: &Path,
        existed_before_write: bool,
    ) -> Result<()> {
        let stage = {
            let guard = self
                .stages
                .read()
                .map_err(|_| Error::bug("IcebergSink stages read lock poisoned"))?;
            guard.get(stage_id).cloned()
        };
        if let Some(stage) = stage {
            let mut mutable = stage
                .mutable
                .lock()
                .map_err(|_| Error::bug("IcebergSink stage mutable lock poisoned"))?;
            if !mutable.finalized {
                if existed_before_write {
                    if !mutable.created_paths.contains(file_path) {
                        mutable.collision_candidates.insert(file_path.to_path_buf());
                    }
                } else if !mutable.collision_candidates.contains(file_path) {
                    mutable.created_paths.insert(file_path.to_path_buf());
                }
            }
        }
        Ok(())
    }

    fn record_partition_files(
        &self,
        stage_id: &str,
        partition_id: PartitionId,
        entries: Vec<DataFileEntry>,
        preserve_existing: bool,
    ) -> Result<()> {
        let stage = {
            let guard = self
                .stages
                .read()
                .map_err(|_| Error::bug("IcebergSink stages read lock poisoned"))?;
            guard.get(stage_id).cloned()
        }
        .ok_or_else(|| {
            Error::data(
                "IcebergSink::write",
                format!("stage handle `{stage_id}` was aborted or finalized during write"),
            )
        })?;

        let mut mutable = stage
            .mutable
            .lock()
            .map_err(|_| Error::bug("IcebergSink stage mutable lock poisoned"))?;
        if mutable.finalized {
            return Err(Error::data(
                "IcebergSink::write",
                format!("stage handle `{stage_id}` was aborted or finalized during write"),
            ));
        }
        let merged: Vec<DataFileEntry> = if preserve_existing {
            let mut combined = mutable
                .staged_files
                .get(&partition_id)
                .map_or_default(|existing| existing.to_vec());
            for entry in entries {
                if !combined.iter().any(|e| e.file_path == entry.file_path) {
                    combined.push(entry);
                }
            }
            combined
        } else {
            entries
        };
        mutable.staged_files.insert(partition_id, Arc::from(merged));
        Ok(())
    }

    async fn cleanup_fallback_artifacts(&self, table_location: &Path, artifacts: &[String]) {
        let Ok(canonical_root) = tokio::fs::canonicalize(table_location).await else {
            return;
        };
        for artifact in artifacts {
            let path = Path::new(artifact);
            if path
                .components()
                .any(|component| matches!(component, Component::ParentDir))
            {
                continue;
            }
            let Ok(meta) = tokio::fs::symlink_metadata(path).await else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                continue;
            }
            let Ok(canonical_path) = tokio::fs::canonicalize(path).await else {
                continue;
            };
            if canonical_path.starts_with(&canonical_root) && canonical_path != canonical_root {
                let _ = tokio::fs::remove_file(&canonical_path).await;
            }
        }
    }

    async fn resolve_checkpoint_state(
        &self,
        ctx: &Ctx,
        table_location: &Path,
    ) -> Result<(u64, u64, Vec<String>, u64, bool)> {
        let Some(tracker) = ctx.checkpoint_tracker() else {
            return Ok((0, 0, Vec::new(), 0, false));
        };
        if tracker.was_fallback_reset() {
            let prior_artifacts = tracker.fallback_artifacts();
            if !prior_artifacts.is_empty() {
                self.cleanup_fallback_artifacts(table_location, &prior_artifacts)
                    .await;
            }
            return Ok((0, 0, Vec::new(), 0, false));
        }
        let Some(cp) = tracker.initial_checkpoint() else {
            return Ok((0, 0, Vec::new(), 0, false));
        };
        cp.validate()?;
        let seq = u64::try_from(cp.staged_artifacts.len()).unwrap_or(0);
        Ok((
            cp.rows_processed,
            cp.bytes_processed,
            cp.staged_artifacts,
            seq,
            true,
        ))
    }

    async fn write_with_checkpoint(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> Result<PartitionWrite> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let stage = self.get_stage(&handle.stage_id)?;
        let meta = &stage.meta;
        if meta.target_table != handle.target_table {
            return Err(Error::data(
                "IcebergSink::write",
                "stage handle target table does not match prepared stage",
            ));
        }

        let (mut rows_written, mut bytes_written, mut artifact_ids, initial_file_seq, resumed) =
            self.resolve_checkpoint_state(ctx, &meta.table_location)
                .await?;

        let mut entries: Vec<DataFileEntry> = Vec::new();
        let mut writer = PartitionParquetWriter::with_initial_file_seq(
            &meta.table_location,
            ctx.run_id().as_str(),
            &part.id,
            initial_file_seq,
            meta.arrow_schema.as_ref(),
            &meta.iceberg_schema,
            PartitionParquetWriterOptions {
                zstd_level: self.config.zstd_level,
                batch_budget_bytes: self.config.batch_budget_bytes,
                target_file_size_bytes: self.config.target_file_size_bytes,
                max_row_group_bytes: self.config.max_row_group_bytes,
            },
        )?;

        let mut last_validated_schema: Option<SchemaRef> = None;

        loop {
            if ctx.is_cancelled() {
                writer.abort_active();
                return Err(Error::Cancelled);
            }

            let next_item = tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => {
                    writer.abort_active();
                    return Err(Error::Cancelled);
                }
                item = batches.next() => item,
            };

            let Some(batch_res) = next_item else {
                break;
            };
            let batch = batch_res?;
            validate_batch_schema_cached(
                &meta.arrow_schema,
                batch.schema_ref(),
                &mut last_validated_schema,
            )?;

            if batch.num_rows() == 0 {
                continue;
            }

            if let Some(written) = writer.write_batch_tracked(ctx, batch).await? {
                self.record_flushed_parquet(
                    ctx,
                    &handle.stage_id,
                    written,
                    &mut rows_written,
                    &mut bytes_written,
                    &mut artifact_ids,
                    &mut entries,
                )?;
            }
        }

        if let Some(written) = writer.finish_tracked(ctx).await? {
            self.record_flushed_parquet(
                ctx,
                &handle.stage_id,
                written,
                &mut rows_written,
                &mut bytes_written,
                &mut artifact_ids,
                &mut entries,
            )?;
        }

        self.record_partition_files(&handle.stage_id, part.id, entries, resumed)?;

        tracing::debug!(
            run_id = %ctx.run_id(),
            namespace = %meta.namespace,
            table = %meta.table,
            partition_id = %part.id,
            rows_written,
            bytes_written,
            files = artifact_ids.len(),
            resumed,
            "completed Iceberg partition write"
        );

        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written,
            bytes_written,
            artifact_ids,
        })
    }

    #[expect(clippy::too_many_arguments)]
    fn record_flushed_parquet(
        &self,
        ctx: &Ctx,
        stage_id: &str,
        written: crate::writer::WrittenDataFile,
        rows_written: &mut u64,
        bytes_written: &mut u64,
        artifact_ids: &mut Vec<String>,
        entries: &mut Vec<DataFileEntry>,
    ) -> Result<()> {
        let entry = written.entry;
        self.record_written_file(
            stage_id,
            Path::new(&entry.file_path),
            written.existed_before_write,
        )?;

        *rows_written = rows_written
            .checked_add(entry.record_count)
            .ok_or_else(|| Error::data("IcebergSink::write", "rows_written overflow"))?;
        *bytes_written = bytes_written
            .checked_add(entry.file_size_in_bytes)
            .ok_or_else(|| Error::data("IcebergSink::write", "bytes_written overflow"))?;

        if let Some(tracker) = ctx.checkpoint_tracker() {
            tracker.record_sink_flush(
                entry.record_count,
                entry.file_size_in_bytes,
                entry.file_path.clone(),
            );
        }

        artifact_ids.push(entry.file_path.clone());
        entries.push(entry);
        Ok(())
    }

    fn snapshot_stage_for_commit(
        stage: &StageEntry,
        stage_id: &str,
    ) -> Result<CommitStageSnapshot> {
        let mutable = stage
            .mutable
            .lock()
            .map_err(|_| Error::bug("IcebergSink stage mutable lock poisoned"))?;
        if mutable.finalized {
            return Err(Error::data(
                "IcebergSink",
                format!("unknown or already finalized stage handle `{stage_id}`"),
            ));
        }
        Ok(CommitStageSnapshot {
            staged_files: mutable.staged_files.clone(),
            has_collision_candidates: !mutable.collision_candidates.is_empty(),
        })
    }

    fn remove_stage(&self, stage_id: &str) -> Result<Option<Arc<StageEntry>>> {
        let stage = {
            let mut guard = self
                .stages
                .write()
                .map_err(|_| Error::bug("IcebergSink stages write lock poisoned"))?;
            guard.remove(stage_id)
        };
        if let Some(ref entry) = stage {
            let mut mutable = entry
                .mutable
                .lock()
                .map_err(|_| Error::bug("IcebergSink stage mutable lock poisoned"))?;
            mutable.finalized = true;
        }
        Ok(stage)
    }
    async fn ensure_table_initialized(
        &self,
        namespace: &str,
        table: &str,
        table_location: &Path,
        metadata_dir: &Path,
        iceberg_schema: &IcebergSchema,
    ) -> Result<String> {
        if let Some(entry) = self.catalog.load_table(namespace, table).await? {
            return Ok(entry.metadata_location);
        }

        let table_uuid = deterministic_table_uuid(self.catalog.catalog_name(), namespace, table);
        let location_str = path_to_utf8(table_location, "IcebergSink::prepare")?;
        let mut v0 = TableMetadataV2::new_empty(
            table_uuid,
            location_str,
            iceberg_schema.clone(),
            current_timestamp_ms(),
        )?;
        v0.properties.insert(
            PROP_METADATA_PREVIOUS_VERSIONS_MAX.to_owned(),
            self.config.metadata_previous_versions_max.to_string(),
        );
        v0.properties.insert(
            PROP_MAX_SNAPSHOTS.to_owned(),
            self.config.max_snapshots_retained.to_string(),
        );
        v0.properties.insert(
            PROP_MAX_SNAPSHOT_LOG.to_owned(),
            self.config.max_snapshot_log_entries.to_string(),
        );
        let meta_dir_clone = metadata_dir.to_path_buf();
        let v0_path = tokio::task::spawn_blocking(move || v0.write_atomic(&meta_dir_clone))
            .await
            .map_err(|_| {
                Error::transient("IcebergSink::prepare", "metadata write task aborted")
            })??;
        let v0_path_str = path_to_utf8(&v0_path, "IcebergSink::prepare")?;

        match self
            .catalog
            .create_table(namespace, table, &v0_path_str)
            .await
        {
            Ok(entry) => Ok(entry.metadata_location),
            Err(CatalogError::TableAlreadyExists { .. }) => {
                // A competing coordinator initialized the table first; clean up our unused v0 file
                // (only if it has a distinct path) and load the canonical entry.
                let existing = self
                    .catalog
                    .load_table(namespace, table)
                    .await?
                    .ok_or_else(|| {
                        Error::transient(
                            "IcebergSink::prepare",
                            "table disappeared after concurrent create",
                        )
                    })?;
                if existing.metadata_location != v0_path_str {
                    let _ = tokio::fs::remove_file(&v0_path).await;
                }
                Ok(existing.metadata_location)
            }
            Err(err) => {
                let _ = tokio::fs::remove_file(&v0_path).await;
                Err(err.into())
            }
        }
    }
}

#[async_trait]
impl Sink for IcebergSink {
    fn kind(&self) -> &'static str {
        "iceberg"
    }

    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> Result<StageHandle> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let run_segment = sanitize_run_id_segment(ctx.run_id().as_str())?;
        let (namespace, table) = self.resolve_namespace_and_table_with_naming(
            &schema.table,
            schema.destination_naming.as_ref(),
        )?;
        let resolved_table_id = TableId::new(namespace.clone(), table.clone());
        let iceberg_schema = self.type_mapper.build_iceberg_schema(schema, mode)?;

        let table_location = self.table_location(&namespace, &table)?;
        let data_dir = table_location.join("data");
        let metadata_dir = table_location.join("metadata");
        tokio::fs::create_dir_all(&data_dir).await?;
        tokio::fs::create_dir_all(&metadata_dir).await?;

        let base_metadata_location = self
            .ensure_table_initialized(
                &namespace,
                &table,
                &table_location,
                &metadata_dir,
                &iceberg_schema,
            )
            .await?;

        let stage_id = format!("iceberg:{namespace}.{table}:{run_segment}");
        let entry = Arc::new(StageEntry {
            meta: Arc::new(StageMeta {
                namespace: namespace.clone(),
                table: table.clone(),
                target_table: resolved_table_id.clone(),
                table_location,
                arrow_schema: Arc::clone(&schema.arrow_schema),
                iceberg_schema,
                base_metadata_location,
            }),
            mutable: Mutex::new(StageMutable::default()),
        });

        {
            let mut guard = self
                .stages
                .write()
                .map_err(|_| Error::bug("IcebergSink stages write lock poisoned"))?;
            guard.insert(stage_id.clone(), entry);
        }

        tracing::info!(
            run_id = %ctx.run_id(),
            catalog = %self.catalog.catalog_name(),
            namespace = %namespace,
            table = %table,
            stage_id = %stage_id,
            "prepared Iceberg v2 sink stage"
        );

        Ok(StageHandle {
            stage_id,
            target_table: resolved_table_id,
            mode,
        })
    }

    async fn write(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        batches: SendableBatchStream,
    ) -> Result<PartitionWrite> {
        self.write_with_checkpoint(ctx, handle, part, batches).await
    }

    async fn commit(
        &self,
        ctx: &Ctx,
        handle: StageHandle,
        mut writes: Vec<PartitionWrite>,
    ) -> Result<CommitInfo> {
        let tally = validate_commit_writes(ctx, &writes, "IcebergSink::commit")?;

        // Order partition writes deterministically by PartitionId so parallel worker completion
        // order never changes manifest ordering or deterministic snapshot IDs.
        writes.sort_by_key(|w| w.partition_id);

        let stage = self.get_stage(&handle.stage_id)?;
        let meta = Arc::clone(&stage.meta);
        let CommitStageSnapshot {
            staged_files,
            has_collision_candidates,
        } = Self::snapshot_stage_for_commit(&stage, &handle.stage_id)?;
        let run_segment = sanitize_run_id_segment(ctx.run_id().as_str())?;
        let data_dir = meta.table_location.join("data");

        let (mut resolved_entries, uncached_tasks) =
            partition_commit_artifacts(&writes, &staged_files);
        let has_uncached_artifacts = !uncached_tasks.is_empty();
        if has_uncached_artifacts {
            let inspected = inspect_uncached_artifacts(
                ctx,
                uncached_tasks,
                data_dir,
                Arc::new(meta.iceberg_schema.clone()),
            )
            .await?;
            for (slot_idx, entry) in inspected {
                if let Some(slot) = resolved_entries.get_mut(slot_idx) {
                    *slot = Some(entry);
                }
            }
        }
        let added_files: Vec<DataFileEntry> = resolved_entries
            .into_iter()
            .map(|opt| opt.ok_or_else(|| Error::bug("missing inspected DataFileEntry slot")))
            .collect::<Result<Vec<_>>>()?;

        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let meta_for_build = Arc::clone(&meta);
        let run_for_build = run_segment;
        let partitions_committed = writes.len();
        let max_delta_manifests = self.config.max_delta_manifests;
        let needs_collision_scan = has_collision_candidates || has_uncached_artifacts;

        let committed = tokio::task::spawn_blocking(move || {
            write_snapshot_files_blocking(
                &meta_for_build,
                &added_files,
                partitions_committed,
                &run_for_build,
                max_delta_manifests,
                needs_collision_scan,
            )
        })
        .await
        .map_err(|_| {
            Error::transient("IcebergSink::commit", "metadata commit build task aborted")
        })??;

        let cas_result = self
            .catalog
            .commit_metadata_cas(
                &meta.namespace,
                &meta.table,
                &meta.base_metadata_location,
                &committed.new_meta_location,
            )
            .await;

        if let Err(err) = cas_result {
            // Best-effort cleanup of orphaned metadata, manifest list, and delta manifest written
            // by this losing commit.
            let _ = tokio::fs::remove_file(&committed.new_meta_path).await;
            let _ = tokio::fs::remove_file(&committed.manifest_path).await;
            let _ = tokio::fs::remove_file(&committed.delta_manifest_path).await;
            return Err(err.into());
        }

        let snapshot_id = committed.snapshot_id;
        let _ = self.remove_stage(&handle.stage_id)?;

        tracing::info!(
            run_id = %ctx.run_id(),
            catalog = %self.catalog.catalog_name(),
            namespace = %meta.namespace,
            table = %meta.table,
            snapshot_id,
            partitions = tally.partitions_committed,
            total_rows = tally.total_rows,
            total_bytes = tally.total_bytes,
            "committed Iceberg v2 snapshot via catalog CAS"
        );

        Ok(CommitInfo {
            commit_id: format!("iceberg-snap-{snapshot_id}"),
            partitions_committed: tally.partitions_committed,
            total_rows: tally.total_rows,
            total_bytes: tally.total_bytes,
        })
    }

    async fn abort(&self, ctx: &Ctx, handle: StageHandle) -> Result<()> {
        let Some(stage) = self.remove_stage(&handle.stage_id)? else {
            return Ok(());
        };

        let (created_paths, collision_candidates): (Vec<PathBuf>, Vec<PathBuf>) = {
            let mut mutable = stage
                .mutable
                .lock()
                .map_err(|_| Error::bug("IcebergSink stage mutable lock poisoned"))?;
            (
                std::mem::take(&mut mutable.created_paths)
                    .into_iter()
                    .collect(),
                std::mem::take(&mut mutable.collision_candidates)
                    .into_iter()
                    .collect(),
            )
        };

        let mut paths_to_remove = created_paths;
        if !collision_candidates.is_empty() {
            let base_meta_path = PathBuf::from(&stage.meta.base_metadata_location);
            let committed_paths =
                tokio::task::spawn_blocking(move || -> Result<BTreeSet<String>> {
                    let meta = TableMetadataV2::load_from_file(&base_meta_path)?;
                    meta.load_current_manifest_paths()
                })
                .await
                .map_err(|_| {
                    Error::transient("IcebergSink::abort", "metadata load task aborted")
                })??;

            for candidate in collision_candidates {
                let is_committed = candidate
                    .to_str()
                    .is_some_and(|s| committed_paths.contains(s));
                if !is_committed {
                    paths_to_remove.push(candidate);
                }
            }
        }

        let mut removed: usize = 0;
        for path in &paths_to_remove {
            match tokio::fs::remove_file(path).await {
                Ok(()) => {
                    removed = removed.saturating_add(1);
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(Error::Io(err)),
            }
        }

        tracing::info!(
            run_id = %ctx.run_id(),
            namespace = %stage.meta.namespace,
            table = %stage.meta.table,
            stage_id = %handle.stage_id,
            removed_files = removed,
            "aborted Iceberg sink stage and cleaned up uncommitted Parquet files"
        );

        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.type_mapper
    }

    async fn execute_post_commit_sql(
        &self,
        ctx: &Ctx,
        request: &PostCommitSqlRequest,
    ) -> Result<PostCommitSqlOutcome> {
        const CONTEXT: &str = "sink-iceberg::post_commit_sql";
        if !self.config.duckdb_post_job_enabled {
            return Err(Error::data(
                CONTEXT,
                "DuckDB post-job SQL execution is disabled for this Iceberg sink",
            ));
        }
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        if request.timeout.is_zero() {
            return Err(Error::data(
                CONTEXT,
                "post-commit SQL timeout must be greater than zero",
            ));
        }
        if request.sql.trim().is_empty() {
            return Err(Error::data(
                CONTEXT,
                "post-commit SQL script must not be empty",
            ));
        }
        validate_post_commit_sql(&request.sql)?;

        let entries = self.catalog.list_tables().await?;
        let specs: Vec<DuckDbViewSpec> = entries.iter().map(DuckDbViewSpec::from).collect();
        let views_sql = render_duckdb_views_sql(&specs)?;
        tracing::info!(
            run_id = %ctx.run_id(),
            catalog = %self.catalog.catalog_name(),
            script_name = %request.script_name,
            commit_id = %request.commit_id,
            timeout_ms = request.timeout.as_millis(),
            "executing Iceberg DuckDB post-commit SQL script"
        );

        #[cfg(test)]
        if let Some(executor) = &self.duckdb_executor {
            return executor
                .execute(ctx, &views_sql, &request.sql, request.timeout)
                .await;
        }

        let allowed_dirs =
            collect_allowed_duckdb_directories(&self.config.warehouse_root, &entries);
        let default_executor = self
            .config
            .duckdb_binary_path
            .as_ref()
            .map_or_else(CliDuckDbExecutor::default, CliDuckDbExecutor::new)
            .with_allowed_directories(allowed_dirs);
        default_executor
            .execute(ctx, &views_sql, &request.sql, request.timeout)
            .await
    }
}

/// Derive the minimal set of `DuckDB` `allowed_directories` prefixes needed for lazy
/// `iceberg_scan(...)` reads against committed tables: the configured local `warehouse_root` plus
/// table roots for any remote object-store metadata URLs (`s3://`, `gs://`, `az://`, `abfs://`,
/// `abfss://`, `r2://`). Local catalog paths outside `warehouse_root` are never added.
fn collect_allowed_duckdb_directories(
    warehouse_root: &Path,
    entries: &[CatalogTableEntry],
) -> Vec<String> {
    let mut dirs = BTreeSet::new();
    if let Some(root) = warehouse_root.to_str() {
        let trimmed = root.trim();
        if !trimmed.is_empty() {
            dirs.insert(trimmed.to_owned());
        }
    }
    for entry in entries {
        if let Some(remote_root) = extract_remote_table_root(&entry.metadata_location) {
            dirs.insert(remote_root);
        }
    }
    dirs.into_iter().collect()
}

fn extract_remote_table_root(metadata_location: &str) -> Option<String> {
    const REMOTE_SCHEMES: &[&str] = &["s3://", "gs://", "az://", "abfs://", "abfss://", "r2://"];
    let lower = metadata_location.to_ascii_lowercase();
    let scheme = REMOTE_SCHEMES.iter().find(|s| lower.starts_with(*s))?;
    if let Some((root, _)) = metadata_location.split_once("/metadata/")
        && root.len() > scheme.len()
    {
        return Some(root.to_owned());
    }
    let (root, _) = metadata_location.rsplit_once('/')?;
    if root.len() > scheme.len() {
        return Some(root.to_owned());
    }
    None
}

fn partition_commit_artifacts(
    writes: &[PartitionWrite],
    staged_files: &BTreeMap<PartitionId, Arc<[DataFileEntry]>>,
) -> (Vec<Option<DataFileEntry>>, Vec<(usize, PathBuf)>) {
    let total_artifacts: usize = writes.iter().map(|w| w.artifact_ids.len()).sum();
    let mut resolved_entries = vec![None; total_artifacts];
    let mut uncached_tasks = Vec::new();
    let mut slot_idx: usize = 0;

    for write in writes {
        if let Some(staged) = staged_files.get(&write.partition_id) {
            let staged_paths: Vec<&str> = staged.iter().map(|e| e.file_path.as_str()).collect();
            let write_paths: Vec<&str> = write.artifact_ids.iter().map(String::as_str).collect();
            if staged_paths == write_paths {
                for entry in staged.iter() {
                    if let Some(slot) = resolved_entries.get_mut(slot_idx) {
                        *slot = Some(entry.clone());
                    }
                    slot_idx = slot_idx.saturating_add(1);
                }
                continue;
            }
        }

        // Distributed-worker fallback: inspect Parquet files written by other workers after
        // verifying every path stays strictly under `<table_location>/data/`.
        for artifact in &write.artifact_ids {
            uncached_tasks.push((slot_idx, PathBuf::from(artifact)));
            slot_idx = slot_idx.saturating_add(1);
        }
    }

    (resolved_entries, uncached_tasks)
}

async fn inspect_uncached_artifacts(
    ctx: &Ctx,
    uncached_tasks: Vec<(usize, PathBuf)>,
    data_dir: PathBuf,
    iceberg_schema: Arc<IcebergSchema>,
) -> Result<Vec<(usize, DataFileEntry)>> {
    if ctx.is_cancelled() {
        return Err(Error::Cancelled);
    }
    if uncached_tasks.is_empty() {
        return Ok(Vec::new());
    }

    let data_dir_for_canon = data_dir.clone();
    let canonical_data_dir = Arc::new(
        tokio::task::spawn_blocking(move || {
            std::fs::canonicalize(&data_dir_for_canon).map_err(Error::Io)
        })
        .await
        .map_err(|_| {
            Error::transient(
                "IcebergSink::commit",
                "data directory canonicalization task aborted",
            )
        })??,
    );

    let worker_count = uncached_tasks
        .len()
        .min(commit_inspect_concurrency())
        .max(1);
    let tasks = Arc::new(uncached_tasks);
    let data_dir = Arc::new(data_dir);
    let next_idx = Arc::new(AtomicUsize::new(0));
    let failed = Arc::new(AtomicBool::new(false));

    let mut join_set = tokio::task::JoinSet::new();
    for _ in 0..worker_count {
        let tasks = Arc::clone(&tasks);
        let next_idx = Arc::clone(&next_idx);
        let failed = Arc::clone(&failed);
        let data_dir = Arc::clone(&data_dir);
        let canonical_data_dir = Arc::clone(&canonical_data_dir);
        let schema = Arc::clone(&iceberg_schema);
        let cancel = ctx.cancel().clone();

        join_set.spawn_blocking(move || {
            let mut local_entries = Vec::new();
            loop {
                if cancel.is_cancelled() {
                    return Err(Error::Cancelled);
                }
                if failed.load(Ordering::Acquire) {
                    return Ok(local_entries);
                }
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                let Some((slot_idx, candidate)) = tasks.get(idx) else {
                    break;
                };
                match ensure_path_within_canonical_dir(candidate, &data_dir, &canonical_data_dir)
                    .and_then(|()| inspect_parquet_file(candidate, &schema))
                {
                    Ok(entry) => local_entries.push((*slot_idx, entry)),
                    Err(err) => {
                        failed.store(true, Ordering::Release);
                        return Err(err);
                    }
                }
            }
            Ok(local_entries)
        });
    }

    let mut inspected = Vec::with_capacity(tasks.len());
    while let Some(joined) = join_set.join_next().await {
        let batch = joined.map_err(|_| {
            Error::transient("IcebergSink::commit", "artifact inspection task aborted")
        })??;
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        inspected.extend(batch);
    }

    Ok(inspected)
}

struct CommittedSnapshotFiles {
    snapshot_id: i64,
    delta_manifest_path: PathBuf,
    manifest_path: PathBuf,
    new_meta_path: PathBuf,
    new_meta_location: String,
}

fn persist_delta_manifest(
    data_files: Vec<DataFileEntry>,
    schema_id: i32,
    snap_id: i64,
    next_seq: i64,
    metadata_dir: &Path,
    count_overflow_msg: &'static str,
) -> Result<(PathBuf, ManifestFileRef)> {
    let file_count = u64::try_from(data_files.len())
        .map_err(|_| Error::data("IcebergSink::commit", count_overflow_msg))?;
    let (records, bytes) = sum_file_stats(&data_files)?;

    let delta = DeltaManifest {
        format_version: ICEBERG_FORMAT_VERSION,
        snapshot_id: snap_id,
        sequence_number: next_seq,
        schema_id,
        data_files,
    };
    let delta_path = delta.write_atomic(metadata_dir)?;
    let delta_path_str = path_to_utf8(&delta_path, "IcebergSink::commit")?;
    let manifest_ref = ManifestFileRef {
        manifest_path: delta_path_str,
        sequence_number: next_seq,
        added_files_count: file_count,
        added_rows_count: records,
        added_bytes_count: bytes,
    };
    Ok((delta_path, manifest_ref))
}

fn write_compacted_delta_manifest(
    base_meta: &TableMetadataV2,
    added_files: &[DataFileEntry],
    overwrites_existing: bool,
    snap_id: i64,
    next_seq: i64,
    metadata_dir: &Path,
) -> Result<(PathBuf, Vec<ManifestFileRef>, Option<SnapshotTotals>)> {
    let mut prior_files = base_meta
        .load_current_manifest()?
        .map_or_else(Vec::new, |manifest| manifest.data_files);
    if overwrites_existing {
        // Replace any file path overwritten idempotently, preserving all other prior files.
        let added_path_set: BTreeSet<&str> =
            added_files.iter().map(|f| f.file_path.as_str()).collect();
        prior_files.retain(|f| !added_path_set.contains(f.file_path.as_str()));
    }
    prior_files.extend(added_files.iter().cloned());

    let (delta_path, manifest_ref) = persist_delta_manifest(
        prior_files,
        base_meta.current_schema_id,
        snap_id,
        next_seq,
        metadata_dir,
        "total data file count overflow",
    )?;
    let totals = SnapshotTotals {
        total_data_files: manifest_ref.added_files_count,
        total_records: manifest_ref.added_rows_count,
        total_files_size: manifest_ref.added_bytes_count,
    };
    Ok((delta_path, vec![manifest_ref], Some(totals)))
}

fn write_incremental_delta_manifest(
    parent_manifest_list: Option<SnapshotManifest>,
    added_files: &[DataFileEntry],
    schema_id: i32,
    snap_id: i64,
    next_seq: i64,
    metadata_dir: &Path,
) -> Result<(PathBuf, Vec<ManifestFileRef>, Option<SnapshotTotals>)> {
    let (delta_path, manifest_ref) = persist_delta_manifest(
        added_files.to_vec(),
        schema_id,
        snap_id,
        next_seq,
        metadata_dir,
        "added data file count overflow",
    )?;
    let mut manifests = parent_manifest_list.map_or_else(Vec::new, |parent| parent.manifests);
    manifests.push(manifest_ref);
    Ok((delta_path, manifests, None))
}

fn write_snapshot_files_blocking(
    meta: &StageMeta,
    added_files: &[DataFileEntry],
    partitions_committed: usize,
    run_id: &str,
    max_delta_manifests: usize,
    needs_collision_scan: bool,
) -> Result<CommittedSnapshotFiles> {
    let metadata_dir = meta.table_location.join("metadata");
    let base_meta_path = Path::new(&meta.base_metadata_location);
    let base_meta = TableMetadataV2::load_from_file(base_meta_path)?;
    let parent_manifest_list = base_meta.load_current_manifest_list()?;

    let overwrites_existing = if parent_manifest_list.is_some() && needs_collision_scan {
        let committed_paths = base_meta.load_current_manifest_paths()?;
        added_files
            .iter()
            .any(|f| committed_paths.contains(&f.file_path))
    } else {
        false
    };
    let parent_is_legacy = parent_manifest_list
        .as_ref()
        .is_some_and(|m| m.manifests.is_empty() && !m.data_files.is_empty());
    let needs_compaction = parent_manifest_list
        .as_ref()
        .is_some_and(|m| m.manifests.len() >= max_delta_manifests);
    let parent_missing_totals = base_meta
        .current_snapshot()
        .is_some_and(|snap| parse_snapshot_totals(snap).is_none());

    let next_seq = base_meta.next_sequence_number()?;
    let snap_id = deterministic_snapshot_id(&base_meta.table_uuid, next_seq, run_id, added_files);

    let (delta_manifest_path, manifest_refs, explicit_totals) =
        if overwrites_existing || parent_is_legacy || needs_compaction || parent_missing_totals {
            write_compacted_delta_manifest(
                &base_meta,
                added_files,
                overwrites_existing,
                snap_id,
                next_seq,
                &metadata_dir,
            )?
        } else {
            write_incremental_delta_manifest(
                parent_manifest_list,
                added_files,
                base_meta.current_schema_id,
                snap_id,
                next_seq,
                &metadata_dir,
            )?
        };

    let manifest = SnapshotManifest {
        format_version: ICEBERG_FORMAT_VERSION,
        snapshot_id: snap_id,
        sequence_number: next_seq,
        schema_id: base_meta.current_schema_id,
        data_files: Vec::new(),
        manifests: manifest_refs,
    };
    let manifest_path = match manifest.write_atomic(&metadata_dir) {
        Ok(path) => path,
        Err(err) => {
            let _ = std::fs::remove_file(&delta_manifest_path);
            return Err(err);
        }
    };
    let manifest_path_str = path_to_utf8(&manifest_path, "IcebergSink::commit")?;

    let timestamp_ms = current_timestamp_ms();
    let (next_meta, _snap) = match base_meta.with_appended_snapshot(&SnapshotCommitParams {
        previous_metadata_file: &meta.base_metadata_location,
        snapshot_id: snap_id,
        sequence_number: next_seq,
        manifest_list_path: &manifest_path_str,
        added_files,
        totals: explicit_totals,
        run_id,
        partitions_committed,
        timestamp_ms,
    }) {
        Ok(res) => res,
        Err(err) => {
            let _ = std::fs::remove_file(&manifest_path);
            let _ = std::fs::remove_file(&delta_manifest_path);
            return Err(err);
        }
    };

    let new_meta_path = match next_meta.write_atomic(&metadata_dir) {
        Ok(path) => path,
        Err(err) => {
            let _ = std::fs::remove_file(&manifest_path);
            let _ = std::fs::remove_file(&delta_manifest_path);
            return Err(err);
        }
    };
    let new_meta_location = path_to_utf8(&new_meta_path, "IcebergSink::commit")?;
    Ok(CommittedSnapshotFiles {
        snapshot_id: snap_id,
        delta_manifest_path,
        manifest_path,
        new_meta_path,
        new_meta_location,
    })
}

fn path_to_utf8(path: &Path, context: &'static str) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| Error::data(context, "filesystem path is not valid UTF-8"))
}

fn is_direct_child_of(candidate: &Path, dir: &Path) -> bool {
    let Ok(relative) = candidate.strip_prefix(dir) else {
        return false;
    };
    let mut components = relative.components();
    matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(_)), None)
    )
}

fn ensure_path_within_canonical_dir(
    candidate: &Path,
    data_dir: &Path,
    canonical_dir: &Path,
) -> Result<()> {
    if is_direct_child_of(candidate, canonical_dir) || is_direct_child_of(candidate, data_dir) {
        let meta = std::fs::symlink_metadata(candidate)?;
        if meta.file_type().is_file() {
            return Ok(());
        }
    }

    let canonical_file = std::fs::canonicalize(candidate)?;
    if !canonical_file.starts_with(canonical_dir) {
        return Err(Error::data(
            "IcebergSink::commit",
            "artifact path escapes table data directory",
        ));
    }
    Ok(())
}

#[cfg(test)]
fn ensure_path_within_dir(candidate: &Path, expected_dir: &Path) -> Result<()> {
    let canonical_dir = std::fs::canonicalize(expected_dir)?;
    ensure_path_within_canonical_dir(candidate, expected_dir, &canonical_dir)
}

fn validate_batch_schema_cached(
    expected: &SchemaRef,
    actual: &SchemaRef,
    last_validated: &mut Option<SchemaRef>,
) -> Result<()> {
    if Arc::ptr_eq(actual, expected)
        || last_validated
            .as_ref()
            .is_some_and(|cached| Arc::ptr_eq(actual, cached))
    {
        return Ok(());
    }
    validate_batch_schema(expected.as_ref(), actual.as_ref())?;
    *last_validated = Some(Arc::clone(actual));
    Ok(())
}

fn validate_batch_schema(expected: &Schema, actual: &Schema) -> Result<()> {
    if expected.fields().len() != actual.fields().len() {
        return Err(Error::data(
            "IcebergSink::write",
            format!(
                "batch column count ({}) does not match prepared schema ({})",
                actual.fields().len(),
                expected.fields().len()
            ),
        ));
    }

    for (idx, (exp, act)) in expected
        .fields()
        .iter()
        .zip(actual.fields().iter())
        .enumerate()
    {
        if exp.name() != act.name() {
            return Err(Error::data(
                "IcebergSink::write",
                format!(
                    "column {idx} name mismatch: expected `{}`, got `{}`",
                    exp.name(),
                    act.name()
                ),
            ));
        }
        if exp.data_type() != act.data_type() {
            return Err(Error::data(
                "IcebergSink::write",
                format!(
                    "column `{}` data type mismatch: expected {:?}, got {:?}",
                    exp.name(),
                    exp.data_type(),
                    act.data_type()
                ),
            ));
        }
        if exp.is_nullable() != act.is_nullable() {
            return Err(Error::data(
                "IcebergSink::write",
                format!(
                    "column `{}` nullability mismatch: expected {}, got {}",
                    exp.name(),
                    exp.is_nullable(),
                    act.is_nullable()
                ),
            ));
        }
        if exp.metadata().get(LOGICAL_TYPE_METADATA_KEY)
            != act.metadata().get(LOGICAL_TYPE_METADATA_KEY)
        {
            return Err(Error::data(
                "IcebergSink::write",
                format!("column `{}` logical type metadata mismatch", exp.name()),
            ));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::InMemorySqlCatalog;

    #[test]
    fn table_location_rejects_path_traversal_identifiers() {
        let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new("/tmp/unbak_warehouse", "dbo"),
            catalog as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        let ok = sink.table_location("dbo", "patients").expect("valid");
        assert_eq!(ok, PathBuf::from("/tmp/unbak_warehouse/dbo/patients"));
        assert!(sink.table_location("../etc", "passwd").is_err());
        assert!(sink.table_location("dbo", "../../secret").is_err());
        assert!(sink.table_location("dbo/sub", "patients").is_err());
    }

    #[test]
    fn config_builders_getters_debug_and_new_validation_errors() {
        let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
        let cfg = IcebergConfig::new("/tmp/unbak_wh", "default_ns")
            .with_zstd_level(5)
            .with_batch_budget_bytes(1024 * 1024)
            .with_target_file_size_bytes(32 * 1024 * 1024)
            .with_max_row_group_bytes(4 * 1024 * 1024);
        let sink = IcebergSink::new(cfg.clone(), Arc::clone(&catalog) as Arc<dyn LakeCatalog>)
            .expect("sink");
        assert_eq!(sink.config(), &cfg);
        assert_eq!(sink.config().target_file_size_bytes, 32 * 1024 * 1024);
        assert_eq!(sink.config().max_row_group_bytes, 4 * 1024 * 1024);
        assert_eq!(sink.catalog().catalog_name(), "unbak_lake");
        let dbg = format!("{sink:?}");
        assert!(dbg.contains("IcebergSink"));
        assert!(dbg.contains("unbak_lake"));

        // Empty table.schema falls back to default_namespace.
        let (ns, tbl) = sink
            .resolve_namespace_and_table_with_naming(&TableId::new("", "events"), None)
            .expect("fallback ns");
        assert_eq!(ns, "default_ns");
        assert_eq!(tbl, "events");

        // Invalid warehouse_root, namespace, zstd_level, batch_budget_bytes,
        // target_file_size_bytes, and max_row_group_bytes.
        assert!(
            IcebergSink::new(
                IcebergConfig::new("", "dbo"),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "bad;ns"),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo").with_zstd_level(0),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo").with_zstd_level(23),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo").with_batch_budget_bytes(0),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo")
                    .with_batch_budget_bytes(MAX_BUDGET_CAPACITY + 1),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo").with_target_file_size_bytes(0),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo")
                    .with_target_file_size_bytes(MAX_TARGET_FILE_SIZE_BYTES + 1),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo").with_max_row_group_bytes(0),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );
        assert!(
            IcebergSink::new(
                IcebergConfig::new("/tmp/wh", "dbo")
                    .with_max_row_group_bytes(MAX_BUDGET_CAPACITY + 1),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>
            )
            .is_err()
        );

        #[cfg(unix)]
        {
            use std::ffi::OsString;
            use std::os::unix::ffi::OsStringExt;
            let non_utf8 = PathBuf::from(OsString::from_vec(vec![0xff, 0xfe]));
            assert!(path_to_utf8(&non_utf8, "test").is_err());
        }
    }

    #[test]
    fn validate_batch_schema_detects_all_mismatch_kinds() {
        use arrow_schema::Field;
        use unbak_types::LogicalType;

        let expected = Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Uuid.to_arrow_field("uid", true).expect("uid"),
        ]);

        // 1. Column count mismatch.
        let wrong_count = Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]);
        assert!(validate_batch_schema(&expected, &wrong_count).is_err());

        // 2. Column name mismatch.
        let wrong_name = Schema::new(vec![
            LogicalType::Int64
                .to_arrow_field("other_id", false)
                .expect("id"),
            LogicalType::Uuid.to_arrow_field("uid", true).expect("uid"),
        ]);
        assert!(validate_batch_schema(&expected, &wrong_name).is_err());

        // 3. Data type mismatch.
        let wrong_type = Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).expect("id"),
            LogicalType::Uuid.to_arrow_field("uid", true).expect("uid"),
        ]);
        assert!(validate_batch_schema(&expected, &wrong_type).is_err());

        // 4. Nullability mismatch.
        let wrong_null = Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", true).expect("id"),
            LogicalType::Uuid.to_arrow_field("uid", true).expect("uid"),
        ]);
        assert!(validate_batch_schema(&expected, &wrong_null).is_err());

        // 5. Logical type metadata mismatch (FixedSizeBinary(16) without UUID metadata).
        let wrong_meta = Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            Field::new("uid", arrow_schema::DataType::FixedSizeBinary(16), true),
        ]);
        assert!(validate_batch_schema(&expected, &wrong_meta).is_err());
    }

    /// Mock catalog injecting concurrent-create race and backend error outcomes.
    struct RaceCatalog {
        mode: RaceMode,
        winner_metadata_location: String,
        load_calls: std::sync::atomic::AtomicUsize,
    }

    #[derive(Clone, Copy)]
    enum RaceMode {
        AlreadyExistsThenFound,
        AlreadyExistsThenGone,
        BackendErrorOnCreate,
    }

    #[async_trait]
    impl LakeCatalog for RaceCatalog {
        fn catalog_name(&self) -> &'static str {
            "race_lake"
        }

        async fn load_table(
            &self,
            namespace: &str,
            table: &str,
        ) -> std::result::Result<Option<crate::catalog::CatalogTableEntry>, CatalogError> {
            let n = self
                .load_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            match (self.mode, n) {
                (RaceMode::AlreadyExistsThenFound, 1..) => {
                    Ok(Some(crate::catalog::CatalogTableEntry {
                        catalog_name: "race_lake".to_owned(),
                        namespace: namespace.to_owned(),
                        table_name: table.to_owned(),
                        metadata_location: self.winner_metadata_location.clone(),
                        previous_metadata_location: None,
                    }))
                }
                _ => Ok(None),
            }
        }

        async fn create_table(
            &self,
            namespace: &str,
            table: &str,
            _initial_metadata_location: &str,
        ) -> std::result::Result<crate::catalog::CatalogTableEntry, CatalogError> {
            match self.mode {
                RaceMode::AlreadyExistsThenFound | RaceMode::AlreadyExistsThenGone => {
                    Err(CatalogError::TableAlreadyExists {
                        catalog: "race_lake".to_owned(),
                        namespace: namespace.to_owned(),
                        table: table.to_owned(),
                    })
                }
                RaceMode::BackendErrorOnCreate => Err(CatalogError::Backend {
                    detail: "injected backend create error".to_owned(),
                }),
            }
        }

        async fn commit_metadata_cas(
            &self,
            _namespace: &str,
            _table: &str,
            _expected_prev_location: &str,
            _new_location: &str,
        ) -> std::result::Result<crate::catalog::CatalogTableEntry, CatalogError> {
            Err(CatalogError::Backend {
                detail: "unused".to_owned(),
            })
        }

        async fn list_tables(
            &self,
        ) -> std::result::Result<Vec<crate::catalog::CatalogTableEntry>, CatalogError> {
            Ok(vec![])
        }
    }

    #[tokio::test]
    async fn sink_handles_concurrent_create_race_unknown_handles_overflows_and_path_escape() {
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};
        use unbak_types::LogicalType;

        let dir =
            std::env::temp_dir().join(format!("unbak-iceberg-sink-edges-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "race_tbl"),
            arrow_schema: Arc::clone(&arrow_schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");

        // Pre-write a valid winner v0 metadata file so AlreadyExistsThenFound succeeds.
        let table_loc = dir.join("dbo").join("race_tbl");
        let meta_dir = table_loc.join("metadata");
        std::fs::create_dir_all(&meta_dir).expect("mkdir meta");
        let winner_v0 = TableMetadataV2::new_empty(
            deterministic_table_uuid("race_lake", "dbo", "race_tbl"),
            table_loc.to_str().expect("utf8"),
            iceberg_schema,
            1_700_000_000_000,
        )
        .expect("v0");
        let winner_path = winner_v0.write_atomic(&meta_dir).expect("write winner v0");
        let winner_str = winner_path.to_str().expect("utf8").to_owned();

        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("race-run"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        // 1. Concurrent TableAlreadyExists -> falls back to winner metadata and cleans up unused v0.
        let race_ok = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::new(RaceCatalog {
                mode: RaceMode::AlreadyExistsThenFound,
                winner_metadata_location: winner_str.clone(),
                load_calls: std::sync::atomic::AtomicUsize::new(0),
            }),
        )
        .expect("sink");
        let h_race = race_ok
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare recovers from concurrent create");
        race_ok.abort(&ctx, h_race).await.expect("abort");

        // 2. Concurrent TableAlreadyExists where table disappears -> transient error.
        let race_gone = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::new(RaceCatalog {
                mode: RaceMode::AlreadyExistsThenGone,
                winner_metadata_location: winner_str.clone(),
                load_calls: std::sync::atomic::AtomicUsize::new(0),
            }),
        )
        .expect("sink");
        assert!(
            race_gone
                .prepare(&ctx, &target, WriteMode::Raw)
                .await
                .is_err()
        );

        // 3. Backend error on create_table cleans up temp v0 and propagates error.
        let race_err = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::new(RaceCatalog {
                mode: RaceMode::BackendErrorOnCreate,
                winner_metadata_location: winner_str,
                load_calls: std::sync::atomic::AtomicUsize::new(0),
            }),
        )
        .expect("sink");
        assert!(
            race_err
                .prepare(&ctx, &target, WriteMode::Raw)
                .await
                .is_err()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sink_handles_unknown_handles_overflows_path_escape_and_missing_abort_files() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, PartitionSpec, Projection, RunId, Selection};
        use unbak_types::LogicalType;

        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-sink-handle-edges-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "edge_tbl"),
            arrow_schema: Arc::clone(&arrow_schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("edge-run"), budget, CancellationToken::new());

        let catalog = Arc::new(InMemorySqlCatalog::new("edge_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");

        let sel = Selection::new(
            target.table.clone(),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let p0 = Partition::new(
            "test",
            sel.clone(),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 1,
            },
            None,
        );
        let p1 = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 1,
                start_offset: 1,
                end_offset: 2,
            },
            None,
        );

        // Unknown handle in write and commit.
        let ghost = StageHandle {
            stage_id: "nonexistent".to_owned(),
            target_table: target.table.clone(),
            mode: WriteMode::Raw,
        };
        assert!(
            sink.write(&ctx, &ghost, &p0, Box::pin(stream::empty()))
                .await
                .is_err()
        );
        assert!(sink.commit(&ctx, ghost.clone(), vec![]).await.is_err());
        // Abort on unknown handle is idempotent Ok(()).
        sink.abort(&ctx, ghost).await.expect("abort unknown is ok");

        // Mismatched target_table on write.
        let wrong_tbl_handle = StageHandle {
            stage_id: handle.stage_id.clone(),
            target_table: TableId::new("dbo", "other_tbl"),
            mode: WriteMode::Raw,
        };
        assert!(
            sink.write(&ctx, &wrong_tbl_handle, &p0, Box::pin(stream::empty()))
                .await
                .is_err()
        );

        // Commit total_rows and total_bytes overflow checks.
        let mk_pw = |partition_id, rows_written, bytes_written| PartitionWrite {
            partition_id,
            rows_written,
            bytes_written,
            artifact_ids: vec![],
        };
        let overflow_rows = vec![mk_pw(p0.id, u64::MAX, 10), mk_pw(p1.id, 1, 10)];
        assert!(
            sink.commit(&ctx, handle.clone(), overflow_rows)
                .await
                .is_err()
        );
        let overflow_bytes = vec![mk_pw(p0.id, 1, u64::MAX), mk_pw(p1.id, 1, 1)];
        assert!(
            sink.commit(&ctx, handle.clone(), overflow_bytes)
                .await
                .is_err()
        );
        sink.abort(&ctx, handle).await.expect("abort");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sink_rejects_escaping_artifacts_and_handles_missing_abort_files() {
        use arrow_array::{Int64Array, RecordBatch};
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, PartitionSpec, Projection, RunId, Selection};
        use unbak_types::LogicalType;

        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-sink-escape-edges-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "escape_tbl"),
            arrow_schema: Arc::clone(&arrow_schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("escape-run"), budget, CancellationToken::new());
        let catalog = Arc::new(InMemorySqlCatalog::new("escape_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            catalog as Arc<dyn LakeCatalog>,
        )
        .expect("sink");
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");
        let sel = Selection::new(
            target.table.clone(),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let p0 = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 1,
            },
            None,
        );

        // Artifact path escaping `<table_location>/data/` rejected during distributed commit.
        let outside_file = dir.join("outside.parquet");
        std::fs::write(&outside_file, b"fake").expect("write outside");
        let escape_writes = vec![PartitionWrite {
            partition_id: p0.id,
            rows_written: 1,
            bytes_written: 4,
            artifact_ids: vec![outside_file.to_str().expect("utf8").to_owned()],
        }];
        assert!(
            sink.commit(&ctx, handle.clone(), escape_writes)
                .await
                .is_err()
        );

        // Record a real batch, delete the file on disk before abort -> abort ignores NotFound.
        let batch = RecordBatch::try_new(
            Arc::clone(&arrow_schema),
            vec![Arc::new(Int64Array::from(vec![1]))],
        )
        .expect("batch");
        let w = sink
            .write(&ctx, &handle, &p0, Box::pin(stream::iter(vec![Ok(batch)])))
            .await
            .expect("write");
        std::fs::remove_file(&w.artifact_ids[0]).expect("pre-delete");
        sink.abort(&ctx, handle)
            .await
            .expect("abort tolerates NotFound");

        // Stage missing during record_partition_files returns InvalidInput.
        assert!(
            sink.record_partition_files("missing-stage", p0.id, vec![], false)
                .is_err()
        );

        // ensure_path_within_dir directly checks escape.
        let data_dir = dir.join("dbo").join("escape_tbl").join("data");
        assert!(ensure_path_within_dir(&outside_file, &data_dir).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn make_int64_target(table_name: &str) -> (TargetSchema, Arc<Schema>) {
        use unbak_types::LogicalType;

        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", table_name),
            arrow_schema: Arc::clone(&arrow_schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        (target, arrow_schema)
    }

    fn make_range_partition(table: &TableId, ordinal: u32) -> Partition {
        use unbak_core::{PartitionSpec, Projection, Selection};

        let sel = Selection::new(
            table.clone(),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: u64::from(ordinal),
                start_offset: u64::from(ordinal),
                end_offset: u64::from(ordinal) + 1,
            },
            None,
        )
    }

    fn make_int64_batch(schema: &Arc<Schema>, values: Vec<i64>) -> arrow_array::RecordBatch {
        use arrow_array::{Int64Array, RecordBatch};

        RecordBatch::try_new(Arc::clone(schema), vec![Arc::new(Int64Array::from(values))])
            .expect("batch")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_multi_partition_writes_and_commit_succeed() {
        use futures::stream;
        use tokio::sync::Barrier;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-concurrent-writes-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let (target, arrow_schema) = make_int64_target("concurrent_tbl");
        let catalog = Arc::new(InMemorySqlCatalog::new("concurrent_lake").expect("catalog"));
        let sink = Arc::new(
            IcebergSink::new(
                IcebergConfig::new(&dir, "dbo").with_max_row_group_bytes(16 * 1024),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
            )
            .expect("sink"),
        );
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("concurrent-run"),
            budget,
            CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");

        let worker_count: u32 = 8;
        let barrier = Arc::new(Barrier::new(worker_count as usize));
        let mut tasks = Vec::with_capacity(worker_count as usize);
        for ordinal in 0..worker_count {
            let sink = Arc::clone(&sink);
            let ctx = ctx.clone();
            let handle = handle.clone();
            let part = make_range_partition(&target.table, ordinal);
            let batch = make_int64_batch(
                &arrow_schema,
                vec![i64::from(ordinal) * 10, i64::from(ordinal) * 10 + 1],
            );
            let barrier = Arc::clone(&barrier);
            tasks.push(tokio::spawn(async move {
                barrier.wait().await;
                sink.write(
                    &ctx,
                    &handle,
                    &part,
                    Box::pin(stream::iter(vec![Ok(batch)])),
                )
                .await
            }));
        }

        let mut writes = Vec::with_capacity(worker_count as usize);
        for task in tasks {
            writes.push(task.await.expect("join").expect("partition write"));
        }

        let info = sink.commit(&ctx, handle, writes).await.expect("commit");
        assert_eq!(info.partitions_committed, worker_count as usize);
        assert_eq!(info.total_rows, u64::from(worker_count) * 2);

        let entry = catalog
            .load_table("dbo", "concurrent_tbl")
            .await
            .expect("load")
            .expect("table exists");
        let meta = TableMetadataV2::load_from_file(Path::new(&entry.metadata_location))
            .expect("load meta");
        let manifest = meta
            .load_current_manifest()
            .expect("load manifest")
            .expect("manifest exists");
        assert_eq!(manifest.data_files.len(), worker_count as usize);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cas_failure_preserves_stage_so_abort_cleans_uncommitted_and_keeps_committed() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let dir =
            std::env::temp_dir().join(format!("unbak-iceberg-cas-rollback-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let (target, arrow_schema) = make_int64_target("cas_tbl");
        let catalog = Arc::new(InMemorySqlCatalog::new("cas_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");
        let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));

        // Run 1 commits a baseline file that must survive subsequent failed CAS + abort.
        let ctx1 = Ctx::new(
            RunId::new("run-1"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h1 = sink
            .prepare(&ctx1, &target, WriteMode::Raw)
            .await
            .expect("prepare 1");
        let p0 = make_range_partition(&target.table, 0);
        let w1 = sink
            .write(
                &ctx1,
                &h1,
                &p0,
                Box::pin(stream::iter(vec![Ok(make_int64_batch(
                    &arrow_schema,
                    vec![1, 2],
                ))])),
            )
            .await
            .expect("write 1");
        let committed_file = PathBuf::from(&w1.artifact_ids[0]);
        sink.commit(&ctx1, h1, vec![w1]).await.expect("commit 1");
        assert!(committed_file.exists());

        // Run 2 prepares on v1 and writes an uncommitted file.
        let ctx2 = Ctx::new(
            RunId::new("run-2"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h2 = sink
            .prepare(&ctx2, &target, WriteMode::Raw)
            .await
            .expect("prepare 2");
        let p1 = make_range_partition(&target.table, 1);
        let w2 = sink
            .write(
                &ctx2,
                &h2,
                &p1,
                Box::pin(stream::iter(vec![Ok(make_int64_batch(
                    &arrow_schema,
                    vec![3, 4],
                ))])),
            )
            .await
            .expect("write 2");
        let uncommitted_file = PathBuf::from(&w2.artifact_ids[0]);
        assert!(uncommitted_file.exists());

        // Competing Run 3 advances the catalog before Run 2 commits, forcing a CAS conflict.
        let ctx3 = Ctx::new(
            RunId::new("run-3"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h3 = sink
            .prepare(&ctx3, &target, WriteMode::Raw)
            .await
            .expect("prepare 3");
        let w3 = sink
            .write(
                &ctx3,
                &h3,
                &p1,
                Box::pin(stream::iter(vec![Ok(make_int64_batch(
                    &arrow_schema,
                    vec![5, 6],
                ))])),
            )
            .await
            .expect("write 3");
        let winner_file = PathBuf::from(&w3.artifact_ids[0]);
        sink.commit(&ctx3, h3, vec![w3]).await.expect("commit 3");

        // Run 2's commit fails CAS and keeps its stage registered for abort cleanup.
        assert!(sink.commit(&ctx2, h2.clone(), vec![w2]).await.is_err());
        assert!(uncommitted_file.exists());

        // Aborting Run 2 deletes only its uncommitted Parquet file, leaving committed files intact.
        sink.abort(&ctx2, h2).await.expect("abort 2");
        assert!(!uncommitted_file.exists());
        assert!(committed_file.exists());
        assert!(winner_file.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn post_abort_and_post_commit_writes_are_rejected() {
        use futures::stream;
        use tokio::sync::oneshot;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-post-abort-write-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let (target, arrow_schema) = make_int64_target("abort_race_tbl");
        let catalog = Arc::new(InMemorySqlCatalog::new("abort_race_lake").expect("catalog"));
        let sink = Arc::new(
            IcebergSink::new(
                IcebergConfig::new(&dir, "dbo"),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
            )
            .expect("sink"),
        );
        let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));

        // 1. In-flight write finishes after stage is aborted -> rejected with Error::data.
        let ctx1 = Ctx::new(
            RunId::new("abort-race-run"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h1 = sink
            .prepare(&ctx1, &target, WriteMode::Raw)
            .await
            .expect("prepare 1");
        let p0 = make_range_partition(&target.table, 0);
        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let batch = make_int64_batch(&arrow_schema, vec![10, 20]);
        let paused_stream: SendableBatchStream = Box::pin(stream::once(async move {
            let _ = entered_tx.send(());
            let _ = release_rx.await;
            Ok(batch)
        }));

        let sink_clone = Arc::clone(&sink);
        let ctx1_clone = ctx1.clone();
        let h1_clone = h1.clone();
        let write_task = tokio::spawn(async move {
            sink_clone
                .write(&ctx1_clone, &h1_clone, &p0, paused_stream)
                .await
        });

        entered_rx.await.expect("write entered");
        sink.abort(&ctx1, h1).await.expect("abort 1");
        let _ = release_tx.send(());

        let write_err = write_task
            .await
            .expect("join")
            .expect_err("write after abort must fail");
        assert!(matches!(write_err, Error::InvalidInput { .. }));
        assert!(write_err.to_string().contains("aborted or finalized"));

        // 2. Write started after commit is rejected with Error::data.
        let ctx2 = Ctx::new(
            RunId::new("post-commit-run"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h2 = sink
            .prepare(&ctx2, &target, WriteMode::Raw)
            .await
            .expect("prepare 2");
        let p1 = make_range_partition(&target.table, 1);
        let w2 = sink
            .write(
                &ctx2,
                &h2,
                &p1,
                Box::pin(stream::iter(vec![Ok(make_int64_batch(
                    &arrow_schema,
                    vec![30],
                ))])),
            )
            .await
            .expect("write 2");
        sink.commit(&ctx2, h2.clone(), vec![w2])
            .await
            .expect("commit 2");

        let post_commit_err = sink
            .write(&ctx2, &h2, &p1, Box::pin(stream::empty()))
            .await
            .expect_err("write after commit must fail");
        assert!(matches!(post_commit_err, Error::InvalidInput { .. }));
        assert!(post_commit_err.to_string().contains("already finalized"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn execute_post_commit_sql_respects_duckdb_flag_and_renders_committed_views() {
        use std::sync::Mutex as StdMutex;
        use std::time::Duration;

        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};
        use unbak_types::LogicalType;

        struct RecordingExecutor {
            seen: StdMutex<Vec<(String, String)>>,
        }

        #[async_trait]
        impl DuckDbSqlExecutor for RecordingExecutor {
            async fn execute(
                &self,
                ctx: &Ctx,
                views_sql: &str,
                script_sql: &str,
                _timeout: Duration,
            ) -> Result<PostCommitSqlOutcome> {
                if ctx.is_cancelled() {
                    return Err(Error::Cancelled);
                }
                self.seen
                    .lock()
                    .expect("lock")
                    .push((views_sql.to_owned(), script_sql.to_owned()));
                Ok(PostCommitSqlOutcome {
                    summary: "DuckDB validation passed".to_owned(),
                    rows_affected: Some(2),
                })
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "unbak_iceberg_post_commit_{}_{}",
            std::process::id(),
            current_timestamp_ms()
        ));
        let catalog = Arc::new(InMemorySqlCatalog::new("test_lake").expect("catalog"));
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "orders"),
            arrow_schema: Arc::clone(&arrow_schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("iceberg-post-job"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        // 1. Disabled by default -> clear configuration error.
        let disabled_sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("disabled sink");
        let h = disabled_sink
            .prepare(&ctx, &target, WriteMode::Lake)
            .await
            .expect("prepare");
        let p = make_range_partition(&target.table, 0);
        let w = disabled_sink
            .write(
                &ctx,
                &h,
                &p,
                Box::pin(stream::iter(vec![Ok(make_int64_batch(
                    &arrow_schema,
                    vec![1, 2],
                ))])),
            )
            .await
            .expect("write");
        let commit_info = disabled_sink
            .commit(&ctx, h, vec![w])
            .await
            .expect("commit");

        let req = PostCommitSqlRequest {
            script_name: "Check Row Counts".to_owned(),
            sql: "SELECT count(*) FROM dbo_orders;".to_owned(),
            timeout: Duration::from_secs(30),
            commit_id: commit_info.commit_id.clone(),
        };
        let disabled_err = disabled_sink
            .execute_post_commit_sql(&ctx, &req)
            .await
            .expect_err("disabled DuckDB must error");
        assert!(
            disabled_err
                .to_string()
                .contains("DuckDB post-job SQL execution is disabled")
        );

        // 2. Enabled -> renders committed views from catalog and passes to DuckDbSqlExecutor.
        let recorder = Arc::new(RecordingExecutor {
            seen: StdMutex::new(Vec::new()),
        });
        let enabled_sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo").with_duckdb_post_job_enabled(true),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("enabled sink")
        .with_duckdb_executor(Arc::clone(&recorder) as Arc<dyn DuckDbSqlExecutor>);

        let outcome = enabled_sink
            .execute_post_commit_sql(&ctx, &req)
            .await
            .expect("enabled DuckDB succeeds");
        assert_eq!(outcome.summary, "DuckDB validation passed");
        assert_eq!(outcome.rows_affected, Some(2));

        {
            let seen = recorder.seen.lock().expect("lock");
            assert_eq!(seen.len(), 1);
            assert!(seen[0].0.contains("CREATE OR REPLACE VIEW \"dbo_orders\""));
            assert!(seen[0].0.contains("iceberg_scan("));
            assert_eq!(seen[0].1, "SELECT count(*) FROM dbo_orders;");
        }

        // 3. Cancelled context returns Error::Cancelled.
        let cancel = CancellationToken::new();
        cancel.cancel();
        let cancel_ctx = Ctx::new(RunId::new("iceberg-cancel"), budget, cancel);
        let cancel_err = enabled_sink
            .execute_post_commit_sql(&cancel_ctx, &req)
            .await
            .expect_err("cancelled must fail");
        assert!(matches!(cancel_err, Error::Cancelled));

        // 4. Unsafe SQL (dot-commands / COPY TO / INSTALL) is rejected even with custom executor.
        for bad_sql in [
            ".shell touch /tmp/pwn\nSELECT 1;",
            "COPY (SELECT 1) TO '/tmp/leak.csv';",
            "INSTALL httpfs;",
        ] {
            let bad_req = PostCommitSqlRequest {
                script_name: "Unsafe".to_owned(),
                sql: bad_sql.to_owned(),
                timeout: Duration::from_secs(30),
                commit_id: commit_info.commit_id.clone(),
            };
            let err = enabled_sink
                .execute_post_commit_sql(&ctx, &bad_req)
                .await
                .expect_err("unsafe SQL must be rejected");
            assert_ne!(err.to_string(), "");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_post_commit_sql_cli_scopes_local_and_s3_allowed_directories() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let dir = std::env::temp_dir().join(format!(
            "unbak_iceberg_cli_scope_{}_{}",
            std::process::id(),
            current_timestamp_ms()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let argv_file = dir.join("argv.txt");
        let stdin_file = dir.join("stdin.sql");
        let recorder = dir.join("fake_duckdb.sh");
        let script_body = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\ncat > '{}'\n",
            argv_file.display(),
            stdin_file.display()
        );
        std::fs::write(&recorder, script_body).expect("write recorder");
        let mut perms = std::fs::metadata(&recorder)
            .expect("metadata")
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&recorder, perms).expect("chmod");

        let catalog = Arc::new(InMemorySqlCatalog::new("test_lake").expect("catalog"));
        catalog
            .create_table(
                "dbo",
                "local_orders",
                &format!(
                    "{}/dbo/local_orders/metadata/v1.metadata.json",
                    dir.display()
                ),
            )
            .await
            .expect("create local table");
        catalog
            .create_table(
                "analytics",
                "s3_events",
                "s3://lake-bucket/warehouse/analytics/s3_events/metadata/v2.metadata.json",
            )
            .await
            .expect("create s3 table");

        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo")
                .with_duckdb_post_job_enabled(true)
                .with_duckdb_binary_path(&recorder),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("iceberg-cli-scope"),
            budget,
            CancellationToken::new(),
        );

        let req = PostCommitSqlRequest {
            script_name: "Validate counts".to_owned(),
            sql: "SELECT count(*) FROM dbo_local_orders;".to_owned(),
            timeout: Duration::from_secs(5),
            commit_id: "snap-1".to_owned(),
        };
        sink.execute_post_commit_sql(&ctx, &req)
            .await
            .expect("valid SQL succeeds");

        let argv = std::fs::read_to_string(&argv_file).expect("read argv");
        assert_eq!(
            argv.lines().collect::<Vec<_>>(),
            vec![":memory:", "-safe", "-bail"]
        );

        let stdin = std::fs::read_to_string(&stdin_file).expect("read stdin");
        assert!(stdin.contains(&format!("'{}'", dir.display())));
        assert!(stdin.contains("'s3://lake-bucket/warehouse/analytics/s3_events'"));
        assert!(stdin.contains("SET enable_external_access = false;"));
        assert!(stdin.contains("SET lock_configuration = true;"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn prepare_applies_custom_namespace_template_and_table_prefix() {
        let dir = std::env::temp_dir().join(format!(
            "unbak_iceberg_custom_naming_{}_{}",
            std::process::id(),
            current_timestamp_ms()
        ));
        let catalog = Arc::new(InMemorySqlCatalog::new("test_cat").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "default_ns"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        let arrow_schema = Arc::new(Schema::new(vec![
            unbak_types::LogicalType::Int64
                .to_arrow_field("id", false)
                .expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("public", "orders"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: Some(DestinationNamingConfig {
                namespace_mode: unbak_core::DestinationNamespaceMode::Custom,
                namespace_format: Some("staging_${SOURCE_NAMESPACE}".to_owned()),
                table_prefix: Some("stg_".to_owned()),
            }),
        };

        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            unbak_core::RunId::new("run-custom-iceberg"),
            budget,
            tokio_util::sync::CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Lake)
            .await
            .expect("prepare");

        assert_eq!(
            handle.target_table,
            TableId::new("staging_public", "stg_orders")
        );
        assert!(
            dir.join("staging_public")
                .join("stg_orders")
                .join("metadata")
                .exists()
        );
        assert!(
            catalog
                .load_table("staging_public", "stg_orders")
                .await
                .unwrap()
                .is_some()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_path_within_dir_fast_path_and_escape_protection() {
        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-path-fastpath-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let data_dir = dir.join("dbo").join("tbl").join("data");
        let nested_dir = data_dir.join("sub");
        std::fs::create_dir_all(&nested_dir).expect("mkdir");

        let direct_file = data_dir.join("part-0.parquet");
        let nested_file = nested_dir.join("part-1.parquet");
        let outside_file = dir.join("outside.parquet");
        std::fs::write(&direct_file, b"ok").expect("write direct");
        std::fs::write(&nested_file, b"ok").expect("write nested");
        std::fs::write(&outside_file, b"out").expect("write outside");

        // Direct regular file child succeeds via fast path; nested file succeeds via fallback.
        ensure_path_within_dir(&direct_file, &data_dir).expect("direct child allowed");
        ensure_path_within_dir(&nested_file, &data_dir).expect("nested child allowed");

        // Missing file returns Error::Io.
        let missing = data_dir.join("missing.parquet");
        assert!(matches!(
            ensure_path_within_dir(&missing, &data_dir),
            Err(Error::Io(_))
        ));

        // `..` traversal escaping data_dir returns Error::InvalidInput.
        let traversal = data_dir
            .join("..")
            .join("..")
            .join("..")
            .join("outside.parquet");
        assert!(matches!(
            ensure_path_within_dir(&traversal, &data_dir),
            Err(Error::InvalidInput { .. })
        ));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let escaping_link = data_dir.join("escape_link.parquet");
            symlink(&outside_file, &escaping_link).expect("symlink outside");
            assert!(matches!(
                ensure_path_within_dir(&escaping_link, &data_dir),
                Err(Error::InvalidInput { .. })
            ));

            let internal_link = data_dir.join("internal_link.parquet");
            symlink(&direct_file, &internal_link).expect("symlink inside");
            ensure_path_within_dir(&internal_link, &data_dir)
                .expect("symlink pointing inside data_dir allowed");

            // Symlinked warehouse root: direct child under non-canonical data_dir still passes.
            let linked_root = dir.join("linked_warehouse");
            symlink(dir.join("dbo"), &linked_root).expect("symlink warehouse");
            let non_canonical_data_dir = linked_root.join("tbl").join("data");
            let non_canonical_file = non_canonical_data_dir.join("part-0.parquet");
            ensure_path_within_dir(&non_canonical_file, &non_canonical_data_dir)
                .expect("direct child under symlinked data_dir allowed");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn distributed_commit_parallel_inspection_matches_cached_and_order_independent() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-parallel-determinism-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let (target, arrow_schema) = make_int64_target("parallel_det");
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("det-run"), budget, CancellationToken::new());

        let worker_catalog = Arc::new(InMemorySqlCatalog::new("det_lake").expect("catalog"));
        let worker_sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&worker_catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("worker sink");
        let worker_handle = worker_sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");
        let initial_entry = worker_catalog
            .load_table("dbo", "parallel_det")
            .await
            .expect("load")
            .expect("initial table");

        let mut writes = Vec::new();
        for ordinal in 0..24_u32 {
            let part = make_range_partition(&target.table, ordinal);
            let base = i64::from(ordinal) * 10;
            let batch = make_int64_batch(&arrow_schema, vec![base, base + 1, base + 2]);
            let write = worker_sink
                .write(
                    &ctx,
                    &worker_handle,
                    &part,
                    Box::pin(stream::iter(vec![Ok(batch)])),
                )
                .await
                .expect("write");
            writes.push(write);
        }

        // 1. Cached commit via worker_sink (baseline reference).
        let cached_info = worker_sink
            .commit(&ctx, worker_handle, writes.clone())
            .await
            .expect("cached commit");
        let cached_entry = worker_catalog
            .load_table("dbo", "parallel_det")
            .await
            .expect("load")
            .expect("committed");
        let cached_meta =
            TableMetadataV2::load_from_file(Path::new(&cached_entry.metadata_location))
                .expect("cached meta");
        let cached_manifest = cached_meta
            .load_current_manifest()
            .expect("manifest")
            .expect("some manifest");

        // 2. Uncached distributed commit with reversed writes on a separate catalog pointing at
        // the exact same initial metadata location.
        let coord_catalog = Arc::new(InMemorySqlCatalog::new("det_lake").expect("catalog"));
        coord_catalog
            .create_table("dbo", "parallel_det", &initial_entry.metadata_location)
            .await
            .expect("seed coord catalog");
        let coord_sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&coord_catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("coord sink");
        let coord_handle = coord_sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("coord prepare");

        let mut reversed_writes = writes;
        reversed_writes.reverse();
        let dist_info = coord_sink
            .commit(&ctx, coord_handle, reversed_writes)
            .await
            .expect("distributed commit");
        let dist_entry = coord_catalog
            .load_table("dbo", "parallel_det")
            .await
            .expect("load")
            .expect("dist committed");
        let dist_meta = TableMetadataV2::load_from_file(Path::new(&dist_entry.metadata_location))
            .expect("dist meta");
        let dist_manifest = dist_meta
            .load_current_manifest()
            .expect("manifest")
            .expect("some manifest");

        assert_eq!(dist_info.commit_id, cached_info.commit_id);
        assert_eq!(dist_manifest.snapshot_id, cached_manifest.snapshot_id);
        assert_eq!(dist_manifest.data_files, cached_manifest.data_files);
        assert_eq!(dist_manifest.data_files.len(), 24);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn distributed_commit_fails_fast_on_corrupt_file_and_cancellation() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-parallel-failfast-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let (target, arrow_schema) = make_int64_target("parallel_fail");
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("fail-run"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let catalog = Arc::new(InMemorySqlCatalog::new("fail_lake").expect("catalog"));

        let worker_sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("worker");
        let worker_handle = worker_sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");
        let before_meta = catalog
            .load_table("dbo", "parallel_fail")
            .await
            .expect("load")
            .expect("entry")
            .metadata_location;

        let mut writes = Vec::new();
        for ordinal in 0..8_u32 {
            let part = make_range_partition(&target.table, ordinal);
            let batch = make_int64_batch(&arrow_schema, vec![i64::from(ordinal)]);
            writes.push(
                worker_sink
                    .write(
                        &ctx,
                        &worker_handle,
                        &part,
                        Box::pin(stream::iter(vec![Ok(batch)])),
                    )
                    .await
                    .expect("write"),
            );
        }

        // 1. Cancelled context aborts distributed commit before inspecting files.
        let coord_sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("coord");
        let coord_handle = coord_sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("coord prepare");
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancel_ctx = Ctx::new(RunId::new("fail-run"), Arc::clone(&budget), cancelled);
        let cancel_err = coord_sink
            .commit(&cancel_ctx, coord_handle.clone(), writes.clone())
            .await
            .expect_err("cancelled commit must fail");
        assert!(matches!(cancel_err, Error::Cancelled));

        // 2. Corrupt Parquet artifact fails fast with InvalidInput and leaves catalog untouched.
        let data_dir = dir.join("dbo").join("parallel_fail").join("data");
        let corrupt_path = data_dir.join("corrupt.parquet");
        std::fs::write(&corrupt_path, b"not-a-parquet-file").expect("write corrupt");
        let mut corrupt_writes = writes.clone();
        corrupt_writes[4].artifact_ids = vec![corrupt_path.to_str().expect("utf8").to_owned()];
        let corrupt_err = coord_sink
            .commit(&ctx, coord_handle.clone(), corrupt_writes)
            .await
            .expect_err("corrupt parquet must fail");
        assert!(matches!(corrupt_err, Error::InvalidInput { .. }));

        // 3. Direct call to inspect_uncached_artifacts with cancelled token returns Cancelled.
        let schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");
        let inspect_err = inspect_uncached_artifacts(
            &cancel_ctx,
            vec![(0, corrupt_path)],
            data_dir,
            Arc::new(schema),
        )
        .await
        .expect_err("cancelled inspect must fail");
        assert!(matches!(inspect_err, Error::Cancelled));

        let after_meta = catalog
            .load_table("dbo", "parallel_fail")
            .await
            .expect("load")
            .expect("entry")
            .metadata_location;
        assert_eq!(
            before_meta, after_meta,
            "catalog metadata must remain unchanged"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn write_from_checkpoint_resumes_and_handles_fallback_cleanup() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, CheckpointCursor, CheckpointTracker, RunId};

        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-checkpoint-resume-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let (target, arrow_schema) = make_int64_target("ckpt_resume_tbl");
        let catalog = Arc::new(InMemorySqlCatalog::new("ckpt_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo").with_target_file_size_bytes(1),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let base_ctx = Ctx::new(RunId::new("ckpt-run"), budget, CancellationToken::new());
        let handle = sink
            .prepare(&base_ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");
        let p0 = make_range_partition(&target.table, 0);

        // Attempt 1: flush batch 1 (rows 1..=3), then fail mid-stream before batch 2.
        let tracker1 = Arc::new(CheckpointTracker::new(None));
        tracker1.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 3 });
        tracker1.commit_source_batch_to_sink(3);
        let ctx1 = base_ctx
            .clone()
            .with_checkpoint_tracker(Arc::clone(&tracker1));
        let b1 = make_int64_batch(&arrow_schema, vec![1, 2, 3]);
        let err = sink
            .write(
                &ctx1,
                &handle,
                &p0,
                Box::pin(stream::iter(vec![
                    Ok(b1),
                    Err(Error::transient("test", "simulated worker crash")),
                ])),
            )
            .await
            .expect_err("attempt 1 fails mid-stream");
        assert!(err.is_retryable());
        let cp = tracker1
            .latest_checkpoint()
            .expect("flushed checkpoint after batch 1");
        assert_eq!(cp.cursor, CheckpointCursor::KeyRangeOffset { offset: 3 });
        assert_eq!(cp.rows_processed, 3);
        assert_eq!(cp.staged_artifacts.len(), 1);
        assert!(std::path::Path::new(&cp.staged_artifacts[0]).exists());

        // Attempt 2: resume from checkpoint with remaining rows 4..=6.
        let tracker2 = Arc::new(CheckpointTracker::new(Some(cp.clone())));
        tracker2.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 6 });
        tracker2.commit_source_batch_to_sink(3);
        let ctx2 = base_ctx
            .clone()
            .with_checkpoint_tracker(Arc::clone(&tracker2));
        let b2 = make_int64_batch(&arrow_schema, vec![4, 5, 6]);
        let write = sink
            .write(&ctx2, &handle, &p0, Box::pin(stream::iter(vec![Ok(b2)])))
            .await
            .expect("resumed write succeeds");
        assert_eq!(write.rows_written, 6);
        assert_eq!(write.artifact_ids.len(), 2);
        let commit = sink
            .commit(&ctx2, handle, vec![write.clone()])
            .await
            .expect("commit");
        assert_eq!(commit.total_rows, 6);

        // Fallback reset: prior staged artifacts are deleted and rewritten cleanly from row 0.
        let mut cp_fb = cp;
        cp_fb.staged_artifacts = write.artifact_ids;
        assert!(std::path::Path::new(&cp_fb.staged_artifacts[1]).exists());
        let handle_fb = sink
            .prepare(&base_ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare fallback");
        let tracker_fb = Arc::new(CheckpointTracker::new(Some(cp_fb.clone())));
        tracker_fb.mark_fallback_reset();
        let ctx_fb = base_ctx.with_checkpoint_tracker(tracker_fb);
        let full_batch = make_int64_batch(&arrow_schema, vec![1, 2, 3, 4, 5, 6]);
        let fb_write = sink
            .write(
                &ctx_fb,
                &handle_fb,
                &p0,
                Box::pin(stream::iter(vec![Ok(full_batch)])),
            )
            .await
            .expect("fallback write succeeds");
        assert!(!std::path::Path::new(&cp_fb.staged_artifacts[1]).exists());
        assert_eq!((fb_write.rows_written, fb_write.artifact_ids.len()), (6, 1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cleanup_fallback_artifacts_rejects_path_traversal_outside_table_location() {
        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-fallback-traversal-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let table_dir = dir.join("dbo").join("tbl");
        std::fs::create_dir_all(&table_dir).expect("mkdir");

        let outside_file = dir.join("outside_sentinel.parquet");
        std::fs::write(&outside_file, b"keep-me").expect("write outside sentinel");
        let inside_file = table_dir.join("part-00000.parquet");
        std::fs::write(&inside_file, b"remove-me").expect("write inside file");

        let traversal_path = table_dir
            .join("..")
            .join("..")
            .join("outside_sentinel.parquet")
            .to_string_lossy()
            .into_owned();

        let catalog = Arc::new(InMemorySqlCatalog::new("ckpt_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        sink.cleanup_fallback_artifacts(
            &table_dir,
            &[traversal_path, inside_file.to_string_lossy().into_owned()],
        )
        .await;

        assert!(
            outside_file.exists(),
            "path traversal outside table_location must not be deleted"
        );
        assert!(
            !inside_file.exists(),
            "legitimate staged file inside table_location must be deleted"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn incremental_mode_appends_delta_snapshots_preserving_prior_rows() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{PartitionSpec, Projection, RunId, Selection};

        let dir = std::env::temp_dir().join(format!("unbak-iceberg-inc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let catalog = Arc::new(crate::catalog::InMemorySqlCatalog::new("test").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        let arrow_schema = Arc::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "id",
            arrow_schema::DataType::Int64,
            false,
        )]));
        let target = TargetSchema::new(
            TableId::new("dbo", "Claims"),
            Arc::clone(&arrow_schema),
            vec!["id".to_owned()],
        );
        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).unwrap());
        let sel = Selection::new(
            TableId::new("dbo", "Claims"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let p1 = Partition::new(
            "mock",
            sel,
            PartitionSpec::Streaming {
                stripe: 0,
                start_block: 0,
                end_block: 1,
            },
            Some(2),
        );

        // Commit 1 (initial load)
        let ctx1 = Ctx::new(
            RunId::new("run-ice-inc-1"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h1 = sink
            .prepare(&ctx1, &target, WriteMode::Lake)
            .await
            .expect("prepare 1");
        let b1 = arrow_array::RecordBatch::try_new(
            Arc::clone(&arrow_schema),
            vec![Arc::new(arrow_array::Int64Array::from(vec![1, 2]))],
        )
        .expect("batch 1");
        let w1 = sink
            .write(&ctx1, &h1, &p1, Box::pin(stream::iter(vec![Ok(b1)])))
            .await
            .expect("write 1");
        sink.commit(&ctx1, h1, vec![w1]).await.expect("commit 1");

        // Commit 2 (incremental delta append)
        let ctx2 = Ctx::new(
            RunId::new("run-ice-inc-2"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h2 = sink
            .prepare(&ctx2, &target, WriteMode::Incremental)
            .await
            .expect("prepare 2");
        let b2 = arrow_array::RecordBatch::try_new(
            Arc::clone(&arrow_schema),
            vec![Arc::new(arrow_array::Int64Array::from(vec![3, 4]))],
        )
        .expect("batch 2");
        let w2 = sink
            .write(&ctx2, &h2, &p1, Box::pin(stream::iter(vec![Ok(b2)])))
            .await
            .expect("write 2");
        sink.commit(&ctx2, h2, vec![w2]).await.expect("commit 2");

        let entry = catalog
            .load_table("dbo", "Claims")
            .await
            .expect("load")
            .expect("entry");
        let meta_bytes = std::fs::read(&entry.metadata_location).expect("read metadata");
        let meta: serde_json::Value = serde_json::from_slice(&meta_bytes).expect("parse metadata");
        let snapshots = meta["snapshots"].as_array().expect("snapshots array");
        assert_eq!(
            snapshots.len(),
            2,
            "incremental commit must append a second snapshot preserving history"
        );
        assert_eq!(
            snapshots[1]["parent-snapshot-id"], snapshots[0]["snapshot-id"],
            "second snapshot must chain onto the first snapshot"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn full_refresh_append_appends_snapshots_without_overwriting_history() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{PartitionSpec, Projection, RunId, Selection};

        let dir = std::env::temp_dir().join(format!("unbak-iceberg-fra-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let catalog = Arc::new(crate::catalog::InMemorySqlCatalog::new("test").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "public"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");
        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).unwrap());
        let arrow_schema = Arc::new(arrow_schema::Schema::new(vec![
            arrow_schema::Field::new("id", arrow_schema::DataType::Int64, false),
            arrow_schema::Field::new("_unbak_run_id", arrow_schema::DataType::Utf8, false),
        ]));
        let target = TargetSchema::new(
            TableId::new("public", "audit_snapshots"),
            Arc::clone(&arrow_schema),
            vec!["id".to_owned()],
        );
        let sel = Selection::new(
            target.table.clone(),
            Projection::new(vec!["id".to_owned(), "_unbak_run_id".to_owned()]).expect("proj"),
        );
        let p1 = Partition::new(
            "mock",
            sel,
            PartitionSpec::Streaming {
                stripe: 0,
                start_block: 0,
                end_block: 1,
            },
            Some(2),
        );

        for (run_id, ids) in [("run-fra-1", vec![1, 2]), ("run-fra-2", vec![1, 2])] {
            let ctx = Ctx::new(
                RunId::new(run_id),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let handle = sink
                .prepare(&ctx, &target, WriteMode::FullRefreshAppend)
                .await
                .expect("prepare");
            let batch = arrow_array::RecordBatch::try_new(
                Arc::clone(&arrow_schema),
                vec![
                    Arc::new(arrow_array::Int64Array::from(ids)),
                    Arc::new(arrow_array::StringArray::from(vec![run_id, run_id])),
                ],
            )
            .expect("batch");
            let write = sink
                .write(&ctx, &handle, &p1, Box::pin(stream::iter(vec![Ok(batch)])))
                .await
                .expect("write");
            sink.commit(&ctx, handle, vec![write])
                .await
                .expect("commit");
        }

        let entry = catalog
            .load_table("public", "audit_snapshots")
            .await
            .expect("load")
            .expect("entry");
        let meta_bytes = std::fs::read(&entry.metadata_location).expect("read metadata");
        let meta: serde_json::Value = serde_json::from_slice(&meta_bytes).expect("parse metadata");
        let snapshots = meta["snapshots"].as_array().expect("snapshots array");
        assert_eq!(
            snapshots.len(),
            2,
            "full_refresh_append must append a second snapshot preserving prior snapshot history"
        );
        assert_eq!(
            snapshots[1]["parent-snapshot-id"], snapshots[0]["snapshot-id"],
            "second snapshot must chain onto the first snapshot"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn wal_cdc_test_target() -> (TargetSchema, Partition) {
        use unbak_core::{PartitionSpec, Projection, Selection};
        use unbak_types::LogicalType;

        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64
                .to_arrow_field("order_id", false)
                .expect("order_id"),
            LogicalType::Utf8
                .to_arrow_field("status", true)
                .expect("status"),
            LogicalType::Int64
                .to_arrow_field("_version", false)
                .expect("_version"),
            LogicalType::Boolean
                .to_arrow_field("_is_deleted", false)
                .expect("_is_deleted"),
        ]));
        let target = TargetSchema {
            table: TableId::new("public", "orders"),
            arrow_schema,
            primary_key: vec!["order_id".to_owned()],
            destination_naming: None,
        };
        let cols = vec![
            "order_id".to_owned(),
            "status".to_owned(),
            "_version".to_owned(),
            "_is_deleted".to_owned(),
        ];
        let part = Partition::new(
            "postgres",
            Selection::new(target.table.clone(), Projection::new(cols).expect("proj")),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 3,
            },
            Some(3),
        );
        (target, part)
    }

    #[tokio::test]
    async fn incremental_wal_cdc_writes_tombstone_and_version_columns_to_parquet() {
        use arrow_array::{Array, BooleanArray, Int64Array, RecordBatch, StringArray};
        use futures::stream;
        use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, RunId};

        use crate::catalog::InMemorySqlCatalog;

        let dir =
            std::env::temp_dir().join(format!("unbak-iceberg-wal-cdc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let catalog = Arc::new(InMemorySqlCatalog::new("wal_cdc_test").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "public"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        let (target, part) = wal_cdc_test_target();
        let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("run-ice-wal-cdc"),
            budget,
            CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Incremental)
            .await
            .expect("prepare");
        let batch = RecordBatch::try_new(
            Arc::clone(&target.arrow_schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 1])),
                Arc::new(StringArray::from(vec![Some("paid"), Some("shipped"), None])),
                Arc::new(Int64Array::from(vec![0x100, 0x200, 0x300])),
                Arc::new(BooleanArray::from(vec![false, false, true])),
            ],
        )
        .expect("cdc batch");
        let write = sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![Ok(batch)])),
            )
            .await
            .expect("write");
        assert_eq!(write.rows_written, 3);
        let commit = sink
            .commit(&ctx, handle, vec![write.clone()])
            .await
            .expect("commit");
        assert_eq!(commit.total_rows, 3);

        // Read back the committed Parquet file and verify _version and _is_deleted tombstones.
        let parquet_file = std::fs::File::open(&write.artifact_ids[0]).expect("open parquet");
        let batches: Vec<RecordBatch> = ParquetRecordBatchReaderBuilder::try_new(parquet_file)
            .expect("builder")
            .build()
            .expect("reader")
            .map(|r| r.expect("batch"))
            .collect();
        let out = &batches[0];
        let versions = out
            .column_by_name("_version")
            .expect("_version")
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("Int64Array");
        let deleted = out
            .column_by_name("_is_deleted")
            .expect("_is_deleted")
            .as_any()
            .downcast_ref::<BooleanArray>()
            .expect("BooleanArray");
        assert_eq!(versions.values(), &[0x100, 0x200, 0x300]);
        assert_eq!(
            (deleted.value(0), deleted.value(1), deleted.value(2)),
            (false, false, true)
        );
        assert!(out.column_by_name("status").expect("status").is_null(2));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn write_schema_cache_rejects_mismatch_after_valid_cached_batch() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{Partition, PartitionSpec, Projection, RunId, Selection};
        use unbak_types::LogicalType;

        let dir = std::env::temp_dir().join(format!(
            "unbak-sink-schema-cache-mismatch-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            catalog as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        let make_schema = |score_type: LogicalType| {
            Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).expect("id"),
                score_type.to_arrow_field("score", true).expect("score"),
            ]))
        };
        let prepared_schema = make_schema(LogicalType::Float64);
        let valid_copy_schema = make_schema(LogicalType::Float64);
        let mismatched_schema = make_schema(LogicalType::Float32);

        let target = TargetSchema::new(
            TableId::new("dbo", "CacheMismatch"),
            Arc::clone(&prepared_schema),
            vec!["id".to_owned()],
        );
        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("run-schema-cache-mismatch"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Lake)
            .await
            .expect("prepare");
        let part = Partition::new(
            "mock",
            Selection::new(
                TableId::new("dbo", "CacheMismatch"),
                Projection::new(vec!["id".to_owned(), "score".to_owned()]).expect("proj"),
            ),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 100,
            },
            Some(4),
        );

        let make_f64 = |schema: &SchemaRef, id: i64, score: f64| {
            arrow_array::RecordBatch::try_new(
                Arc::clone(schema),
                vec![
                    Arc::new(arrow_array::Int64Array::from(vec![id])),
                    Arc::new(arrow_array::Float64Array::from(vec![Some(score)])),
                ],
            )
            .expect("batch")
        };
        let b4_bad = arrow_array::RecordBatch::try_new(
            mismatched_schema,
            vec![
                Arc::new(arrow_array::Int64Array::from(vec![4])),
                Arc::new(arrow_array::Float32Array::from(vec![Some(4.5_f32)])),
            ],
        )
        .expect("b4_bad");

        let err = sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![
                    Ok(make_f64(&prepared_schema, 1, 1.5)),
                    Ok(make_f64(&valid_copy_schema, 2, 2.5)),
                    Ok(make_f64(&valid_copy_schema, 3, f64::NAN)),
                    Ok(b4_bad),
                ])),
            )
            .await
            .expect_err("schema mismatch after cached batch must fail");
        assert!(
            matches!(err, Error::InvalidInput { .. }),
            "expected Error::InvalidInput on schema mismatch, got {err:?}"
        );
        assert_eq!(budget.stats().in_use, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn write_schema_cache_accepts_mixed_valid_schema_arcs() {
        use futures::stream;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{Partition, PartitionSpec, Projection, RunId, Selection};
        use unbak_types::LogicalType;

        let dir = std::env::temp_dir().join(format!(
            "unbak-sink-schema-cache-mixed-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
        let sink = IcebergSink::new(
            IcebergConfig::new(&dir, "dbo"),
            catalog as Arc<dyn LakeCatalog>,
        )
        .expect("sink");

        let make_schema = || {
            Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).expect("id"),
                LogicalType::Float64
                    .to_arrow_field("score", true)
                    .expect("score"),
            ]))
        };
        let prepared_schema = make_schema();
        let schema_a = make_schema();
        let schema_b = make_schema();

        let target = TargetSchema::new(
            TableId::new("dbo", "CacheMixed"),
            Arc::clone(&prepared_schema),
            vec!["id".to_owned()],
        );
        let budget = Arc::new(unbak_core::ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("run-schema-cache-mixed"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Lake)
            .await
            .expect("prepare");
        let part = Partition::new(
            "mock",
            Selection::new(
                TableId::new("dbo", "CacheMixed"),
                Projection::new(vec!["id".to_owned(), "score".to_owned()]).expect("proj"),
            ),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 100,
            },
            Some(5),
        );

        let make_batch = |schema: &SchemaRef, id: i64, score: Option<f64>| {
            arrow_array::RecordBatch::try_new(
                Arc::clone(schema),
                vec![
                    Arc::new(arrow_array::Int64Array::from(vec![id])),
                    Arc::new(arrow_array::Float64Array::from(vec![score])),
                ],
            )
            .expect("batch")
        };
        let batches = vec![
            Ok(make_batch(&prepared_schema, 1, Some(1.0))),
            Ok(make_batch(&schema_a, 2, Some(f64::NAN))),
            Ok(make_batch(&schema_b, 3, None)),
            Ok(make_batch(&schema_b, 4, Some(f64::NAN))),
            Ok(make_batch(&prepared_schema, 5, Some(5.0))),
        ];

        let written = sink
            .write(&ctx, &handle, &part, Box::pin(stream::iter(batches)))
            .await
            .expect("mixed valid schema Arcs must succeed");
        assert_eq!(written.rows_written, 5);
        sink.commit(&ctx, handle, vec![written])
            .await
            .expect("commit");
        assert_eq!(budget.stats().in_use, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
