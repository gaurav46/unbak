//! Thorough tests for `WorkerRunner` config validation, error handling, mid-stream cancellation,
//! budget enforcement, early sink drop, worker panic recovery + sink abort, and `run_lease_loop`.

#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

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
    PartitionStatus, PartitionWriteManifest, ReportedLineageEdge, RunPartition,
};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::{
    PartitionLeaseClient, Result as WorkerResult, WorkerConfig, WorkerError, WorkerRunner,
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
    assert!(matches!(err, WorkerError::Core(Error::Transient { .. })));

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
    assert!(matches!(err, WorkerError::Core(Error::InvalidInput { .. })));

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
    assert!(matches!(err, WorkerError::Core(Error::InvalidInput { .. })));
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
        attempts: 1,
        max_attempts: 3,
        checkpoint: None,
        write_manifest: None,
        error_kind: None,
        error_detail: None,
    }
}

#[async_trait]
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

    async fn complete(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _write_manifest: PartitionWriteManifest,
        _lineage_edges: Vec<ReportedLineageEdge>,
    ) -> WorkerResult<RunPartition> {
        self.completions.fetch_add(1, Ordering::SeqCst);
        let mut p = mk_run_partition("done");
        p.id = partition_row_id;
        p.status = PartitionStatus::Completed;
        Ok(p)
    }

    async fn fail(
        &self,
        partition_row_id: Uuid,
        _worker_id: &str,
        _error_kind: &str,
        _error_detail: &str,
        _retryable: bool,
    ) -> WorkerResult<RunPartition> {
        self.failures.fetch_add(1, Ordering::SeqCst);
        let mut p = mk_run_partition("failed");
        p.id = partition_row_id;
        p.status = PartitionStatus::Pending;
        Ok(p)
    }
}

#[tokio::test]
async fn run_lease_loop_executes_completes_fails_and_observes_idle_limit_and_cancel() {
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
        .run_lease_loop(&client, None, &cancel, Some(2), |part| async move {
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
        })
        .await
        .expect("lease loop");

    assert_eq!(completed, 1);
    assert_eq!(client.heartbeats.load(Ordering::SeqCst), 2);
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
        .run_lease_loop(&empty_client, None, &cancel2, None, |_part| async move {
            unreachable!("no partitions")
        })
        .await
        .expect("cancelled idle loop");
    assert_eq!(completed2, 0);
}

#[tokio::test]
async fn execute_partition_with_clickhouse_sink_and_tight_budget_completes_without_deadlock() {
    use sink_clickhouse::{ClickHouseConfig, ClickHouseSink};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // Lightweight local mock ClickHouse HTTP server accepting arbitrary POSTs.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let post_count = Arc::new(AtomicUsize::new(0));
    let shutdown = CancellationToken::new();
    let posts_clone = Arc::clone(&post_count);
    let cancel_srv = shutdown.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = cancel_srv.cancelled() => break,
                res = listener.accept() => {
                    let Ok((mut stream, _)) = res else { break };
                    let posts = Arc::clone(&posts_clone);
                    tokio::spawn(async move {
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 4096];
                        let header_end = loop {
                            let Ok(n) = stream.read(&mut tmp).await else { return };
                            if n == 0 {
                                return;
                            }
                            buf.extend_from_slice(&tmp[..n]);
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break pos;
                            }
                        };
                        let header_str = std::str::from_utf8(&buf[..header_end]).unwrap_or("");
                        let content_length: usize = header_str
                            .split("\r\n")
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.trim()
                                    .eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse().ok())?
                            })
                            .unwrap_or(0);
                        let body_start = header_end + 4;
                        while buf.len() < body_start + content_length {
                            let Ok(n) = stream.read(&mut tmp).await else { return };
                            if n == 0 {
                                break;
                            }
                            buf.extend_from_slice(&tmp[..n]);
                        }
                        posts.fetch_add(1, Ordering::SeqCst);
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        let _ = stream.shutdown().await;
                    });
                }
            }
        }
    });

    // 20 batches of 256 Int64 rows (~2 KiB each). Give the shared worker ByteBudget 12 KiB with
    // channel_capacity = 4 (up to 8 KiB queued in the channel + 4 KiB left for the sink, while
    // flush_threshold = 6 KiB) so the producer channel and ClickHouseSink::write heavily contend
    // on the same ByteBudget and exercise the flush-before-wait deadlock-avoidance path.
    let batches: Vec<unbak_core::Result<RecordBatch>> = (0..20)
        .map(|i| {
            let start = i * 256;
            Ok(test_batch((start..start + 256).collect()))
        })
        .collect();
    let source = ConfigurableSource::new(SourceBehavior::Batches(batches));
    let sink = ClickHouseSink::new(ClickHouseConfig::new(format!("http://{addr}"), "default"))
        .expect("sink");

    let tight_budget_bytes = 12 * 1024;
    let mut cfg = WorkerConfig::new("w-tight-ch");
    cfg.byte_budget_bytes = tight_budget_bytes;
    cfg.channel_capacity = 4;
    let runner = WorkerRunner::new(cfg).expect("runner");

    let budget = Arc::new(ByteBudget::new(tight_budget_bytes).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("run-tight-worker"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let stage = StageHandle {
        stage_id: "__unbak_stage_run_tight_worker_patients".to_owned(),
        target_table: TableId::new("dbo", "patients"),
        mode: WriteMode::Raw,
    };
    let part = test_partition(0);

    let report = tokio::time::timeout(
        Duration::from_secs(10),
        runner.execute_partition(&ctx, &source, &[], &sink, &stage, &part),
    )
    .await
    .expect("tight-budget worker execution must not deadlock")
    .expect("execute_partition");

    shutdown.cancel();

    assert_eq!(report.write.rows_written, 20 * 256);
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use <= tight_budget_bytes);
    // With 8 KiB budget (flush threshold = 4 KiB) and ~2 KiB blocks, multiple batches still
    // coalesce per HTTP POST (< 20 requests).
    let posts = post_count.load(Ordering::SeqCst);
    assert!(
        posts > 0 && posts < 20,
        "expected coalesced posts < 20, got {posts}"
    );
}
