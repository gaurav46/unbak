//! Integration tests for active partition cancellation on heartbeat lease loss, transient
//! heartbeat resilience, fatal auth fail-fast, bounded grace-period drop, shutdown propagation,
//! and end-to-end server `abort_run` revocation.

#![expect(clippy::expect_used)]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch};
use arrow_schema::{DataType, Field, Schema};
use async_trait::async_trait;
use futures::StreamExt;
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, CommitInfo, Ctx, Error, Partition, PartitionSpec, PartitionWrite,
    Projection, ReadMode, ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, Sink,
    Source, SourceCaps, StageHandle, TableId, TargetSchema, TypeMapper, WriteMode,
};
use unbak_server::auth::AuthUser;
use unbak_server::models::{
    AbortRunRequest, ApprovalDecisionRequest, CompleteDiscoveryJobRequest,
    CompleteDiscoveryJobResponse, CompleteProbeJobRequest, CreateConnectionRequest,
    CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest,
    DiscoveryJob, FailProbeJobRequest, LeasedDiscoveryJob, LeasedProbeJob, PartitionStatus,
    PartitionWriteManifest, PolicyDefinition, PolicyEnvironment, ProbeJob, ProbeStepResult,
    PushPartitionLogItem, PushPartitionLogsResponse, ReportedLineageEdge, Role, RunLogLevel,
    RunPartition, RunStatus, StartRunRequest, TargetMode,
};
use unbak_server::{AppState, InMemoryStore, MetadataStore, NewUser, build_router, secret_string};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::{
    DiscoveryLeaseClient, HttpLeaseClient, LoginRetryPolicy, PartitionLeaseClient,
    ProbeLeaseClient, Result as WorkerResult, WorkerConfig, WorkerError, WorkerRunner,
};
use uuid::Uuid;

fn mk_run_partition(partition_id: &str) -> RunPartition {
    RunPartition {
        id: Uuid::new_v4(),
        run_id: Uuid::new_v4(),
        partition_id: partition_id.to_owned(),
        table_schema: "dbo".to_owned(),
        table_name: "patients".to_owned(),
        spec: serde_json::json!({"kind": "range", "ordinal": 0}),
        status: PartitionStatus::Leased,
        lease_owner: Some("worker-test".to_owned()),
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
        memory_limit_bytes: None,
        stall_timeout_secs: None,
        rows_rejected: 0,
        rejection_reasons: std::collections::BTreeMap::new(),
        dead_letter_artifacts: Vec::new(),
        dead_letter_policy: None,
    }
}

fn mk_manifest(partition_id: String) -> PartitionWriteManifest {
    PartitionWriteManifest {
        partition_id,
        rows_in: 10,
        rows_out: 10,
        bytes_written: 128,
        artifact_ids: vec!["art-1".to_owned()],
        rows_rejected: 0,
        rejection_reasons: Default::default(),
        dead_letter_artifacts: Vec::new(),
    }
}

enum HeartbeatBehavior {
    Return(WorkerResult<()>),
    DelayThenReturn(Duration, WorkerResult<()>),
}

struct RecordedFailure {
    partition_row_id: Uuid,
    error_kind: String,
    error_detail: String,
    retryable: bool,
    failure_origin: Option<String>,
    error_category: Option<String>,
}

struct ScriptedLeaseClient {
    partitions: Mutex<VecDeque<RunPartition>>,
    heartbeats: Mutex<VecDeque<HeartbeatBehavior>>,
    heartbeat_calls: AtomicUsize,
    complete_calls: AtomicUsize,
    fail_calls: AtomicUsize,
    completed_ids: Mutex<Vec<Uuid>>,
    failed_ids: Mutex<Vec<Uuid>>,
    recorded_failures: Mutex<Vec<RecordedFailure>>,
    pushed_logs: Mutex<Vec<(Uuid, Vec<PushPartitionLogItem>)>>,
    on_heartbeat: Arc<Notify>,
}

impl ScriptedLeaseClient {
    fn new(partitions: Vec<RunPartition>, heartbeats: Vec<HeartbeatBehavior>) -> Self {
        Self {
            partitions: Mutex::new(VecDeque::from(partitions)),
            heartbeats: Mutex::new(VecDeque::from(heartbeats)),
            heartbeat_calls: AtomicUsize::new(0),
            complete_calls: AtomicUsize::new(0),
            fail_calls: AtomicUsize::new(0),
            completed_ids: Mutex::new(Vec::new()),
            failed_ids: Mutex::new(Vec::new()),
            recorded_failures: Mutex::new(Vec::new()),
            pushed_logs: Mutex::new(Vec::new()),
            on_heartbeat: Arc::new(Notify::new()),
        }
    }
}

impl PartitionLeaseClient for ScriptedLeaseClient {
    async fn lease_next(
        &self,
        _worker_id: &str,
        _run_id: Option<Uuid>,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<Option<RunPartition>> {
        Ok(self.partitions.lock().expect("lock").pop_front())
    }

    async fn heartbeat(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _lease_ttl_secs: i64,
        _checkpoint: Option<serde_json::Value>,
    ) -> WorkerResult<RunPartition> {
        self.heartbeat_calls.fetch_add(1, Ordering::SeqCst);
        let behavior = self
            .heartbeats
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or(HeartbeatBehavior::Return(Ok(())));
        let outcome = match behavior {
            HeartbeatBehavior::Return(res) => res,
            HeartbeatBehavior::DelayThenReturn(delay, res) => {
                tokio::time::sleep(delay).await;
                res
            }
        };
        self.on_heartbeat.notify_waiters();
        outcome.map(|()| {
            let mut part = mk_run_partition("hb");
            part.id = partition_row_id;
            part
        })
    }

    async fn complete_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _write_manifest: PartitionWriteManifest,
        _lineage_edges: Vec<ReportedLineageEdge>,
        _log_entries: Vec<PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.complete_calls.fetch_add(1, Ordering::SeqCst);
        self.completed_ids
            .lock()
            .expect("lock")
            .push(partition_row_id);
        let mut part = mk_run_partition("completed");
        part.id = partition_row_id;
        part.status = PartitionStatus::Completed;
        Ok(part)
    }

