//! Integration tests and before/after memory & latency regression checks for streaming
//! `PostgresSource::read` inside `WorkerRunner::execute_partition` under a tight `ByteBudget`.

#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use async_trait::async_trait;
use futures::StreamExt;
use source_postgres::{
    InMemoryPostgresBackend, PostgresConfig, PostgresSource, PostgresTypeMapper,
    encode_copy_binary_batch,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, ColumnMeta, CommitInfo, Ctx, Partition, PartitionWrite, Projection, ReadMode,
    RunId, Selection, SendableBatchStream, Sink, Source, StageHandle, TableId, TableMeta,
    TargetSchema, TypeMapper, WriteMode,
};
use unbak_types::{LogicalType, NativeType};
use unbak_worker::{WorkerConfig, WorkerRunner};

struct CountingSink {
    started_at: Instant,
    mapper: PostgresTypeMapper,
    first_batch_elapsed: Mutex<Option<Duration>>,
    rows_written: AtomicU64,
    bytes_written: AtomicU64,
    batches_written: AtomicU64,
}

impl CountingSink {
    fn new(started_at: Instant) -> Self {
        Self {
            started_at,
            mapper: PostgresTypeMapper,
            first_batch_elapsed: Mutex::new(None),
            rows_written: AtomicU64::new(0),
            bytes_written: AtomicU64::new(0),
            batches_written: AtomicU64::new(0),
        }
    }

    fn time_to_first_batch(&self) -> Option<Duration> {
        *self.first_batch_elapsed.lock().expect("lock")
    }
}

#[async_trait]
impl Sink for CountingSink {
    fn kind(&self) -> &'static str {
        "counting-sink"
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        target: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: "stage-pg-stream".to_owned(),
            target_table: target.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _stage: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut rows = 0u64;
        let mut bytes = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            {
                let mut first = self.first_batch_elapsed.lock().expect("lock");
                if first.is_none() {
                    *first = Some(self.started_at.elapsed());
                }
            }
            let r = u64::try_from(batch.num_rows()).unwrap_or(0);
            let b = u64::try_from(batch.get_array_memory_size()).unwrap_or(0);
            rows = rows.saturating_add(r);
            bytes = bytes.saturating_add(b);
            self.batches_written.fetch_add(1, Ordering::Relaxed);
        }
        self.rows_written.fetch_add(rows, Ordering::Relaxed);
        self.bytes_written.fetch_add(bytes, Ordering::Relaxed);
        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written: bytes,
            artifact_ids: vec![],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        _stage: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        let rows = writes.iter().map(|w| w.rows_written).sum();
        let bytes = writes.iter().map(|w| w.bytes_written).sum();
        Ok(CommitInfo {
            commit_id: "snap-1".to_owned(),
            partitions_committed: writes.len(),
            total_rows: rows,
            total_bytes: bytes,
        })
    }

    async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }
}

