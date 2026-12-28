//! ZSTD-compressed Apache Parquet data-file writer bounded by [`unbak_core::ByteBudget`] with
//! run-scoped deterministic partition-keyed filenames
//! (`data/<run_segment>-<partition_id>-<file_seq:06>.parquet`).

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};

use arrow_array::{Array, Float32Array, Float64Array, RecordBatch};
use arrow_schema::{DataType, Schema, SchemaRef};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use parquet::arrow::{ArrowWriter, PARQUET_FIELD_ID_META_KEY};
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::metadata::{ParquetMetaData, ParquetMetaDataReader};
use parquet::file::properties::{EnabledStatistics, WriterProperties, WriterVersion};
use tokio::sync::{mpsc, oneshot};
use unbak_core::{BudgetPermit, Ctx, Error, PartitionId, Result};
use unbak_types::LOGICAL_TYPE_METADATA_KEY;

use crate::metadata::{ColumnMetric, DataFileEntry, create_unique_tmp_path};
use crate::type_mapper::{IcebergSchema, IcebergTypeMapper, sanitize_run_id_segment};

/// Default ZSTD compression level for Parquet data files.
pub const DEFAULT_ZSTD_LEVEL: i32 = 3;

/// Minimum allowed ZSTD compression level.
pub const MIN_ZSTD_LEVEL: i32 = 1;

/// Maximum allowed ZSTD compression level.
pub const MAX_ZSTD_LEVEL: i32 = 22;

/// Fixed per-file Parquet writer metadata and page-header budget overhead (bytes).
pub const PARQUET_WRITER_OVERHEAD_BYTES: usize = 4096;

/// Write buffer capacity for Parquet data files (64 KiB).
const PARQUET_FILE_WRITE_BUF_BYTES: usize = 64 * 1024;

/// Compute the deterministic relative Parquet data-file path for `(run_id, partition_id,
/// file_seq)`.
///
/// Scoping filenames by the sanitized `run_id` guarantees that a later run can never overwrite
/// immutable Parquet files belonging to a previously committed snapshot, while re-executing a
/// partition within the same run overwrites the exact same path idempotently (ADR 0010).
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `run_id` fails [`sanitize_run_id_segment`].
pub fn deterministic_data_file_rel_path(
    run_id: &str,
    partition_id: &PartitionId,
    file_seq: u64,
) -> Result<String> {
    let run_segment = sanitize_run_id_segment(run_id)?;
    Ok(format!(
        "data/{run_segment}-{}-{file_seq:06}.parquet",
        partition_id.to_hex()
    ))
}

/// Compute the deterministic absolute Parquet data-file path inside `table_location`.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `run_id` fails [`sanitize_run_id_segment`].
pub fn deterministic_data_file_path(
    table_location: &Path,
    run_id: &str,
    partition_id: &PartitionId,
    file_seq: u64,
) -> Result<PathBuf> {
    Ok(table_location.join(deterministic_data_file_rel_path(
        run_id,
        partition_id,
        file_seq,
    )?))
}

/// Compression and memory-budget options for [`write_parquet_batch`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParquetWriteOptions {
    /// ZSTD compression level (`1..=22`, default [`DEFAULT_ZSTD_LEVEL`]).
    pub zstd_level: i32,
    /// Maximum per-batch memory reservation ceiling in bytes.
    pub batch_budget_bytes: usize,
}

/// Compression, rolling file-size, row-group, and memory-budget options for
/// [`PartitionParquetWriter`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PartitionParquetWriterOptions {
    /// ZSTD compression level (`1..=22`, default [`DEFAULT_ZSTD_LEVEL`]).
    pub zstd_level: i32,
    /// Maximum per-batch and per-writer memory reservation ceiling in bytes.
    pub batch_budget_bytes: usize,
    /// Target encoded Parquet file size in bytes before rolling to the next sequence file.
    pub target_file_size_bytes: u64,
    /// Maximum buffered row-group size in bytes inside `ArrowWriter`.
    pub max_row_group_bytes: usize,
}

/// Completed Parquet data file returned by [`PartitionParquetWriter`] together with whether its
/// deterministic target path already existed on disk immediately before atomic replacement.
pub(crate) struct WrittenDataFile {
    pub(crate) entry: DataFileEntry,
    pub(crate) existed_before_write: bool,
}

struct ActiveParquetFile {
    tmp_path: PathBuf,
    target_path: PathBuf,
    writer: Option<ArrowWriter<BufWriter<File>>>,
    writer_permit: Option<BudgetPermit>,
    record_count: u64,
    col_null_counts: Vec<u64>,
    col_nan_counts: Vec<u64>,
    float_col_indices: Vec<usize>,
    finalized: bool,
}

impl ActiveParquetFile {
    fn open(
        target_path: PathBuf,
        annotated_schema: SchemaRef,
        props: WriterProperties,
        num_cols: usize,
        writer_permit: BudgetPermit,
    ) -> Result<Self> {
        let float_col_indices: Vec<usize> = annotated_schema
            .fields()
            .iter()
            .take(num_cols)
            .enumerate()
            .filter_map(|(idx, field)| {
                matches!(field.data_type(), DataType::Float32 | DataType::Float64).then_some(idx)
            })
            .collect();
        let tmp_path = create_unique_tmp_path(&target_path)?;
        let tmp_file = File::create(&tmp_path)?;
        let buffered_file = BufWriter::with_capacity(PARQUET_FILE_WRITE_BUF_BYTES, tmp_file);
        let Ok(writer) = ArrowWriter::try_new(buffered_file, annotated_schema, Some(props)) else {
            let _ = fs::remove_file(&tmp_path);
            drop(writer_permit);
            return Err(Error::data(
                "PartitionParquetWriter",
                "failed to initialize Parquet ArrowWriter",
            ));
        };
        Ok(Self {
            tmp_path,
            target_path,
            writer: Some(writer),
            writer_permit: Some(writer_permit),
            record_count: 0,
            col_null_counts: vec![0_u64; num_cols],
            col_nan_counts: vec![0_u64; num_cols],
            float_col_indices,
            finalized: false,
        })
    }

    fn writer_permit_bytes(&self) -> usize {
        self.writer_permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    fn merge_permit(&mut self, permit: BudgetPermit) -> Result<()> {
        if let Some(existing) = self.writer_permit.as_mut() {
            existing.merge(permit)
        } else {
            self.writer_permit = Some(permit);
            Ok(())
        }
    }

    fn write_batch(
        &mut self,
        annotated_batch: &RecordBatch,
        effective_max_row_group_bytes: usize,
    ) -> Result<(u64, usize)> {
        let num_rows = u64::try_from(annotated_batch.num_rows())
            .map_err(|_| Error::data("PartitionParquetWriter", "batch row count exceeds u64"))?;
        self.record_count = self
            .record_count
            .checked_add(num_rows)
            .ok_or_else(|| Error::data("PartitionParquetWriter", "file row count overflow"))?;

        let columns = annotated_batch.columns();
        for (idx, col) in columns.iter().enumerate() {
            if idx >= self.col_null_counts.len() {
                break;
            }
            let nulls = u64::try_from(col.null_count()).map_err(|_| {
                Error::data("PartitionParquetWriter", "column null count exceeds u64")
            })?;
            self.col_null_counts[idx] =
                self.col_null_counts[idx]
                    .checked_add(nulls)
                    .ok_or_else(|| {
                        Error::data("PartitionParquetWriter", "column null count overflow")
                    })?;
        }
        for &idx in &self.float_col_indices {
            if let Some(col) = columns.get(idx) {
                let nans = count_nan_values(col.as_ref());
                self.col_nan_counts[idx] =
                    self.col_nan_counts[idx].checked_add(nans).ok_or_else(|| {
                        Error::data("PartitionParquetWriter", "column NaN count overflow")
                    })?;
            }
        }

        let writer = self
            .writer
            .as_mut()
            .ok_or_else(|| Error::bug("PartitionParquetWriter active file missing ArrowWriter"))?;
        writer.write(annotated_batch).map_err(|_| {
            Error::data(
                "PartitionParquetWriter",
                "failed to encode Arrow batch to Parquet",
            )
        })?;

        if writer.memory_size() > effective_max_row_group_bytes {
            writer.flush().map_err(|_| {
                Error::data(
                    "PartitionParquetWriter",
                    "failed to flush Parquet row group",
                )
            })?;
        }

        let bytes_written = u64::try_from(writer.bytes_written()).map_err(|_| {
            Error::data(
                "PartitionParquetWriter",
                "Parquet bytes_written exceeds u64",
            )
        })?;
        let in_progress = u64::try_from(writer.in_progress_size()).map_err(|_| {
            Error::data(
                "PartitionParquetWriter",
                "Parquet in_progress_size exceeds u64",
            )
        })?;
        let encoded_bytes = bytes_written
            .checked_add(in_progress)
            .ok_or_else(|| Error::data("PartitionParquetWriter", "encoded file size overflow"))?;
        let memory_bytes = writer.memory_size();
        Ok((encoded_bytes, memory_bytes))
    }

    fn finish_and_rename(mut self, iceberg_schema: &IcebergSchema) -> Result<WrittenDataFile> {
        let mut writer = self.writer.take().ok_or_else(|| {
            Error::bug("PartitionParquetWriter active file missing ArrowWriter on finish")
        })?;
        let parquet_meta = writer.finish().map_err(|_| {
            Error::data(
                "PartitionParquetWriter",
                "failed to finalize Parquet footer",
            )
        })?;
        writer.inner_mut().flush()?;
        let file = writer.inner().get_ref();
        file.sync_all()?;
        let file_size = file.metadata()?.len();
        drop(writer);

        let existed_before_write = match fs::symlink_metadata(&self.target_path) {
            Ok(_) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => return Err(Error::Io(err)),
        };
        fs::rename(&self.tmp_path, &self.target_path)?;
        self.finalized = true;

        let column_metrics = extract_column_metrics_from_parquet(
            &parquet_meta,
            iceberg_schema,
            Some((&self.col_null_counts, &self.col_nan_counts)),
        )?;

        let file_path = self
            .target_path
            .to_str()
            .ok_or_else(|| {
                Error::data(
                    "PartitionParquetWriter",
                    "parquet data file path is not valid UTF-8",
                )
            })?
            .to_owned();

        Ok(WrittenDataFile {
            entry: DataFileEntry {
                file_path,
                file_format: "PARQUET".to_owned(),
                record_count: self.record_count,
                file_size_in_bytes: file_size,
                partition: BTreeMap::new(),
                column_metrics,
            },
            existed_before_write,
        })
    }
}

impl Drop for ActiveParquetFile {
    fn drop(&mut self) {
        // Drop the ArrowWriter before releasing its BudgetPermit so heap buffers are freed
        // before bytes are returned to ByteBudget.
        drop(self.writer.take());
        drop(self.writer_permit.take());
        if !self.finalized {
            let _ = fs::remove_file(&self.tmp_path);
        }
    }
}

const WORKER_CHANNEL_CAPACITY: usize = 1;

enum WorkerWriteOutcome {
    Buffered {
        writer_memory_bytes: usize,
        held_permit_bytes: usize,
    },
    Rolled(WrittenDataFile),
}

enum WorkerCommand {
    WriteBatch {
        annotated_batch: RecordBatch,
        permit: Option<BudgetPermit>,
        file_seq: u64,
        reply_tx: oneshot::Sender<Result<WorkerWriteOutcome>>,
    },
    Finish {
        reply_tx: oneshot::Sender<Result<Option<WrittenDataFile>>>,
    },
    #[cfg(test)]
    PanicForTest,
}

struct WorkerState {
    table_location: PathBuf,
    run_id: String,
    partition_id: PartitionId,
    annotated_schema: SchemaRef,
    iceberg_schema: Arc<IcebergSchema>,
    zstd_level: ZstdLevel,
    target_file_size_bytes: u64,
    effective_max_row_group_bytes: usize,
}

struct WorkerShutdownGuard {
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl Drop for WorkerShutdownGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.done;
        let mut finished = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *finished = true;
        cvar.notify_all();
    }
}