    async fn fail_with_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        _log_entries: Vec<PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.fail_calls.fetch_add(1, Ordering::SeqCst);
        self.failed_ids.lock().expect("lock").push(partition_row_id);
        self.recorded_failures
            .lock()
            .expect("lock")
            .push(RecordedFailure {
                partition_row_id,
                error_kind: error_kind.to_owned(),
                error_detail: error_detail.to_owned(),
                retryable,
                failure_origin: None,
                error_category: None,
            });
        let mut part = mk_run_partition("failed");
        part.id = partition_row_id;
        part.status = PartitionStatus::Failed;
        Ok(part)
    }

    async fn fail_with_classification(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        failure_origin: Option<&str>,
        error_category: Option<&str>,
        _log_entries: Vec<PushPartitionLogItem>,
    ) -> WorkerResult<RunPartition> {
        self.fail_calls.fetch_add(1, Ordering::SeqCst);
        self.failed_ids.lock().expect("lock").push(partition_row_id);
        self.recorded_failures
            .lock()
            .expect("lock")
            .push(RecordedFailure {
                partition_row_id,
                error_kind: error_kind.to_owned(),
                error_detail: error_detail.to_owned(),
                retryable,
                failure_origin: failure_origin.map(str::to_owned),
                error_category: error_category.map(str::to_owned),
            });
        let mut part = mk_run_partition("failed");
        part.id = partition_row_id;
        part.status = PartitionStatus::Failed;
        Ok(part)
    }

    async fn push_partition_logs(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        entries: Vec<PushPartitionLogItem>,
    ) -> WorkerResult<PushPartitionLogsResponse> {
        let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
        self.pushed_logs
            .lock()
            .expect("lock")
            .push((partition_row_id, entries));
        Ok(PushPartitionLogsResponse {
            accepted: count,
            truncated: false,
            total_retained: count,
        })
    }
}

impl DiscoveryLeaseClient for ScriptedLeaseClient {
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
        unreachable!("unused")
    }

    async fn complete_discovery(
        &self,
        _job_id: Uuid,
        _req: CompleteDiscoveryJobRequest,
    ) -> WorkerResult<CompleteDiscoveryJobResponse> {
        unreachable!("unused")
    }

    async fn fail_discovery(
        &self,
        _job_id: Uuid,
        _worker_id: &str,
        _error_detail: &str,
    ) -> WorkerResult<DiscoveryJob> {
        unreachable!("unused")
    }
}

impl ProbeLeaseClient for ScriptedLeaseClient {
    async fn lease_next_probe(
        &self,
        _worker_id: &str,
        _lease_ttl_secs: i64,
    ) -> WorkerResult<Option<LeasedProbeJob>> {
        Ok(None)
    }

    async fn report_probe_progress(
        &self,
        _job_id: Uuid,
        _worker_id: &str,
        _steps: Vec<ProbeStepResult>,
    ) -> WorkerResult<ProbeJob> {
        unreachable!("unused")
    }

    async fn complete_probe(
        &self,
        _job_id: Uuid,
        _req: CompleteProbeJobRequest,
    ) -> WorkerResult<ProbeJob> {
        unreachable!("unused")
    }

    async fn fail_probe(&self, _job_id: Uuid, _req: FailProbeJobRequest) -> WorkerResult<ProbeJob> {
        unreachable!("unused")
    }
}

struct SlowBatchSource {
    total_batches: usize,
    batch_delay: Duration,
    batches_emitted: Arc<AtomicUsize>,
    first_batch_notify: Arc<Notify>,
}

#[async_trait]
impl Source for SlowBatchSource {
    fn kind(&self) -> &'static str {
        "synthetic-slow"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        unreachable!("unused")
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        unreachable!("unused")
    }

    async fn plan(&self, _ctx: &Ctx, _selection: &Selection) -> unbak_core::Result<ReadPlan> {
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions: vec![],
            estimated_bytes: None,
            estimated_rows: None,
            warnings: vec![],
        })
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            ..SourceCaps::default()
        }
    }

    async fn read(
        &self,
        ctx: &Ctx,
        _partition: &Partition,
    ) -> unbak_core::Result<SendableBatchStream> {
        let total = self.total_batches;
        let delay = self.batch_delay;
        let emitted = Arc::clone(&self.batches_emitted);
        let first_notify = Arc::clone(&self.first_batch_notify);
        let cancel = ctx.cancel().clone();
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));

        let stream = futures::stream::unfold(0usize, move |idx| {
            let emitted = Arc::clone(&emitted);
            let first_notify = Arc::clone(&first_notify);
            let cancel = cancel.clone();
            let schema = Arc::clone(&schema);
            async move {
                if idx >= total {
                    return None;
                }
                if idx > 0 {
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => return Some((Err(Error::Cancelled), total)),
                        () = tokio::time::sleep(delay) => {}
                    }
                }
                if cancel.is_cancelled() {
                    return Some((Err(Error::Cancelled), total));
                }
                let batch = RecordBatch::try_new(
                    schema,
                    vec![Arc::new(Int64Array::from(vec![idx as i64]))],
                )
                .expect("record batch");
                let prev = emitted.fetch_add(1, Ordering::SeqCst);
                if prev == 0 {
                    first_notify.notify_waiters();
                }
                Some((Ok(batch), idx + 1))
            }
        });
        Ok(Box::pin(stream))
    }
}

