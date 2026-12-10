//! Regression tests verifying that `WorkerRunner::execute_partition` offloads synchronous
//! `Transform::apply` work via `tokio::task::spawn_blocking` and decouples the producer task
//! so CPU transforms overlap with async `Sink::write` I/O without stalling Tokio timers.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, CommitInfo, Ctx, Partition, PartitionSpec, PartitionWrite, Projection,
    ReadMode, ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, Sink, Source,
    SourceCaps, StageHandle, TableId, TargetSchema, Transform, TypeMapper, WriteMode,
};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::{WorkerConfig, WorkerError, WorkerRunner};

fn test_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![Field::new("seq", DataType::Int64, false)]))
}

fn test_batch(seq: i64) -> RecordBatch {
    RecordBatch::try_new(test_schema(), vec![Arc::new(Int64Array::from(vec![seq]))])
        .expect("record batch")
}

fn test_partition(ordinal: u64) -> Partition {
    let table = TableId::new("dbo", "overlap_test");
    let proj = Projection::for_table(&table, vec!["seq".to_owned()]).expect("proj");
    Partition::new(
        "synthetic-overlap",
        Selection::new(table, proj),
        PartitionSpec::Range {
            ordinal,
            start_offset: ordinal * 100,
            end_offset: (ordinal + 1) * 100,
        },
        None,
    )
}

fn test_stage() -> StageHandle {
    StageHandle {
        stage_id: "stage-overlap".to_owned(),
        target_table: TableId::new("dbo", "overlap_test"),
        mode: WriteMode::Raw,
    }
}

struct SequenceSource {
    batch_count: usize,
}

#[async_trait]
impl Source for SequenceSource {
    fn kind(&self) -> &'static str {
        "synthetic-overlap"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(Catalog::default())
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        Ok(Box::pin(futures::stream::empty()))
    }

    async fn plan(&self, _ctx: &Ctx, _sel: &Selection) -> unbak_core::Result<ReadPlan> {
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions: vec![],
            estimated_bytes: None,
            estimated_rows: None,
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, _part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        let batches: Vec<unbak_core::Result<RecordBatch>> = (0..self.batch_count)
            .map(|i| Ok(test_batch(i64::try_from(i).expect("i64"))))
            .collect();
        Ok(Box::pin(futures::stream::iter(batches)))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            ..SourceCaps::default()
        }
    }
}

struct StubMapper;
impl TypeMapper for StubMapper {
    fn kind(&self) -> &'static str {
        "delayed-sink"
    }

    fn to_sink_ddl(
        &self,
        logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

struct DelayedRecordingSink {
    mapper: StubMapper,
    per_batch_delay: Duration,
    seen_seqs: Mutex<Vec<i64>>,
}

impl DelayedRecordingSink {
    fn new(per_batch_delay: Duration) -> Self {
        Self {
            mapper: StubMapper,
            per_batch_delay,
            seen_seqs: Mutex::new(Vec::new()),
        }
    }

    fn seen_seqs(&self) -> Vec<i64> {
        self.seen_seqs.lock().expect("lock").clone()
    }
}

#[async_trait]
impl Sink for DelayedRecordingSink {
    fn kind(&self) -> &'static str {
        "delayed-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: "stage-overlap".to_owned(),
            target_table: schema.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut rows = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            let col = batch
                .column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .expect("Int64Array");
            {
                let mut guard = self.seen_seqs.lock().expect("lock");
                for i in 0..col.len() {
                    guard.push(col.value(i));
                }
            }
            tokio::time::sleep(self.per_batch_delay).await;
            rows += u64::try_from(batch.num_rows()).unwrap_or(0);
        }
        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written: rows * 8,
            artifact_ids: vec![format!("part-{}", part.id)],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        Ok(CommitInfo {
            commit_id: format!("c-{}", handle.stage_id),
            partitions_committed: writes.len(),
            total_rows: writes.iter().map(|w| w.rows_written).sum(),
            total_bytes: writes.iter().map(|w| w.bytes_written).sum(),
        })
    }

    async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

struct BlockingSleepTransform {
    sleep_per_batch: Duration,
}

impl Transform for BlockingSleepTransform {
    fn name(&self) -> &'static str {
        "blocking_sleep_transform"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        std::thread::sleep(self.sleep_per_batch);
        Ok(batch)
    }
}

struct PanickingTransform;