struct PersistentWorker {
    cmd_tx: Option<mpsc::Sender<WorkerCommand>>,
    join_handle: Option<tokio::task::JoinHandle<()>>,
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl PersistentWorker {
    fn spawn(state: WorkerState) -> Self {
        let (cmd_tx, cmd_rx) = mpsc::channel(WORKER_CHANNEL_CAPACITY);
        let done = Arc::new((Mutex::new(false), Condvar::new()));
        let done_for_worker = Arc::clone(&done);
        let join_handle = tokio::task::spawn_blocking(move || {
            // Declare `_shutdown_guard` before calling `run_parquet_worker` so it drops last —
            // strictly after `active`, `cmd_rx`, and `state` drop on exit or unwind, ensuring
            // `ArrowWriter` is freed before `BudgetPermit` and any unfinalized `.tmp-*` file is
            // deleted before synchronous waiters wake up.
            let _shutdown_guard = WorkerShutdownGuard {
                done: done_for_worker,
            };
            run_parquet_worker(&state, cmd_rx);
        });
        Self {
            cmd_tx: Some(cmd_tx),
            join_handle: Some(join_handle),
            done,
        }
    }

    async fn shutdown_async(mut self) {
        drop(self.cmd_tx.take());
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.await;
        }
    }

    fn shutdown_blocking(mut self) {
        drop(self.cmd_tx.take());
        if self.join_handle.take().is_some() {
            let (lock, cvar) = &*self.done;
            let mut finished = lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while !*finished {
                finished = cvar
                    .wait(finished)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        }
    }
}

fn run_parquet_worker(state: &WorkerState, mut cmd_rx: mpsc::Receiver<WorkerCommand>) {
    let mut active: Option<Box<ActiveParquetFile>> = None;

    while let Some(cmd) = cmd_rx.blocking_recv() {
        match cmd {
            WorkerCommand::WriteBatch {
                annotated_batch,
                permit,
                file_seq,
                reply_tx,
            } => {
                let res = handle_worker_write_batch(
                    state,
                    &mut active,
                    annotated_batch,
                    permit,
                    file_seq,
                    &reply_tx,
                );
                let is_err = res.is_err();
                if reply_tx.send(res).is_err() {
                    drop(active.take());
                    break;
                }
                if is_err {
                    drop(active.take());
                }
            }
            WorkerCommand::Finish { reply_tx } => {
                let res = active
                    .take()
                    .map(|file| file.finish_and_rename(&state.iceberg_schema))
                    .transpose();
                let _ = reply_tx.send(res);
                break;
            }
            #[cfg(test)]
            WorkerCommand::PanicForTest => {
                panic!("simulated parquet worker panic");
            }
        }
    }
}

fn handle_worker_write_batch(
    state: &WorkerState,
    active: &mut Option<Box<ActiveParquetFile>>,
    annotated_batch: RecordBatch,
    permit: Option<BudgetPermit>,
    file_seq: u64,
    reply_tx: &oneshot::Sender<Result<WorkerWriteOutcome>>,
) -> Result<WorkerWriteOutcome> {
    let mut file = if let Some(mut existing) = active.take() {
        if let Some(extra) = permit {
            existing.merge_permit(extra)?;
        }
        existing
    } else {
        let initial_permit = permit.ok_or_else(|| {
            Error::bug("PartitionParquetWriter worker missing initial BudgetPermit on open")
        })?;
        let target_path = deterministic_data_file_path(
            &state.table_location,
            &state.run_id,
            &state.partition_id,
            file_seq,
        )?;
        let props = build_writer_properties(state.zstd_level, state.effective_max_row_group_bytes);
        Box::new(ActiveParquetFile::open(
            target_path,
            Arc::clone(&state.annotated_schema),
            props,
            state.iceberg_schema.fields.len(),
            initial_permit,
        )?)
    };

    let (encoded_bytes, writer_memory_bytes) =
        file.write_batch(&annotated_batch, state.effective_max_row_group_bytes)?;

    // Drop the incoming batch before finalizing or checking retained writer memory so transient
    // batch memory is freed promptly.
    drop(annotated_batch);

    if reply_tx.is_closed() {
        // Async caller cancelled mid-write: drop `file` here (ArrowWriter -> BudgetPermit ->
        // remove `.tmp-*`) without renaming an unacknowledged Parquet file.
        drop(file);
        return Err(Error::Cancelled);
    }

    if encoded_bytes >= state.target_file_size_bytes {
        let entry = file.finish_and_rename(&state.iceberg_schema)?;
        Ok(WorkerWriteOutcome::Rolled(entry))
    } else {
        // Keep the full upfront row-group reservation across batches until this file rolls or
        // finishes so subsequent batches never call blocking `acquire_cancellable` while holding
        // `writer_permit`. Fail fast if `ArrowWriter` exceeded its reserved ceiling (possible only
        // when `effective_max_row_group_bytes + reserve_bytes` exceeded `budget_capacity`).
        let retained_bytes = writer_memory_bytes
            .checked_add(PARQUET_WRITER_OVERHEAD_BYTES)
            .ok_or_else(|| {
                Error::data("PartitionParquetWriter", "writer memory estimate overflow")
            })?;
        let held_permit_bytes = file.writer_permit_bytes();
        if retained_bytes > held_permit_bytes {
            return Err(Error::BudgetExceeded {
                requested: retained_bytes,
                capacity: held_permit_bytes,
            });
        }
        *active = Some(file);
        Ok(WorkerWriteOutcome::Buffered {
            writer_memory_bytes,
            held_permit_bytes,
        })
    }
}

/// Streaming, rolling ZSTD Parquet writer scoped to a single partition.
///
/// Opens a sibling `.tmp-*` file lazily on the first non-empty [`RecordBatch`], streams multiple
/// batches through one `ArrowWriter`, and rolls to the next deterministic
/// `data/<run_segment>-<partition_id>-<file_seq:06>.parquet` file when the encoded size reaches
/// `target_file_size_bytes` or when [`Self::finish`] is called.
///
/// Memory is strictly bounded by `ctx.budget()` (`ByteBudget`):
/// - Every incoming batch is validated upfront against `batch_budget_bytes` and
///   `ctx.budget().capacity()`, and `buffered_writer_bytes + reserve_bytes <= capacity` is checked
///   before encoding (failing fast with [`Error::BudgetExceeded`] rather than over-allocating).
/// - When opening a new active file while holding **0 permits**, the writer atomically acquires
///   the full row-group working-set reservation
///   `effective_max_row_group_bytes + PARQUET_WRITER_OVERHEAD_BYTES + batch_array_bytes` whenever
///   it fits within `capacity` (or acquires `reserve_bytes` plus non-blocking available headroom
///   when `effective_max_row_group_bytes + reserve_bytes > capacity`, so an upstream
///   bounded-channel producer holding queued permits never deadlocks), and keeps that
///   [`BudgetPermit`] on the active file across batches until the file rolls or finishes.
///   Subsequent batches never call blocking `acquire_cancellable` while holding an active permit,
///   eliminating hold-and-wait ABBA deadlocks across concurrent partitions and bounded worker
///   channels as well as reserve-after-allocate regressions.
/// - Every [`BudgetPermit`] is moved into the persistent `spawn_blocking` worker so dropping or
///   cancelling an async future mid-write never releases permits before the blocking thread frees
///   its buffers.
/// - Row-group flushes and Parquet file roll boundaries depend strictly on configuration and the
///   batch stream (never dynamic budget contention), preserving deterministic output (ADR 0010).
///
/// Any unfinalized `.tmp-*` file is deleted immediately on error, cancellation, or drop, and all
/// [`BudgetPermit`]s acquired from `ctx.budget()` are released cleanly.
pub struct PartitionParquetWriter {
    table_location: PathBuf,
    run_id: String,
    partition_id: PartitionId,
    file_seq: u64,
    annotated_schema: SchemaRef,
    last_validated_input_schema: Option<SchemaRef>,
    iceberg_schema: Arc<IcebergSchema>,
    zstd_level: ZstdLevel,
    options: PartitionParquetWriterOptions,
    effective_max_row_group_bytes: usize,
    worker: Option<PersistentWorker>,
    has_active_file: bool,
    held_permit_bytes: usize,
    buffered_writer_bytes: usize,
}

impl std::fmt::Debug for PartitionParquetWriter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PartitionParquetWriter")
            .field("table_location", &self.table_location)
            .field("run_id", &self.run_id)
            .field("partition_id", &self.partition_id)
            .field("file_seq", &self.file_seq)
            .field("options", &self.options)
            .field("has_active_file", &self.has_active_file)
            .finish_non_exhaustive()
    }
}

impl Drop for PartitionParquetWriter {
    fn drop(&mut self) {
        self.abort_active();
    }
}

impl PartitionParquetWriter {
    /// Create a new rolling [`PartitionParquetWriter`] starting at `file_seq = 0`.
    ///
    /// Annotates `arrow_schema` with Iceberg field IDs once for the entire partition.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `run_id`, `zstd_level`, `target_file_size_bytes`,
    /// `max_row_group_bytes`, `batch_budget_bytes`, or schema annotation is invalid.
    pub fn new(
        table_location: &Path,
        run_id: &str,
        partition_id: &PartitionId,
        arrow_schema: &Schema,
        iceberg_schema: &IcebergSchema,
        options: PartitionParquetWriterOptions,
    ) -> Result<Self> {
        Self::with_initial_file_seq(
            table_location,
            run_id,
            partition_id,
            0,
            arrow_schema,
            iceberg_schema,
            options,
        )
    }

    /// Create a new rolling [`PartitionParquetWriter`] starting at `initial_file_seq`.
    ///
    /// Used when resuming a partition from a prior [`unbak_core::PartitionCheckpoint`] so newly
    /// flushed Parquet files continue after prior staged file sequence numbers.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `run_id`, `zstd_level`, `target_file_size_bytes`,
    /// `max_row_group_bytes`, `batch_budget_bytes`, or schema annotation is invalid.
    pub(crate) fn with_initial_file_seq(
        table_location: &Path,
        run_id: &str,
        partition_id: &PartitionId,
        initial_file_seq: u64,
        arrow_schema: &Schema,
        iceberg_schema: &IcebergSchema,
        options: PartitionParquetWriterOptions,
    ) -> Result<Self> {
        let _ = sanitize_run_id_segment(run_id)?;
        let zstd_level = ZstdLevel::try_new(options.zstd_level).map_err(|_| {
            Error::data(
                "PartitionParquetWriter::new",
                format!(
                    "zstd_level ({}) must be in {MIN_ZSTD_LEVEL}..={MAX_ZSTD_LEVEL}",
                    options.zstd_level
                ),
            )
        })?;
        if options.batch_budget_bytes == 0 {
            return Err(Error::data(
                "PartitionParquetWriter::new",
                "batch_budget_bytes must be greater than 0",
            ));
        }
        if options.target_file_size_bytes == 0 {
            return Err(Error::data(
                "PartitionParquetWriter::new",
                "target_file_size_bytes must be greater than 0",
            ));
        }
        if options.max_row_group_bytes == 0 {
            return Err(Error::data(
                "PartitionParquetWriter::new",
                "max_row_group_bytes must be greater than 0",
            ));
        }

        let annotated_schema =
            IcebergTypeMapper::annotate_arrow_schema_with_field_ids(arrow_schema, iceberg_schema)?;
        let effective_max_row_group_bytes =
            options.max_row_group_bytes.min(options.batch_budget_bytes);

        Ok(Self {
            table_location: table_location.to_path_buf(),
            run_id: run_id.to_owned(),
            partition_id: *partition_id,
            file_seq: initial_file_seq,
            annotated_schema,
            last_validated_input_schema: None,
            iceberg_schema: Arc::new(iceberg_schema.clone()),
            zstd_level,
            options,
            effective_max_row_group_bytes,
            worker: None,
            has_active_file: false,
            held_permit_bytes: 0,
            buffered_writer_bytes: 0,
        })
    }

