//! Throughput benchmark for `PartitionParquetWriter` streaming thousands of small Arrow batches.
//!
//! Measures wall-clock duration, per-batch latency, and throughput for repeated small-batch
//! writes through a single partition writer to quantify per-batch worker/schema/path overhead.
//!
//! Run with:
//! `cargo bench -p sink-iceberg --bench partition_writer_throughput --locked`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::cast_precision_loss)]

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::{Float64Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{Field, Schema};
use sink_iceberg::{
    DEFAULT_ZSTD_LEVEL, IcebergTypeMapper, PartitionParquetWriter, PartitionParquetWriterOptions,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, PartitionId, PartitionSpec, Projection, RunId, Selection, TableId,
    TargetSchema, WriteMode,
};
use unbak_types::LogicalType;

const WARMUP_BATCHES: usize = 200;
const BENCH_BATCHES: usize = 3_000;
const ROWS_PER_BATCH: usize = 16;
const ITERATIONS: usize = 3;
const WIDE_SCHEMA_EXTRA_STR_COLS: usize = 16;

fn build_fixture(
    num_extra_str_cols: usize,
) -> (
    Arc<Schema>,
    sink_iceberg::IcebergSchema,
    RecordBatch,
    PartitionId,
) {
    let mut fields: Vec<Field> = vec![
        LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        LogicalType::Float64
            .to_arrow_field("metric", true)
            .expect("metric"),
    ];
    for idx in 0..num_extra_str_cols {
        fields.push(
            LogicalType::Utf8
                .to_arrow_field(format!("attr_{idx:02}"), true)
                .expect("attr"),
        );
    }

    let schema = Arc::new(Schema::new(fields));
    let mut columns: Vec<Arc<dyn arrow_array::Array>> = vec![
        Arc::new(Int64Array::from(
            (0..ROWS_PER_BATCH)
                .map(|i| i64::try_from(i).expect("i64"))
                .collect::<Vec<_>>(),
        )),
        Arc::new(Float64Array::from(
            (0..ROWS_PER_BATCH)
                .map(|i| Some(i as f64 * 0.25))
                .collect::<Vec<_>>(),
        )),
    ];
    for col_idx in 0..num_extra_str_cols {
        columns.push(Arc::new(StringArray::from(
            (0..ROWS_PER_BATCH)
                .map(|row| Some(format!("col{col_idx:02}-row{row:04}-payload")))
                .collect::<Vec<_>>(),
        )));
    }
    let batch = RecordBatch::try_new(Arc::clone(&schema), columns).expect("record batch");

    let target = TargetSchema {
        table: TableId::new("dbo", "bench_events"),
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
        "bench",
        &sel,
        &PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 100_000,
        },
    );

    (schema, iceberg_schema, batch, pid)
}

async fn run_once(
    dir: &Path,
    run_label: &str,
    schema: &Schema,
    iceberg_schema: &sink_iceberg::IcebergSchema,
    batch: &RecordBatch,
    pid: &PartitionId,
    num_batches: usize,
) -> (Duration, usize, u64) {
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new(run_label),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let opts = PartitionParquetWriterOptions {
        zstd_level: DEFAULT_ZSTD_LEVEL,
        batch_budget_bytes: 16 * 1024 * 1024,
        target_file_size_bytes: 64 * 1024 * 1024,
        max_row_group_bytes: 8 * 1024 * 1024,
    };

    let start = Instant::now();
    let mut writer = PartitionParquetWriter::new(dir, run_label, pid, schema, iceberg_schema, opts)
        .expect("writer");
    let mut files = 0_usize;
    let mut rows = 0_u64;

    for _ in 0..num_batches {
        if let Some(entry) = writer.write_batch(&ctx, batch).await.expect("write_batch") {
            files += 1;
            rows += entry.record_count;
        }
    }
    if let Some(entry) = writer.finish(&ctx).await.expect("finish") {
        files += 1;
        rows += entry.record_count;
    }
    let elapsed = start.elapsed();
    assert_eq!(budget.stats().in_use, 0, "budget must drain to zero");
    (elapsed, files, rows)
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let dir = std::env::temp_dir().join(format!(
        "unbak-sink-iceberg-writer-bench-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("data")).expect("mkdir data");

    let (schema, iceberg_schema, batch, pid) = build_fixture(WIDE_SCHEMA_EXTRA_STR_COLS);

    rt.block_on(async {
        let _ = run_once(
            &dir,
            "warmup",
            schema.as_ref(),
            &iceberg_schema,
            &batch,
            &pid,
            WARMUP_BATCHES,
        )
        .await;

        let mut samples_ms = Vec::with_capacity(ITERATIONS);
        for iter in 0..ITERATIONS {
            let label = format!("bench-iter-{iter}");
            let (elapsed, files, rows) = run_once(
                &dir,
                &label,
                schema.as_ref(),
                &iceberg_schema,
                &batch,
                &pid,
                BENCH_BATCHES,
            )
            .await;
            let expected_rows = u64::try_from(BENCH_BATCHES * ROWS_PER_BATCH).expect("u64");
            assert_eq!(rows, expected_rows);
            let ms = elapsed.as_secs_f64() * 1_000.0;
            let us_per_batch = (elapsed.as_secs_f64() * 1_000_000.0) / (BENCH_BATCHES as f64);
            let batches_per_sec = (BENCH_BATCHES as f64) / elapsed.as_secs_f64();
            println!(
                "iter={iter} batches={BENCH_BATCHES} rows={rows} files={files} \
                 elapsed_ms={ms:.2} us_per_batch={us_per_batch:.2} batches_per_sec={batches_per_sec:.0}"
            );
            samples_ms.push(ms);
        }

        samples_ms.sort_by(f64::total_cmp);
        let median_ms = samples_ms[samples_ms.len() / 2];
        let median_us_per_batch = (median_ms * 1_000.0) / (BENCH_BATCHES as f64);
        println!(
            "MEDIAN: batches={BENCH_BATCHES} cols={} elapsed_ms={median_ms:.2} \
             us_per_batch={median_us_per_batch:.2}",
            schema.fields().len()
        );
    });

    let _ = fs::remove_dir_all(&dir);
}