impl Transform for PanickingTransform {
    fn name(&self) -> &'static str {
        "panicking_transform"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, _batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        panic!("simulated blocking transform panic");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn execute_partition_overlaps_blocking_transform_with_async_sink_io() {
    const BATCHES: usize = 8;
    const STEP: Duration = Duration::from_millis(25);

    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("r-overlap"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let runner = WorkerRunner::new(WorkerConfig::new("w-overlap")).expect("runner");
    let source = SequenceSource {
        batch_count: BATCHES,
    };
    let sink = DelayedRecordingSink::new(STEP);
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(BlockingSleepTransform {
        sleep_per_batch: STEP,
    })];

    let start = Instant::now();
    let report = runner
        .execute_partition(
            &ctx,
            &source,
            &transforms,
            &sink,
            &test_stage(),
            &test_partition(0),
        )
        .await
        .expect("partition must succeed");
    let elapsed = start.elapsed();

    // Serial execution takes ~8 * (25ms + 25ms) = 400ms.
    // Overlapped execution takes ~9 * 25ms = 225ms (1 pipeline fill + 8 overlapped steps).
    assert!(
        elapsed < Duration::from_millis(320),
        "expected transform and sink I/O to overlap (< 320ms), took {elapsed:?}"
    );

    // Exact FIFO ordering, stats, and zero leaked ByteBudget bytes.
    let expected_seqs: Vec<i64> = (0..i64::try_from(BATCHES).expect("i64")).collect();
    assert_eq!(sink.seen_seqs(), expected_seqs);
    assert_eq!(report.stats.batches_processed, BATCHES as u64);
    assert_eq!(report.stats.rows_in, BATCHES as u64);
    assert_eq!(report.stats.rows_out, BATCHES as u64);
    assert_eq!(
        budget.stats().in_use,
        0,
        "all ByteBudget permits must be released"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn coordinated_pool_keeps_tokio_heartbeat_responsive_when_workers_equal_runtime_threads() {
    const WORKER_COUNT: usize = 2;
    const PARTITIONS: u64 = 4;
    const BATCHES_PER_PART: usize = 6;
    const BLOCKING_STEP: Duration = Duration::from_millis(25);
    const HEARTBEAT_PERIOD: Duration = Duration::from_millis(10);

    let ctx = Ctx::new(
        RunId::new("r-heartbeat"),
        Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let source = Arc::new(SequenceSource {
        batch_count: BATCHES_PER_PART,
    });
    let sink = Arc::new(DelayedRecordingSink::new(Duration::from_millis(5)));
    let transforms: Arc<Vec<Arc<dyn Transform>>> =
        Arc::new(vec![Arc::new(BlockingSleepTransform {
            sleep_per_batch: BLOCKING_STEP,
        })]);
    let partitions: Vec<Partition> = (0..PARTITIONS).map(test_partition).collect();

    let stop = CancellationToken::new();
    let stop_clone = stop.clone();
    let hb_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(HEARTBEAT_PERIOD);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        let mut prev = Instant::now();
        let mut max_gap = Duration::ZERO;
        let mut ticks = 0usize;
        loop {
            tokio::select! {
                () = stop_clone.cancelled() => break,
                _ = interval.tick() => {
                    let now = Instant::now();
                    max_gap = max_gap.max(now.duration_since(prev));
                    prev = now;
                    ticks += 1;
                }
            }
        }
        (ticks, max_gap)
    });

    let (commit_info, reports) = WorkerRunner::run_coordinated_pool(
        &ctx,
        WORKER_COUNT,
        1024 * 1024,
        source,
        transforms,
        sink,
        test_stage(),
        partitions,
    )
    .await
    .expect("coordinated pool must succeed");

    stop.cancel();
    let (ticks, max_gap) = hb_task.await.expect("heartbeat task join");

    assert_eq!(commit_info.partitions_committed, PARTITIONS as usize);
    assert_eq!(reports.len(), PARTITIONS as usize);
    assert!(
        ticks >= 15,
        "expected heartbeat to tick continuously during ~300ms run, got only {ticks} ticks"
    );
    // Without spawn_blocking, 2 workers on 2 Tokio worker threads stall the runtime for
    // 6 * 25ms = 150ms+ per partition. With spawn_blocking, 10ms ticks stay responsive.
    assert!(
        max_gap < Duration::from_millis(60),
        "expected no multi-batch heartbeat stall (< 60ms), observed max gap {max_gap:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn panicking_transform_maps_to_task_join_without_hanging_sink_or_leaking_budget() {
    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("r-panic-transform"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let runner = WorkerRunner::new(WorkerConfig::new("w-panic")).expect("runner");
    let source = SequenceSource { batch_count: 4 };
    let sink = DelayedRecordingSink::new(Duration::from_millis(5));
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(PanickingTransform)];

    let res = tokio::time::timeout(
        Duration::from_secs(5),
        runner.execute_partition(
            &ctx,
            &source,
            &transforms,
            &sink,
            &test_stage(),
            &test_partition(0),
        ),
    )
    .await
    .expect("execute_partition must not hang when blocking transform panics");

    assert!(
        matches!(res, Err(WorkerError::TaskJoin(_))),
        "expected WorkerError::TaskJoin on transform panic, got {res:?}"
    );
    assert_eq!(
        budget.stats().in_use,
        0,
        "ByteBudget must not leak on panic"
    );
}
