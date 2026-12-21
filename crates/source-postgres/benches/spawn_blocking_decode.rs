//! Benchmark measuring Tokio async worker poll latency and multi-partition extraction throughput
//! when offloading per-chunk `PGCOPY` decoding to `tokio::task::spawn_blocking`.
//!
//! Run with:
//! `cargo bench -p source-postgres --bench spawn_blocking_decode`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::cast_precision_loss)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use async_trait::async_trait;
use futures::{TryStreamExt, stream};
use source_postgres::{
    CopyRequest, KeyBounds, PgCopyByteStream, PgResult, PostgresBackend, PostgresConfig,
    PostgresSource, encode_copy_binary_batch,
};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, Ctx, Error as CoreError, Partition, PartitionSpec, Projection,
    RunId, Selection, Source, TableId, TableMeta,
};
use unbak_types::{LogicalType, NativeType};

/// Lightweight backend serving pre-encoded `PGCOPY` bytes in fixed wire chunks with zero backend
/// CPU decoding work, isolating `PostgresSource::stream_copy` / `run_pgcopy_stream_decoder`.
struct RawChunkBackend {
    meta: TableMeta,
    wire: Arc<[u8]>,
    chunk_bytes: usize,
}

impl RawChunkBackend {
    fn new(meta: TableMeta, wire: Vec<u8>, chunk_bytes: usize) -> Self {
        Self {
            meta,
            wire: Arc::from(wire),
            chunk_bytes: chunk_bytes.max(1),
        }
    }
}

#[async_trait]
impl PostgresBackend for RawChunkBackend {
    async fn discover(&self, _ctx: &Ctx) -> PgResult<Catalog> {
        Ok(Catalog {
            source_kind: "postgres".to_owned(),
            database_name: Some("bench_db".to_owned()),
            snapshot_id: None,
            tables: vec![self.meta.clone()],
        })
    }

    async fn key_bounds(
        &self,
        _ctx: &Ctx,
        _table: &TableId,
        _key_column: &str,
    ) -> PgResult<Option<KeyBounds>> {
        Ok(None)
    }

    async fn copy_to_stdout(&self, _ctx: &Ctx, _request: CopyRequest) -> PgResult<Vec<u8>> {
        Ok(self.wire.to_vec())
    }

    async fn copy_to_stdout_stream(
        &self,
        _ctx: &Ctx,
        _request: CopyRequest,
    ) -> PgResult<PgCopyByteStream> {
        let wire = Arc::clone(&self.wire);
        let step = self.chunk_bytes;
        let s = stream::unfold((wire, 0usize, step), |(wire, pos, step)| async move {
            if pos >= wire.len() {
                return None;
            }
            let end = pos.saturating_add(step).min(wire.len());
            let chunk = wire[pos..end].to_vec();
            Some((Ok(chunk), (wire, end, step)))
        });
        Ok(Box::pin(s))
    }
}

fn synthetic_table_and_wire(num_rows: usize, payload_bytes: usize) -> (TableMeta, Vec<u8>) {
    let meta = TableMeta {
        id: TableId::new("public", "synthetic_offload"),
        columns: vec![
            ColumnMeta {
                name: "id".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("int8"),
                logical_type: LogicalType::Int64,
                nullable: false,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "payload".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("text"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(u64::try_from(num_rows).unwrap_or(0)),
        estimated_bytes: Some(u64::try_from(num_rows * (payload_bytes + 16)).unwrap_or(0)),
    };

    let schema = meta.to_arrow_schema().expect("schema");
    let ids: Vec<i64> = (1..=i64::try_from(num_rows).expect("i64")).collect();
    let pad = "p".repeat(payload_bytes);
    let payloads: Vec<String> = (0..num_rows).map(|i| format!("row-{i:06}-{pad}")).collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .expect("batch");

    let wire = encode_copy_binary_batch(&batch).expect("encode pgcopy");
    (meta, wire)
}

fn streaming_partition(meta: &TableMeta) -> Partition {
    let sel = Selection::new(
        meta.id.clone(),
        Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj"),
    );
    Partition::new(
        "postgres",
        sel,
        PartitionSpec::Streaming {
            stripe: 0,
            start_block: 0,
            end_block: 1,
        },
        meta.estimated_bytes,
    )
}

async fn bench_multi_partition_poll_latency_and_throughput() {
    const PARTITIONS: usize = 4;
    const ROWS_PER_PARTITION: usize = 8_192;
    const PAYLOAD_BYTES: usize = 1024;
    const CHUNK_BYTES: usize = 512 * 1024;
    const BUDGET_BYTES: usize = 8 * 1024 * 1024;

    let (meta, wire) = synthetic_table_and_wire(ROWS_PER_PARTITION, PAYLOAD_BYTES);
    let wire_len = wire.len();
    let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, CHUNK_BYTES));
    let source = Arc::new(PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 512 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    }));

    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("pg-bench-spawn-blocking"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let part = streaming_partition(&meta);

    let done = Arc::new(AtomicBool::new(false));
    let timer_done = Arc::clone(&done);
    let timer = tokio::spawn(async move {
        let period = Duration::from_millis(1);
        let mut lags = Vec::new();
        while !timer_done.load(Ordering::Acquire) {
            let t0 = Instant::now();
            tokio::time::sleep(period).await;
            let lag = t0.elapsed().saturating_sub(period);
            lags.push(lag);
        }
        lags
    });

    let started = Instant::now();
    let mut set = JoinSet::new();
    for _ in 0..PARTITIONS {
        let src = Arc::clone(&source);
        let c = ctx.clone();
        let p = part.clone();
        set.spawn(async move {
            let stream = src.read(&c, &p).await?;
            let batches: Vec<RecordBatch> = stream.try_collect().await?;
            Ok::<usize, CoreError>(batches.iter().map(RecordBatch::num_rows).sum())
        });
    }

    let mut total_rows = 0usize;
    while let Some(res) = set.join_next().await {
        total_rows += res.expect("join").expect("read ok");
    }
    let elapsed = started.elapsed();
    done.store(true, Ordering::Release);
    let mut lags = timer.await.expect("timer join");
    lags.sort_unstable();

    let max_lag = lags.last().copied().unwrap_or(Duration::ZERO);
    let p99_idx = lags.len().saturating_mul(99) / 100;
    let p99_lag = lags
        .get(p99_idx.min(lags.len().saturating_sub(1)))
        .copied()
        .unwrap_or(Duration::ZERO);
    let total_mib = (wire_len * PARTITIONS) as f64 / (1024.0 * 1024.0);
    let throughput = total_mib / elapsed.as_secs_f64().max(1e-9);
    let stats = budget.stats();

    println!(
        "[pgcopy-spawn-blocking-bench] partitions={PARTITIONS} total_mib={total_mib:.2} \
         elapsed={elapsed:?} throughput={throughput:.1} MiB/s | timer_ticks={} \
         max_poll_lag={max_lag:?} p99_poll_lag={p99_lag:?} | peak_budget={} in_use={}",
        lags.len(),
        stats.peak_in_use,
        stats.in_use
    );

    assert_eq!(total_rows, PARTITIONS * ROWS_PER_PARTITION);
    assert!(stats.peak_in_use <= BUDGET_BYTES);
    assert_eq!(stats.in_use, 0);
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(bench_multi_partition_poll_latency_and_throughput());
}
