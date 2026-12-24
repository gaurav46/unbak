//! Latency benchmark for distributed `IcebergSink::commit` inspecting many uncached Parquet files.
//!
//! Writes a multi-partition fixture using a worker `IcebergSink` instance, then benchmarks a
//! separate coordinator `IcebergSink` committing all uncached partition artifacts so every
//! Parquet file must be path-validated and footer-inspected during `commit`.
//!
//! Run with:
//! `cargo bench -p sink-iceberg --bench distributed_commit_throughput --locked`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::cast_precision_loss)]

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::{Float64Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{Field, Schema};
use futures::stream;
use sink_iceberg::{IcebergConfig, IcebergSink, InMemorySqlCatalog, LakeCatalog};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Partition, PartitionSpec, PartitionWrite, Projection, RunId, Selection, Sink,
    TableId, TargetSchema, WriteMode,
};
use unbak_types::LogicalType;

const NUM_PARTITIONS: usize = 256;
const ROWS_PER_PARTITION: usize = 64;
const EXTRA_STR_COLS: usize = 12;
const WARMUP_ITERS: usize = 1;
const BENCH_ITERS: usize = 5;

fn build_fixture() -> (TargetSchema, RecordBatch, Vec<Partition>) {
    let mut fields: Vec<Field> = vec![
        LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        LogicalType::Float64
            .to_arrow_field("metric", true)
            .expect("metric"),
    ];
    for idx in 0..EXTRA_STR_COLS {
        fields.push(
            LogicalType::Utf8
                .to_arrow_field(format!("attr_{idx:02}"), true)
                .expect("attr"),
        );
    }
    let schema = Arc::new(Schema::new(fields));

    let mut columns: Vec<Arc<dyn arrow_array::Array>> = vec![
        Arc::new(Int64Array::from(
            (0..ROWS_PER_PARTITION)
                .map(|i| i64::try_from(i).expect("i64"))
                .collect::<Vec<_>>(),
        )),
        Arc::new(Float64Array::from(
            (0..ROWS_PER_PARTITION)
                .map(|i| Some(i as f64 * 0.5))
                .collect::<Vec<_>>(),
        )),
    ];
    for col_idx in 0..EXTRA_STR_COLS {
        columns.push(Arc::new(StringArray::from(
            (0..ROWS_PER_PARTITION)
                .map(|row| Some(format!("col{col_idx:02}-row{row:04}-payload")))
                .collect::<Vec<_>>(),
        )));
    }
    let batch = RecordBatch::try_new(Arc::clone(&schema), columns).expect("record batch");

    let table = TableId::new("dbo", "bench_dist_commit");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };

    let col_names: Vec<String> = schema.fields().iter().map(|f| f.name().clone()).collect();
    let selection = Selection::new(table, Projection::new(col_names).expect("projection"));
    let partitions = (0..NUM_PARTITIONS)
        .map(|ord| {
            let ord_u64 = u64::try_from(ord).expect("u64");
            Partition::new(
                "bench",
                selection.clone(),
                PartitionSpec::Range {
                    ordinal: ord_u64,
                    start_offset: ord_u64 * 1000,
                    end_offset: (ord_u64 + 1) * 1000,
                },
                None,
            )
        })
        .collect();

    (target, batch, partitions)
}

async fn write_worker_fixture(
    warehouse_dir: &Path,
    catalog: Arc<InMemorySqlCatalog>,
    target: &TargetSchema,
    batch: &RecordBatch,
    partitions: &[Partition],
) -> Vec<PartitionWrite> {
    let worker_sink = IcebergSink::new(
        IcebergConfig::new(warehouse_dir, "dbo"),
        catalog as Arc<dyn LakeCatalog>,
    )
    .expect("worker sink");
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(RunId::new("bench-setup"), budget, CancellationToken::new());
    let handle = worker_sink
        .prepare(&ctx, target, WriteMode::Raw)
        .await
        .expect("worker prepare");

    let mut writes = Vec::with_capacity(partitions.len());
    for part in partitions {
        let write = worker_sink
            .write(
                &ctx,
                &handle,
                part,
                Box::pin(stream::iter(vec![Ok(batch.clone())])),
            )
            .await
            .expect("worker write");
        writes.push(write);
    }
    writes
}

async fn bench_commit_once(
    warehouse_dir: &Path,
    catalog: Arc<InMemorySqlCatalog>,
    target: &TargetSchema,
    writes: &[PartitionWrite],
    iter_label: &str,
) -> (Duration, String) {
    // Separate coordinator sink instance has an empty `staged_files` cache, forcing full
    // distributed validation + Parquet footer inspection for every artifact.
    let coordinator_sink = IcebergSink::new(
        IcebergConfig::new(warehouse_dir, "dbo"),
        catalog as Arc<dyn LakeCatalog>,
    )
    .expect("coordinator sink");
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(RunId::new(iter_label), budget, CancellationToken::new());
    let handle = coordinator_sink
        .prepare(&ctx, target, WriteMode::Raw)
        .await
        .expect("coordinator prepare");

    let start = Instant::now();
    let info = coordinator_sink
        .commit(&ctx, handle, writes.to_vec())
        .await
        .expect("coordinator commit");
    (start.elapsed(), info.commit_id)
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let tmp_root = std::env::temp_dir().join(format!(
        "unbak-distributed-commit-bench-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&tmp_root);
    fs::create_dir_all(&tmp_root).expect("create bench dir");

    let (target, batch, partitions) = build_fixture();
    let catalog = Arc::new(InMemorySqlCatalog::new("bench_lake").expect("catalog"));

    let writes = rt.block_on(write_worker_fixture(
        &tmp_root,
        Arc::clone(&catalog),
        &target,
        &batch,
        &partitions,
    ));

    for w in 0..WARMUP_ITERS {
        let label = format!("warmup-{w}");
        let _ = rt.block_on(bench_commit_once(
            &tmp_root,
            Arc::clone(&catalog),
            &target,
            &writes,
            &label,
        ));
    }

    let mut samples_ms = Vec::with_capacity(BENCH_ITERS);
    let mut last_commit_id = String::new();
    for iter in 0..BENCH_ITERS {
        let label = format!("iter-{iter}");
        let (elapsed, commit_id) = rt.block_on(bench_commit_once(
            &tmp_root,
            Arc::clone(&catalog),
            &target,
            &writes,
            &label,
        ));
        samples_ms.push(elapsed.as_secs_f64() * 1_000.0);
        last_commit_id = commit_id;
    }

    samples_ms.sort_by(f64::total_cmp);
    let median_ms = samples_ms[samples_ms.len() / 2];
    let min_ms = samples_ms[0];
    let max_ms = samples_ms[samples_ms.len() - 1];
    let files_per_sec = (NUM_PARTITIONS as f64) / (median_ms / 1_000.0);

    println!(
        "distributed_commit_throughput: partitions={NUM_PARTITIONS} cols={} median={median_ms:.2}ms min={min_ms:.2}ms max={max_ms:.2}ms files_per_sec={files_per_sec:.1} last_commit={last_commit_id}",
        EXTRA_STR_COLS + 2
    );

    let _ = fs::remove_dir_all(&tmp_root);
}
