//! ZSTD-compressed Apache Parquet data-file writer bounded by [`unbak_core::ByteBudget`] with
//! run-scoped deterministic partition-keyed filenames
//! (`data/<run_segment>-<partition_id>-<batch_seq:06>.parquet`).

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use arrow_array::{Array, Float32Array, Float64Array, RecordBatch};
use arrow_schema::{DataType, SchemaRef};
use parquet::arrow::ArrowWriter;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::metadata::ParquetMetaData;
use parquet::file::properties::{EnabledStatistics, WriterProperties, WriterVersion};
use unbak_core::{Ctx, Error, PartitionId, Result};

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

/// Compute the deterministic relative Parquet data-file path for `(run_id, partition_id,
/// batch_seq)`.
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
    batch_seq: u64,
) -> Result<String> {
    let run_segment = sanitize_run_id_segment(run_id)?;
    Ok(format!(
        "data/{run_segment}-{}-{batch_seq:06}.parquet",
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
    batch_seq: u64,
) -> Result<PathBuf> {
    Ok(table_location.join(deterministic_data_file_rel_path(
        run_id,
        partition_id,
        batch_seq,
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

    let encode_result = tokio::task::spawn_blocking(move || {
        encode_and_write_parquet_blocking(&target_path, &annotated_batch, &schema_clone, zstd)
    })
    .await
    .map_err(|_| Error::transient("write_parquet_batch", "parquet writer task aborted"))?;

    drop(permit);
    encode_result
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
    let file_size = fs::metadata(path)?.len();
    let file = File::open(path)?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file).map_err(|_| {
        Error::data(
            "inspect_parquet_file",
            "failed to read Parquet file footer metadata",
        )
    })?;
    let parquet_meta = builder.metadata().as_ref();
    let num_rows = u64::try_from(parquet_meta.file_metadata().num_rows()).map_err(|_| {
        Error::data(
            "inspect_parquet_file",
            "negative Parquet file row count in footer",
        )
    })?;
    let column_metrics = extract_column_metrics_from_parquet(parquet_meta, iceberg_schema, None)?;
    let file_path = path
        .to_str()
        .ok_or_else(|| {
            Error::data(
                "inspect_parquet_file",
                "parquet file path is not valid UTF-8",
            )
        })?
        .to_owned();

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

fn encode_and_write_parquet_blocking(
    target_path: &Path,
    batch: &RecordBatch,
    iceberg_schema: &IcebergSchema,
    zstd_level: ZstdLevel,
) -> Result<DataFileEntry> {
    let props = WriterProperties::builder()
        .set_writer_version(WriterVersion::PARQUET_2_0)
        .set_compression(Compression::ZSTD(zstd_level))
        .set_statistics_enabled(EnabledStatistics::Chunk)
        .set_created_by("unbak-sink-iceberg".to_owned())
        .build();

    let tmp_path = create_unique_tmp_path(target_path)?;

    let stream_result = (|| -> Result<(ParquetMetaData, u64)> {
        let mut tmp_file = File::create(&tmp_path)?;
        let parquet_meta = {
            let mut writer = ArrowWriter::try_new(&mut tmp_file, batch.schema(), Some(props))
                .map_err(|_| {
                    Error::data(
                        "write_parquet_batch",
                        "failed to initialize Parquet ArrowWriter",
                    )
                })?;
            writer.write(batch).map_err(|_| {
                Error::data(
                    "write_parquet_batch",
                    "failed to encode Arrow batch to Parquet",
                )
            })?;
            writer.close().map_err(|_| {
                Error::data("write_parquet_batch", "failed to finalize Parquet footer")
            })?
        };
        tmp_file.sync_all()?;
        let file_size = tmp_file.metadata()?.len();
        Ok((parquet_meta, file_size))
    })();

    let (parquet_meta, file_size) = match stream_result {
        Ok(ok) => ok,
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
    };

    if let Err(err) = fs::rename(&tmp_path, target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(Error::Io(err));
    }

    let record_count = u64::try_from(batch.num_rows())
        .map_err(|_| Error::data("write_parquet_batch", "batch row count exceeds u64"))?;

    // Compute per-column encoded byte sizes from the Parquet file footer and exact null/NaN counts
    // from the Arrow columns (never inspecting or storing raw values).
    let column_metrics =
        extract_column_metrics_from_parquet(&parquet_meta, iceberg_schema, Some(batch))?;

    let file_path = target_path
        .to_str()
        .ok_or_else(|| {
            Error::data(
                "write_parquet_batch",
                "parquet data file path is not valid UTF-8",
            )
        })?
        .to_owned();

    Ok(DataFileEntry {
        file_path,
        file_format: "PARQUET".to_owned(),
        record_count,
        file_size_in_bytes: file_size,
        partition: BTreeMap::new(),
        column_metrics,
    })
}

fn extract_column_metrics_from_parquet(
    parquet_meta: &ParquetMetaData,
    iceberg_schema: &IcebergSchema,
    batch: Option<&RecordBatch>,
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
        let (null_count, nan_count) = match batch {
            Some(b) => {
                let col = b.column(idx);
                let nulls = u64::try_from(col.null_count()).unwrap_or(0);
                let nans = count_nan_values(col.as_ref());
                (nulls, nans)
            }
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

fn count_nan_values(array: &dyn Array) -> u64 {
    match array.data_type() {
        DataType::Float32 => array
            .as_any()
            .downcast_ref::<Float32Array>()
            .map_or(0, |arr| {
                let mut count: u64 = 0;
                for i in 0..arr.len() {
                    if arr.is_valid(i) && arr.value(i).is_nan() {
                        count = count.saturating_add(1);
                    }
                }
                count
            }),
        DataType::Float64 => array
            .as_any()
            .downcast_ref::<Float64Array>()
            .map_or(0, |arr| {
                let mut count: u64 = 0;
                for i in 0..arr.len() {
                    if arr.is_valid(i) && arr.value(i).is_nan() {
                        count = count.saturating_add(1);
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
}
