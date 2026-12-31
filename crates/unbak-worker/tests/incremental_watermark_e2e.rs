//! End-to-end tests for `TableMode::Incremental` watermark pushdown, delta filtering,
//! pre-transform source watermark tracking, failure safety, and watermark reset in `unbak-worker`.

#![expect(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use arrow_array::{Int64Array, RecordBatch, TimestampMicrosecondArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Error, KeyProvider, Partition, PartitionSpec,
    PartitionWrite, ReadMode, ReadPlan, RunId, SampleRequest, SecretBytes, Selection,
    SendableBatchStream, Sink, Source, SourceCaps, StageHandle, TableId, TableMeta, TargetSchema,
    Transform, TypeMapper, WriteMode,
};
use unbak_deid::DeidTransform;
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    IncrementalTableConfig, IncrementalWriteStrategy, PolicyCompiler, PolicySpec, PolicyState,
    TableMode, TablePolicy,
};
use unbak_types::{LogicalType, NativeType, TypeError};
use unbak_worker::{
    DEFAULT_KEPT_KEY_MEMORY_BUDGET, InMemoryWatermarkStore, WatermarkStore, WorkerRunner,
};
use uuid::Uuid;

struct StaticKeyProvider;

#[async_trait]
impl KeyProvider for StaticKeyProvider {
    async fn get_key(&self, _name: &str) -> unbak_core::Result<SecretBytes> {
        Ok(SecretBytes::new(vec![0x42u8; 32]))
    }
}

struct RecordingSource {
    catalog: Catalog,
    batch: Mutex<RecordBatch>,
    seen_predicates: Arc<Mutex<Vec<Option<String>>>>,
}

#[async_trait]
impl Source for RecordingSource {
    fn kind(&self) -> &'static str {
        "recording-inc"
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            predicate_pushdown: true,
            ..SourceCaps::default()
        }
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(self.catalog.clone())
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        let batch = self.batch.lock().unwrap().clone();
        Ok(Box::pin(futures::stream::iter(vec![Ok(batch)])))
    }

    async fn plan(&self, _ctx: &Ctx, selection: &Selection) -> unbak_core::Result<ReadPlan> {
        self.seen_predicates
            .lock()
            .unwrap()
            .push(selection.row_predicate.clone());
        let rows = self.batch.lock().unwrap().num_rows() as u64;
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions: vec![Partition::new(
                self.kind(),
                selection.clone(),
                PartitionSpec::Streaming {
                    stripe: 0,
                    start_block: 0,
                    end_block: 1,
                },
                Some(rows),
            )],
            estimated_bytes: None,
            estimated_rows: Some(rows),
            warnings: vec![],
        })
    }

    async fn read(
        &self,
        _ctx: &Ctx,
        _partition: &Partition,
    ) -> unbak_core::Result<SendableBatchStream> {
        let batch = self.batch.lock().unwrap().clone();
        Ok(Box::pin(futures::stream::iter(vec![Ok(batch)])))
    }
}

struct IdentityMapper;

impl TypeMapper for IdentityMapper {
    fn kind(&self) -> &'static str {
        "recording-sink"
    }

    fn to_sink_ddl(&self, _logical: &LogicalType, _nullable: bool) -> Result<String, TypeError> {
        Ok("BIGINT".to_owned())
    }
}

