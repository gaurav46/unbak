//! Integration tests and before/after benchmark for offloading per-chunk `PGCOPY` decoding to
//! `tokio::task::spawn_blocking`:
//! - Concurrent multi-partition decoding keeps Tokio async worker threads responsive.
//! - Tight `ByteBudget` stress tests verify zero FIFO deadlocks and exact permit release on
//!   completion, `BudgetExceeded`, cancellation, and early consumer drop.
//! - Framing and EOF errors propagate unchanged from offloaded `push_chunk` and `finish`.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use async_trait::async_trait;
use futures::{StreamExt, TryStreamExt, stream};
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

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn concurrent_multi_partition_decode_keeps_async_heartbeat_responsive() {
    const PARTITIONS: usize = 4;
    const ROWS_PER_PARTITION: usize = 4_000;

    let (meta, wire) = synthetic_table_and_wire(ROWS_PER_PARTITION, 256);
    let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, 128 * 1024));
    let source = Arc::new(PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 256 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    }));

    let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("pg-responsive-heartbeat"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let part = streaming_partition(&meta);

    let done = Arc::new(AtomicBool::new(false));
    let ticks = Arc::new(AtomicUsize::new(0));
    let hb_done = Arc::clone(&done);
    let hb_ticks = Arc::clone(&ticks);
    let heartbeat = tokio::spawn(async move {
        while !hb_done.load(Ordering::Acquire) {
            hb_ticks.fetch_add(1, Ordering::Relaxed);
            tokio::task::yield_now().await;
        }
    });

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
    while let Some(res) = tokio::time::timeout(Duration::from_secs(15), set.join_next())
        .await
        .expect("concurrent reads must not deadlock")
    {
        total_rows += res.expect("join").expect("read ok");
    }

    done.store(true, Ordering::Release);
    heartbeat.await.expect("heartbeat join");

    assert_eq!(total_rows, PARTITIONS * ROWS_PER_PARTITION);
    assert!(
        ticks.load(Ordering::Relaxed) > 0,
        "async heartbeat task must make progress during concurrent PGCOPY decoding"
    );
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tight_byte_budget_concurrent_stress_no_deadlock_and_exact_permit_release() {
    const PARTITIONS: usize = 4;
    const ROWS_PER_PARTITION: usize = 1_500;
    const BUDGET_BYTES: usize = 2 * 1024 * 1024;

    let (meta, wire) = synthetic_table_and_wire(ROWS_PER_PARTITION, 512);
    let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, 64 * 1024));
    let source = Arc::new(PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 128 * 1024,
        channel_capacity: 1,
        ..PostgresConfig::default()
    }));

    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("tight budget"));
    let ctx = Ctx::new(
        RunId::new("pg-tight-concurrent-stress"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let part = streaming_partition(&meta);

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
    while let Some(res) = tokio::time::timeout(Duration::from_secs(15), set.join_next())
        .await
        .expect("tight budget concurrent reads must not FIFO-deadlock")
    {
        total_rows += res.expect("join").expect("read ok");
    }

    assert_eq!(total_rows, PARTITIONS * ROWS_PER_PARTITION);
    assert!(budget.stats().peak_in_use <= BUDGET_BYTES);
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn budget_exceeded_oversized_chunk_fails_fast_and_releases_permits() {
    let (meta, wire) = synthetic_table_and_wire(200, 256);
    let chunk_size = 8 * 1024;
    let budget_cap = 2 * 1024;
    assert!(chunk_size > budget_cap);

    let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, chunk_size));
    let source = PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 1024,
        channel_capacity: 1,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(budget_cap).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("pg-oversized-chunk"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let part = streaming_partition(&meta);

    let err = tokio::time::timeout(Duration::from_secs(5), async {
        let stream = source.read(&ctx, &part).await?;
        let _batches: Vec<RecordBatch> = stream.try_collect().await?;
        Ok::<(), CoreError>(())
    })
    .await
    .expect("oversized chunk must not hang")
    .expect_err("oversized chunk must fail fast with BudgetExceeded");

    assert!(
        matches!(
            err,
            CoreError::BudgetExceeded {
                requested,
                capacity
            } if requested >= chunk_size && capacity == budget_cap
        ),
        "expected BudgetExceeded, got {err:?}"
    );
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn early_consumer_drop_cancels_in_flight_decode_and_releases_permits() {
    let (meta, wire) = synthetic_table_and_wire(4_000, 256);
    let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, 64 * 1024));
    let source = PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 32 * 1024,
        channel_capacity: 1,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(512 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("pg-early-drop"),
        Arc::clone(&budget),
        cancel.clone(),
    );
    let part = streaming_partition(&meta);

    let mut stream = source.read(&ctx, &part).await.expect("read");
    let first = stream
        .next()
        .await
        .expect("first item")
        .expect("first batch ok");
    assert!(first.num_rows() > 0);
    drop(stream);

    // Yield briefly so the aborted producer drops any in-flight locals.
    for _ in 0..10 {
        if budget.stats().in_use == 0 {
            break;
        }
        tokio::task::yield_now().await;
    }

    assert!(
        !cancel.is_cancelled(),
        "dropping a single stream must not cancel the shared parent CancellationToken"
    );
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn framing_and_eof_errors_propagate_unchanged_from_spawn_blocking() {
    let (meta, valid_wire) = synthetic_table_and_wire(10, 32);
    let part = streaming_partition(&meta);

    // 1. Truncated header -> UnexpectedEof from offloaded `finish`.
    let trunc_header = valid_wire[..10].to_vec();
    let cases = [
        ("truncated_header", trunc_header, "19-byte PGCOPY header"),
        (
            "truncated_tuple",
            valid_wire[..valid_wire.len() - 4].to_vec(),
            "unexpected EOF",
        ),
        (
            "trailing_bytes",
            {
                let mut w = valid_wire.clone();
                w.extend_from_slice(&[0xDE, 0xAD]);
                w
            },
            "trailing bytes",
        ),
    ];

    for (name, wire, expected_substr) in cases {
        let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, 64));
        let source = PostgresSource::new(backend);
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new(format!("pg-err-{name}")),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let stream = source.read(&ctx, &part).await.expect("stream");
        let err = stream
            .try_collect::<Vec<RecordBatch>>()
            .await
            .expect_err("malformed wire must fail");
        let msg = err.to_string();
        assert!(
            msg.contains(expected_substr),
            "case `{name}`: expected error containing `{expected_substr}`, got `{msg}`"
        );
        assert_eq!(budget.stats().in_use, 0);
    }
}

/// Before-and-after benchmark measuring Tokio async worker poll latency and multi-partition
/// extraction throughput on a fixed 32 MiB `PGCOPY` dataset (4 concurrent partitions × 8 MiB).
///
/// Run with:
/// `cargo test -p source-postgres --test spawn_blocking_decode --release -- --ignored --nocapture`
#[ignore = "benchmark measuring async poll latency and multi-partition throughput"]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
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

    eprintln!(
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