    /// Return the next deterministic file sequence number to be assigned.
    #[must_use]
    pub const fn file_seq(&self) -> u64 {
        self.file_seq
    }

    /// Return whether an active `.tmp-*` file is currently open.
    #[must_use]
    pub const fn has_active_file(&self) -> bool {
        self.has_active_file
    }

    /// Immediately close and delete any open `.tmp-*` file and reset buffered memory accounting.
    pub fn abort_active(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.shutdown_blocking();
        }
        self.reset_active_state();
    }

    async fn shutdown_worker_async(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.shutdown_async().await;
        }
        self.reset_active_state();
    }

    const fn reset_active_state(&mut self) {
        self.has_active_file = false;
        self.held_permit_bytes = 0;
        self.buffered_writer_bytes = 0;
    }

    fn ensure_worker(&mut self) -> &PersistentWorker {
        self.worker.get_or_insert_with(|| {
            PersistentWorker::spawn(WorkerState {
                table_location: self.table_location.clone(),
                run_id: self.run_id.clone(),
                partition_id: self.partition_id,
                annotated_schema: Arc::clone(&self.annotated_schema),
                iceberg_schema: Arc::clone(&self.iceberg_schema),
                zstd_level: self.zstd_level,
                target_file_size_bytes: self.options.target_file_size_bytes,
                effective_max_row_group_bytes: self.effective_max_row_group_bytes,
            })
        })
    }

    #[cfg(test)]
    const fn has_worker(&self) -> bool {
        self.worker.is_some()
    }

    /// Stream a single Arrow [`RecordBatch`] into the partition's rolling Parquet writer.
    ///
    /// Empty batches are ignored without opening a file. Returns `Ok(Some(DataFileEntry))` if
    /// writing this batch caused the active file to reach `target_file_size_bytes` and roll, or
    /// `Ok(None)` if the file remains open for subsequent batches.
    ///
    /// # Errors
    /// Returns [`Error::Cancelled`] if cancelled, [`Error::BudgetExceeded`] if the batch exceeds
    /// `batch_budget_bytes` or `ctx.budget().capacity()`, [`Error::InvalidInput`] / [`Error::Arrow`]
    /// on schema/encoding errors, or [`Error::Io`] on disk errors. Any active `.tmp-*` file and
    /// held budget permits are cleaned up before returning `Err`.
    pub async fn write_batch(
        &mut self,
        ctx: &Ctx,
        batch: &RecordBatch,
    ) -> Result<Option<DataFileEntry>> {
        self.write_batch_tracked(ctx, batch.clone())
            .await
            .map(|opt| opt.map(|written| written.entry))
    }

    pub(crate) async fn write_batch_tracked(
        &mut self,
        ctx: &Ctx,
        batch: RecordBatch,
    ) -> Result<Option<WrittenDataFile>> {
        let res = self.write_batch_inner(ctx, batch).await;
        if res.is_err() {
            self.shutdown_worker_async().await;
        }
        res
    }

    fn prepare_annotated_batch(&mut self, batch: RecordBatch) -> Result<RecordBatch> {
        let schema_cached = Arc::ptr_eq(batch.schema_ref(), &self.annotated_schema)
            || self
                .last_validated_input_schema
                .as_ref()
                .is_some_and(|cached| Arc::ptr_eq(batch.schema_ref(), cached));
        if schema_cached {
            return Ok(batch);
        }
        let (input_schema, columns, _) = batch.into_parts();
        let validated = RecordBatch::try_new(Arc::clone(&self.annotated_schema), columns)
            .map_err(|err| Error::arrow("PartitionParquetWriter::write_batch", &err))?;
        if schema_guarantees_annotated_compatibility(&self.annotated_schema, &input_schema) {
            self.last_validated_input_schema = Some(input_schema);
        }
        Ok(validated)
    }

    async fn write_batch_inner(
        &mut self,
        ctx: &Ctx,
        batch: RecordBatch,
    ) -> Result<Option<WrittenDataFile>> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        if batch.num_rows() == 0 {
            return Ok(None);
        }

        let reserve_bytes = estimate_batch_budget_bytes(&batch)?;
        if reserve_bytes > self.options.batch_budget_bytes {
            return Err(Error::BudgetExceeded {
                requested: reserve_bytes,
                capacity: self.options.batch_budget_bytes,
            });
        }
        let budget_capacity = ctx.budget().capacity();
        if reserve_bytes > budget_capacity {
            return Err(Error::BudgetExceeded {
                requested: reserve_bytes,
                capacity: budget_capacity,
            });
        }

        // Validate total peak memory (existing buffered ArrowWriter state + incoming batch)
        // against budget capacity upfront so acquiring the incremental delta can never
        // self-deadlock against the permit already held by the active file on the worker.
        let needed_during_write = self
            .buffered_writer_bytes
            .checked_add(reserve_bytes)
            .ok_or_else(|| {
                Error::data("PartitionParquetWriter", "writer memory estimate overflow")
            })?;
        if needed_during_write > budget_capacity {
            return Err(Error::BudgetExceeded {
                requested: needed_during_write,
                capacity: budget_capacity,
            });
        }

        let annotated_batch = self.prepare_annotated_batch(batch)?;

        let permit = self
            .prepare_batch_permit(ctx, reserve_bytes, needed_during_write, budget_capacity)
            .await?;

        let file_seq = self.file_seq;
        let cmd_tx = self
            .ensure_worker()
            .cmd_tx
            .as_ref()
            .ok_or_else(|| {
                Error::transient(
                    "PartitionParquetWriter::write_batch",
                    "parquet writer worker channel closed",
                )
            })?
            .clone();

        // All BudgetPermits are moved inside `cmd` into the persistent blocking worker so
        // cancelling or dropping this future mid-write never releases permits before the blocking
        // thread frees `ActiveParquetFile` and `annotated_batch`.
        let (reply_tx, reply_rx) = oneshot::channel();
        let cmd = WorkerCommand::WriteBatch {
            annotated_batch,
            permit,
            file_seq,
            reply_tx,
        };
        if cmd_tx.send(cmd).await.is_err() {
            return Err(Error::transient(
                "PartitionParquetWriter::write_batch",
                "parquet writer worker channel closed",
            ));
        }
        drop(cmd_tx);

        let outcome = reply_rx.await.map_err(|_| {
            Error::transient(
                "PartitionParquetWriter::write_batch",
                "parquet writer task aborted",
            )
        })??;

        match outcome {
            WorkerWriteOutcome::Rolled(entry) => {
                self.reset_active_state();
                self.file_seq = self.file_seq.checked_add(1).ok_or_else(|| {
                    Error::data("PartitionParquetWriter", "file sequence overflow")
                })?;
                Ok(Some(entry))
            }
            WorkerWriteOutcome::Buffered {
                writer_memory_bytes,
                held_permit_bytes,
            } => {
                self.has_active_file = true;
                self.held_permit_bytes = held_permit_bytes;
                self.buffered_writer_bytes = writer_memory_bytes;
                Ok(None)
            }
        }
    }

    async fn prepare_batch_permit(
        &self,
        ctx: &Ctx,
        reserve_bytes: usize,
        needed_during_write: usize,
        budget_capacity: usize,
    ) -> Result<Option<BudgetPermit>> {
        if self.has_active_file {
            let current_held = self.held_permit_bytes;
            if needed_during_write > current_held {
                let extra_needed =
                    needed_during_write
                        .checked_sub(current_held)
                        .ok_or_else(|| {
                            Error::bug("checked_sub failed while sizing extra writer BudgetPermit")
                        })?;
                // Never block on `ctx.budget()` while holding the active file's permit (that would
                // create a hold-and-wait ABBA deadlock across concurrent partitions or bounded
                // worker channels). If a later batch exceeds the upfront headroom, attempt a
                // single non-blocking top-up before encoding and fail fast if unavailable.
                let Some(extra) = ctx.budget().try_acquire(extra_needed)? else {
                    return Err(Error::BudgetExceeded {
                        requested: needed_during_write,
                        capacity: current_held,
                    });
                };
                return Ok(Some(extra));
            }
            Ok(None)
        } else {
            // Holding 0 permits: acquire the active file's full row-group working-set permit
            // (`effective_max_row_group_bytes + PARQUET_WRITER_OVERHEAD_BYTES + batch_array_bytes`,
            // which equals `effective_max_row_group_bytes + reserve_bytes`) atomically upfront
            // whenever it fits in `budget_capacity`. Keeping this reservation until the file rolls
            // or finishes guarantees zero blocking acquisitions while holding `writer_permit`.
            let desired_upfront = self
                .effective_max_row_group_bytes
                .checked_add(reserve_bytes)
                .ok_or_else(|| {
                    Error::data(
                        "PartitionParquetWriter",
                        "writer reservation estimate overflow",
                    )
                })?;
            let initial = if desired_upfront <= budget_capacity {
                ctx.budget()
                    .acquire_cancellable(desired_upfront, ctx.cancel())
                    .await?
            } else {
                // When `effective_max_row_group_bytes + reserve_bytes > budget_capacity`, never
                // consume 100% of `budget_capacity` on the active file: an upstream bounded-channel
                // producer (for example `WorkerRunner` doing source I/O or transforms between
                // batch 0 and batch 1) would deadlock waiting on `ByteBudget` while `IcebergSink`
                // waits on `batches.next().await`. Acquire `reserve_bytes` at 0 held bytes, then
                // speculatively claim available headroom while keeping at least
                // `max(reserve_bytes, budget_capacity / 8)` free for upstream producers and
                // larger subsequent batches.
                let mut permit = ctx
                    .budget()
                    .acquire_cancellable(reserve_bytes, ctx.cancel())
                    .await?;
                let producer_floor = reserve_bytes.max(budget_capacity / 8);
                let target_extra = ctx.budget().available().saturating_sub(producer_floor);
                if target_extra > 0 {
                    if let Some(extra) = ctx.budget().try_acquire(target_extra)? {
                        permit.merge(extra)?;
                    } else {
                        let fallback = ctx.budget().available().saturating_sub(producer_floor) / 2;
                        if fallback > 0
                            && let Some(extra) = ctx.budget().try_acquire(fallback)?
                        {
                            permit.merge(extra)?;
                        }
                    }
                }
                permit
            };
            Ok(Some(initial))
        }
    }

    /// Finalize, sync, and atomically rename any active Parquet file at the end of a partition.
    ///
    /// Returns `Ok(None)` if no unrolled rows are buffered (for example an empty partition or a
    /// partition whose final batch already triggered a roll).
    ///
    /// # Errors
    /// Returns [`Error::Cancelled`] if cancelled, [`Error::InvalidInput`] on footer/path errors,
    /// or [`Error::Io`] on disk errors.
    pub async fn finish(self, ctx: &Ctx) -> Result<Option<DataFileEntry>> {
        self.finish_tracked(ctx)
            .await
            .map(|opt| opt.map(|written| written.entry))
    }

    pub(crate) async fn finish_tracked(mut self, ctx: &Ctx) -> Result<Option<WrittenDataFile>> {
        if ctx.is_cancelled() {
            self.shutdown_worker_async().await;
            return Err(Error::Cancelled);
        }

        let Some(mut worker) = self.worker.take() else {
            self.reset_active_state();
            return Ok(None);
        };
        let had_active_file = self.has_active_file;
        self.reset_active_state();

        if !had_active_file {
            worker.shutdown_async().await;
            return Ok(None);
        }

        let Some(cmd_tx) = worker.cmd_tx.take() else {
            worker.shutdown_async().await;
            return Err(Error::transient(
                "PartitionParquetWriter::finish",
                "parquet writer finish worker channel closed",
            ));
        };

        // The active file already owns the `BudgetPermit` covering its buffered `ArrowWriter`
        // memory on the persistent blocking worker, releasing the permit only after `ArrowWriter`
        // is finalized and dropped on the blocking thread.
        let (reply_tx, reply_rx) = oneshot::channel();
        if cmd_tx
            .send(WorkerCommand::Finish { reply_tx })
            .await
            .is_err()
        {
            drop(cmd_tx);
            worker.shutdown_async().await;
            return Err(Error::transient(
                "PartitionParquetWriter::finish",
                "parquet writer finish worker channel closed",
            ));
        }
        drop(cmd_tx);

        let reply = reply_rx.await.map_err(|_| {
            Error::transient(
                "PartitionParquetWriter::finish",
                "parquet writer finish task aborted",
            )
        });
        worker.shutdown_async().await;

        match reply {
            Ok(Ok(Some(entry))) => {
                self.file_seq = self.file_seq.checked_add(1).ok_or_else(|| {
                    Error::data("PartitionParquetWriter", "file sequence overflow")
                })?;
                Ok(Some(entry))
            }
            Ok(Ok(None)) => Ok(None),
            Ok(Err(err)) | Err(err) => Err(err),
        }
    }
}