fn synthetic_large_pgcopy_table(
    num_rows: usize,
    payload_bytes_per_row: usize,
    with_int_pk: bool,
) -> (TableMeta, Vec<u8>) {
    let table_id = TableId::new("public", "synthetic_events");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            ColumnMeta {
                name: "id".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("int8"),
                logical_type: LogicalType::Int64,
                nullable: false,
                is_primary_key: with_int_pk,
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
        primary_key: if with_int_pk {
            vec!["id".to_owned()]
        } else {
            vec![]
        },
        foreign_keys: vec![],
        estimated_rows: Some(u64::try_from(num_rows).unwrap_or(0)),
        estimated_bytes: Some(u64::try_from(num_rows * (payload_bytes_per_row + 16)).unwrap_or(0)),
    };

    let schema = meta.to_arrow_schema().expect("schema");
    let ids: Vec<i64> = (1..=i64::try_from(num_rows).expect("i64")).collect();
    let pad = "x".repeat(payload_bytes_per_row);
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

#[tokio::test]
async fn worker_runner_streams_12_mib_postgres_partition_under_4_mib_budget_without_deadlock() {
    const BUDGET_BYTES: usize = 4 * 1024 * 1024;
    const NUM_ROWS: usize = 12_288;
    const PAYLOAD_BYTES: usize = 1024;

    let (meta, wire) = synthetic_large_pgcopy_table(NUM_ROWS, PAYLOAD_BYTES, true);
    let wire_len = wire.len();
    assert!(
        wire_len >= 3 * BUDGET_BYTES,
        "synthetic partition ({wire_len} bytes) must be at least 3x larger than 4 MiB budget"
    );

    // Streaming path inside `WorkerRunner::execute_partition` under a 4 MiB budget.
    let mut backend = InMemoryPostgresBackend::new().with_chunk_bytes(64 * 1024);
    backend
        .add_table_pgcopy(meta.clone(), wire)
        .expect("add pgcopy");
    let source = PostgresSource::new(Arc::new(backend)).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 512 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("4 MiB budget"));
    let ctx = Ctx::new(
        RunId::new("pg-stream-12m-under-4m"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let sel = Selection::new(
        meta.id.clone(),
        Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert_eq!(plan.partitions.len(), 1);

    let mut worker_cfg = WorkerConfig::new("worker-pg-stream");
    worker_cfg.byte_budget_bytes = BUDGET_BYTES;
    worker_cfg.channel_capacity = 2;
    let runner = WorkerRunner::new(worker_cfg).expect("runner");

    let started = Instant::now();
    let sink = CountingSink::new(started);
    let stage = StageHandle {
        stage_id: "stage-pg-stream".to_owned(),
        target_table: meta.id.clone(),
        mode: WriteMode::Raw,
    };

    let report = tokio::time::timeout(
        Duration::from_secs(30),
        runner.execute_partition(&ctx, &source, &[], &sink, &stage, &plan.partitions[0]),
    )
    .await
    .expect("WorkerRunner must not deadlock under tight 4 MiB ByteBudget")
    .expect("WorkerRunner must succeed streaming 12 MiB partition under 4 MiB ByteBudget");

    let total_elapsed = started.elapsed();
    let stream_ttfb = sink.time_to_first_batch().expect("first batch observed");
    let stats = budget.stats();

    assert_eq!(report.write.rows_written, u64::try_from(NUM_ROWS).unwrap());
    assert_eq!(report.stats.rows_out, u64::try_from(NUM_ROWS).unwrap());
    assert!(
        sink.batches_written.load(Ordering::Relaxed) >= 4,
        "expected multiple streamed batches"
    );
    assert!(
        stats.peak_in_use <= BUDGET_BYTES,
        "streaming peak_in_use ({}) exceeded 4 MiB capacity ({BUDGET_BYTES})",
        stats.peak_in_use
    );
    assert_eq!(stats.in_use, 0, "all ByteBudget permits must be released");

    let mib = wire_len as f64 / (1024.0 * 1024.0);
    let throughput = mib / total_elapsed.as_secs_f64().max(1e-9);
    eprintln!(
        "[pgcopy-streaming-benchmark] partition={mib:.2} MiB | streaming(4MiB): peak={} B, ttfb={stream_ttfb:?}, total={total_elapsed:?}, throughput={throughput:.1} MiB/s, batches={}",
        stats.peak_in_use,
        sink.batches_written.load(Ordering::Relaxed)
    );
}

#[tokio::test]
async fn unkeyed_streaming_partition_extracts_within_tight_byte_budget() {
    const BUDGET_BYTES: usize = 2 * 1024 * 1024;
    const NUM_ROWS: usize = 6_144;
    const PAYLOAD_BYTES: usize = 1024;

    // Unkeyed table -> `PostgresSource::plan` emits a single `PartitionSpec::Streaming` partition.
    let (meta, wire) = synthetic_large_pgcopy_table(NUM_ROWS, PAYLOAD_BYTES, false);
    assert!(wire.len() >= 3 * BUDGET_BYTES);

    let mut backend = InMemoryPostgresBackend::new().with_chunk_bytes(64 * 1024);
    backend
        .add_table_pgcopy(meta.clone(), wire)
        .expect("add pgcopy");
    let source = PostgresSource::new(Arc::new(backend)).with_config(PostgresConfig {
        target_partitions: 4,
        target_batch_bytes: 256 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("2 MiB budget"));
    let ctx = Ctx::new(
        RunId::new("pg-unkeyed-streaming"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let sel = Selection::new(
        meta.id.clone(),
        Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert_eq!(plan.mode, ReadMode::Streaming);
    assert_eq!(plan.partitions.len(), 1);

    let mut worker_cfg = WorkerConfig::new("worker-pg-unkeyed");
    worker_cfg.byte_budget_bytes = BUDGET_BYTES;
    worker_cfg.channel_capacity = 2;
    let runner = WorkerRunner::new(worker_cfg).expect("runner");

    let sink = CountingSink::new(Instant::now());
    let stage = StageHandle {
        stage_id: "stage-pg-unkeyed".to_owned(),
        target_table: meta.id.clone(),
        mode: WriteMode::Raw,
    };

    let report = tokio::time::timeout(
        Duration::from_secs(30),
        runner.execute_partition(&ctx, &source, &[], &sink, &stage, &plan.partitions[0]),
    )
    .await
    .expect("unkeyed streaming partition must not deadlock")
    .expect("unkeyed streaming partition must succeed");

    assert_eq!(report.write.rows_written, u64::try_from(NUM_ROWS).unwrap());
    assert!(budget.stats().peak_in_use <= BUDGET_BYTES);
    assert_eq!(budget.stats().in_use, 0);
}