struct StubMapper;
impl TypeMapper for StubMapper {
    fn kind(&self) -> &'static str {
        "synthetic-sink"
    }

    fn to_sink_ddl(
        &self,
        logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

struct CountingSink {
    mapper: StubMapper,
}

impl CountingSink {
    fn new() -> Self {
        Self { mapper: StubMapper }
    }
}

#[async_trait]
impl Sink for CountingSink {
    fn kind(&self) -> &'static str {
        "synthetic-sink"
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
        ctx: &Ctx,
        _stage: &StageHandle,
        partition: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut rows = 0u64;
        while let Some(item) = batches.next().await {
            if ctx.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let batch = item?;
            rows = rows.saturating_add(u64::try_from(batch.num_rows()).unwrap_or(0));
        }
        Ok(PartitionWrite {
            partition_id: partition.id,
            rows_written: rows,
            bytes_written: rows.saturating_mul(8),
            artifact_ids: vec![format!("art-{}", partition.id.to_hex())],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        _stage: StageHandle,
        _writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        unreachable!("unused")
    }

    async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

fn test_partition(schema: String, table: String) -> Partition {
    let table_id = TableId::new(schema, table);
    let proj = Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj");
    Partition::new(
        "synthetic-slow",
        Selection::new(table_id, proj),
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 1000,
        },
        None,
    )
}

fn test_stage(stage_id: &str) -> StageHandle {
    StageHandle {
        stage_id: stage_id.to_owned(),
        target_table: TableId::new("dbo", "patients"),
        mode: WriteMode::Raw,
    }
}

struct DropFlag(Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

#[test]
fn worker_config_validates_optional_heartbeat_interval() {
    // Default (None) uses lease_ttl_secs / 2.
    let default_runner = WorkerRunner::new(WorkerConfig::new("w-default")).expect("default");
    assert_eq!(
        default_runner.effective_heartbeat_interval(),
        Duration::from_secs(30)
    );

    // Shorter positive interval is accepted.
    let mut short_cfg = WorkerConfig::new("w-short");
    short_cfg.heartbeat_interval = Some(Duration::from_millis(50));
    let short_runner = WorkerRunner::new(short_cfg).expect("short heartbeat");
    assert_eq!(
        short_runner.effective_heartbeat_interval(),
        Duration::from_millis(50)
    );

    // Exact half-TTL boundary is accepted.
    let mut boundary_cfg = WorkerConfig::new("w-boundary");
    boundary_cfg.lease_ttl_secs = 20;
    boundary_cfg.heartbeat_interval = Some(Duration::from_secs(10));
    let boundary_runner = WorkerRunner::new(boundary_cfg).expect("half ttl boundary");
    assert_eq!(
        boundary_runner.effective_heartbeat_interval(),
        Duration::from_secs(10)
    );

    // Zero interval is rejected.
    let mut zero_cfg = WorkerConfig::new("w-zero");
    zero_cfg.heartbeat_interval = Some(Duration::ZERO);
    assert!(matches!(
        WorkerRunner::new(zero_cfg),
        Err(WorkerError::InvalidConfig(_))
    ));

    // Interval greater than half TTL is rejected.
    let mut too_long_cfg = WorkerConfig::new("w-too-long");
    too_long_cfg.lease_ttl_secs = 20;
    too_long_cfg.heartbeat_interval = Some(Duration::from_secs(11));
    assert!(matches!(
        WorkerRunner::new(too_long_cfg),
        Err(WorkerError::InvalidConfig(_))
    ));
}

#[tokio::test]
async fn lease_loss_409_and_404_cancels_active_partition_skips_complete_fail_and_resumes_polling() {
    for (status, detail) in [(409u16, "Conflict"), (404u16, "Not Found")] {
        let mut cfg = WorkerConfig::new("w-lease-loss");
        cfg.poll_interval = Duration::from_millis(5);
        cfg.heartbeat_interval = Some(Duration::from_millis(25));
        cfg.cancel_grace_period = Duration::from_secs(1);
        let runner = WorkerRunner::new(cfg).expect("runner");

        let aborted_part = mk_run_partition("part-aborted");
        let aborted_row_id = aborted_part.id;
        let healthy_part = mk_run_partition("part-healthy");
        let healthy_row_id = healthy_part.id;

        let client = ScriptedLeaseClient::new(
            vec![aborted_part, healthy_part],
            vec![HeartbeatBehavior::Return(Err(
                WorkerError::ControlPlaneLeaseLost {
                    context: "heartbeat",
                    status,
                    detail: detail.to_owned(),
                },
            ))],
        );

        let outer_cancel = CancellationToken::new();
        let part_cancelled_observed = Arc::new(AtomicBool::new(false));
        let part_cancelled_flag = Arc::clone(&part_cancelled_observed);

        let started = Instant::now();
        let completed = runner
            .run_lease_loop_with_checkpoints(
                &client,
                None,
                &outer_cancel,
                Some(1),
                move |part, part_cancel, _tracker, _budget| {
                    let flag = Arc::clone(&part_cancelled_flag);
                    async move {
                        if part.partition_id == "part-aborted" {
                            part_cancel.cancelled().await;
                            flag.store(true, Ordering::SeqCst);
                            Err(WorkerError::Core(Error::Cancelled))
                        } else {
                            assert!(
                                !part_cancel.is_cancelled(),
                                "healthy follow-up partition must receive a fresh uncancelled token"
                            );
                            Ok((mk_manifest(part.partition_id), vec![]))
                        }
                    }
                },
            )
            .await
            .expect("worker loop should survive lease loss and process healthy partition");

        assert!(
            started.elapsed() < Duration::from_secs(1),
            "lease-loss cancellation should unwind promptly within one heartbeat interval"
        );
        assert!(part_cancelled_observed.load(Ordering::SeqCst));
        assert!(
            !outer_cancel.is_cancelled(),
            "lease loss must cancel only the partition token, not the outer worker token"
        );
        assert_eq!(completed, 1);
        assert_eq!(client.complete_calls.load(Ordering::SeqCst), 1);
        assert_eq!(client.fail_calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            *client.completed_ids.lock().expect("lock"),
            vec![healthy_row_id]
        );
        assert!(client.failed_ids.lock().expect("lock").is_empty());

        let logs = client.pushed_logs.lock().expect("lock");
        let aborted_logs: Vec<_> = logs
            .iter()
            .filter(|(id, _)| *id == aborted_row_id)
            .flat_map(|(_, entries)| entries.iter())
            .collect();
        assert!(
            aborted_logs
                .iter()
                .any(|entry| entry.stage == "cancelled" && entry.level == RunLogLevel::Warn),
            "expected Warn cancelled log entry for aborted partition (HTTP {status}), got: {aborted_logs:?}"
        );
    }
}

#[tokio::test]
async fn transient_heartbeat_503_429_and_timeout_do_not_cancel_partition() {
    let mut cfg = WorkerConfig::new("w-transient-hb");
    cfg.poll_interval = Duration::from_millis(5);
    cfg.heartbeat_interval = Some(Duration::from_millis(20));
    let runner = WorkerRunner::new(cfg).expect("runner");

    let part = mk_run_partition("part-resilient");
    let part_row_id = part.id;
    let client = ScriptedLeaseClient::new(
        vec![part],
        vec![
            HeartbeatBehavior::Return(Err(WorkerError::ControlPlaneHttp {
                context: "heartbeat",
                detail: "unexpected HTTP status 503".to_owned(),
            })),
            HeartbeatBehavior::Return(Err(WorkerError::ControlPlaneHttp {
                context: "heartbeat",
                detail: "unexpected HTTP status 429".to_owned(),
            })),
            HeartbeatBehavior::DelayThenReturn(
                Duration::from_millis(30),
                Err(WorkerError::ControlPlaneHttp {
                    context: "heartbeat",
                    detail: "request timed out".to_owned(),
                }),
            ),
            HeartbeatBehavior::Return(Ok(())),
        ],
    );
    let hb_notify = Arc::clone(&client.on_heartbeat);

    let outer_cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &outer_cancel,
            Some(1),
            |part, part_cancel, _tracker, _budget| {
            let notify = Arc::clone(&hb_notify);
            async move {
                // Wait for all 4 heartbeats (503, 429, timeout, 200 OK) while asserting the
                // partition token is never cancelled.
                for _ in 0..4 {
                    tokio::select! {
                        () = part_cancel.cancelled() => {
                            panic!("transient heartbeat failure must never cancel active partition");
                        }
                        () = notify.notified() => {}
                    }
                    assert!(!part_cancel.is_cancelled());
                }
                Ok((mk_manifest(part.partition_id), vec![]))
            }
        })
        .await
        .expect("worker should survive transient heartbeat errors and complete partition");

    assert_eq!(completed, 1);
    assert!(client.heartbeat_calls.load(Ordering::SeqCst) >= 4);
    assert_eq!(client.complete_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        *client.completed_ids.lock().expect("lock"),
        vec![part_row_id]
    );
}

#[tokio::test]
async fn fatal_auth_on_heartbeat_cancels_partition_and_exits_fail_fast() {
    for (status, detail) in [(401u16, "Unauthorized"), (403u16, "Forbidden")] {
        let mut cfg = WorkerConfig::new("w-hb-auth");
        cfg.poll_interval = Duration::from_millis(5);
        cfg.heartbeat_interval = Some(Duration::from_millis(20));
        cfg.cancel_grace_period = Duration::from_secs(1);
        let runner = WorkerRunner::new(cfg).expect("runner");

        let client = ScriptedLeaseClient::new(
            vec![
                mk_run_partition("part-auth-1"),
                mk_run_partition("part-auth-2"),
            ],
            vec![HeartbeatBehavior::Return(Err(
                WorkerError::ControlPlaneAuth {
                    context: "heartbeat",
                    status,
                    detail: detail.to_owned(),
                },
            ))],
        );

        let cancel = CancellationToken::new();
        let observed_cancel = Arc::new(AtomicBool::new(false));
        let observed_cancel_clone = Arc::clone(&observed_cancel);

        let err = runner
            .run_lease_loop_with_checkpoints(
                &client,
                None,
                &cancel,
                Some(5),
                move |_part, part_cancel, _tracker, _budget| {
                    let flag = Arc::clone(&observed_cancel_clone);
                    async move {
                        part_cancel.cancelled().await;
                        flag.store(true, Ordering::SeqCst);
                        Err(WorkerError::Core(Error::Cancelled))
                    }
                },
            )
            .await
            .expect_err("fatal auth on heartbeat must exit worker loop immediately");

        assert!(matches!(
            err,
            WorkerError::ControlPlaneAuth {
                context: "heartbeat",
                status: s,
                ..
            } if s == status
        ));
        assert!(observed_cancel.load(Ordering::SeqCst));
        assert_eq!(client.complete_calls.load(Ordering::SeqCst), 0);
        assert_eq!(client.fail_calls.load(Ordering::SeqCst), 0);
        // Second queued partition must never be leased after fatal auth exit.
        assert_eq!(client.partitions.lock().expect("lock").len(), 1);
    }
}

#[tokio::test]
async fn uncooperative_executor_is_dropped_after_bounded_grace_period() {
    let mut cfg = WorkerConfig::new("w-grace-drop");
    cfg.poll_interval = Duration::from_millis(5);
    cfg.heartbeat_interval = Some(Duration::from_millis(20));
    cfg.cancel_grace_period = Duration::from_millis(60);
    let runner = WorkerRunner::new(cfg).expect("runner");

    let stuck_part = mk_run_partition("part-stuck");
    let stuck_row_id = stuck_part.id;
    let healthy_part = mk_run_partition("part-after-drop");
    let healthy_row_id = healthy_part.id;

    let client = ScriptedLeaseClient::new(
        vec![stuck_part, healthy_part],
        vec![HeartbeatBehavior::Return(Err(
            WorkerError::ControlPlaneLeaseLost {
                context: "heartbeat",
                status: 409,
                detail: "Conflict".to_owned(),
            },
        ))],
    );

    let dropped = Arc::new(AtomicBool::new(false));
    let dropped_clone = Arc::clone(&dropped);
    let outer_cancel = CancellationToken::new();

    let started = Instant::now();
    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &outer_cancel,
            Some(1),
            move |part, _part_cancel, _tracker, _budget| {
                let dropped_flag = Arc::clone(&dropped_clone);
                async move {
                    if part.partition_id == "part-stuck" {
                        let _guard = DropFlag(dropped_flag);
                        // Ignore cancellation token completely; runner must drop this future
                        // once `cancel_grace_period` expires.
                        std::future::pending::<()>().await;
                        unreachable!()
                    } else {
                        Ok((mk_manifest(part.partition_id), vec![]))
                    }
                }
            },
        )
        .await
        .expect("worker should drop stuck future and complete next partition");

    assert!(
        dropped.load(Ordering::SeqCst),
        "stuck future must be dropped"
    );
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "stuck future should be dropped promptly after grace period"
    );
    assert_eq!(completed, 1);
    assert_eq!(client.complete_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        *client.completed_ids.lock().expect("lock"),
        vec![healthy_row_id]
    );

    let logs = client.pushed_logs.lock().expect("lock");
    let stuck_logs: Vec<_> = logs
        .iter()
        .filter(|(id, _)| *id == stuck_row_id)
        .flat_map(|(_, entries)| entries.iter())
        .collect();
    assert!(
        stuck_logs
            .iter()
            .any(|entry| entry.stage == "cancelled" && entry.message.contains("grace period")),
        "expected cancelled log mentioning grace period drop, got: {stuck_logs:?}"
    );
}