/// Encode a single Arrow [`RecordBatch`] into a ZSTD-compressed Parquet file streamed atomically
/// to `<table_location>/data/<run_segment>-<partition_id>-<batch_seq:06>.parquet` under
/// `ctx.budget()`.
///
/// The memory reservation is acquired from `ctx.budget()` before encoding, held across the
/// `spawn_blocking` streaming Parquet write + `sync_all()` + atomic rename, and released cleanly
/// on completion, error, or cancellation.
///
/// # Errors
/// Returns [`Error::Cancelled`] if cancelled, [`Error::BudgetExceeded`] if the batch exceeds
/// `options.batch_budget_bytes` or `ctx.budget().capacity()`, [`Error::InvalidInput`] on
/// schema/encoding/run-id errors, or [`Error::Io`] on disk errors.
pub async fn write_parquet_batch(
    ctx: &Ctx,
    table_location: &Path,
    partition_id: &PartitionId,
    batch_seq: u64,
    batch: &RecordBatch,
    iceberg_schema: &IcebergSchema,
    options: ParquetWriteOptions,
) -> Result<DataFileEntry> {
    if ctx.is_cancelled() {
        return Err(Error::Cancelled);
    }

    let zstd = ZstdLevel::try_new(options.zstd_level).map_err(|_| {
        Error::data(
            "write_parquet_batch",
            format!(
                "zstd_level ({}) must be in {MIN_ZSTD_LEVEL}..={MAX_ZSTD_LEVEL}",
                options.zstd_level
            ),
        )
    })?;

    let target_path = deterministic_data_file_path(
        table_location,
        ctx.run_id().as_str(),
        partition_id,
        batch_seq,
    )?;
    if target_path.to_str().is_none() {
        return Err(Error::data(
            "write_parquet_batch",
            "parquet file path is not valid UTF-8",
        ));
    }

    let reserve_bytes = estimate_batch_budget_bytes(batch)?;
    if reserve_bytes > options.batch_budget_bytes {
        return Err(Error::BudgetExceeded {
            requested: reserve_bytes,
            capacity: options.batch_budget_bytes,
        });
    }

    let permit = ctx
        .budget()
        .acquire_cancellable(reserve_bytes, ctx.cancel())
        .await?;

    let annotated_schema = IcebergTypeMapper::annotate_arrow_schema_with_field_ids(
        batch.schema().as_ref(),
        iceberg_schema,
    )?;
    let annotated_batch = RecordBatch::try_new(annotated_schema, batch.columns().to_vec())
        .map_err(|err| Error::arrow("write_parquet_batch", &err))?;

    let schema_clone = iceberg_schema.clone();
    let max_row_group_bytes = options.batch_budget_bytes;

    tokio::task::spawn_blocking(move || {
        encode_and_write_parquet_blocking(
            &target_path,
            annotated_batch,
            &schema_clone,
            zstd,
            max_row_group_bytes,
            permit,
        )
    })
    .await
    .map_err(|_| Error::transient("write_parquet_batch", "parquet writer task aborted"))?
}

/// Inspect an existing Parquet data file on disk and reconstruct its [`DataFileEntry`] manifest
/// metadata (file path, row count, file size, and data-safe column metrics).
///
/// Used by coordinator commits when partitions were written by separate worker processes
/// (ADR 0010).
///
/// # Errors
/// Returns [`Error::Io`] on read failure or [`Error::InvalidInput`] if the Parquet footer is
/// malformed or incompatible with `iceberg_schema`.
pub fn inspect_parquet_file(path: &Path, iceberg_schema: &IcebergSchema) -> Result<DataFileEntry> {
    let file_path = path
        .to_str()
        .ok_or_else(|| {
            Error::data(
                "inspect_parquet_file",
                "parquet file path is not valid UTF-8",
            )
        })?
        .to_owned();
    let file = File::open(path)?;
    let file_size = file.metadata()?.len();
    let mut reader = ParquetMetaDataReader::new();
    reader.try_parse_sized(&file, file_size).map_err(|_| {
        Error::data(
            "inspect_parquet_file",
            "failed to read Parquet file footer metadata",
        )
    })?;
    let parquet_meta = reader.finish().map_err(|_| {
        Error::data(
            "inspect_parquet_file",
            "failed to read Parquet file footer metadata",
        )
    })?;
    let num_rows = u64::try_from(parquet_meta.file_metadata().num_rows()).map_err(|_| {
        Error::data(
            "inspect_parquet_file",
            "negative Parquet file row count in footer",
        )
    })?;
    let column_metrics = extract_column_metrics_from_parquet(&parquet_meta, iceberg_schema, None)?;

    Ok(DataFileEntry {
        file_path,
        file_format: "PARQUET".to_owned(),
        record_count: num_rows,
        file_size_in_bytes: file_size,
        partition: BTreeMap::new(),
        column_metrics,
    })
}

/// Read all Arrow [`RecordBatch`]es from a Parquet data file on disk.
///
/// # Errors
/// Returns [`Error::Io`] on open failure, or [`Error::InvalidInput`] / [`Error::Arrow`] on
/// Parquet decoding failure.
pub fn read_parquet_batches(path: &Path) -> Result<(SchemaRef, Vec<RecordBatch>)> {
    let file = File::open(path)?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file).map_err(|_| {
        Error::data(
            "read_parquet_batches",
            "failed to open Parquet reader for data file",
        )
    })?;
    let schema = builder.schema().clone();
    let reader = builder.build().map_err(|_| {
        Error::data(
            "read_parquet_batches",
            "failed to build Parquet record batch reader",
        )
    })?;
    let mut batches = Vec::new();
    for item in reader {
        let batch = item.map_err(|err| Error::arrow("read_parquet_batches", &err))?;
        batches.push(batch);
    }
    Ok((schema, batches))
}

fn estimate_batch_budget_bytes(batch: &RecordBatch) -> Result<usize> {
    let array_bytes = batch.get_array_memory_size();
    array_bytes
        .checked_add(PARQUET_WRITER_OVERHEAD_BYTES)
        .ok_or_else(|| {
            Error::data(
                "write_parquet_batch",
                "record batch memory estimate overflow",
            )
        })
}

fn build_writer_properties(zstd_level: ZstdLevel, max_row_group_bytes: usize) -> WriterProperties {
    WriterProperties::builder()
        .set_writer_version(WriterVersion::PARQUET_2_0)
        .set_compression(Compression::ZSTD(zstd_level))
        .set_statistics_enabled(EnabledStatistics::Chunk)
        .set_max_row_group_bytes(Some(max_row_group_bytes))
        .set_created_by("unbak-sink-iceberg".to_owned())
        .build()
}

fn encode_and_write_parquet_blocking(
    target_path: &Path,
    batch: RecordBatch,
    iceberg_schema: &IcebergSchema,
    zstd_level: ZstdLevel,
    max_row_group_bytes: usize,
    permit: BudgetPermit,
) -> Result<DataFileEntry> {
    let props = build_writer_properties(zstd_level, max_row_group_bytes);
    let mut active = ActiveParquetFile::open(
        target_path.to_path_buf(),
        batch.schema(),
        props,
        iceberg_schema.fields.len(),
        permit,
    )?;
    let _ = active.write_batch(&batch, max_row_group_bytes)?;
    drop(batch);
    active
        .finish_and_rename(iceberg_schema)
        .map(|written| written.entry)
}

fn extract_column_metrics_from_parquet(
    parquet_meta: &ParquetMetaData,
    iceberg_schema: &IcebergSchema,
    accumulated_counts: Option<(&[u64], &[u64])>,
) -> Result<Vec<ColumnMetric>> {
    let num_cols = iceberg_schema.fields.len();
    let total_rows = u64::try_from(parquet_meta.file_metadata().num_rows()).map_err(|_| {
        Error::data(
            "extract_column_metrics",
            "negative row count in Parquet metadata",
        )
    })?;

    let mut col_sizes = vec![0_u64; num_cols];
    let mut col_nulls = vec![0_u64; num_cols];

    for rg in parquet_meta.row_groups() {
        for (idx, chunk) in rg.columns().iter().enumerate() {
            if idx >= num_cols {
                break;
            }
            let compressed = u64::try_from(chunk.compressed_size()).unwrap_or(0);
            col_sizes[idx] = col_sizes[idx].checked_add(compressed).ok_or_else(|| {
                Error::data("extract_column_metrics", "column byte size overflow")
            })?;
            if let Some(stats) = chunk.statistics()
                && let Some(nulls) = stats.null_count_opt()
            {
                col_nulls[idx] = col_nulls[idx].checked_add(nulls).ok_or_else(|| {
                    Error::data("extract_column_metrics", "column null count overflow")
                })?;
            }
        }
    }

    let mut metrics = Vec::with_capacity(num_cols);
    for (idx, field) in iceberg_schema.fields.iter().enumerate() {
        let (null_count, nan_count) = match accumulated_counts {
            Some((nulls, nans)) => (
                nulls.get(idx).copied().unwrap_or(0),
                nans.get(idx).copied().unwrap_or(0),
            ),
            None => (col_nulls[idx], 0),
        };
        metrics.push(ColumnMetric {
            field_id: field.id,
            column_size_bytes: col_sizes[idx],
            value_count: total_rows,
            null_value_count: null_count,
            nan_value_count: nan_count,
        });
    }

    Ok(metrics)
}

fn schema_guarantees_annotated_compatibility(annotated: &Schema, input: &Schema) -> bool {
    annotated.fields().len() == input.fields().len()
        && annotated
            .fields()
            .iter()
            .zip(input.fields().iter())
            .all(|(exp, act)| {
                exp.name() == act.name()
                    && exp.data_type() == act.data_type()
                    && (exp.is_nullable() || !act.is_nullable())
                    && exp.metadata().get(LOGICAL_TYPE_METADATA_KEY)
                        == act.metadata().get(LOGICAL_TYPE_METADATA_KEY)
                    && act
                        .metadata()
                        .get(PARQUET_FIELD_ID_META_KEY)
                        .is_none_or(|act_id| {
                            exp.metadata().get(PARQUET_FIELD_ID_META_KEY) == Some(act_id)
                        })
            })
}

fn count_nans_f32_slice(values: &[f32]) -> u64 {
    values
        .iter()
        .fold(0_u64, |acc, &v| acc.wrapping_add(u64::from(v.is_nan())))
}

fn count_nans_f64_slice(values: &[f64]) -> u64 {
    values
        .iter()
        .fold(0_u64, |acc, &v| acc.wrapping_add(u64::from(v.is_nan())))
}

