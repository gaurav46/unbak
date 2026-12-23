//! Integration tests for offloading per-chunk `PGCOPY` decoding to
//! `tokio::task::spawn_blocking`:
//! - Concurrent multi-partition decoding keeps Tokio async worker threads responsive.
//! - Tight `ByteBudget` stress tests verify zero FIFO deadlocks and exact permit release on
//!   completion, `BudgetExceeded`, cancellation, and early consumer drop.
//! - Framing and EOF errors propagate unchanged from offloaded `push_chunk` and `finish`.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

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

    // Wait boundedly for any in-flight `spawn_blocking` decode task to observe cancellation and
    // drop its `BudgetPermit`.
    for _ in 0..200 {
        if budget.stats().in_use == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn many_small_chunks_exact_output_and_cancellation_cleanup() {
    const NUM_ROWS: usize = 1_500;
    const PAYLOAD_BYTES: usize = 256;
    const CHUNK_BYTES: usize = 4 * 1024;
    const BUDGET_BYTES: usize = 1024 * 1024;

    let (meta, wire) = synthetic_table_and_wire(NUM_ROWS, PAYLOAD_BYTES);
    assert!(
        wire.len() / CHUNK_BYTES > 50,
        "expected many small 4 KiB wire chunks"
    );

    let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, CHUNK_BYTES));
    let source = PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 64 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    });
    let part = streaming_partition(&meta);

    // 1. Full stream over >100 4 KiB chunks produces exact row count and exact values.
    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("pg-small-chunks-exact"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let batches: Vec<RecordBatch> = tokio::time::timeout(Duration::from_secs(10), async {
        let stream = source.read(&ctx, &part).await?;
        stream.try_collect().await
    })
    .await
    .expect("small-chunk stream must not hang")
    .expect("small-chunk stream must succeed");

    let expected_pad = "p".repeat(PAYLOAD_BYTES);
    let mut seen_rows = 0usize;
    for batch in &batches {
        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id column");
        let payloads = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("payload column");
        for row_idx in 0..batch.num_rows() {
            let expected_id = i64::try_from(seen_rows + 1).expect("i64");
            let expected_payload = format!("row-{seen_rows:06}-{expected_pad}");
            assert_eq!(ids.value(row_idx), expected_id);
            assert_eq!(payloads.value(row_idx), expected_payload);
            seen_rows += 1;
        }
    }
    assert_eq!(seen_rows, NUM_ROWS);
    assert!(budget.stats().peak_in_use <= BUDGET_BYTES);
    assert_eq!(budget.stats().in_use, 0);

    // 2. Cancelling mid-stream aborts promptly and leaks zero ByteBudget permits.
    let cancel_budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("budget"));
    let cancel = CancellationToken::new();
    let cancel_ctx = Ctx::new(
        RunId::new("pg-small-chunks-cancel"),
        Arc::clone(&cancel_budget),
        cancel.clone(),
    );
    let mut stream = source.read(&cancel_ctx, &part).await.expect("read");
    let first = stream
        .next()
        .await
        .expect("first item")
        .expect("first batch ok");
    assert!(first.num_rows() > 0);
    cancel.cancel();

    let err = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(item) = stream.next().await {
            item?;
        }
        Ok::<(), CoreError>(())
    })
    .await
    .expect("cancelled stream must not hang")
    .expect_err("cancelled stream must return Cancelled");
    assert!(
        matches!(err, CoreError::Cancelled),
        "expected CoreError::Cancelled, got {err:?}"
    );
    drop(stream);

    tokio::time::timeout(Duration::from_secs(5), async {
        while cancel_budget.stats().in_use != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("cancelled worker must release all ByteBudget permits");
    assert_eq!(cancel_budget.stats().in_use, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_chunks_tight_budget_no_hold_and_wait_deadlock() {
    const NUM_ROWS: usize = 800;
    const PAYLOAD_BYTES: usize = 512;
    const CHUNK_BYTES: usize = 128 * 1024;
    const BUDGET_BYTES: usize = 160 * 1024;
    const PARTITIONS: usize = 3;

    let (meta, wire) = synthetic_table_and_wire(NUM_ROWS, PAYLOAD_BYTES);
    assert!(
        wire.len() > CHUNK_BYTES * 2,
        "expected multiple large wire chunks exceeding half the budget"
    );

    let backend = Arc::new(RawChunkBackend::new(meta.clone(), wire, CHUNK_BYTES));
    let source = Arc::new(PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 64 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    }));
    let part = streaming_partition(&meta);

    // 1. Single partition where `chunk_bytes + batch_bytes > budget.capacity()` (and
    //    `chunk_bytes * 2 > budget.capacity()`) must complete without hold-and-wait deadlock.
    let single_budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("budget"));
    let single_ctx = Ctx::new(
        RunId::new("pg-large-chunk-tight-single"),
        Arc::clone(&single_budget),
        CancellationToken::new(),
    );
    let batches: Vec<RecordBatch> = tokio::time::timeout(Duration::from_secs(10), async {
        let stream = source.read(&single_ctx, &part).await?;
        stream.try_collect().await
    })
    .await
    .expect("large-chunk tight-budget stream must not deadlock")
    .expect("large-chunk tight-budget stream must succeed");

    let single_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(single_rows, NUM_ROWS);
    assert!(single_budget.stats().peak_in_use <= BUDGET_BYTES);
    assert_eq!(single_budget.stats().in_use, 0);

    // 2. Concurrent partitions sharing the same tight budget (`PARTITIONS * CHUNK_BYTES >
    //    BUDGET_BYTES`) must also complete cleanly without FIFO deadlock.
    let shared_budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("shared budget"));
    let shared_ctx = Ctx::new(
        RunId::new("pg-large-chunk-tight-multi"),
        Arc::clone(&shared_budget),
        CancellationToken::new(),
    );
    let mut set = JoinSet::new();
    for _ in 0..PARTITIONS {
        let src = Arc::clone(&source);
        let c = shared_ctx.clone();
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
        .expect("concurrent large-chunk tight-budget streams must not deadlock")
    {
        total_rows += res.expect("join").expect("read ok");
    }

    assert_eq!(total_rows, PARTITIONS * NUM_ROWS);
    assert!(shared_budget.stats().peak_in_use <= BUDGET_BYTES);
    assert_eq!(shared_budget.stats().in_use, 0);
}