#[tokio::test]
async fn outer_shutdown_token_cancels_active_partition_and_exits_cleanly() {
    let mut cfg = WorkerConfig::new("w-shutdown");
    cfg.poll_interval = Duration::from_millis(5);
    cfg.heartbeat_interval = Some(Duration::from_secs(10));
    let runner = WorkerRunner::new(cfg).expect("runner");

    let part = mk_run_partition("part-shutdown");
    let part_row_id = part.id;
    let client = ScriptedLeaseClient::new(vec![part], vec![]);

    let batches_emitted = Arc::new(AtomicUsize::new(0));
    let first_batch_notify = Arc::new(Notify::new());
    let source = Arc::new(SlowBatchSource {
        total_batches: 500,
        batch_delay: Duration::from_millis(25),
        batches_emitted: Arc::clone(&batches_emitted),
        first_batch_notify: Arc::clone(&first_batch_notify),
    });
    let sink = Arc::new(CountingSink::new());

    let outer_cancel = CancellationToken::new();
    let cancel_trigger = outer_cancel.clone();
    let notify_for_shutdown = Arc::clone(&first_batch_notify);
    tokio::spawn(async move {
        notify_for_shutdown.notified().await;
        cancel_trigger.cancel();
    });

    let runner_for_exec = runner.clone();
    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &outer_cancel,
            Some(1),
            move |leased, part_cancel, _tracker, _budget| {
                let runner = runner_for_exec.clone();
                let source = Arc::clone(&source);
                let sink = Arc::clone(&sink);
                async move {
                    let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
                    let ctx = Ctx::new(RunId::new(leased.run_id.to_string()), budget, part_cancel);
                    let partition = test_partition(leased.table_schema, leased.table_name);
                    let stage = test_stage("stage-shutdown");
                    let report = runner
                        .execute_partition(
                            &ctx,
                            source.as_ref(),
                            &[],
                            sink.as_ref(),
                            &stage,
                            &partition,
                        )
                        .await?;
                    Ok((
                        PartitionWriteManifest {
                            partition_id: leased.partition_id,
                            rows_in: report.stats.rows_in,
                            rows_out: report.stats.rows_out,
                            bytes_written: report.stats.bytes_written,
                            artifact_ids: report.write.artifact_ids,
                            rows_rejected: 0,
                            rejection_reasons: Default::default(),
                            dead_letter_artifacts: Vec::new(),
                        },
                        report.lineage,
                    ))
                }
            },
        )
        .await
        .expect("outer shutdown should unwind cleanly");

    assert_eq!(completed, 0);
    assert!(batches_emitted.load(Ordering::SeqCst) >= 1);
    assert!(
        batches_emitted.load(Ordering::SeqCst) < 50,
        "source reads must stop promptly on outer shutdown cancellation"
    );
    assert_eq!(client.complete_calls.load(Ordering::SeqCst), 0);
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 0);

    let logs = client.pushed_logs.lock().expect("lock");
    let part_logs: Vec<_> = logs
        .iter()
        .filter(|(id, _)| *id == part_row_id)
        .flat_map(|(_, entries)| entries.iter())
        .collect();
    assert!(
        part_logs
            .iter()
            .any(|entry| entry.stage == "cancelled" && entry.level == RunLogLevel::Warn),
        "expected cancelled log entry on outer shutdown, got: {part_logs:?}"
    );
}

