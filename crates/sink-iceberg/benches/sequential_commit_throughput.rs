//! Sequential commit throughput and metadata write-amplification benchmark for `IcebergSink`.
//!
//! Runs 100 sequential commits of 16 partitions each into the same Iceberg v2 table and reports:
//! - per-prepare and per-commit first/median/p95/final latency
//! - total bytes written under `<table_location>/metadata/`
//! - final-commit bytes written under `<table_location>/metadata/`
//!
//! Run with:
//! `cargo bench -p sink-iceberg --bench sequential_commit_throughput --locked`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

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
    ByteBudget, Ctx, Partition, PartitionSpec, Projection, RunId, Selection, Sink, TableId,
    TargetSchema, WriteMode,
};
use unbak_types::LogicalType;

const NUM_COMMITS: usize = 100;
const PARTITIONS_PER_COMMIT: usize = 16;
const ROWS_PER_PARTITION: usize = 32;
const EXTRA_STR_COLS: usize = 8;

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
                .map(|i| Some(i as f64 * 0.25))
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

    let table = TableId::new("dbo", "bench_seq_commit");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };

    let col_names: Vec<String> = schema.fields().iter().map(|f| f.name().clone()).collect();
    let selection = Selection::new(table, Projection::new(col_names).expect("projection"));
    let partitions = (0..PARTITIONS_PER_COMMIT)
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

fn dir_total_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0_u64;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata()
            && meta.is_file()
        {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

struct BenchmarkStats {
    prepare_latencies: Vec<Duration>,
    commit_latencies: Vec<Duration>,
    total_meta_bytes: u64,
    final_commit_meta_bytes: u64,
}

fn summarize_ms(samples: &[Duration]) -> (f64, f64, f64, f64) {
    let first_ms = samples[0].as_secs_f64() * 1_000.0;
    let final_ms = samples[samples.len() - 1].as_secs_f64() * 1_000.0;
    let mut sorted_ms: Vec<f64> = samples.iter().map(|d| d.as_secs_f64() * 1_000.0).collect();
    sorted_ms.sort_by(f64::total_cmp);
    let median_ms = sorted_ms[sorted_ms.len() / 2];
    let p95_ms = sorted_ms[(sorted_ms.len() * 95) / 100];
    (first_ms, median_ms, p95_ms, final_ms)
}

async fn run_sequential_commits(
    warehouse_dir: &Path,
    target: &TargetSchema,
    batch: &RecordBatch,
    partitions: &[Partition],
) -> BenchmarkStats {
    let catalog = Arc::new(InMemorySqlCatalog::new("bench_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse_dir, "dbo"),
        catalog as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let metadata_dir = sink
        .table_location("dbo", "bench_seq_commit")
        .expect("table_location")
        .join("metadata");

    let mut prepare_latencies = Vec::with_capacity(NUM_COMMITS);
    let mut commit_latencies = Vec::with_capacity(NUM_COMMITS);
    let mut final_commit_meta_bytes = 0_u64;

    for commit_idx in 0..NUM_COMMITS {
        let run_label = format!("seq-run-{commit_idx:04}");
        let ctx = Ctx::new(
            RunId::new(run_label),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let prep_start = Instant::now();
        let handle = sink
            .prepare(&ctx, target, WriteMode::Raw)
            .await
            .expect("prepare");
        prepare_latencies.push(prep_start.elapsed());

        let mut writes = Vec::with_capacity(partitions.len());
        for part in partitions {
            let write = sink
                .write(
                    &ctx,
                    &handle,
                    part,
                    Box::pin(stream::iter(vec![Ok(batch.clone())])),
                )
                .await
                .expect("write");
            writes.push(write);
        }

        let meta_bytes_before = dir_total_bytes(&metadata_dir);
        let start = Instant::now();
        let _info = sink.commit(&ctx, handle, writes).await.expect("commit");
        let elapsed = start.elapsed();
        let meta_bytes_after = dir_total_bytes(&metadata_dir);

        commit_latencies.push(elapsed);
        if commit_idx + 1 == NUM_COMMITS {
            final_commit_meta_bytes = meta_bytes_after.saturating_sub(meta_bytes_before);
        }
    }

    let total_meta_bytes = dir_total_bytes(&metadata_dir);
    BenchmarkStats {
        prepare_latencies,
        commit_latencies,
        total_meta_bytes,
        final_commit_meta_bytes,
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let tmp_root = std::env::temp_dir().join(format!(
        "unbak-sequential-commit-bench-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&tmp_root);
    fs::create_dir_all(&tmp_root).expect("create bench dir");

    let (target, batch, partitions) = build_fixture();

    let stats = rt.block_on(run_sequential_commits(
        &tmp_root,
        &target,
        &batch,
        &partitions,
    ));

    let (prep_first_ms, prep_median_ms, prep_p95_ms, prep_final_ms) =
        summarize_ms(&stats.prepare_latencies);
    let (commit_first_ms, commit_median_ms, commit_p95_ms, commit_final_ms) =
        summarize_ms(&stats.commit_latencies);

    println!(
        "sequential_commit_throughput: commits={NUM_COMMITS} partitions_per_commit={PARTITIONS_PER_COMMIT} prepare_first={prep_first_ms:.2}ms prepare_median={prep_median_ms:.2}ms prepare_p95={prep_p95_ms:.2}ms prepare_final={prep_final_ms:.2}ms commit_first={commit_first_ms:.2}ms commit_median={commit_median_ms:.2}ms commit_p95={commit_p95_ms:.2}ms commit_final={commit_final_ms:.2}ms total_metadata_bytes={} final_commit_metadata_bytes={}",
        stats.total_meta_bytes, stats.final_commit_meta_bytes
    );

    let _ = fs::remove_dir_all(&tmp_root);
}