fn count_nan_values(array: &dyn Array) -> u64 {
    match array.data_type() {
        DataType::Float32 => array
            .as_any()
            .downcast_ref::<Float32Array>()
            .map_or(0, |arr| {
                let values = arr.values();
                if arr.null_count() == 0 {
                    return count_nans_f32_slice(values);
                }
                let Some(nulls) = arr.nulls() else {
                    return count_nans_f32_slice(values);
                };
                let mut count: u64 = 0;
                for (start, end) in nulls.valid_slices() {
                    if let Some(slice) = values.get(start..end) {
                        count = count.saturating_add(count_nans_f32_slice(slice));
                    }
                }
                count
            }),
        DataType::Float64 => array
            .as_any()
            .downcast_ref::<Float64Array>()
            .map_or(0, |arr| {
                let values = arr.values();
                if arr.null_count() == 0 {
                    return count_nans_f64_slice(values);
                }
                let Some(nulls) = arr.nulls() else {
                    return count_nans_f64_slice(values);
                };
                let mut count: u64 = 0;
                for (start, end) in nulls.valid_slices() {
                    if let Some(slice) = values.get(start..end) {
                        count = count.saturating_add(count_nans_f64_slice(slice));
                    }
                }
                count
            }),
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_array::{Float64Array, Int64Array, StringArray};
    use arrow_schema::Schema;
    use tokio_util::sync::CancellationToken;
    use unbak_core::{
        ByteBudget, PartitionSpec, Projection, RunId, Selection, TableId, TargetSchema, WriteMode,
    };
    use unbak_types::LogicalType;

    use super::*;

    #[test]
    fn deterministic_data_file_path_is_scoped_by_run_partition_and_batch_seq() {
        let sel = Selection::new(
            TableId::new("dbo", "patients"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let spec = PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 10,
        };
        let pid = PartitionId::compute("mssql-bak", &sel, &spec);

        let a = deterministic_data_file_rel_path("run-1", &pid, 0).expect("a");
        let b = deterministic_data_file_rel_path("run-1", &pid, 0).expect("b");
        let c = deterministic_data_file_rel_path("run-1", &pid, 1).expect("c");
        let other_run = deterministic_data_file_rel_path("run-2", &pid, 0).expect("other_run");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_ne!(a, other_run);
        assert!(a.starts_with("data/run-1-"));
        assert!(a.ends_with("-000000.parquet"));
        assert!(deterministic_data_file_rel_path("../bad", &pid, 0).is_err());
    }

    #[tokio::test]
    async fn parquet_writer_streams_directly_to_tmp_file_under_budget_deterministically() {
        let dir =
            std::env::temp_dir().join(format!("unbak-iceberg-writer-test-{}", std::process::id()));
        let data_dir = dir.join("data");
        fs::create_dir_all(&data_dir).expect("mkdir");

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Utf8.to_arrow_field("tag", true).expect("tag"),
            LogicalType::Float64
                .to_arrow_field("score", true)
                .expect("score"),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3])),
                Arc::new(StringArray::from(vec![Some("a"), None, Some("c")])),
                Arc::new(Float64Array::from(vec![Some(1.25), Some(f64::NAN), None])),
            ],
        )
        .expect("batch");

        let target = TargetSchema {
            table: TableId::new("dbo", "metrics"),
            arrow_schema: schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("iceberg schema");

        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("writer-test"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let sel = Selection::new(
            TableId::new("dbo", "metrics"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let pid = PartitionId::compute(
            "test",
            &sel,
            &PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 3,
            },
        );

        let opts = ParquetWriteOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
        };
        let entry1 = write_parquet_batch(&ctx, &dir, &pid, 0, &batch, &iceberg_schema, opts)
            .await
            .expect("write 1");
        let bytes1 = fs::read(&entry1.file_path).expect("read 1");

        let entry2 = write_parquet_batch(&ctx, &dir, &pid, 0, &batch, &iceberg_schema, opts)
            .await
            .expect("write 2");
        let bytes2 = fs::read(&entry2.file_path).expect("read 2");

        assert_eq!(entry1, entry2);
        assert_eq!(bytes1, bytes2);
        assert_eq!(entry1.record_count, 3);
        assert_eq!(entry1.column_metrics[1].null_value_count, 1);
        assert_eq!(entry1.column_metrics[2].null_value_count, 1);
        assert_eq!(entry1.column_metrics[2].nan_value_count, 1);
        assert_eq!(budget.stats().in_use, 0);
        assert!(budget.stats().peak_in_use > 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn writer_and_reader_handle_errors_float32_nans_and_partial_schema_inspection() {
        let dir =
            std::env::temp_dir().join(format!("unbak-iceberg-writer-edges-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).expect("mkdir");

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Float32
                .to_arrow_field("f32_col", true)
                .expect("f32"),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3])),
                Arc::new(Float32Array::from(vec![
                    Some(1.5_f32),
                    Some(f32::NAN),
                    None,
                ])),
            ],
        )
        .expect("batch");
        let target = TargetSchema {
            table: TableId::new("dbo", "f32_metrics"),
            arrow_schema: Arc::clone(&schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("iceberg schema");

        let sel = Selection::new(
            TableId::new("dbo", "f32_metrics"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let pid = PartitionId::compute(
            "test",
            &sel,
            &PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 3,
            },
        );
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));

        // 1. Cancelled context fails fast.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancel_ctx = Ctx::new(RunId::new("cancel-run"), Arc::clone(&budget), cancelled);
        let opts = ParquetWriteOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
        };
        assert!(matches!(
            write_parquet_batch(&cancel_ctx, &dir, &pid, 0, &batch, &iceberg_schema, opts).await,
            Err(Error::Cancelled)
        ));

        let ctx = Ctx::new(
            RunId::new("edge-run"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        // 2. Invalid ZSTD level rejected.
        let bad_zstd = ParquetWriteOptions {
            zstd_level: 99,
            batch_budget_bytes: 1024 * 1024,
        };
        assert!(matches!(
            write_parquet_batch(&ctx, &dir, &pid, 0, &batch, &iceberg_schema, bad_zstd).await,
            Err(Error::InvalidInput { .. })
        ));

        // 3. Batch exceeding batch_budget_bytes returns BudgetExceeded.
        let tiny_opts = ParquetWriteOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 16,
        };
        assert!(matches!(
            write_parquet_batch(&ctx, &dir, &pid, 0, &batch, &iceberg_schema, tiny_opts).await,
            Err(Error::BudgetExceeded { .. })
        ));
        assert_eq!(budget.stats().in_use, 0);

        // 4. Successful write with Float32 NaN counts NaN accurately.
        let entry = write_parquet_batch(&ctx, &dir, &pid, 0, &batch, &iceberg_schema, opts)
            .await
            .expect("write f32");
        assert_eq!(entry.column_metrics[1].nan_value_count, 1);
        assert_eq!(entry.column_metrics[1].null_value_count, 1);

        // Inspect with a narrower IcebergSchema exercises the `idx >= num_cols` break branch.
        let narrow_target = TargetSchema {
            table: TableId::new("dbo", "f32_metrics"),
            arrow_schema: Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            ])),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let narrow_schema = IcebergTypeMapper
            .build_iceberg_schema(&narrow_target, WriteMode::Raw)
            .expect("narrow");
        let inspected =
            inspect_parquet_file(Path::new(&entry.file_path), &narrow_schema).expect("inspect");
        assert_eq!(inspected.column_metrics.len(), 1);
        assert_eq!(inspected.record_count, 3);
        assert_eq!(budget.stats().in_use, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn writer_and_reader_reject_corrupt_files_io_failures_and_non_utf8_paths() {
        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-writer-io-edges-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).expect("mkdir");

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int64Array::from(vec![1, 2]))],
        )
        .expect("batch");
        let target = TargetSchema {
            table: TableId::new("dbo", "io_metrics"),
            arrow_schema: schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("iceberg schema");
        let sel = Selection::new(
            TableId::new("dbo", "io_metrics"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let pid = PartitionId::compute(
            "test",
            &sel,
            &PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 2,
            },
        );
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("edge-run"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let opts = ParquetWriteOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
        };
        let entry = write_parquet_batch(&ctx, &dir, &pid, 0, &batch, &iceberg_schema, opts)
            .await
            .expect("write");

        // Corrupt Parquet file rejected by both inspect_parquet_file and read_parquet_batches.
        let corrupt = dir.join("data").join("corrupt.parquet");
        fs::write(&corrupt, b"not a parquet file").expect("write corrupt");
        assert!(matches!(
            inspect_parquet_file(&corrupt, &iceberg_schema),
            Err(Error::InvalidInput { .. })
        ));
        assert!(matches!(
            read_parquet_batches(&corrupt),
            Err(Error::InvalidInput { .. })
        ));

        // 7. Missing data dir triggers tmp-file creation failure cleanup path.
        let missing_dir = dir.join("missing_warehouse");
        assert!(matches!(
            write_parquet_batch(&ctx, &missing_dir, &pid, 0, &batch, &iceberg_schema, opts).await,
            Err(Error::Io(_))
        ));

        // 8. Blocking directory at target path triggers rename failure cleanup path.
        let blocked_path =
            deterministic_data_file_path(&dir, "edge-run", &pid, 99).expect("blocked path");
        fs::create_dir_all(&blocked_path).expect("create blocking dir");
        fs::write(blocked_path.join("keep"), b"1").expect("keep");
        assert!(matches!(
            write_parquet_batch(&ctx, &dir, &pid, 99, &batch, &iceberg_schema, opts).await,
            Err(Error::Io(_))
        ));

        // 9. Non-UTF-8 paths rejected cleanly on Unix before touching the filesystem
        // (macOS APFS rejects non-UTF-8 filenames at mkdir/copy time with EILSEQ).
        #[cfg(unix)]
        {
            use std::ffi::OsString;
            use std::os::unix::ffi::OsStringExt;
            let _ = &entry;
            let bad_dir = dir.join(OsString::from_vec(vec![0xff, 0xfe]));
            assert!(matches!(
                write_parquet_batch(&ctx, &bad_dir, &pid, 1, &batch, &iceberg_schema, opts).await,
                Err(Error::InvalidInput { .. })
            ));
            let non_utf8_parquet = dir
                .join("data")
                .join(OsString::from_vec(vec![0xff, b'.', b'p']));
            assert!(matches!(
                inspect_parquet_file(&non_utf8_parquet, &iceberg_schema),
                Err(Error::InvalidInput { .. })
            ));
        }

        assert_eq!(budget.stats().in_use, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn partition_parquet_writer_validates_options_and_opens_lazily() {
        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-partition-writer-lazy-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).expect("mkdir");

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "rolling_lazy"),
            arrow_schema: Arc::clone(&schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("iceberg schema");
        let sel = Selection::new(
            TableId::new("dbo", "rolling_lazy"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let pid = PartitionId::compute(
            "test",
            &sel,
            &PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 10,
            },
        );
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("rolling-lazy"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 512 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes: 256 * 1024,
        };

        for bad_opts in [
            PartitionParquetWriterOptions {
                target_file_size_bytes: 0,
                ..opts
            },
            PartitionParquetWriterOptions {
                max_row_group_bytes: 0,
                ..opts
            },
            PartitionParquetWriterOptions {
                batch_budget_bytes: 0,
                ..opts
            },
        ] {
            assert!(
                PartitionParquetWriter::new(
                    &dir,
                    "rolling-lazy",
                    &pid,
                    schema.as_ref(),
                    &iceberg_schema,
                    bad_opts,
                )
                .is_err()
            );
        }

        let mut empty_writer = PartitionParquetWriter::new(
            &dir,
            "rolling-lazy",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        let empty_batch = RecordBatch::new_empty(Arc::clone(&schema));
        assert!(
            empty_writer
                .write_batch(&ctx, &empty_batch)
                .await
                .expect("empty batch")
                .is_none()
        );
        assert!(!empty_writer.has_active_file());
        assert!(!empty_writer.has_worker());
        assert_eq!(empty_writer.file_seq(), 0);
        assert!(empty_writer.finish(&ctx).await.expect("finish").is_none());
        assert_eq!(budget.stats().in_use, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    fn rolling_test_fixture(
        label: &str,
    ) -> (
        PathBuf,
        Arc<Schema>,
        IcebergSchema,
        PartitionId,
        Arc<ByteBudget>,
    ) {
        let dir = std::env::temp_dir().join(format!(
            "unbak-iceberg-partition-writer-{label}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).expect("mkdir");

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Utf8.to_arrow_field("tag", true).expect("tag"),
            LogicalType::Float64
                .to_arrow_field("score", true)
                .expect("score"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "rolling_metrics"),
            arrow_schema: Arc::clone(&schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("iceberg schema");
        let sel = Selection::new(
            target.table,
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let pid = PartitionId::compute(
            "test",
            &sel,
            &PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 100,
            },
        );
        let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
        (dir, schema, iceberg_schema, pid, budget)
    }

    #[tokio::test]
    async fn partition_parquet_writer_consolidates_batches_and_cleans_up_on_drop() {
        let (dir, schema, iceberg_schema, pid, budget) = rolling_test_fixture("consolidate");
        let ctx = Ctx::new(
            RunId::new("rolling-unit"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes: 256 * 1024,
        };

        let b1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec![Some("a"), None])),
                Arc::new(Float64Array::from(vec![Some(1.0), Some(f64::NAN)])),
            ],
        )
        .expect("b1");
        let b2 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![3, 4, 5])),
                Arc::new(StringArray::from(vec![None, Some("d"), None])),
                Arc::new(Float64Array::from(vec![None, Some(f64::NAN), Some(2.5)])),
            ],
        )
        .expect("b2");

        let mut writer = PartitionParquetWriter::new(
            &dir,
            "rolling-unit",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        assert!(writer.write_batch(&ctx, &b1).await.expect("w1").is_none());
        assert!(writer.has_active_file());
        let expected_upfront =
            opts.max_row_group_bytes + estimate_batch_budget_bytes(&b1).expect("est");
        assert_eq!(
            budget.stats().in_use,
            expected_upfront,
            "active file must hold full upfront row-group reservation across batches"
        );
        assert!(writer.write_batch(&ctx, &b2).await.expect("w2").is_none());
        assert_eq!(
            budget.stats().in_use,
            expected_upfront,
            "active file must keep upfront reservation without extra blocking acquires across batches"
        );
        assert_eq!(budget.stats().rejections, 0);
        let entry = writer
            .finish(&ctx)
            .await
            .expect("finish")
            .expect("consolidated");
        assert_eq!(budget.stats().in_use, 0);
        assert_eq!(entry.record_count, 5);
        assert_eq!(entry.column_metrics[1].null_value_count, 3);
        assert_eq!(entry.column_metrics[2].null_value_count, 1);
        assert_eq!(entry.column_metrics[2].nan_value_count, 2);

        // Dropping an active writer immediately removes its .tmp-* file and releases budget.
        let mut drop_writer = PartitionParquetWriter::new(
            &dir,
            "rolling-drop",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("drop writer");
        assert!(
            drop_writer
                .write_batch(&ctx, &b1)
                .await
                .expect("w")
                .is_none()
        );
        assert!(
            budget.stats().in_use >= PARQUET_WRITER_OVERHEAD_BYTES,
            "active writer must hold ByteBudget permit before drop"
        );
        drop(drop_writer);
        assert_eq!(budget.stats().in_use, 0);
        let has_tmp = fs::read_dir(dir.join("data"))
            .expect("read_dir")
            .filter_map(std::result::Result::ok)
            .any(|e| e.file_name().to_string_lossy().contains(".tmp-"));
        assert!(
            !has_tmp,
            "dropping active writer must remove .tmp-* immediately"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn partition_parquet_writer_never_self_deadlocks_under_tight_budget() {
        let (dir, schema, iceberg_schema, pid, _) = rolling_test_fixture("tight-budget");

        let batch = make_synthetic_writer_batch(&schema, 64, "row-payload");

        // Configure max_row_group_bytes + single_batch_reserve to fit inside a tight budget
        // (much smaller than 10 batches total), while keeping ArrowWriter's persistent memory
        // strictly accounted for across batches.
        let single_batch_reserve = estimate_batch_budget_bytes(&batch).expect("estimate");
        let max_row_group_bytes = single_batch_reserve;
        let tight_capacity = max_row_group_bytes + single_batch_reserve + 4 * 1024;
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes,
        };

        let write_ten = |budget: Arc<ByteBudget>| {
            let dir = dir.clone();
            let schema = Arc::clone(&schema);
            let iceberg_schema = iceberg_schema.clone();
            let batch = batch.clone();
            async move {
                let ctx = Ctx::new(
                    RunId::new("tight-budget-run"),
                    Arc::clone(&budget),
                    CancellationToken::new(),
                );
                let mut writer = PartitionParquetWriter::new(
                    &dir,
                    "tight-budget-run",
                    &pid,
                    schema.as_ref(),
                    &iceberg_schema,
                    opts,
                )
                .expect("writer");
                for _ in 0..10 {
                    assert!(
                        writer
                            .write_batch(&ctx, &batch)
                            .await
                            .expect("write")
                            .is_none()
                    );
                    assert!(
                        budget.stats().in_use >= PARQUET_WRITER_OVERHEAD_BYTES,
                        "open ArrowWriter must remain accounted in ByteBudget across batches"
                    );
                }
                let entry = writer.finish(&ctx).await.expect("finish").expect("entry");
                let bytes = fs::read(&entry.file_path).expect("read parquet");
                (entry, bytes)
            }
        };

        let tight_budget = Arc::new(ByteBudget::new(tight_capacity).expect("tight budget"));
        let (tight_entry, tight_bytes) = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            write_ten(Arc::clone(&tight_budget)),
        )
        .await
        .expect("tight-budget write must not self-deadlock");

        assert_eq!(tight_entry.record_count, 640);
        assert_eq!(tight_budget.stats().in_use, 0);
        assert_eq!(tight_budget.stats().rejections, 0);
        assert!(tight_budget.stats().peak_in_use > 0);
        assert!(tight_budget.stats().peak_in_use <= tight_capacity);

        // Verify byte-identical output compared to an ample 32 MiB budget (ADR 0010).
        let large_budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("large budget"));
        let (large_entry, large_bytes) = write_ten(large_budget).await;
        assert_eq!(tight_entry, large_entry);
        assert_eq!(
            tight_bytes, large_bytes,
            "tight budget must produce byte-identical Parquet output to large budget (ADR 0010)"
        );

        // Oversized single batch still fails fast with BudgetExceeded.
        let too_small_budget =
            Arc::new(ByteBudget::new(single_batch_reserve - 1).expect("too small budget"));
        let too_small_ctx = Ctx::new(
            RunId::new("too-small-run"),
            Arc::clone(&too_small_budget),
            CancellationToken::new(),
        );
        let mut err_writer = PartitionParquetWriter::new(
            &dir,
            "too-small-run",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("err writer");
        assert!(matches!(
            err_writer.write_batch(&too_small_ctx, &batch).await,
            Err(Error::BudgetExceeded { .. })
        ));
        assert_eq!(too_small_budget.stats().in_use, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    fn make_synthetic_writer_batch(schema: &SchemaRef, rows: usize, prefix: &str) -> RecordBatch {
        let n = i64::try_from(rows).expect("rows fits i64");
        RecordBatch::try_new(
            Arc::clone(schema),
            vec![
                Arc::new(Int64Array::from((0_i64..n).collect::<Vec<_>>())),
                Arc::new(StringArray::from(
                    (0..rows)
                        .map(|i| Some(format!("{prefix}-value-{i:08}-padding")))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Float64Array::from(
                    (0..rows)
                        .map(|i| Some(f64::from(u32::try_from(i).expect("u32")) * 0.5))
                        .collect::<Vec<_>>(),
                )),
            ],
        )
        .expect("synthetic batch")
    }

    #[tokio::test]
    async fn partition_parquet_writer_fails_fast_when_buffered_plus_batch_exceeds_budget() {
        let (dir, schema, iceberg_schema, pid, _) = rolling_test_fixture("guard-budget");
        let small_batch = make_synthetic_writer_batch(&schema, 64, "small");
        let large_batch = make_synthetic_writer_batch(&schema, 1024, "large");
        let single_batch_reserve = estimate_batch_budget_bytes(&small_batch).expect("estimate");

        let guard_budget = Arc::new(ByteBudget::new(200 * 1024).expect("guard budget"));
        let guard_ctx = Ctx::new(
            RunId::new("guard-run"),
            Arc::clone(&guard_budget),
            CancellationToken::new(),
        );
        let mut guard_writer = PartitionParquetWriter::new(
            &dir,
            "guard-run",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            PartitionParquetWriterOptions {
                zstd_level: DEFAULT_ZSTD_LEVEL,
                batch_budget_bytes: 1024 * 1024,
                target_file_size_bytes: 1024 * 1024,
                max_row_group_bytes: 256 * 1024,
            },
        )
        .expect("guard writer");

        let guard_res = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            assert!(
                guard_writer
                    .write_batch(&guard_ctx, &small_batch)
                    .await
                    .expect("batch 0 fits")
                    .is_none()
            );
            assert!(
                guard_budget.stats().in_use > single_batch_reserve,
                "open ArrowWriter row-group buffer must be accounted in ByteBudget"
            );
            guard_writer.write_batch(&guard_ctx, &large_batch).await
        })
        .await
        .expect("buffered + next batch > capacity must fail fast, never self-deadlock");
        assert!(matches!(guard_res, Err(Error::BudgetExceeded { .. })));
        assert_eq!(guard_budget.stats().in_use, 0);
        assert!(!guard_writer.has_active_file());

        let _ = fs::remove_dir_all(&dir);
    }

    fn has_any_tmp_files(dir: &Path) -> bool {
        fs::read_dir(dir.join("data"))
            .expect("read_dir")
            .filter_map(std::result::Result::ok)
            .any(|e| e.file_name().to_string_lossy().contains(".tmp-"))
    }

    #[tokio::test]
    async fn persistent_worker_reuses_worker_across_batches_and_rollovers() {
        let (dir, schema, iceberg_schema, pid, budget) = rolling_test_fixture("worker-rollover");
        let ctx = Ctx::new(
            RunId::new("worker-roll"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let batch = make_synthetic_writer_batch(&schema, 64, "rollover");
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            // Force frequent rollovers after a few batches.
            target_file_size_bytes: 2 * 1024,
            max_row_group_bytes: 128 * 1024,
        };

        let mut writer = PartitionParquetWriter::new(
            &dir,
            "worker-roll",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        assert!(!writer.has_worker());

        let mut entries = Vec::new();
        for _ in 0..8 {
            if let Some(entry) = writer.write_batch(&ctx, &batch).await.expect("write") {
                entries.push(entry);
            }
            assert!(
                writer.has_worker(),
                "persistent worker must stay alive across batches and rollovers"
            );
        }
        if let Some(entry) = writer.finish(&ctx).await.expect("finish") {
            entries.push(entry);
        }

        assert!(
            entries.len() >= 2,
            "expected at least 2 rolled files, got {}",
            entries.len()
        );
        let total_rows: u64 = entries.iter().map(|e| e.record_count).sum();
        assert_eq!(total_rows, 8 * 64);
        for (seq, entry) in entries.iter().enumerate() {
            let expected = deterministic_data_file_path(
                &dir,
                "worker-roll",
                &pid,
                u64::try_from(seq).expect("u64"),
            )
            .expect("expected path");
            assert_eq!(Path::new(&entry.file_path), expected.as_path());
            let (_, batches) = read_parquet_batches(Path::new(&entry.file_path)).expect("read");
            let read_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
            assert_eq!(u64::try_from(read_rows).expect("u64"), entry.record_count);
        }
        assert_eq!(budget.stats().in_use, 0);
        assert!(!has_any_tmp_files(&dir));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn persistent_worker_cleans_up_on_cancellation_and_abort_active() {
        let (dir, schema, iceberg_schema, pid, budget) = rolling_test_fixture("worker-cancel");
        let cancel = CancellationToken::new();
        let ctx = Ctx::new(
            RunId::new("worker-cancel"),
            Arc::clone(&budget),
            cancel.clone(),
        );
        let batch = make_synthetic_writer_batch(&schema, 32, "cancel");
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes: 256 * 1024,
        };

        // 1. Cancellation before `finish` shuts down worker, releases permits, deletes `.tmp-*`.
        let mut writer = PartitionParquetWriter::new(
            &dir,
            "worker-cancel",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        assert!(
            writer
                .write_batch(&ctx, &batch)
                .await
                .expect("w0")
                .is_none()
        );
        assert!(writer.has_active_file());
        assert!(writer.has_worker());
        assert!(budget.stats().in_use > 0);
        assert!(has_any_tmp_files(&dir));

        cancel.cancel();
        assert!(matches!(writer.finish(&ctx).await, Err(Error::Cancelled)));
        assert_eq!(budget.stats().in_use, 0);
        assert!(!has_any_tmp_files(&dir));

        // 2. Explicit `abort_active` synchronously cleans up worker, permits, and `.tmp-*`.
        let fresh_ctx = Ctx::new(
            RunId::new("worker-abort"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let mut abort_writer = PartitionParquetWriter::new(
            &dir,
            "worker-abort",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("abort writer");
        assert!(
            abort_writer
                .write_batch(&fresh_ctx, &batch)
                .await
                .expect("w0")
                .is_none()
        );
        assert!(has_any_tmp_files(&dir));
        abort_writer.abort_active();
        assert!(!abort_writer.has_active_file());
        assert!(!abort_writer.has_worker());
        assert_eq!(abort_writer.buffered_writer_bytes, 0);
        assert_eq!(abort_writer.held_permit_bytes, 0);
        assert_eq!(budget.stats().in_use, 0);
        assert!(!has_any_tmp_files(&dir));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn persistent_worker_maps_panic_and_closed_channel_to_transient_and_resets_state() {
        let (dir, schema, iceberg_schema, pid, budget) = rolling_test_fixture("worker-faults");
        let ctx = Ctx::new(
            RunId::new("worker-faults"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let batch = make_synthetic_writer_batch(&schema, 16, "fault");
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes: 256 * 1024,
        };

        // 1. Simulated worker panic resets writer state, releases permits, and removes `.tmp-*`.
        let mut panic_writer = PartitionParquetWriter::new(
            &dir,
            "worker-panic",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("panic writer");
        assert!(
            panic_writer
                .write_batch(&ctx, &batch)
                .await
                .expect("w0")
                .is_none()
        );
        assert!(panic_writer.has_active_file());
        panic_writer
            .worker
            .as_ref()
            .expect("worker")
            .cmd_tx
            .as_ref()
            .expect("cmd_tx")
            .send(WorkerCommand::PanicForTest)
            .await
            .expect("send panic");

        let panic_res = panic_writer.write_batch(&ctx, &batch).await;
        assert!(matches!(panic_res, Err(Error::Transient { .. })));
        assert!(!panic_writer.has_active_file());
        assert!(!panic_writer.has_worker());
        assert_eq!(panic_writer.buffered_writer_bytes, 0);
        assert_eq!(panic_writer.held_permit_bytes, 0);
        assert_eq!(budget.stats().in_use, 0);
        assert!(!has_any_tmp_files(&dir));

        // 2. Closed channel on `write_batch` maps to `Error::Transient` and cleans up.
        let mut closed_write = PartitionParquetWriter::new(
            &dir,
            "worker-closed-write",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("closed write");
        assert!(
            closed_write
                .write_batch(&ctx, &batch)
                .await
                .expect("w0")
                .is_none()
        );
        drop(closed_write.worker.as_mut().expect("worker").cmd_tx.take());
        let closed_res = closed_write.write_batch(&ctx, &batch).await;
        assert!(matches!(closed_res, Err(Error::Transient { .. })));
        assert!(!closed_write.has_active_file());
        assert!(!closed_write.has_worker());
        assert_eq!(closed_write.buffered_writer_bytes, 0);
        assert_eq!(closed_write.held_permit_bytes, 0);
        assert_eq!(budget.stats().in_use, 0);
        assert!(!has_any_tmp_files(&dir));

        // 3. Closed channel on `finish` maps to `Error::Transient` and cleans up.
        let mut closed_finish = PartitionParquetWriter::new(
            &dir,
            "worker-closed-finish",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("closed finish");
        assert!(
            closed_finish
                .write_batch(&ctx, &batch)
                .await
                .expect("w0")
                .is_none()
        );
        drop(closed_finish.worker.as_mut().expect("worker").cmd_tx.take());
        let finish_res = closed_finish.finish(&ctx).await;
        assert!(matches!(finish_res, Err(Error::Transient { .. })));
        assert_eq!(budget.stats().in_use, 0);
        assert!(!has_any_tmp_files(&dir));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn persistent_worker_budget_exhaustion_top_up_cleans_tmp_and_permits() {
        let (dir, schema, iceberg_schema, pid, _) = rolling_test_fixture("worker-topup-exhaust");
        let small_batch = make_synthetic_writer_batch(&schema, 16, "small");
        let medium_batch = make_synthetic_writer_batch(&schema, 512, "medium");

        // Configure budget so batch 0 opens with speculative headroom (`max_row_group_bytes` >
        // `capacity`), then an external holder claims remaining budget so batch 1's non-blocking
        // top-up fails with `BudgetExceeded`.
        let budget = Arc::new(ByteBudget::new(220 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("worker-topup"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes: 256 * 1024,
        };

        let mut writer = PartitionParquetWriter::new(
            &dir,
            "worker-topup",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        assert!(
            writer
                .write_batch(&ctx, &small_batch)
                .await
                .expect("batch 0")
                .is_none()
        );
        assert!(writer.has_active_file());
        assert!(has_any_tmp_files(&dir));

        // Claim remaining available budget externally so the top-up `try_acquire` returns `None`.
        let remaining = budget.available();
        let external_permit = if remaining > 0 {
            budget.try_acquire(remaining).expect("try_acquire")
        } else {
            None
        };

        let res = writer.write_batch(&ctx, &medium_batch).await;
        assert!(matches!(res, Err(Error::BudgetExceeded { .. })));
        assert!(!writer.has_active_file());
        assert!(!writer.has_worker());
        assert_eq!(writer.buffered_writer_bytes, 0);
        assert_eq!(writer.held_permit_bytes, 0);
        assert!(!has_any_tmp_files(&dir));

        drop(external_permit);
        assert_eq!(budget.stats().in_use, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn buffered_writer_flushes_exact_file_size_and_all_rows_for_both_write_paths() {
        let (dir, schema, iceberg_schema, pid, budget) =
            rolling_test_fixture("buffered-file-size-and-rows");
        let ctx = Ctx::new(
            RunId::new("buffered-size-rows"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let batch_a = make_synthetic_writer_batch(&schema, 11, "alpha");
        let batch_b = make_synthetic_writer_batch(&schema, 17, "beta");

        // 1. Streaming `PartitionParquetWriter` path (small multi-batch file well under 64 KiB).
        let stream_opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes: 256 * 1024,
        };
        let mut partition_writer = PartitionParquetWriter::new(
            &dir,
            "buffered-stream",
            &pid,
            schema.as_ref(),
            &iceberg_schema,
            stream_opts,
        )
        .expect("partition writer");
        assert!(
            partition_writer
                .write_batch(&ctx, &batch_a)
                .await
                .expect("write batch_a")
                .is_none()
        );
        assert!(
            partition_writer
                .write_batch(&ctx, &batch_b)
                .await
                .expect("write batch_b")
                .is_none()
        );
        let stream_entry = partition_writer
            .finish(&ctx)
            .await
            .expect("finish")
            .expect("stream entry");
        let stream_on_disk = fs::metadata(&stream_entry.file_path)
            .expect("stream metadata")
            .len();
        assert_eq!(stream_entry.file_size_in_bytes, stream_on_disk);
        assert!(stream_on_disk > 0);
        let (_, stream_batches) =
            read_parquet_batches(Path::new(&stream_entry.file_path)).expect("read stream parquet");
        let stream_rows: usize = stream_batches.iter().map(RecordBatch::num_rows).sum();
        assert_eq!(stream_rows, batch_a.num_rows() + batch_b.num_rows());
        assert_eq!(
            u64::try_from(stream_rows).expect("u64"),
            stream_entry.record_count
        );

        // 2. Single-batch `write_parquet_batch` path.
        let single_opts = ParquetWriteOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
        };
        let single_entry =
            write_parquet_batch(&ctx, &dir, &pid, 0, &batch_a, &iceberg_schema, single_opts)
                .await
                .expect("single write");
        let single_on_disk = fs::metadata(&single_entry.file_path)
            .expect("single metadata")
            .len();
        assert_eq!(single_entry.file_size_in_bytes, single_on_disk);
        assert!(single_on_disk > 0);
        let (_, single_batches) =
            read_parquet_batches(Path::new(&single_entry.file_path)).expect("read single parquet");
        let single_rows: usize = single_batches.iter().map(RecordBatch::num_rows).sum();
        assert_eq!(single_rows, batch_a.num_rows());
        assert_eq!(
            u64::try_from(single_rows).expect("u64"),
            single_entry.record_count
        );

        assert_eq!(budget.stats().in_use, 0);
        assert!(!has_any_tmp_files(&dir));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn count_nan_values_handles_zero_nulls_partial_nulls_and_sliced_arrays() {
        // Non-float arrays always return 0.
        assert_eq!(count_nan_values(&Int64Array::from(vec![1, 2, 3])), 0);
        assert_eq!(count_nan_values(&StringArray::from(vec!["NaN", "1.0"])), 0);

        // Empty float arrays return 0.
        assert_eq!(count_nan_values(&Float32Array::from(Vec::<f32>::new())), 0);
        assert_eq!(count_nan_values(&Float64Array::from(Vec::<f64>::new())), 0);

        // Zero-null arrays with mixed finite, inf, and NaN values across >64 elements.
        let mut f32_vals = Vec::with_capacity(140);
        let mut f64_vals = Vec::with_capacity(140);
        let mut validity = Vec::with_capacity(140);
        for i in 0..140_u16 {
            let is_nan = i % 5 == 0 || i % 13 == 0;
            let is_valid = i % 3 != 0;
            f32_vals.push(if is_nan {
                f32::NAN
            } else if i % 7 == 0 {
                f32::INFINITY
            } else {
                f32::from(i) * 0.5
            });
            f64_vals.push(if is_nan {
                f64::NAN
            } else if i % 7 == 0 {
                f64::NEG_INFINITY
            } else {
                f64::from(i) * 0.25
            });
            validity.push(is_valid);
        }

        let f32_no_nulls = Float32Array::from(f32_vals.clone());
        let f64_no_nulls = Float64Array::from(f64_vals.clone());
        let expected_all_nans = f64_vals.iter().filter(|v| v.is_nan()).count() as u64;
        assert_eq!(count_nan_values(&f32_no_nulls), expected_all_nans);
        assert_eq!(count_nan_values(&f64_no_nulls), expected_all_nans);

        // Construct arrays where null positions explicitly hold NaN in the underlying value buffer.
        let f32_null_template = Float32Array::from(
            validity
                .iter()
                .map(|&v| v.then_some(0.0_f32))
                .collect::<Vec<_>>(),
        );
        let f32_with_nulls = Float32Array::new(
            f32_no_nulls.values().clone(),
            f32_null_template.nulls().cloned(),
        );
        let f64_with_nulls = Float64Array::new(
            f64_no_nulls.values().clone(),
            f32_null_template.nulls().cloned(),
        );

        let all_null_template = Float32Array::from(vec![None; f32_vals.len()]);
        let f32_all_nulls = Float32Array::new(
            f32_no_nulls.values().clone(),
            all_null_template.nulls().cloned(),
        );
        let f64_all_nulls = Float64Array::new(
            f64_no_nulls.values().clone(),
            all_null_template.nulls().cloned(),
        );
        assert_eq!(count_nan_values(&f32_all_nulls), 0);
        assert_eq!(count_nan_values(&f64_all_nulls), 0);

        // Verify full array and non-zero slice offsets (including across 64-bit bitmap boundaries).
        for (offset, len) in [
            (0, 140),
            (1, 138),
            (3, 70),
            (7, 64),
            (63, 15),
            (65, 75),
            (130, 10),
        ] {
            let s32_nn = f32_no_nulls.slice(offset, len);
            let exp32_nn = (0..s32_nn.len())
                .filter(|&i| s32_nn.is_valid(i) && s32_nn.value(i).is_nan())
                .count() as u64;
            assert_eq!(count_nan_values(&s32_nn), exp32_nn);

            let s64_nn = f64_no_nulls.slice(offset, len);
            let exp64_nn = (0..s64_nn.len())
                .filter(|&i| s64_nn.is_valid(i) && s64_nn.value(i).is_nan())
                .count() as u64;
            assert_eq!(count_nan_values(&s64_nn), exp64_nn);

            let s32_null = f32_with_nulls.slice(offset, len);
            let exp32_null = (0..s32_null.len())
                .filter(|&i| s32_null.is_valid(i) && s32_null.value(i).is_nan())
                .count() as u64;
            assert_eq!(count_nan_values(&s32_null), exp32_null);

            let s64_null = f64_with_nulls.slice(offset, len);
            let exp64_null = (0..s64_null.len())
                .filter(|&i| s64_null.is_valid(i) && s64_null.value(i).is_nan())
                .count() as u64;
            assert_eq!(count_nan_values(&s64_null), exp64_null);
        }
    }

    fn float_cache_test_fixture(
        label: &str,
    ) -> (
        PathBuf,
        SchemaRef,
        IcebergSchema,
        PartitionId,
        Arc<ByteBudget>,
        PartitionParquetWriterOptions,
    ) {
        let dir = std::env::temp_dir().join(format!(
            "unbak-writer-schema-cache-{label}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).expect("mkdir data");
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Float64
                .to_arrow_field("metric", true)
                .expect("metric"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "writer_cache"),
            arrow_schema: Arc::clone(&schema),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = IcebergTypeMapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("iceberg schema");
        let pid = PartitionId::compute(
            "test",
            &Selection::new(
                target.table,
                Projection::new(vec!["id".to_owned(), "metric".to_owned()]).expect("proj"),
            ),
            &PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 100,
            },
        );
        let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
        let opts = PartitionParquetWriterOptions {
            zstd_level: DEFAULT_ZSTD_LEVEL,
            batch_budget_bytes: 1024 * 1024,
            target_file_size_bytes: 1024 * 1024,
            max_row_group_bytes: 256 * 1024,
        };
        (dir, schema, iceberg_schema, pid, budget, opts)
    }

    #[tokio::test]
    async fn partition_writer_schema_cache_accepts_mixed_arcs_and_rejects_mismatch() {
        let (dir, schema_a, iceberg_schema, pid, budget, opts) =
            float_cache_test_fixture("mixed-mismatch");
        let ctx = Ctx::new(
            RunId::new("writer-cache-test"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let schema_b = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Float64
                .to_arrow_field("metric", true)
                .expect("metric"),
        ]));

        let mut writer = PartitionParquetWriter::new(
            &dir,
            "writer-cache-ok",
            &pid,
            schema_a.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        let b1 = RecordBatch::try_new(
            Arc::clone(&schema_a),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(Float64Array::from(vec![Some(f64::NAN), None])),
            ],
        )
        .expect("b1");
        let b2 = RecordBatch::try_new(
            Arc::clone(&schema_a),
            vec![
                Arc::new(Int64Array::from(vec![3])),
                Arc::new(Float64Array::from(vec![Some(1.0)])),
            ],
        )
        .expect("b2");
        let b3 = RecordBatch::try_new(
            Arc::clone(&schema_b),
            vec![
                Arc::new(Int64Array::from(vec![4])),
                Arc::new(Float64Array::from(vec![Some(f64::NAN)])),
            ],
        )
        .expect("b3");
        assert!(writer.write_batch(&ctx, &b1).await.expect("w1").is_none());
        assert!(writer.write_batch(&ctx, &b2).await.expect("w2").is_none());
        assert!(writer.write_batch(&ctx, &b3).await.expect("w3").is_none());
        let entry = writer.finish(&ctx).await.expect("finish").expect("entry");
        assert_eq!(entry.record_count, 4);
        assert_eq!(entry.column_metrics[1].null_value_count, 1);
        assert_eq!(entry.column_metrics[1].nan_value_count, 2);
        let (read_schema, _) =
            read_parquet_batches(Path::new(&entry.file_path)).expect("read parquet");
        assert!(
            read_schema
                .field(0)
                .metadata()
                .contains_key("PARQUET:field_id")
        );
        assert!(
            read_schema
                .field(1)
                .metadata()
                .contains_key("PARQUET:field_id")
        );

        let mut writer2 = PartitionParquetWriter::new(
            &dir,
            "writer-cache-bad",
            &pid,
            schema_a.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer2");
        assert!(writer2.write_batch(&ctx, &b1).await.expect("ok").is_none());
        let wrong_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Float32
                .to_arrow_field("metric", true)
                .expect("metric"),
        ]));
        let bad_batch = RecordBatch::try_new(
            wrong_schema,
            vec![
                Arc::new(Int64Array::from(vec![5])),
                Arc::new(Float32Array::from(vec![Some(2.0_f32)])),
            ],
        )
        .expect("bad_batch");
        assert!(matches!(
            writer2.write_batch(&ctx, &bad_batch).await,
            Err(Error::Arrow { .. })
        ));
        assert!(!writer2.has_active_file());
        assert_eq!(budget.stats().in_use, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn partition_writer_does_not_cache_nullable_schema_for_non_nullable_target() {
        let (dir, schema_a, iceberg_schema, pid, budget, opts) =
            float_cache_test_fixture("nullability");
        let ctx = Ctx::new(
            RunId::new("writer-cache-null"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let mut writer = PartitionParquetWriter::new(
            &dir,
            "writer-cache-null",
            &pid,
            schema_a.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        let nullable_id_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", true).expect("id"),
            LogicalType::Float64
                .to_arrow_field("metric", true)
                .expect("metric"),
        ]));
        let non_null_values_batch = RecordBatch::try_new(
            Arc::clone(&nullable_id_schema),
            vec![
                Arc::new(Int64Array::from(vec![Some(10)])),
                Arc::new(Float64Array::from(vec![Some(1.0)])),
            ],
        )
        .expect("non_null_values_batch");
        let null_id_batch = RecordBatch::try_new(
            Arc::clone(&nullable_id_schema),
            vec![
                Arc::new(Int64Array::from(vec![None])),
                Arc::new(Float64Array::from(vec![Some(2.0)])),
            ],
        )
        .expect("null_id_batch");
        assert!(
            writer
                .write_batch(&ctx, &non_null_values_batch)
                .await
                .expect("batch 1 with 0 nulls succeeds")
                .is_none()
        );
        assert!(matches!(
            writer.write_batch(&ctx, &null_id_batch).await,
            Err(Error::Arrow { .. })
        ));
        assert!(!writer.has_active_file());
        assert_eq!(budget.stats().in_use, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_compatibility_requires_matching_names_and_field_id_metadata() {
        let (dir, schema_a, iceberg_schema, pid, _budget, opts) =
            float_cache_test_fixture("name-meta");
        let mut writer = PartitionParquetWriter::new(
            &dir,
            "writer-cache-name-meta",
            &pid,
            schema_a.as_ref(),
            &iceberg_schema,
            opts,
        )
        .expect("writer");
        let metric = || {
            LogicalType::Float64
                .to_arrow_field("metric", true)
                .expect("metric")
        };

        assert!(schema_guarantees_annotated_compatibility(
            &writer.annotated_schema,
            &schema_a
        ));
        assert!(schema_guarantees_annotated_compatibility(
            &writer.annotated_schema,
            &writer.annotated_schema
        ));

        // Mismatched field name must not be cached.
        let renamed = Arc::new(Schema::new(vec![
            LogicalType::Int64
                .to_arrow_field("other_id", false)
                .expect("other_id"),
            metric(),
        ]));
        assert!(!schema_guarantees_annotated_compatibility(
            &writer.annotated_schema,
            &renamed
        ));
        let renamed_batch = RecordBatch::try_new(
            renamed,
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(Float64Array::from(vec![Some(1.0)])),
            ],
        )
        .expect("renamed_batch");
        let _ = writer
            .prepare_annotated_batch(renamed_batch)
            .expect("slow path still re-wraps renamed batch");
        assert!(writer.last_validated_input_schema.is_none());

        // Unexpected logical type metadata or conflicting PARQUET:field_id must not be cached.
        for (key, val) in [
            (LOGICAL_TYPE_METADATA_KEY, "uuid"),
            (PARQUET_FIELD_ID_META_KEY, "999"),
        ] {
            let mut meta = schema_a.field(0).metadata().clone();
            meta.insert(key.to_owned(), val.to_owned());
            let bad = Schema::new(vec![
                arrow_schema::Field::new("id", DataType::Int64, false).with_metadata(meta),
                metric(),
            ]);
            assert!(!schema_guarantees_annotated_compatibility(
                &writer.annotated_schema,
                &bad
            ));
        }

        // Valid matching schema is cached.
        let valid_batch = RecordBatch::try_new(
            Arc::clone(&schema_a),
            vec![
                Arc::new(Int64Array::from(vec![2])),
                Arc::new(Float64Array::from(vec![Some(2.0)])),
            ],
        )
        .expect("valid_batch");
        let _ = writer
            .prepare_annotated_batch(valid_batch)
            .expect("valid batch");
        assert!(
            writer
                .last_validated_input_schema
                .as_ref()
                .is_some_and(|cached| Arc::ptr_eq(cached, &schema_a))
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_compatibility_requires_matching_logical_type_metadata() {
        let uuid_schema = Arc::new(Schema::new(vec![
            LogicalType::Uuid.to_arrow_field("id", false).expect("uuid"),
        ]));
        let uuid_iceberg = IcebergTypeMapper
            .build_iceberg_schema(
                &TargetSchema {
                    table: TableId::new("dbo", "writer_cache_uuid"),
                    arrow_schema: Arc::clone(&uuid_schema),
                    primary_key: vec!["id".to_owned()],
                    destination_naming: None,
                },
                WriteMode::Raw,
            )
            .expect("uuid iceberg schema");
        let uuid_annotated = IcebergTypeMapper::annotate_arrow_schema_with_field_ids(
            uuid_schema.as_ref(),
            &uuid_iceberg,
        )
        .expect("uuid annotated");
        let plain_fixed16 = Schema::new(vec![arrow_schema::Field::new(
            "id",
            DataType::FixedSizeBinary(16),
            false,
        )]);
        assert!(schema_guarantees_annotated_compatibility(
            &uuid_annotated,
            &uuid_schema
        ));
        assert!(!schema_guarantees_annotated_compatibility(
            &uuid_annotated,
            &plain_fixed16
        ));
    }
}