#[tokio::test]
async fn server_abort_run_revokes_lease_and_stops_active_worker_source_reads() {
    let store = Arc::new(InMemoryStore::new());
    let operator_pw = "synthetic-abort-e2e-pass-123!";
    let operator_hash = store
        .argon2_limiter()
        .hash_password_async(secret_string(operator_pw))
        .await
        .expect("hash password");
    let operator_profile = store
        .create_user(NewUser {
            username: "abort-operator".to_owned(),
            display_name: "Abort Operator".to_owned(),
            password_hash: operator_hash,
            roles: vec![Role::Admin, Role::Operator],
        })
        .await
        .expect("create operator");
    let operator = AuthUser::interactive(operator_profile);

    let approver_hash = store
        .argon2_limiter()
        .hash_password_async(secret_string("synthetic-approver-pass-123!"))
        .await
        .expect("hash approver password");
    let approver_profile = store
        .create_user(NewUser {
            username: "abort-approver".to_owned(),
            display_name: "Abort Approver".to_owned(),
            password_hash: approver_hash,
            roles: vec![Role::Approver],
        })
        .await
        .expect("create approver");
    let approver = AuthUser::interactive(approver_profile);

    let conn = store
        .create_connection(
            &operator,
            CreateConnectionRequest {
                name: "abort-src".to_owned(),
                kind: "mssql_bak".to_owned(),
                config: serde_json::json!({ "backup_path": "/tmp/synthetic-abort.bak" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("create connection");

    let sink_rec = store
        .create_sink(
            &operator,
            CreateSinkRequest {
                name: "abort-sink".to_owned(),
                kind: "clickhouse".to_owned(),
                config: serde_json::json!({ "url": "http://127.0.0.1:8123", "database": "test" }),
                object_store_url: None,
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("create sink");

    let policy = store
        .create_policy(
            &operator,
            CreatePolicyRequest {
                name: "abort-policy".to_owned(),
                description: "abort e2e".to_owned(),
                connection_id: conn.id,
                sink_id: sink_rec.id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Raw,
            },
        )
        .await
        .expect("create policy");

    let definition: PolicyDefinition = serde_json::from_value(serde_json::json!({
        "tables": [{
            "schema_name": "dbo",
            "table_name": "patients",
            "columns": [
                { "column": "id", "action": "keep", "classification": "public" }
            ],
            "row_rules": []
        }]
    }))
    .expect("policy definition");
    let ver = store
        .create_policy_version(
            &operator,
            policy.id,
            CreatePolicyVersionRequest {
                definition,
                override_patch: None,
            },
        )
        .await
        .expect("create policy version");
    store
        .submit_policy_version(&operator, policy.id, ver.version)
        .await
        .expect("submit policy");
    store
        .approve_policy_version(
            &approver,
            policy.id,
            ver.version,
            ApprovalDecisionRequest {
                comment: "approved for abort e2e".to_owned(),
            },
        )
        .await
        .expect("approve policy");

    let pipeline = store
        .create_pipeline(
            &operator,
            CreatePipelineRequest {
                name: "abort-pipeline".to_owned(),
                connection_id: conn.id,
                sink_id: sink_rec.id,
                policy_id: policy.id,
                policy_version: ver.version,
                target_mode: TargetMode::Raw,
                schedule_cron: None,
                schedule_timezone: None,
                schedules: None,
                drift_policy: None,
                pre_run_freshness_check_enabled: None,
                pre_run_freshness_limit_secs: None,
                backfill_new_columns: false,
                post_job_scripts: Vec::new(),
                retry_max_attempts: None,
                retry_initial_delay_secs: None,
                retry_max_delay_secs: None,
                retry_backoff_multiplier: None,
                destination_namespace_mode: None,
                destination_namespace_format: None,
                destination_table_prefix: None,
                include_destination_metadata_columns: false,
                dead_letter_policy: None,
                tag_ids: Vec::new(),
                max_concurrent_partitions: None,
                run_timeout_secs: None,
                partition_timeout_secs: None,
                stall_timeout_secs: None,
                memory_limit_bytes: None,
                worker_zone: None,
            },
        )
        .await
        .expect("create pipeline");

    let run = store
        .start_run(
            &operator,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(1),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");

    let dyn_store: Arc<dyn MetadataStore> = Arc::clone(&store) as Arc<dyn MetadataStore>;
    let app = build_router(AppState::new(dyn_store));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = HttpLeaseClient::with_credentials_and_policy(
        format!("http://{addr}"),
        "abort-operator",
        unbak_core::Sensitive::new(unbak_core::Zeroizing::new(operator_pw.to_owned())),
        LoginRetryPolicy::default(),
        CancellationToken::new(),
    )
    .await
    .expect("worker login");

    let mut cfg = WorkerConfig::new("worker-abort-e2e");
    cfg.poll_interval = Duration::from_millis(10);
    cfg.heartbeat_interval = Some(Duration::from_millis(50));
    let runner = WorkerRunner::new(cfg).expect("runner");

    let batches_emitted = Arc::new(AtomicUsize::new(0));
    let first_batch_notify = Arc::new(Notify::new());
    let source = Arc::new(SlowBatchSource {
        total_batches: 400, // 400 * 25ms = 10s if not cancelled
        batch_delay: Duration::from_millis(25),
        batches_emitted: Arc::clone(&batches_emitted),
        first_batch_notify: Arc::clone(&first_batch_notify),
    });
    let sink = Arc::new(CountingSink::new());

    let abort_store = Arc::clone(&store);
    let abort_operator = operator.clone();
    let abort_run_id = run.id;
    let notify_for_abort = Arc::clone(&first_batch_notify);
    let abort_task = tokio::spawn(async move {
        notify_for_abort.notified().await;
        let aborted_at = Instant::now();
        abort_store
            .abort_run(
                &abort_operator,
                abort_run_id,
                AbortRunRequest {
                    reason: "operator aborted runaway pipeline".to_owned(),
                },
            )
            .await
            .expect("abort_run");
        aborted_at
    });

    let runner_for_exec = runner.clone();
    let cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            Some(run.id),
            &cancel,
            Some(1),
            move |leased, part_cancel, _tracker, _budget| {
                let runner = runner_for_exec.clone();
                let source = Arc::clone(&source);
                let sink = Arc::clone(&sink);
                async move {
                    let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
                    let ctx = Ctx::new(RunId::new(leased.run_id.to_string()), budget, part_cancel);
                    let partition = test_partition(leased.table_schema, leased.table_name);
                    let stage = test_stage("stage-abort");
                    let report = runner
                        .execute_partition(
                            &ctx,
                            source.as_ref(),
                            &[],
                            sink.as_ref(),
                            &stage,
                            &partition,
                        )
                        .await?;
                    Ok((
                        PartitionWriteManifest {
                            partition_id: leased.partition_id,
                            rows_in: report.stats.rows_in,
                            rows_out: report.stats.rows_out,
                            bytes_written: report.stats.bytes_written,
                            artifact_ids: report.write.artifact_ids,
                            rows_rejected: 0,
                            rejection_reasons: Default::default(),
                            dead_letter_artifacts: Vec::new(),
                        },
                        report.lineage,
                    ))
                }
            },
        )
        .await
        .expect("worker loop should unwind cancelled partition and return to polling");

    let aborted_at = abort_task.await.expect("abort task join");
    let stop_latency = aborted_at.elapsed();

    assert_eq!(completed, 0, "aborted partition must never complete");
    assert!(
        stop_latency < Duration::from_secs(1),
        "worker should detect lease loss and exit within one heartbeat interval, took {stop_latency:?}"
    );
    let emitted = batches_emitted.load(Ordering::SeqCst);
    assert!(emitted >= 1, "worker should have started reading batches");
    assert!(
        emitted < 40,
        "source reads must stop promptly after abort_run (emitted {emitted} batches)"
    );

    let refreshed_run = store.get_run(run.id).await.expect("get run");
    assert_eq!(refreshed_run.status, RunStatus::Aborted);
    assert_eq!(refreshed_run.partitions.len(), 1);
    assert_ne!(
        refreshed_run.partitions[0].status,
        PartitionStatus::Completed
    );
    assert_ne!(refreshed_run.partitions[0].status, PartitionStatus::Failed);
    assert!(refreshed_run.partitions[0].write_manifest.is_none());

    server_task.abort();
}

#[tokio::test]
async fn stall_timeout_cancels_stalled_source_read_and_reports_retryable_source_failure() {
    let part = mk_run_partition("part-stall-source");
    let row_id = part.id;
    let client = ScriptedLeaseClient::new(vec![part], vec![]);

    let mut cfg = WorkerConfig::new("worker-stall-source");
    cfg.heartbeat_interval = Some(Duration::from_millis(25));
    cfg.stall_timeout = Some(Duration::from_millis(80));
    cfg.poll_interval = Duration::from_millis(10);
    let runner = WorkerRunner::new(cfg).expect("runner");

    let saw_cancel = Arc::new(AtomicBool::new(false));
    let saw_cancel_exec = Arc::clone(&saw_cancel);
    let cancel = CancellationToken::new();

    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &cancel,
            Some(1),
            move |_leased, part_cancel, _tracker, _budget| {
                let saw_cancel = Arc::clone(&saw_cancel_exec);
                async move {
                    part_cancel.cancelled().await;
                    saw_cancel.store(true, Ordering::SeqCst);
                    Err(WorkerError::Core(Error::Cancelled))
                }
            },
        )
        .await
        .expect("loop should report stall failure cleanly");

    assert_eq!(completed, 0);
    assert!(saw_cancel.load(Ordering::SeqCst));
    assert_eq!(client.complete_calls.load(Ordering::SeqCst), 0);
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 1);

    let failures = client.recorded_failures.lock().expect("lock");
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].partition_row_id, row_id);
    assert!(failures[0].retryable);
    assert_eq!(failures[0].error_kind, "transient");
    assert_eq!(failures[0].failure_origin.as_deref(), Some("source"));
    assert_eq!(failures[0].error_category.as_deref(), Some("transient"));
    assert!(failures[0].error_detail.contains("source read"));
}

#[tokio::test]
async fn stall_timeout_cancels_stalled_sink_write_and_reports_retryable_sink_failure() {
    let part = mk_run_partition("part-stall-sink");
    let row_id = part.id;
    let client = ScriptedLeaseClient::new(vec![part], vec![]);

    let mut cfg = WorkerConfig::new("worker-stall-sink");
    cfg.heartbeat_interval = Some(Duration::from_millis(25));
    cfg.stall_timeout = Some(Duration::from_millis(80));
    cfg.poll_interval = Duration::from_millis(10);
    let runner = WorkerRunner::new(cfg).expect("runner");

    let saw_cancel = Arc::new(AtomicBool::new(false));
    let saw_cancel_exec = Arc::clone(&saw_cancel);
    let cancel = CancellationToken::new();

    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &cancel,
            Some(1),
            move |_leased, part_cancel, tracker, _budget| {
                let saw_cancel = Arc::clone(&saw_cancel_exec);
                async move {
                    // Simulate source batch read and forward to sink, then sink stalls before flush.
                    tracker.record_source_batch_read(42, 2048);
                    tracker.commit_source_batch_to_sink(42);
                    part_cancel.cancelled().await;
                    saw_cancel.store(true, Ordering::SeqCst);
                    Err(WorkerError::Core(Error::Cancelled))
                }
            },
        )
        .await
        .expect("loop should report sink stall failure cleanly");

    assert_eq!(completed, 0);
    assert!(saw_cancel.load(Ordering::SeqCst));
    assert_eq!(client.complete_calls.load(Ordering::SeqCst), 0);
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 1);

    let failures = client.recorded_failures.lock().expect("lock");
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].partition_row_id, row_id);
    assert!(failures[0].retryable);
    assert_eq!(failures[0].error_kind, "transient");
    assert_eq!(failures[0].failure_origin.as_deref(), Some("sink"));
    assert_eq!(failures[0].error_category.as_deref(), Some("transient"));
    assert!(failures[0].error_detail.contains("sink write"));
}