struct RecordingSink {
    mapper: IdentityMapper,
    modes_prepared: Arc<Mutex<Vec<WriteMode>>>,
    committed_batches: Arc<Mutex<Vec<RecordBatch>>>,
    staged: Mutex<BTreeMap<String, Vec<RecordBatch>>>,
    fail_commit: Arc<AtomicBool>,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            mapper: IdentityMapper,
            modes_prepared: Arc::new(Mutex::new(Vec::new())),
            committed_batches: Arc::new(Mutex::new(Vec::new())),
            staged: Mutex::new(BTreeMap::new()),
            fail_commit: Arc::new(AtomicBool::new(false)),
        }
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
        let mut modes = self.modes_prepared.lock().unwrap();
        modes.push(mode);
        let stage_id = format!("stg-{}", modes.len());
        drop(modes);
        self.staged.lock().unwrap().insert(stage_id.clone(), vec![]);
        Ok(StageHandle {
            stage_id,
            target_table: schema.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        handle: &StageHandle,
        partition: &Partition,
        mut stream: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut rows = 0u64;
        let mut collected = Vec::new();
        while let Some(res) = stream.next().await {
            let b = res?;
            rows += b.num_rows() as u64;
            collected.push(b);
        }
        self.staged
            .lock()
            .unwrap()
            .entry(handle.stage_id.clone())
            .or_default()
            .extend(collected);
        Ok(PartitionWrite {
            partition_id: partition.id,
            rows_written: rows,
            bytes_written: rows * 16,
            artifact_ids: vec![],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        if self.fail_commit.load(Ordering::SeqCst) {
            return Err(Error::transient(
                "RecordingSink::commit",
                "injected failure",
            ));
        }
        let batches = self
            .staged
            .lock()
            .unwrap()
            .remove(&handle.stage_id)
            .unwrap_or_default();
        self.committed_batches.lock().unwrap().extend(batches);
        let total_rows: u64 = writes.iter().map(|w| w.rows_written).sum();
        Ok(CommitInfo {
            commit_id: format!("commit-{}", handle.stage_id),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes: total_rows * 16,
        })
    }

    async fn abort(&self, _ctx: &Ctx, handle: StageHandle) -> unbak_core::Result<()> {
        self.staged.lock().unwrap().remove(&handle.stage_id);
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

fn make_batch(schema: &SchemaRef, ids: &[i64], ts_micros: &[i64]) -> RecordBatch {
    RecordBatch::try_new(
        Arc::clone(schema),
        vec![
            Arc::new(Int64Array::from(ids.to_vec())),
            Arc::new(TimestampMicrosecondArray::from(ts_micros.to_vec())),
        ],
    )
    .expect("batch")
}

#[tokio::test]
async fn incremental_watermark_full_lifecycle_pushdown_failure_safety_and_reset() {
    let table_id = TableId::new("dbo", "Claims");
    let arrow_schema = Arc::new(Schema::new(vec![
        Field::new("claim_id", DataType::Int64, false),
        Field::new(
            "updated_at",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            false,
        ),
    ]));
    let table_meta = TableMeta {
        id: table_id.clone(),
        columns: vec![
            ColumnMeta {
                name: "claim_id".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("bigint"),
                logical_type: LogicalType::Int64,
                nullable: false,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "updated_at".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("datetime2"),
                logical_type: LogicalType::TimestampMicrosecond,
                nullable: false,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["claim_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(10),
        estimated_bytes: None,
    };

    let catalog = Catalog {
        source_kind: "recording-inc".to_owned(),
        database_name: Some("claims".to_owned()),
        snapshot_id: Some("snap-1".to_owned()),
        tables: vec![table_meta],
    };

    // Apply DateShift to `updated_at` to prove watermark tracks the SOURCE value before DeidTransform!
    let policy = PolicySpec {
        id: "pol-claims-inc".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            table: table_id.clone(),
            mode: TableMode::Incremental,
            incremental: Some(IncrementalTableConfig {
                replication_method: unbak_policy::IncrementalReplicationMethod::Watermark,
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: 10,
                delete_mode: unbak_policy::WalDeleteMode::Tombstone,
            }),
            entity_binding: Some(EntityBinding {
                table: table_id.clone(),
                primary_entity: EntityType::Patient,
                key_column: "claim_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            columns: vec![
                ColumnPolicy::new("claim_id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "updated_at",
                    ColumnRule::DateShift {
                        key_ref: "k-shift".to_owned(),
                        max_days: 30,
                        entity_type: Some(EntityType::Patient),
                        consistent_with: None,
                        generalize_over_89: false,
                    },
                ),
            ],
            row_rules: vec![],
            where_filter: None,
        }],
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };

    let mut cls = BTreeMap::new();
    cls.insert("claim_id".to_owned(), ClassificationLabel::Public);
    cls.insert("updated_at".to_owned(), ClassificationLabel::PhiQuasi);
    let mut cls_by_table = BTreeMap::new();
    cls_by_table.insert(table_id.clone(), cls);

    let compiled_policy =
        PolicyCompiler::compile_policy(&policy, &catalog, &cls_by_table).expect("compile_policy");

    let t1: i64 = 1_700_000_000_000_000;
    let t2: i64 = 1_700_000_100_000_000;
    let t3: i64 = 1_700_000_200_000_000;

    let source = Arc::new(RecordingSource {
        catalog,
        batch: Mutex::new(make_batch(&arrow_schema, &[1, 2], &[t1, t2])),
        seen_predicates: Arc::new(Mutex::new(Vec::new())),
    });
    let sink = Arc::new(RecordingSink::new());
    let wm_store = Arc::new(InMemoryWatermarkStore::new());
    let pipeline_id = Uuid::new_v4();
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap());
    let keys = StaticKeyProvider;

    let table_plan = compiled_policy
        .tables
        .get(&table_id)
        .expect("compiled table plan")
        .clone();
    let deid = DeidTransform::from_plan(table_plan, &keys)
        .await
        .expect("deid transform");
    let mut transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
    transforms.insert(table_id.clone(), vec![Arc::new(deid)]);

    // --- Run 1: No stored watermark => full load (WriteMode::Lake), commits initial source watermark = t2 ---
    let ctx1 = Ctx::new(
        RunId::new("run-1"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let rep1 = WorkerRunner::run_policy_plan_with_watermarks(
        &ctx1,
        1,
        8 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &compiled_policy,
        WriteMode::Lake,
        &transforms,
        pipeline_id,
        Arc::clone(&wm_store) as Arc<dyn WatermarkStore>,
    )
    .await
    .expect("run 1");
    assert_eq!(rep1.table_reports[&table_id].commit_info.total_rows, 2);
    assert_eq!(
        rep1.table_reports[&table_id].committed_watermark.as_deref(),
        Some("2023-11-14T22:15:00Z")
    );
    assert_eq!(sink.modes_prepared.lock().unwrap()[0], WriteMode::Lake);
    assert_eq!(source.seen_predicates.lock().unwrap()[0], None);

    let stored1 = wm_store
        .get_watermark(pipeline_id, &table_id)
        .await
        .unwrap()
        .expect("stored 1");
    assert_eq!(stored1.watermark_value, "2023-11-14T22:15:00Z");

    // --- Run 2 (failing before sink commit): stored watermark must remain unchanged ---
    *source.batch.lock().unwrap() = make_batch(&arrow_schema, &[1, 2, 3], &[t1, t2, t3]);
    sink.fail_commit.store(true, Ordering::SeqCst);
    let ctx2_fail = Ctx::new(
        RunId::new("run-2-fail"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let err = WorkerRunner::run_policy_plan_with_watermarks(
        &ctx2_fail,
        1,
        8 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &compiled_policy,
        WriteMode::Lake,
        &transforms,
        pipeline_id,
        Arc::clone(&wm_store) as Arc<dyn WatermarkStore>,
    )
    .await
    .expect_err("run 2 fail must error");
    assert!(
        err.to_string().contains("injected failure")
            || err.to_string().contains("RecordingSink::commit"),
        "unexpected error: {err}"
    );
    let stored_after_fail = wm_store
        .get_watermark(pipeline_id, &table_id)
        .await
        .unwrap()
        .expect("stored unchanged");
    assert_eq!(stored_after_fail.watermark_value, "2023-11-14T22:15:00Z");

    // --- Run 2 (succeeding): pushes down `updated_at >= t2 - 10s`, filters out t1, keeps t2 (in lookback) & t3, commits WriteMode::Incremental ---
    sink.fail_commit.store(false, Ordering::SeqCst);
    let ctx2 = Ctx::new(
        RunId::new("run-2"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let rep2 = WorkerRunner::run_policy_plan_with_watermarks(
        &ctx2,
        1,
        8 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &compiled_policy,
        WriteMode::Lake,
        &transforms,
        pipeline_id,
        Arc::clone(&wm_store) as Arc<dyn WatermarkStore>,
    )
    .await
    .expect("run 2");
    assert_eq!(
        rep2.table_reports[&table_id].commit_info.total_rows, 2,
        "t2 (within 10s lookback) + t3 should pass, t1 filtered"
    );
    assert_eq!(
        rep2.table_reports[&table_id].committed_watermark.as_deref(),
        Some("2023-11-14T22:16:40Z")
    );
    assert_eq!(
        *sink.modes_prepared.lock().unwrap().last().unwrap(),
        WriteMode::Incremental
    );
    let pushed = source
        .seen_predicates
        .lock()
        .unwrap()
        .last()
        .unwrap()
        .clone()
        .expect("pushed predicate");
    assert!(
        pushed.contains("updated_at >= "),
        "lookback_seconds=10 must emit inclusive >= predicate, got: {pushed}"
    );

    let stored2 = wm_store
        .get_watermark(pipeline_id, &table_id)
        .await
        .unwrap()
        .expect("stored 2");
    assert_eq!(stored2.watermark_value, "2023-11-14T22:16:40Z");

    // --- Run 3 (after reset_watermark): falls back to full load (WriteMode::Lake) with no predicate ---
    wm_store
        .reset_watermark(pipeline_id, &table_id)
        .await
        .unwrap();
    let ctx3 = Ctx::new(
        RunId::new("run-3"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let rep3 = WorkerRunner::run_policy_plan_with_watermarks(
        &ctx3,
        1,
        8 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &compiled_policy,
        WriteMode::Lake,
        &transforms,
        pipeline_id,
        Arc::clone(&wm_store) as Arc<dyn WatermarkStore>,
    )
    .await
    .expect("run 3");
    assert_eq!(
        rep3.table_reports[&table_id].commit_info.total_rows, 3,
        "reset must trigger full load of all 3 rows"
    );
    assert_eq!(
        *sink.modes_prepared.lock().unwrap().last().unwrap(),
        WriteMode::Lake
    );
    assert_eq!(
        *source.seen_predicates.lock().unwrap().last().unwrap(),
        None
    );
}
