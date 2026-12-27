//! Thorough tests for `WorkerRunner` config validation, error handling, mid-stream cancellation,
//! budget enforcement, early sink drop, worker panic recovery + sink abort, and
//! `run_lease_loop_with_discovery`.

#![expect(clippy::expect_used, clippy::panic)]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use arrow_array::{Int64Array, RecordBatch};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, CommitInfo, Ctx, Error, Partition, PartitionSpec, PartitionWrite,
    Projection, ReadMode, ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, Sink,
    Source, SourceCaps, StageHandle, TableId, TargetSchema, Transform, TypeMapper, WriteMode,
};
use unbak_server::models::{
    CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse, DiscoveryJob, LeasedDiscoveryJob,
    PartitionStatus, PartitionWriteManifest, ReportedLineageEdge, RunPartition,
};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::{
    DiscoveryLeaseClient, FailureOrigin, PartitionLeaseClient, Result as WorkerResult,
    WorkerConfig, WorkerError, WorkerRunner,
};
use uuid::Uuid;

fn test_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]))
}

fn test_batch(vals: Vec<i64>) -> RecordBatch {
    RecordBatch::try_new(test_schema(), vec![Arc::new(Int64Array::from(vals))]).expect("batch")
}

fn test_partition(ordinal: u64) -> Partition {
    let table = TableId::new("dbo", "patients");
    let proj = Projection::for_table(&table, vec!["id".to_owned()]).expect("proj");
    Partition::new(
        "test-src",
        Selection::new(table, proj),
        PartitionSpec::Range {
            ordinal,
            start_offset: ordinal * 10,
            end_offset: (ordinal + 1) * 10,
        },
        None,
    )
}

fn test_stage() -> StageHandle {
    StageHandle {
        stage_id: "stage-test".to_owned(),
        target_table: TableId::new("dbo", "patients"),
        mode: WriteMode::Raw,
    }
}

enum SourceBehavior {
    Batches(Vec<unbak_core::Result<RecordBatch>>),
    CancelAfterFirst(CancellationToken),
    PanicOnRead,
}

struct ConfigurableSource {
    behavior: Mutex<Option<SourceBehavior>>,
}

impl ConfigurableSource {
    fn new(behavior: SourceBehavior) -> Self {
        Self {
            behavior: Mutex::new(Some(behavior)),
        }
    }
}

#[async_trait]
impl Source for ConfigurableSource {
    fn kind(&self) -> &'static str {
        "test-src"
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
        let behavior = self.behavior.lock().expect("lock").take();
        match behavior {
            Some(SourceBehavior::Batches(items)) => Ok(Box::pin(futures::stream::iter(items))),
            Some(SourceBehavior::CancelAfterFirst(cancel)) => {
                let s = futures::stream::unfold((0u8, cancel), |(step, cancel)| async move {
                    match step {
                        0 => Some((Ok(test_batch(vec![1, 2])), (1, cancel))),
                        1 => {
                            cancel.cancel();
                            Some((Ok(test_batch(vec![3, 4])), (2, cancel)))
                        }
                        _ => None,
                    }
                });
                Ok(Box::pin(s))
            }
            Some(SourceBehavior::PanicOnRead) => panic!("simulated worker panic"),
            None => Ok(Box::pin(futures::stream::empty())),
        }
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
        "test-sink"
    }
    fn to_sink_ddl(
        &self,
        logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

struct ConfigurableSink {
    mapper: StubMapper,
    drop_early: bool,
    aborted: AtomicBool,
}

impl ConfigurableSink {
    fn new(drop_early: bool) -> Self {
        Self {
            mapper: StubMapper,
            drop_early,
            aborted: AtomicBool::new(false),
        }
    }
}

#[async_trait]
impl Sink for ConfigurableSink {
    fn kind(&self) -> &'static str {
        "test-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: "stage-test".to_owned(),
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
        if self.drop_early {
            drop(batches);
            return Ok(PartitionWrite {
                partition_id: part.id,
                rows_written: 0,
                bytes_written: 0,
                artifact_ids: vec![],
            });
        }
        let mut rows = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            rows += u64::try_from(batch.num_rows()).unwrap_or(0);
        }
        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written: rows * 8,
            artifact_ids: vec!["a1".to_owned()],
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
        self.aborted.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

struct FailingTransform;
impl Transform for FailingTransform {
    fn name(&self) -> &'static str {
        "failing_transform"
    }
    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }
    fn apply(&self, _batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        Err(Error::data("failing_transform", "bad transform input"))
    }
}

struct CancellingTransform {
    cancel: CancellationToken,
}
impl Transform for CancellingTransform {
    fn name(&self) -> &'static str {
        "cancelling_transform"
    }
    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }
    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        self.cancel.cancel();
        Ok(batch)
    }
}

#[test]
fn worker_runner_validates_config_and_exposes_accessor() {
    let mut cfg = WorkerConfig::new("   ");
    assert!(matches!(
        WorkerRunner::new(cfg.clone()),
        Err(WorkerError::InvalidConfig(_))
    ));

    cfg.worker_id = "w1".to_owned();
    cfg.byte_budget_bytes = 0;
    assert!(matches!(
        WorkerRunner::new(cfg.clone()),
        Err(WorkerError::InvalidConfig(_))
    ));

    cfg.byte_budget_bytes = 1024;
    cfg.channel_capacity = 0;
    assert!(matches!(
        WorkerRunner::new(cfg.clone()),
        Err(WorkerError::InvalidConfig(_))
    ));

    cfg.channel_capacity = 4;
    let runner = WorkerRunner::new(cfg).expect("valid runner");
    assert_eq!(runner.config().worker_id, "w1");
    assert_eq!(runner.config().channel_capacity, 4);
}