#[tokio::test]
async fn stall_timeout_resets_on_steady_data_plane_progress_and_completes() {
    let part = mk_run_partition("part-steady-progress");
    let client = ScriptedLeaseClient::new(vec![part], vec![]);

    let mut cfg = WorkerConfig::new("worker-steady");
    cfg.heartbeat_interval = Some(Duration::from_millis(25));
    cfg.stall_timeout = Some(Duration::from_millis(90));
    cfg.poll_interval = Duration::from_millis(10);
    let runner = WorkerRunner::new(cfg).expect("runner");

    let cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &cancel,
            Some(1),
            move |leased, part_cancel, tracker, _budget| async move {
                // Total duration (~210ms) exceeds the 90ms stall timeout, but steady progress
                // resets the stall timer on each heartbeat tick.
                for idx in 0..6u64 {
                    tokio::select! {
                        () = part_cancel.cancelled() => {
                            return Err(WorkerError::Core(Error::Cancelled));
                        }
                        () = tokio::time::sleep(Duration::from_millis(35)) => {
                            tracker.record_source_batch_read(10, 512);
                            tracker.commit_source_batch_to_sink(10);
                            tracker.record_sink_flush(10, 256, format!("art-{idx}"));
                        }
                    }
                }
                Ok((mk_manifest(leased.partition_id), Vec::new()))
            },
        )
        .await
        .expect("steady progress partition should complete");

    assert_eq!(completed, 1);
    assert_eq!(client.complete_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 0);
    assert!(client.heartbeat_calls.load(Ordering::SeqCst) >= 2);
}

