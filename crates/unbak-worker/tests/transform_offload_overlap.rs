//! Deterministic regression tests verifying that `WorkerRunner::execute_partition` offloads
//! synchronous `Transform::apply` work via `tokio::task::spawn_blocking`, decouples the producer
//! task so CPU transforms overlap with async `Sink::write` I/O without starving the Tokio
//! executor, and aborts the spawned producer task if `execute_partition` is dropped.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use arrow_array::{Int64Array, RecordBatch};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::{Stream, StreamExt};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, CommitInfo, Ctx, Partition, PartitionSpec, PartitionWrite, Projection,
    ReadMode, ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, Sink, Source,
    SourceCaps, StageHandle, TableId, TargetSchema, Transform, TypeMapper, WriteMode,
};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::{WorkerConfig, WorkerError, WorkerRunner};

/// Generous deadlock safety guard for deterministic synchronization tests (not a latency bound).
const DEADLOCK_GUARD: Duration = Duration::from_secs(5);

fn test_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![Field::new("seq", DataType::Int64, false)]))
}

fn test_batch(seq: i64) -> RecordBatch {
    RecordBatch::try_new(test_schema(), vec![Arc::new(Int64Array::from(vec![seq]))])
        .expect("record batch")
}

fn batch_seq(batch: &RecordBatch) -> i64 {
    batch
        .column(0)
        .as_any()
        .downcast_ref::<Int64Array>()
        .expect("Int64Array")
        .value(0)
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

/// Reusable blocking gate signaled from async code without holding a lock across `.await`.
struct BlockingGate {
    released: Mutex<bool>,
    cvar: Condvar,
}

impl BlockingGate {
    fn new() -> Self {
        Self {
            released: Mutex::new(false),
            cvar: Condvar::new(),
        }
    }

    fn wait_blocking(&self) {
        let guard = self.released.lock().expect("gate lock");
        let _guard = self
            .cvar
            .wait_while(guard, |released| !*released)
            .expect("gate condvar");
    }

    fn release(&self) {
        {
            let mut released = self.released.lock().expect("gate lock");
            *released = true;
        }
        self.cvar.notify_all();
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
        "recording-sink"
    }

    fn to_sink_ddl(
        &self,
        logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

/// Shared rendezvous proving `Sink::write` on batch 0 runs concurrently with `Transform::apply`
/// on batch 1.
struct OverlapRendezvous {
    batch1_in_transform: Notify,
    release_batch1: BlockingGate,
    overlap_proved: AtomicBool,
}

impl OverlapRendezvous {
    fn new() -> Self {
        Self {
            batch1_in_transform: Notify::new(),
            release_batch1: BlockingGate::new(),
            overlap_proved: AtomicBool::new(false),
        }
    }
}

struct RecordingSink {
    mapper: StubMapper,
    rendezvous: Option<Arc<OverlapRendezvous>>,
    seen_seqs: Mutex<Vec<i64>>,
}

impl RecordingSink {
    fn new(rendezvous: Option<Arc<OverlapRendezvous>>) -> Self {
        Self {
            mapper: StubMapper,
            rendezvous,
            seen_seqs: Mutex::new(Vec::new()),
        }
    }

    fn seen_seqs(&self) -> Vec<i64> {
        self.seen_seqs.lock().expect("lock").clone()
    }
}

#[async_trait]
impl Sink for RecordingSink {
    fn kind(&self) -> &'static str {
        "recording-sink"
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
            let seq = batch_seq(&batch);
            {
                let mut guard = self.seen_seqs.lock().expect("lock");
                guard.push(seq);
            }
            if seq == 0
                && let Some(rv) = &self.rendezvous
            {
                // Deterministically wait for batch 1 to enter synchronous Transform::apply
                // while we are still inside async Sink::write on batch 0, then release it.
                rv.batch1_in_transform.notified().await;
                rv.overlap_proved.store(true, Ordering::SeqCst);
                rv.release_batch1.release();
            }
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

struct RendezvousTransform {
    rendezvous: Arc<OverlapRendezvous>,
}

impl Transform for RendezvousTransform {
    fn name(&self) -> &'static str {
        "rendezvous_transform"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        if batch_seq(&batch) == 1 {
            // Announce entry into synchronous Transform::apply and block until Sink::write
            // on batch 0 observes us concurrently.
            self.rendezvous.batch1_in_transform.notify_one();
            self.rendezvous.release_batch1.wait_blocking();
        }
        Ok(batch)
    }
}

/// Blocks inside synchronous `Transform::apply` once `target_workers` concurrent calls have
/// entered, waiting for an async Tokio task to release the gate.
struct ExecutorProbeTransform {
    target_workers: usize,
    entered: AtomicUsize,
    all_entered: Arc<Notify>,
    release_gate: Arc<BlockingGate>,
}

impl Transform for ExecutorProbeTransform {
    fn name(&self) -> &'static str {
        "executor_probe_transform"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        if batch_seq(&batch) == 0 {
            let count = self.entered.fetch_add(1, Ordering::SeqCst) + 1;
            if count == self.target_workers {
                self.all_entered.notify_one();
            }
            if count <= self.target_workers {
                self.release_gate.wait_blocking();
            }
        }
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

/// Stream that yields one batch, records active `ByteBudget` usage on the second poll, notifies
/// `parked`, and then pends forever until dropped. Used to verify that dropping
/// `execute_partition` aborts the spawned producer task and releases resources.
struct OneBatchThenPendingStream {
    yielded_first: bool,
    budget: Arc<ByteBudget>,
    observed_in_use: Arc<AtomicUsize>,
    parked: Arc<Notify>,
    dropped_flag: Arc<AtomicBool>,
    dropped_notify: Arc<Notify>,
}

impl Stream for OneBatchThenPendingStream {
    type Item = unbak_core::Result<RecordBatch>;

    fn poll_next(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if !self.yielded_first {
            self.yielded_first = true;
            return Poll::Ready(Some(Ok(test_batch(0))));
        }
        self.observed_in_use
            .store(self.budget.stats().in_use, Ordering::SeqCst);
        self.parked.notify_one();
        Poll::Pending
    }
}

impl Drop for OneBatchThenPendingStream {
    fn drop(&mut self) {
        self.dropped_flag.store(true, Ordering::SeqCst);
        self.dropped_notify.notify_one();
    }
}

struct PendingDropSource {
    budget: Arc<ByteBudget>,
    observed_in_use: Arc<AtomicUsize>,
    parked: Arc<Notify>,
    dropped_flag: Arc<AtomicBool>,
    dropped_notify: Arc<Notify>,
}

#[async_trait]
impl Source for PendingDropSource {
    fn kind(&self) -> &'static str {
        "pending-drop-source"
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
        Ok(Box::pin(OneBatchThenPendingStream {
            yielded_first: false,
            budget: Arc::clone(&self.budget),
            observed_in_use: Arc::clone(&self.observed_in_use),
            parked: Arc::clone(&self.parked),
            dropped_flag: Arc::clone(&self.dropped_flag),
            dropped_notify: Arc::clone(&self.dropped_notify),
        }))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            ..SourceCaps::default()
        }
    }
}

/// Sink that holds the incoming stream without draining it, keeping any queued `BudgetPermit`
/// alive until the sink future is dropped.
struct NeverDrainingSink {
    mapper: StubMapper,
}

#[async_trait]
impl Sink for NeverDrainingSink {
    fn kind(&self) -> &'static str {
        "never-draining-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: "stage-drop".to_owned(),
            target_table: schema.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _handle: &StageHandle,
        _part: &Partition,
        _batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        std::future::pending::<unbak_core::Result<PartitionWrite>>().await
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn execute_partition_overlaps_blocking_transform_with_async_sink_io() {
    const BATCHES: usize = 4;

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
    let rendezvous = Arc::new(OverlapRendezvous::new());
    let sink = RecordingSink::new(Some(Arc::clone(&rendezvous)));
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(RendezvousTransform {
        rendezvous: Arc::clone(&rendezvous),
    })];

    let report = tokio::time::timeout(
        DEADLOCK_GUARD,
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
    .expect("transform on batch 1 and sink write on batch 0 must overlap without deadlocking")
    .expect("partition must succeed");

    assert!(
        rendezvous.overlap_proved.load(Ordering::SeqCst),
        "Sink::write on batch 0 must observe batch 1 inside Transform::apply"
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
async fn coordinated_pool_does_not_starve_tokio_executor_when_workers_equal_runtime_threads() {
    const WORKER_COUNT: usize = 2;
    const PARTITIONS: u64 = 4;
    const BATCHES_PER_PART: usize = 3;

    let ctx = Ctx::new(
        RunId::new("r-non-starvation"),
        Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let source = Arc::new(SequenceSource {
        batch_count: BATCHES_PER_PART,
    });
    let sink = Arc::new(RecordingSink::new(None));
    let all_entered = Arc::new(Notify::new());
    let release_gate = Arc::new(BlockingGate::new());
    let transforms: Arc<Vec<Arc<dyn Transform>>> =
        Arc::new(vec![Arc::new(ExecutorProbeTransform {
            target_workers: WORKER_COUNT,
            entered: AtomicUsize::new(0),
            all_entered: Arc::clone(&all_entered),
            release_gate: Arc::clone(&release_gate),
        })]);
    let partitions: Vec<Partition> = (0..PARTITIONS).map(test_partition).collect();

    // Wait until all WORKER_COUNT (== worker_threads) workers are simultaneously blocked inside
    // synchronous Transform::apply, then spawn and await a fresh Tokio task before releasing them.
    // If Transform::apply ran inline on Tokio worker threads, every runtime thread would be
    // blocked and this task could never wake or complete.
    let unblocker = tokio::spawn(async move {
        all_entered.notified().await;
        let probe_completed = tokio::spawn(async { true }).await.expect("probe task join");
        release_gate.release();
        probe_completed
    });

    let (commit_info, reports) = tokio::time::timeout(
        DEADLOCK_GUARD,
        WorkerRunner::run_coordinated_pool(
            &ctx,
            WORKER_COUNT,
            1024 * 1024,
            source,
            transforms,
            sink,
            test_stage(),
            partitions,
        ),
    )
    .await
    .expect("coordinated pool must not starve Tokio executor when workers == worker_threads")
    .expect("coordinated pool must succeed");

    let probe_completed = tokio::time::timeout(DEADLOCK_GUARD, unblocker)
        .await
        .expect("unblocker task must finish")
        .expect("unblocker task join");

    assert!(probe_completed);
    assert_eq!(commit_info.partitions_committed, PARTITIONS as usize);
    assert_eq!(reports.len(), PARTITIONS as usize);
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
    let sink = RecordingSink::new(None);
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(PanickingTransform)];

    let res = tokio::time::timeout(
        DEADLOCK_GUARD,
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropping_execute_partition_aborts_producer_and_releases_resources() {
    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("r-drop-cancel"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let runner = WorkerRunner::new(WorkerConfig::new("w-drop-cancel")).expect("runner");

    let observed_in_use = Arc::new(AtomicUsize::new(0));
    let parked = Arc::new(Notify::new());
    let dropped_flag = Arc::new(AtomicBool::new(false));
    let dropped_notify = Arc::new(Notify::new());
    let source = PendingDropSource {
        budget: Arc::clone(&budget),
        observed_in_use: Arc::clone(&observed_in_use),
        parked: Arc::clone(&parked),
        dropped_flag: Arc::clone(&dropped_flag),
        dropped_notify: Arc::clone(&dropped_notify),
    };
    let sink = NeverDrainingSink { mapper: StubMapper };
    let transforms: Vec<Arc<dyn Transform>> = vec![];
    let stage = test_stage();
    let partition = test_partition(0);

    // Run execute_partition until batch 0 has been buffered with a ByteBudget permit and the
    // producer task is parked on source_stream.next().await, then drop the future without
    // cancelling ctx.cancel().
    tokio::select! {
        res = runner.execute_partition(&ctx, &source, &transforms, &sink, &stage, &partition) => {
            panic!("execute_partition unexpectedly completed: {res:?}");
        }
        () = parked.notified() => {}
    }

    assert!(
        observed_in_use.load(Ordering::SeqCst) > 0,
        "expected buffered batch 0 to hold a ByteBudget permit before drop"
    );
    assert!(
        !ctx.is_cancelled(),
        "drop-cancellation must work even without ctx.cancel()"
    );

    tokio::time::timeout(DEADLOCK_GUARD, dropped_notify.notified())
        .await
        .expect(
            "producer task must be aborted and drop source_stream when execute_partition drops",
        );
    assert!(dropped_flag.load(Ordering::SeqCst));
    assert_eq!(
        budget.stats().in_use,
        0,
        "all ByteBudget permits must be released when execute_partition is dropped"
    );
}