#[tokio::test]
async fn execute_partition_covers_read_error_transform_error_cancellation_budget_and_early_sink_close()
 {
    let runner = WorkerRunner::new(WorkerConfig::new("w-test")).expect("runner");
    let part = test_partition(0);
    let stage = test_stage();

    // 1. Source stream error propagates cleanly.
    let ctx = Ctx::new(
        RunId::new("r1"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let err_src = ConfigurableSource::new(SourceBehavior::Batches(vec![Err(Error::transient(
        "read", "io drop",
    ))]));
    let sink = ConfigurableSink::new(false);
    let err = runner
        .execute_partition(&ctx, &err_src, &[], &sink, &stage, &part)
        .await
        .expect_err("source error must fail");
    assert!(matches!(
        err,
        WorkerError::Stage {
            origin: unbak_worker::FailureOrigin::Source,
            source: Error::Transient { .. },
        }
    ));

    // 2. Mid-stream cancellation halts execution cleanly.
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("r2"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        cancel.clone(),
    );
    let cancel_src = ConfigurableSource::new(SourceBehavior::CancelAfterFirst(cancel));
    let err = runner
        .execute_partition(&ctx, &cancel_src, &[], &sink, &stage, &part)
        .await
        .expect_err("mid-stream cancel must fail");
    assert!(matches!(err, WorkerError::Core(Error::Cancelled)));

    // 3. Cancellation triggered between chained transforms halts before next transform.
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("r3"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        cancel.clone(),
    );
    let ok_src = ConfigurableSource::new(SourceBehavior::Batches(vec![Ok(test_batch(vec![1]))]));
    let transforms: Vec<Arc<dyn Transform>> = vec![
        Arc::new(CancellingTransform { cancel }),
        Arc::new(FailingTransform),
    ];
    let err = runner
        .execute_partition(&ctx, &ok_src, &transforms, &sink, &stage, &part)
        .await
        .expect_err("transform cancel must fail");
    assert!(matches!(err, WorkerError::Core(Error::Cancelled)));

    // 4. Transform error propagates cleanly.
    let ctx = Ctx::new(
        RunId::new("r4"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let ok_src = ConfigurableSource::new(SourceBehavior::Batches(vec![Ok(test_batch(vec![1]))]));
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(FailingTransform)];
    let err = runner
        .execute_partition(&ctx, &ok_src, &transforms, &sink, &stage, &part)
        .await
        .expect_err("transform error must fail");
    assert!(matches!(
        err,
        WorkerError::Stage {
            origin: unbak_worker::FailureOrigin::Policy,
            source: Error::InvalidInput { .. },
        }
    ));

    // 5. Budget exceeded during batch reservation fails cleanly.
    let ctx = Ctx::new(
        RunId::new("r5"),
        Arc::new(ByteBudget::new(1).expect("tiny budget")),
        CancellationToken::new(),
    );
    let ok_src = ConfigurableSource::new(SourceBehavior::Batches(vec![Ok(test_batch(vec![
        1, 2, 3, 4,
    ]))]));
    let err = runner
        .execute_partition(&ctx, &ok_src, &[], &sink, &stage, &part)
        .await
        .expect_err("oversized batch must fail budget acquire");
    assert!(matches!(
        err,
        WorkerError::Core(Error::BudgetExceeded { .. })
    ));

    // 6. Sink closing channel early causes producer send failure once channel fills/closes.
    let mut small_cfg = WorkerConfig::new("w-early-close");
    small_cfg.channel_capacity = 1;
    let small_runner = WorkerRunner::new(small_cfg).expect("small runner");
    let ctx = Ctx::new(
        RunId::new("r6"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let ok_src = ConfigurableSource::new(SourceBehavior::Batches(vec![
        Ok(test_batch(vec![1])),
        Ok(test_batch(vec![2])),
        Ok(test_batch(vec![3])),
    ]));
    let early_sink = ConfigurableSink::new(true);
    let err = small_runner
        .execute_partition(&ctx, &ok_src, &[], &early_sink, &stage, &part)
        .await
        .expect_err("early sink drop must fail");
    assert!(matches!(err, WorkerError::Core(Error::Transient { .. })));
}

#[tokio::test]
async fn coordinated_pool_handles_zero_workers_cancellation_errors_and_panics() {
    let ctx = Ctx::new(
        RunId::new("r-pool"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let part = test_partition(0);
    let stage = test_stage();

    // 1. worker_count == 0 -> InvalidConfig.
    let err = WorkerRunner::run_coordinated_pool(
        &ctx,
        0,
        1024 * 1024,
        Arc::new(ConfigurableSource::new(SourceBehavior::Batches(vec![]))),
        Arc::new(vec![]),
        Arc::new(ConfigurableSink::new(false)),
        stage.clone(),
        vec![part.clone()],
    )
    .await
    .expect_err("zero workers must fail");
    assert!(matches!(err, WorkerError::InvalidConfig(_)));

    // 2. Worker error cancels ctx and calls sink.abort.
    let sink_err = Arc::new(ConfigurableSink::new(false));
    let ctx_err = Ctx::new(
        RunId::new("r-err"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let err = WorkerRunner::run_coordinated_pool(
        &ctx_err,
        1,
        1024 * 1024,
        Arc::new(ConfigurableSource::new(SourceBehavior::Batches(vec![Err(
            Error::data("src", "corrupt page"),
        )]))),
        Arc::new(vec![]),
        Arc::clone(&sink_err) as Arc<dyn Sink>,
        stage.clone(),
        vec![part.clone()],
    )
    .await
    .expect_err("worker error must fail pool");
    assert!(matches!(
        err,
        WorkerError::Stage {
            origin: unbak_worker::FailureOrigin::Source,
            source: Error::InvalidInput { .. },
        }
    ));
    assert!(ctx_err.is_cancelled());
    assert!(sink_err.aborted.load(Ordering::SeqCst));

    // 3. Pre-cancelled ctx aborts immediately inside worker loop.
    let cancel_pre = CancellationToken::new();
    cancel_pre.cancel();
    let ctx_pre = Ctx::new(
        RunId::new("r-pre"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        cancel_pre,
    );
    let sink_pre = Arc::new(ConfigurableSink::new(false));
    let err = WorkerRunner::run_coordinated_pool(
        &ctx_pre,
        1,
        1024 * 1024,
        Arc::new(ConfigurableSource::new(SourceBehavior::Batches(vec![]))),
        Arc::new(vec![]),
        Arc::clone(&sink_pre) as Arc<dyn Sink>,
        stage.clone(),
        vec![part.clone()],
    )
    .await
    .expect_err("pre-cancelled pool must fail");
    assert!(matches!(err, WorkerError::Core(Error::Cancelled)));
    assert!(sink_pre.aborted.load(Ordering::SeqCst));

    // 4. Worker task panic is caught as TaskJoin and calls sink.abort.
    let ctx_panic = Ctx::new(
        RunId::new("r-panic"),
        Arc::new(ByteBudget::new(1024 * 1024).expect("budget")),
        CancellationToken::new(),
    );
    let sink_panic = Arc::new(ConfigurableSink::new(false));
    let err = WorkerRunner::run_coordinated_pool(
        &ctx_panic,
        1,
        1024 * 1024,
        Arc::new(ConfigurableSource::new(SourceBehavior::PanicOnRead)),
        Arc::new(vec![]),
        Arc::clone(&sink_panic) as Arc<dyn Sink>,
        stage,
        vec![part],
    )
    .await
    .expect_err("panicking worker must return TaskJoin");
    assert!(matches!(err, WorkerError::TaskJoin(_)));
    assert!(ctx_panic.is_cancelled());
    assert!(sink_panic.aborted.load(Ordering::SeqCst));
}

struct MockLeaseClient {
    queue: Mutex<VecDeque<RunPartition>>,
    heartbeats: AtomicUsize,
    completions: AtomicUsize,
    failures: AtomicUsize,
}

impl MockLeaseClient {
    fn new(parts: Vec<RunPartition>) -> Self {
        Self {
            queue: Mutex::new(VecDeque::from(parts)),
            heartbeats: AtomicUsize::new(0),
            completions: AtomicUsize::new(0),
            failures: AtomicUsize::new(0),
        }
    }
}

fn mk_run_partition(pid: &str) -> RunPartition {
    RunPartition {
        id: Uuid::new_v4(),
        run_id: Uuid::new_v4(),
        partition_id: pid.to_owned(),
        table_schema: "dbo".to_owned(),
        table_name: "patients".to_owned(),
        spec: serde_json::json!({}),
        status: PartitionStatus::Leased,
        lease_owner: Some("w-loop".to_owned()),
        lease_expires_at: None,
        next_attempt_at: None,
        attempts: 1,
        max_attempts: 3,
        checkpoint: None,
        write_manifest: None,
        error_kind: None,
        error_detail: None,
        failure_origin: None,
        error_category: None,
        started_at: None,
        finished_at: None,
        wave_index: None,
        attempt_history: Vec::new(),
    }
}

impl PartitionLeaseClient for MockLeaseClient {
    async fn lease_next(
        &self,
        _worker_id: &str,
        _run_id: Option<Uuid>,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<Option<RunPartition>> {
        Ok(self.queue.lock().expect("lock").pop_front())
    }

    async fn heartbeat(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _lease_ttl_secs: i64,
        _checkpoint: Option<serde_json::Value>,
    ) -> WorkerResult<RunPartition> {
        self.heartbeats.fetch_add(1, Ordering::SeqCst);
        let mut p = mk_run_partition("hb");
        p.id = partition_row_id;
        Ok(p)
    }

    async fn complete_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _write_manifest: PartitionWriteManifest,
        _lineage_edges: Vec<ReportedLineageEdge>,
        _log_entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.completions.fetch_add(1, Ordering::SeqCst);
        let mut p = mk_run_partition("done");
        p.id = partition_row_id;
        p.status = PartitionStatus::Completed;
        Ok(p)
    }

    async fn fail_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _error_kind: &str,
        _error_detail: &str,
        _retryable: bool,
        _log_entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.failures.fetch_add(1, Ordering::SeqCst);
        let mut p = mk_run_partition("failed");
        p.id = partition_row_id;
        p.status = PartitionStatus::Pending;
        Ok(p)
    }

    async fn push_partition_logs(
        &self,
        _partition_row_id: Uuid,
        _worker_id: &str,
        entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<unbak_server::models::PushPartitionLogsResponse> {
        let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
        Ok(unbak_server::models::PushPartitionLogsResponse {
            accepted: count,
            truncated: false,
            total_retained: count,
        })
    }
}

macro_rules! impl_noop_discovery_and_probe {
    ($($ty:ty),+ $(,)?) => {
        $(
            impl DiscoveryLeaseClient for $ty {
                async fn lease_next_discovery(
                    &self,
                    _worker_id: &str,
                    _lease_ttl_secs: i64,
                ) -> WorkerResult<Option<LeasedDiscoveryJob>> {
                    Ok(None)
                }

                async fn heartbeat_discovery(
                    &self,
                    _job_id: Uuid,
                    _worker_id: &str,
                    _lease_ttl_secs: i64,
                ) -> WorkerResult<DiscoveryJob> {
                    unreachable!("unexpected heartbeat_discovery in partition lease loop test")
                }

                async fn complete_discovery(
                    &self,
                    _job_id: Uuid,
                    _req: CompleteDiscoveryJobRequest,
                ) -> WorkerResult<CompleteDiscoveryJobResponse> {
                    unreachable!("unexpected complete_discovery in partition lease loop test")
                }

                async fn fail_discovery(
                    &self,
                    _job_id: Uuid,
                    _worker_id: &str,
                    _error_detail: &str,
                ) -> WorkerResult<DiscoveryJob> {
                    unreachable!("unexpected fail_discovery in partition lease loop test")
                }
            }

            impl unbak_worker::ProbeLeaseClient for $ty {
                async fn lease_next_probe(
                    &self,
                    _worker_id: &str,
                    _lease_ttl_secs: i64,
                ) -> WorkerResult<Option<unbak_server::models::LeasedProbeJob>> {
                    Ok(None)
                }

                async fn report_probe_progress(
                    &self,
                    _job_id: Uuid,
                    _worker_id: &str,
                    _steps: Vec<unbak_server::models::ProbeStepResult>,
                ) -> WorkerResult<unbak_server::models::ProbeJob> {
                    unreachable!("unexpected report_probe_progress in partition lease loop test")
                }

                async fn complete_probe(
                    &self,
                    _job_id: Uuid,
                    _req: unbak_server::models::CompleteProbeJobRequest,
                ) -> WorkerResult<unbak_server::models::ProbeJob> {
                    unreachable!("unexpected complete_probe in partition lease loop test")
                }

                async fn fail_probe(
                    &self,
                    _job_id: Uuid,
                    _req: unbak_server::models::FailProbeJobRequest,
                ) -> WorkerResult<unbak_server::models::ProbeJob> {
                    unreachable!("unexpected fail_probe in partition lease loop test")
                }
            }
        )+
    };
}

impl_noop_discovery_and_probe!(MockLeaseClient);

#[tokio::test]
async fn run_lease_loop_with_discovery_executes_completes_fails_and_observes_idle_limit_and_cancel()
{
    let mut cfg = WorkerConfig::new("w-loop");
    cfg.poll_interval = Duration::from_millis(5);
    let runner = WorkerRunner::new(cfg).expect("runner");

    // 1. Leases two partitions (one succeeds, one fails), then exits after max_idle_polls=2.
    let client = MockLeaseClient::new(vec![
        mk_run_partition("part-ok"),
        mk_run_partition("part-fail"),
    ]);
    let cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_discovery(
            &client,
            None,
            &cancel,
            Some(2),
            |part, _cancel| async move {
                if part.partition_id == "part-ok" {
                    Ok((
                        PartitionWriteManifest {
                            partition_id: part.partition_id,
                            rows_in: 5,
                            rows_out: 5,
                            bytes_written: 64,
                            artifact_ids: vec!["a1".to_owned()],
                        },
                        vec![],
                    ))
                } else {
                    Err(WorkerError::Core(Error::transient("exec", "transient err")))
                }
            },
        )
        .await
        .expect("lease loop");

    assert_eq!(completed, 1);
    assert_eq!(client.heartbeats.load(Ordering::SeqCst), 0);
    assert_eq!(client.completions.load(Ordering::SeqCst), 1);
    assert_eq!(client.failures.load(Ordering::SeqCst), 1);

    // 2. Idle sleep interrupted by CancellationToken exits cleanly.
    let empty_client = MockLeaseClient::new(vec![]);
    let mut slow_cfg = WorkerConfig::new("w-cancel-idle");
    slow_cfg.poll_interval = Duration::from_secs(10);
    let slow_runner = WorkerRunner::new(slow_cfg).expect("runner");
    let cancel2 = CancellationToken::new();
    let cancel_trigger = cancel2.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15)).await;
        cancel_trigger.cancel();
    });
    let completed2 = slow_runner
        .run_lease_loop_with_discovery(
            &empty_client,
            None,
            &cancel2,
            None,
            |_part, _cancel| async move { unreachable!("no partitions") },
        )
        .await
        .expect("cancelled idle loop");
    assert_eq!(completed2, 0);
}

struct MockDiscoveryLeaseClient {
    discovery_outcomes: Mutex<VecDeque<WorkerResult<Option<LeasedDiscoveryJob>>>>,
    lease_outcomes: Mutex<VecDeque<WorkerResult<Option<RunPartition>>>>,
    complete_outcomes: Mutex<VecDeque<WorkerResult<()>>>,
    discovery_polls: AtomicUsize,
    lease_polls: AtomicUsize,
    heartbeats: AtomicUsize,
    complete_attempts: AtomicUsize,
    failures: AtomicUsize,
}

impl MockDiscoveryLeaseClient {
    fn new() -> Self {
        Self {
            discovery_outcomes: Mutex::new(VecDeque::new()),
            lease_outcomes: Mutex::new(VecDeque::new()),
            complete_outcomes: Mutex::new(VecDeque::new()),
            discovery_polls: AtomicUsize::new(0),
            lease_polls: AtomicUsize::new(0),
            heartbeats: AtomicUsize::new(0),
            complete_attempts: AtomicUsize::new(0),
            failures: AtomicUsize::new(0),
        }
    }

    fn with_discovery_outcomes(
        self,
        outcomes: Vec<WorkerResult<Option<LeasedDiscoveryJob>>>,
    ) -> Self {
        *self.discovery_outcomes.lock().expect("lock") = VecDeque::from(outcomes);
        self
    }

    fn with_lease_outcomes(self, outcomes: Vec<WorkerResult<Option<RunPartition>>>) -> Self {
        *self.lease_outcomes.lock().expect("lock") = VecDeque::from(outcomes);
        self
    }

    fn with_complete_outcomes(self, outcomes: Vec<WorkerResult<()>>) -> Self {
        *self.complete_outcomes.lock().expect("lock") = VecDeque::from(outcomes);
        self
    }
}

impl PartitionLeaseClient for MockDiscoveryLeaseClient {
    async fn lease_next(
        &self,
        _worker_id: &str,
        _run_id: Option<Uuid>,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<Option<RunPartition>> {
        self.lease_polls.fetch_add(1, Ordering::SeqCst);
        self.lease_outcomes
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or(Ok(None))
    }

    async fn heartbeat(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _lease_ttl_secs: i64,
        _checkpoint: Option<serde_json::Value>,
    ) -> WorkerResult<RunPartition> {
        self.heartbeats.fetch_add(1, Ordering::SeqCst);
        let mut p = mk_run_partition("hb");
        p.id = partition_row_id;
        Ok(p)
    }

    async fn complete_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _write_manifest: PartitionWriteManifest,
        _lineage_edges: Vec<ReportedLineageEdge>,
        _log_entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.complete_attempts.fetch_add(1, Ordering::SeqCst);
        let outcome = self
            .complete_outcomes
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or(Ok(()));
        outcome?;
        let mut p = mk_run_partition("done");
        p.id = partition_row_id;
        p.status = PartitionStatus::Completed;
        Ok(p)
    }

    async fn fail_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _error_kind: &str,
        _error_detail: &str,
        _retryable: bool,
        _log_entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.failures.fetch_add(1, Ordering::SeqCst);
        let mut p = mk_run_partition("failed");
        p.id = partition_row_id;
        p.status = PartitionStatus::Pending;
        Ok(p)
    }

    async fn push_partition_logs(
        &self,
        _partition_row_id: Uuid,
        _worker_id: &str,
        entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<unbak_server::models::PushPartitionLogsResponse> {
        let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
        Ok(unbak_server::models::PushPartitionLogsResponse {
            accepted: count,
            truncated: false,
            total_retained: count,
        })
    }
}

impl DiscoveryLeaseClient for MockDiscoveryLeaseClient {
    async fn lease_next_discovery(
        &self,
        _worker_id: &str,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<Option<LeasedDiscoveryJob>> {
        self.discovery_polls.fetch_add(1, Ordering::SeqCst);
        self.discovery_outcomes
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or(Ok(None))
    }

    async fn heartbeat_discovery(
        &self,
        _job_id: Uuid,
        _worker_id: &str,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<DiscoveryJob> {
        unreachable!("unexpected heartbeat_discovery in partition lease loop test")
    }

    async fn complete_discovery(
        &self,
        _job_id: Uuid,
        _req: CompleteDiscoveryJobRequest,
    ) -> WorkerResult<CompleteDiscoveryJobResponse> {
        unreachable!("unexpected complete_discovery in partition lease loop test")
    }

    async fn fail_discovery(
        &self,
        _job_id: Uuid,
        _worker_id: &str,
        _error_detail: &str,
    ) -> WorkerResult<DiscoveryJob> {
        unreachable!("unexpected fail_discovery in partition lease loop test")
    }
}

impl unbak_worker::ProbeLeaseClient for MockDiscoveryLeaseClient {
    async fn lease_next_probe(
        &self,
        _worker_id: &str,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<Option<unbak_server::models::LeasedProbeJob>> {
        Ok(None)
    }

    async fn report_probe_progress(
        &self,
        _job_id: Uuid,
        _worker_id: &str,
        _steps: Vec<unbak_server::models::ProbeStepResult>,
    ) -> WorkerResult<unbak_server::models::ProbeJob> {
        unreachable!("unexpected report_probe_progress in partition lease loop test")
    }

    async fn complete_probe(
        &self,
        _job_id: Uuid,
        _req: unbak_server::models::CompleteProbeJobRequest,
    ) -> WorkerResult<unbak_server::models::ProbeJob> {
        unreachable!("unexpected complete_probe in partition lease loop test")
    }

    async fn fail_probe(
        &self,
        _job_id: Uuid,
        _req: unbak_server::models::FailProbeJobRequest,
    ) -> WorkerResult<unbak_server::models::ProbeJob> {
        unreachable!("unexpected fail_probe in partition lease loop test")
    }
}

fn mk_manifest(partition_id: String) -> PartitionWriteManifest {
    PartitionWriteManifest {
        partition_id,
        rows_in: 5,
        rows_out: 5,
        bytes_written: 64,
        artifact_ids: vec!["a1".to_owned()],
    }
}

fn transient_http_err(context: &'static str) -> WorkerError {
    WorkerError::ControlPlaneHttp {
        context,
        detail: "503 Service Unavailable".to_owned(),
    }
}

#[tokio::test]
async fn run_lease_loop_with_discovery_retries_transient_discovery_and_lease_errors() {
    let mut cfg = WorkerConfig::new("w-disc-backoff");
    cfg.poll_interval = Duration::from_millis(1);
    let runner = WorkerRunner::new(cfg).expect("runner");

    // Two discovery errors -> discovery Ok(None) -> one lease_next error ->
    // discovery Ok(None) -> leased partition succeeds -> one idle poll exits.
    let client = MockDiscoveryLeaseClient::new()
        .with_discovery_outcomes(vec![
            Err(transient_http_err("lease_next_discovery")),
            Err(transient_http_err("lease_next_discovery")),
            Ok(None),
            Ok(None),
        ])
        .with_lease_outcomes(vec![
            Err(transient_http_err("lease_next")),
            Ok(Some(mk_run_partition("part-recovered"))),
        ]);

    let cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_discovery(
            &client,
            None,
            &cancel,
            Some(4),
            |part, _cancel| async move { Ok((mk_manifest(part.partition_id), vec![])) },
        )
        .await
        .expect("discovery loop should recover from transient errors");

    assert_eq!(completed, 1);
    assert_eq!(client.heartbeats.load(Ordering::SeqCst), 0);
    assert_eq!(client.complete_attempts.load(Ordering::SeqCst), 1);
    assert_eq!(client.failures.load(Ordering::SeqCst), 0);
    // 2 discovery errors + 1 lease error + 1 success + 4 idle polls = 8 discovery polls.
    assert_eq!(client.discovery_polls.load(Ordering::SeqCst), 8);
    // 1 lease error + 1 success + 4 idle polls = 6 partition lease polls.
    assert_eq!(client.lease_polls.load(Ordering::SeqCst), 6);

    // Repeated transient errors still respect max_idle_polls and exit cleanly.
    let err_only_client = MockDiscoveryLeaseClient::new().with_discovery_outcomes(vec![
        Err(transient_http_err("lease_next_discovery")),
        Err(transient_http_err("lease_next_discovery")),
    ]);
    let completed_err_limit = runner
        .run_lease_loop_with_discovery(
            &err_only_client,
            None,
            &cancel,
            Some(2),
            |_part, _cancel| async move { unreachable!("no partitions") },
        )
        .await
        .expect("loop should exit at max_idle_polls");
    assert_eq!(completed_err_limit, 0);
    assert_eq!(err_only_client.discovery_polls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn run_lease_loop_with_discovery_handles_cancelled_and_complete_errors() {
    let mut cfg = WorkerConfig::new("w-disc-resilient");
    cfg.poll_interval = Duration::from_millis(1);
    let runner = WorkerRunner::new(cfg).expect("runner");

    let client = MockDiscoveryLeaseClient::new()
        .with_lease_outcomes(vec![
            Ok(Some(mk_run_partition("part-cancelled"))),
            Ok(Some(mk_run_partition("part-complete-err"))),
            Ok(Some(mk_run_partition("part-exec-err"))),
            Ok(Some(mk_run_partition("part-ok"))),
        ])
        .with_complete_outcomes(vec![Err(transient_http_err("complete")), Ok(())]);

    let cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_discovery(
            &client,
            None,
            &cancel,
            Some(1),
            |part, _cancel| async move {
                match part.partition_id.as_str() {
                    "part-cancelled" => Err(WorkerError::Core(Error::Cancelled)),
                    "part-exec-err" => Err(WorkerError::Core(Error::transient("exec", "boom"))),
                    _ => Ok((mk_manifest(part.partition_id), vec![])),
                }
            },
        )
        .await
        .expect("resilient loop should continue after cancelled and complete errors");

    // Only part-ok counts as completed; part-complete-err logged and continued without incrementing.
    assert_eq!(completed, 1);
    assert_eq!(client.heartbeats.load(Ordering::SeqCst), 0);
    assert_eq!(client.complete_attempts.load(Ordering::SeqCst), 2);
    // Only part-exec-err called fail; part-cancelled was left to expire without calling fail.
    assert_eq!(client.failures.load(Ordering::SeqCst), 1);
}

struct RecordingLogLeaseClient {
    queue: Mutex<VecDeque<RunPartition>>,
    fail_first_n_log_pushes: Mutex<usize>,
    events: Mutex<Vec<String>>,
    pushed_logs: Mutex<Vec<unbak_server::models::PushPartitionLogItem>>,
}

impl RecordingLogLeaseClient {
    fn new(partitions: Vec<RunPartition>, fail_first_n_log_pushes: usize) -> Self {
        Self {
            queue: Mutex::new(VecDeque::from(partitions)),
            fail_first_n_log_pushes: Mutex::new(fail_first_n_log_pushes),
            events: Mutex::new(Vec::new()),
            pushed_logs: Mutex::new(Vec::new()),
        }
    }
}

impl PartitionLeaseClient for RecordingLogLeaseClient {
    async fn lease_next(
        &self,
        _worker_id: &str,
        _run_id: Option<Uuid>,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<Option<RunPartition>> {
        Ok(self.queue.lock().expect("lock").pop_front())
    }

    async fn heartbeat(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _lease_ttl_secs: i64,
        _checkpoint: Option<serde_json::Value>,
    ) -> WorkerResult<RunPartition> {
        let mut p = mk_run_partition("hb");
        p.id = partition_row_id;
        Ok(p)
    }

    async fn complete_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _write_manifest: PartitionWriteManifest,
        _lineage_edges: Vec<ReportedLineageEdge>,
        log_entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.events
            .lock()
            .expect("lock")
            .push("complete".to_owned());
        self.pushed_logs.lock().expect("lock").extend(log_entries);
        let mut p = mk_run_partition("done");
        p.id = partition_row_id;
        p.status = PartitionStatus::Completed;
        Ok(p)
    }

    async fn fail_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _error_kind: &str,
        _error_detail: &str,
        _retryable: bool,
        log_entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.events.lock().expect("lock").push("fail".to_owned());
        self.pushed_logs.lock().expect("lock").extend(log_entries);
        let mut p = mk_run_partition("failed");
        p.id = partition_row_id;
        p.status = PartitionStatus::Failed;
        Ok(p)
    }

    async fn push_partition_logs(
        &self,
        _partition_row_id: Uuid,
        _worker_id: &str,
        entries: Vec<unbak_server::models::PushPartitionLogItem>,
    ) -> WorkerResult<unbak_server::models::PushPartitionLogsResponse> {
        {
            let mut rem = self.fail_first_n_log_pushes.lock().expect("lock");
            if *rem > 0 {
                *rem -= 1;
                return Err(transient_http_err("push_partition_logs"));
            }
        }
        self.events
            .lock()
            .expect("lock")
            .push("push_logs".to_owned());
        let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
        self.pushed_logs.lock().expect("lock").extend(entries);
        Ok(unbak_server::models::PushPartitionLogsResponse {
            accepted: count,
            truncated: false,
            total_retained: count,
        })
    }
}

impl_noop_discovery_and_probe!(RecordingLogLeaseClient);

#[tokio::test]
async fn worker_emits_redacted_lifecycle_logs_before_complete_and_fail_and_fails_open() {
    let mut cfg = WorkerConfig::new("worker-log-test");
    cfg.poll_interval = Duration::from_millis(1);
    let runner = WorkerRunner::new(cfg).expect("runner");

    // Verify that buffered startup + completion/failure logs are delivered inline on
    // complete_with_logs and fail_with_logs without a separate push_partition_logs call, and
    // with credentials scrubbed.
    let client = RecordingLogLeaseClient::new(
        vec![mk_run_partition("part-ok"), mk_run_partition("part-fail")],
        0,
    );
    let secret_pw = format!("pw_{}", Uuid::new_v4().simple());
    let secret_pw_clone = secret_pw.clone();

    let cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_discovery(&client, None, &cancel, Some(1), move |part, _cancel| {
            let pw = secret_pw_clone.clone();
            async move {
                if part.partition_id == "part-ok" {
                    Ok((mk_manifest(part.partition_id), vec![]))
                } else {
                    Err(WorkerError::Core(Error::transient(
                        "sink",
                        format!("sink rejected postgres://svc:{pw}@db.example.com/app"),
                    )))
                }
            }
        })
        .await
        .expect("lease loop should succeed");

    assert_eq!(completed, 1);

    let events = client.events.lock().expect("lock").clone();
    // Both partitions deliver buffered logs inline on complete_with_logs / fail_with_logs
    // without triggering a separate push_partition_logs call.
    assert_eq!(events, vec!["complete".to_owned(), "fail".to_owned()]);

    let logs = client.pushed_logs.lock().expect("lock").clone();
    // Startup, complete, and fail lifecycle logs present, and credentials scrubbed before shipping.
    assert!(logs.iter().any(|l| l.stage == "lease"));
    assert!(logs.iter().any(|l| l.stage == "execute"));
    assert!(logs.iter().any(|l| l.stage == "complete"));
    let fail_log = logs.iter().find(|l| l.stage == "fail").expect("fail log");
    assert_eq!(fail_log.level, unbak_server::models::RunLogLevel::Error);
    assert!(!fail_log.message.contains(&secret_pw));
    assert!(fail_log.message.contains("<redacted>"));

    // Fail-open check: transient push_partition_logs failure during PartitionLogShipper::flush
    // (triggered on partition cancellation) never aborts the worker loop or prevents subsequent
    // partitions from completing.
    let fail_open_client = RecordingLogLeaseClient::new(
        vec![
            mk_run_partition("part-cancelled-fail-open"),
            mk_run_partition("part-fail-open"),
        ],
        1,
    );
    let fail_open_completed = runner
        .run_lease_loop_with_discovery(
            &fail_open_client,
            None,
            &cancel,
            Some(1),
            |part, _cancel| async move {
                if part.partition_id == "part-cancelled-fail-open" {
                    Err(WorkerError::Core(Error::Cancelled))
                } else {
                    Ok((mk_manifest(part.partition_id), vec![]))
                }
            },
        )
        .await
        .expect("lease loop should succeed despite log push failure");
    assert_eq!(fail_open_completed, 1);
    assert_eq!(
        *fail_open_client
            .fail_first_n_log_pushes
            .lock()
            .expect("lock"),
        0,
        "expected cancellation flush to exercise and absorb the failing push_partition_logs call"
    );
}

#[tokio::test]
async fn execute_partition_attributes_source_policy_and_sink_failure_origins() {
    struct FailingKeyTransform;

    impl Transform for FailingKeyTransform {
        fn name(&self) -> &'static str {
            "failing-key-transform"
        }

        fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
            Ok(Arc::clone(input))
        }

        fn apply(&self, _batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
            Err(Error::KeyNotFound {
                key_id: "kms/deid-key-v1".to_owned(),
            })
        }
    }

    struct FailingSink {
        mapper: StubMapper,
        err_msg: &'static str,
    }

    #[async_trait]
    impl Sink for FailingSink {
        fn kind(&self) -> &'static str {
            "failing-sink"
        }

        async fn prepare(
            &self,
            _ctx: &Ctx,
            _schema: &TargetSchema,
            _mode: WriteMode,
        ) -> unbak_core::Result<StageHandle> {
            Ok(test_stage())
        }

        async fn write(
            &self,
            _ctx: &Ctx,
            _stage: &StageHandle,
            _part: &Partition,
            mut batches: SendableBatchStream,
        ) -> unbak_core::Result<PartitionWrite> {
            let _ = batches.next().await;
            Err(Error::transient("sink_write", self.err_msg))
        }

        async fn commit(
            &self,
            _ctx: &Ctx,
            _stage: StageHandle,
            _writes: Vec<PartitionWrite>,
        ) -> unbak_core::Result<CommitInfo> {
            Ok(CommitInfo {
                commit_id: "unused".to_owned(),
                partitions_committed: 0,
                total_rows: 0,
                total_bytes: 0,
            })
        }

        async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
            Ok(())
        }

        fn type_mapper(&self) -> &dyn TypeMapper {
            &self.mapper
        }
    }

    let runner = WorkerRunner::new(WorkerConfig::new("w-origin-test")).expect("runner");
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("run-origin-test"),
        budget,
        CancellationToken::new(),
    );
    let part = test_partition(0);
    let stage = test_stage();
    let noop_sink = ConfigurableSink::new(false);

    // 1. Source read failure -> FailureOrigin::Source + auth category.
    let src_fail = ConfigurableSource::new(SourceBehavior::Batches(vec![Err(Error::data(
        "read",
        "credential rejected (HTTP 401)",
    ))]));
    let err = runner
        .execute_partition(&ctx, &src_fail, &[], &noop_sink, &stage, &part)
        .await
        .expect_err("source failure");
    assert_eq!(err.failure_origin(), FailureOrigin::Source);
    assert_eq!(err.error_category(), "auth");
    assert_eq!(err.kind_label(), "auth");

    // 2. Transform policy key failure -> FailureOrigin::Policy + config category.
    let src_ok = ConfigurableSource::new(SourceBehavior::Batches(vec![Ok(test_batch(vec![1, 2]))]));
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(FailingKeyTransform)];
    let err = runner
        .execute_partition(&ctx, &src_ok, &transforms, &noop_sink, &stage, &part)
        .await
        .expect_err("policy key failure");
    assert_eq!(err.failure_origin(), FailureOrigin::Policy);
    assert_eq!(err.error_category(), "config");

    // 3. Sink write rate-limit failure -> FailureOrigin::Sink + rate_limit category.
    let src_ok2 =
        ConfigurableSource::new(SourceBehavior::Batches(vec![Ok(test_batch(vec![1, 2]))]));
    let sink_rl = FailingSink {
        mapper: StubMapper,
        err_msg: "HTTP 429 too many requests",
    };
    let err = runner
        .execute_partition(&ctx, &src_ok2, &[], &sink_rl, &stage, &part)
        .await
        .expect_err("sink rate-limit failure");
    assert_eq!(err.failure_origin(), FailureOrigin::Sink);
    assert_eq!(err.error_category(), "rate_limit");
    assert!(err.is_retryable());
}

#[tokio::test]
async fn execute_partition_enforces_ctx_budget_on_deid_template_transform() {
    use std::collections::BTreeMap;

    use arrow_array::StringArray;
    use unbak_core::{ColumnMeta, KeyProvider, SecretBytes, TableMeta};
    use unbak_deid::DeidTransform;
    use unbak_policy::{
        ClassificationLabel, ColumnPolicy, ColumnRule, EnvironmentTag, NullReferenceBehavior,
        PolicyCompiler, PolicySpec, PolicyState, TableMode, TablePolicy,
    };
    use unbak_types::NativeType;

    struct NoopKeyProvider;

    #[async_trait]
    impl KeyProvider for NoopKeyProvider {
        async fn get_key(&self, key_id: &str) -> unbak_core::Result<SecretBytes> {
            Err(Error::KeyNotFound {
                key_id: key_id.to_owned(),
            })
        }
    }

    let table_id = TableId::new("dbo", "template_budget");
    let table_meta = TableMeta {
        id: table_id.clone(),
        columns: vec![
            ColumnMeta {
                name: "seed".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("nvarchar"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "expanded".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("nvarchar"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
        ],
        primary_key: vec![],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };

    // Each row expands from 1 byte ("a") to 8_192 bytes via chained `replace` (well under the
    // 65_536-byte per-row cap), so 16 rows allocate ~128 KiB of template output string data.
    let expanded_rule = ColumnRule::Template {
        template: "{{ seed | replace: 'a', 'aaaaaaaaaaaaaaaa' | replace: 'a', 'aaaaaaaaaaaaaaaa' | replace: 'a', 'aaaaaaaaaaaaaaaa' | replace: 'a', 'aa' }}".to_owned(),
        preserve_nulls: false,
        on_null_reference: NullReferenceBehavior::Empty,
    };
    let spec = PolicySpec {
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
        id: "template-budget-test".to_owned(),
        version: 1,
        environment: EnvironmentTag::LowerEnv,
        state: PolicyState::Approved,
        tables: vec![TablePolicy {
            mode: TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new("seed", ColumnRule::Keep),
                ColumnPolicy::new("expanded", expanded_rule),
            ],
            row_rules: Vec::new(),
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
        }],
    };
    let classifications = BTreeMap::from([
        ("seed".to_owned(), ClassificationLabel::Public),
        ("expanded".to_owned(), ClassificationLabel::Public),
    ]);
    let compiled =
        PolicyCompiler::compile(&spec, &table_meta, &classifications).expect("compile plan");
    let keys = NoopKeyProvider;
    // Deliberately omit `.with_byte_budget(...)` to prove WorkerRunner enforces `ctx.budget()`.
    let deid: Arc<dyn Transform> = Arc::new(
        DeidTransform::from_plan(compiled, &keys)
            .await
            .expect("build DeidTransform"),
    );

    let schema = Arc::new(Schema::new(vec![
        Field::new("seed", DataType::Utf8, false),
        Field::new("expanded", DataType::Utf8, false),
    ]));
    let rows = 16usize;
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["a"; rows])),
            Arc::new(StringArray::from(vec!["x"; rows])),
        ],
    )
    .expect("batch");
    let raw_bytes = batch.get_array_memory_size();

    let proj = Projection::for_table(&table_id, vec!["seed".to_owned(), "expanded".to_owned()])
        .expect("proj");
    let part = Partition::new(
        "test-src",
        Selection::new(table_id.clone(), proj),
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: rows as u64,
        },
        None,
    );
    let stage = StageHandle {
        stage_id: "stage-template-budget".to_owned(),
        target_table: table_id,
        mode: WriteMode::Raw,
    };
    let runner = WorkerRunner::new(WorkerConfig::new("worker-template-budget")).expect("runner");

    // 1. Tight budget: fits the raw input batch, but cannot fit the ~128 KiB template output.
    let tight_budget = Arc::new(ByteBudget::new(raw_bytes + 4_096).expect("tight budget"));
    let tight_ctx = Ctx::new(
        RunId::new("run-template-tight"),
        Arc::clone(&tight_budget),
        CancellationToken::new(),
    );
    let src_tight = ConfigurableSource::new(SourceBehavior::Batches(vec![Ok(batch.clone())]));
    let sink_tight = ConfigurableSink::new(false);
    let err = runner
        .execute_partition(
            &tight_ctx,
            &src_tight,
            std::slice::from_ref(&deid),
            &sink_tight,
            &stage,
            &part,
        )
        .await
        .expect_err("tight budget must reject oversized template output");
    assert_eq!(err.failure_origin(), FailureOrigin::Policy);
    assert!(
        matches!(
            err,
            WorkerError::Stage {
                source: Error::BudgetExceeded { .. },
                ..
            }
        ),
        "expected BudgetExceeded stage error, got {err:?}"
    );
    assert_eq!(
        tight_budget.stats().in_use,
        0,
        "all ByteBudget permits must be released on failure"
    );

    // 2. Generous budget: succeeds and releases all permits cleanly.
    let wide_budget = Arc::new(ByteBudget::new(1024 * 1024).expect("wide budget"));
    let wide_ctx = Ctx::new(
        RunId::new("run-template-wide"),
        Arc::clone(&wide_budget),
        CancellationToken::new(),
    );
    let src_wide = ConfigurableSource::new(SourceBehavior::Batches(vec![Ok(batch)]));
    let sink_wide = ConfigurableSink::new(false);
    let report = runner
        .execute_partition(
            &wide_ctx,
            &src_wide,
            std::slice::from_ref(&deid),
            &sink_wide,
            &stage,
            &part,
        )
        .await
        .expect("wide budget must succeed");
    assert_eq!(report.stats.rows_out, rows as u64);
    assert!(wide_budget.stats().peak_in_use > raw_bytes);
    assert_eq!(wide_budget.stats().in_use, 0);
}