#[tokio::test]
async fn stall_timeout_disabled_does_not_cancel_idle_partition() {
    let part = mk_run_partition("part-stall-disabled");
    let client = ScriptedLeaseClient::new(vec![part], vec![]);

    let mut cfg = WorkerConfig::new("worker-stall-disabled");
    cfg.heartbeat_interval = Some(Duration::from_millis(25));
    cfg.stall_timeout = None;
    cfg.poll_interval = Duration::from_millis(10);
    let runner = WorkerRunner::new(cfg).expect("runner");

    let cancel = CancellationToken::new();
    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &cancel,
            Some(1),
            move |leased, part_cancel, _tracker, _budget| async move {
                tokio::select! {
                    () = part_cancel.cancelled() => {
                        Err(WorkerError::Core(Error::Cancelled))
                    }
                    () = tokio::time::sleep(Duration::from_millis(140)) => {
                        Ok((mk_manifest(leased.partition_id), Vec::new()))
                    }
                }
            },
        )
        .await
        .expect("disabled stall timeout must not cancel idle partition");

    assert_eq!(completed, 1);
    assert_eq!(client.complete_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 0);
    assert!(client.heartbeat_calls.load(Ordering::SeqCst) >= 2);
}

#[tokio::test]
async fn stall_timeout_drops_unresponsive_executor_and_still_reports_retryable_failure() {
    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let part = mk_run_partition("part-stall-unresponsive");
    let row_id = part.id;
    let client = ScriptedLeaseClient::new(vec![part], vec![]);

    let mut cfg = WorkerConfig::new("worker-stall-unresponsive");
    cfg.heartbeat_interval = Some(Duration::from_millis(25));
    cfg.stall_timeout = Some(Duration::from_millis(70));
    cfg.cancel_grace_period = Duration::from_millis(50);
    cfg.poll_interval = Duration::from_millis(10);
    let runner = WorkerRunner::new(cfg).expect("runner");

    let dropped = Arc::new(AtomicBool::new(false));
    let dropped_exec = Arc::clone(&dropped);
    let cancel = CancellationToken::new();

    let completed = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &cancel,
            Some(1),
            move |_leased, _part_cancel, _tracker, _budget| {
                let _guard = DropFlag(Arc::clone(&dropped_exec));
                async move {
                    let _keep = _guard;
                    std::future::pending::<
                        WorkerResult<(PartitionWriteManifest, Vec<ReportedLineageEdge>)>,
                    >()
                    .await
                }
            },
        )
        .await
        .expect("loop should drop unresponsive executor and report stall failure");

    assert_eq!(completed, 0);
    assert!(
        dropped.load(Ordering::SeqCst),
        "stalled future must be dropped after grace period"
    );
    assert_eq!(client.fail_calls.load(Ordering::SeqCst), 1);

    let failures = client.recorded_failures.lock().expect("lock");
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].partition_row_id, row_id);
    assert!(failures[0].retryable);
    assert_eq!(failures[0].failure_origin.as_deref(), Some("source"));
}
