//! Repeatable benchmark comparing baseline sequential per-table wave execution
//! (`run_coordinated_pool` per table) against the shared wave worker pool
//! (`WorkerRunner::run_policy_plan`) on a wide wave of mixed large, small, and truncate tables.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench wave_shared_pool`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::SchemaRef;
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Partition, PartitionSpec, PartitionWrite,
    ReadMode, ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, Sink, Source,
    SourceCaps, StageHandle, TableId, TableMeta, TargetSchema, TypeMapper, WriteMode,
};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, CompiledPolicyPlan, EnvironmentTag,
    PolicyCompiler, PolicySpec, PolicyState, TableMode, TablePolicy,
};
use unbak_types::{LogicalType, NativeType, TypeError};
use unbak_worker::{DEFAULT_KEPT_KEY_MEMORY_BUDGET, WorkerRunner};

const LARGE_TABLES: usize = 2;
const LARGE_PARTITIONS: usize = 8;
const SMALL_TABLES: usize = 10;
const SMALL_PARTITIONS: usize = 1;
const TRUNCATE_TABLES: usize = 4;

const PLAN_DELAY: Duration = Duration::from_millis(6);
const PREPARE_DELAY: Duration = Duration::from_millis(6);
const READ_DELAY: Duration = Duration::from_millis(10);
const WRITE_DELAY: Duration = Duration::from_millis(8);
const COMMIT_DELAY: Duration = Duration::from_millis(6);

struct BenchTypeMapper;

impl TypeMapper for BenchTypeMapper {
    fn kind(&self) -> &'static str {
        "bench-wide-wave-sink"
    }

    fn to_sink_ddl(
        &self,
        logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

struct WideWaveSource {
    catalog: Catalog,
    partitions_by_table: BTreeMap<TableId, usize>,
    batch_by_table: BTreeMap<TableId, RecordBatch>,
}

impl WideWaveSource {
    fn build() -> (Self, CompiledPolicyPlan) {
        let mut tables = Vec::new();
        let mut table_policies = Vec::new();
        let mut cls = BTreeMap::new();
        let mut partitions_by_table = BTreeMap::new();
        let mut batch_by_table = BTreeMap::new();

        let mut add_table = |name: String, mode: TableMode, partitions: usize, rows: usize| {
            let tid = TableId::new("dbo", name);
            let meta = TableMeta {
                id: tid.clone(),
                columns: vec![
                    ColumnMeta {
                        name: "id".to_owned(),
                        ordinal: 0,
                        native_type: NativeType::new("bigint"),
                        logical_type: LogicalType::Int64,
                        nullable: false,
                        is_primary_key: true,
                    },
                    ColumnMeta {
                        name: "payload".to_owned(),
                        ordinal: 1,
                        native_type: NativeType::new("varchar(64)"),
                        logical_type: LogicalType::Utf8,
                        nullable: false,
                        is_primary_key: false,
                    },
                ],
                primary_key: vec!["id".to_owned()],
                foreign_keys: vec![],
                estimated_rows: Some(u64::try_from(rows).unwrap()),
                estimated_bytes: None,
            };
            let schema = meta.to_arrow_schema().unwrap();
            let batch = make_batch(schema, rows);
            tables.push(meta);
            table_policies.push(TablePolicy {
                table: tid.clone(),
                mode,
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("payload", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            });
            cls.insert(
                tid.clone(),
                BTreeMap::from([
                    ("id".to_owned(), ClassificationLabel::Public),
                    ("payload".to_owned(), ClassificationLabel::Public),
                ]),
            );
            partitions_by_table.insert(tid.clone(), partitions);
            batch_by_table.insert(tid, batch);
        };

        for idx in 0..LARGE_TABLES {
            add_table(
                format!("large_{idx:02}"),
                TableMode::DeIdentify,
                LARGE_PARTITIONS,
                400,
            );
        }
        for idx in 0..SMALL_TABLES {
            add_table(
                format!("small_{idx:02}"),
                TableMode::DeIdentify,
                SMALL_PARTITIONS,
                50,
            );
        }
        for idx in 0..TRUNCATE_TABLES {
            add_table(format!("truncate_{idx:02}"), TableMode::Truncate, 0, 1);
        }

        let catalog = Catalog {
            source_kind: "bench-wide-wave".to_owned(),
            database_name: Some("bench_wave".to_owned()),
            snapshot_id: Some("snap-bench".to_owned()),
            tables,
        };
        let policy = PolicySpec {
            id: "pol-bench-wide-wave".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: table_policies,
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };
        let plan = PolicyCompiler::compile_policy(&policy, &catalog, &cls)
            .expect("compile wide wave policy");

        (
            Self {
                catalog,
                partitions_by_table,
                batch_by_table,
            },
            plan,
        )
    }
}

fn make_batch(schema: SchemaRef, rows: usize) -> RecordBatch {
    let ids: Vec<i64> = (0..rows).map(|i| i64::try_from(i + 1).unwrap()).collect();
    let payloads: Vec<String> = (0..rows).map(|i| format!("synth-row-{i:05}")).collect();
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .unwrap()
}

#[async_trait]
impl Source for WideWaveSource {
    fn kind(&self) -> &'static str {
        "bench-wide-wave"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(self.catalog.clone())
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        Ok(Box::pin(futures::stream::empty()))
    }

    async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
        tokio::time::sleep(PLAN_DELAY).await;
        let part_count = self.partitions_by_table[&sel.table];
        let partitions = (0..part_count)
            .map(|ordinal| {
                Partition::new(
                    self.kind(),
                    sel.clone(),
                    PartitionSpec::Range {
                        ordinal: u64::try_from(ordinal).unwrap(),
                        start_offset: u64::try_from(ordinal * 50).unwrap(),
                        end_offset: u64::try_from((ordinal + 1) * 50).unwrap(),
                    },
                    None,
                )
            })
            .collect();
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: None,
            estimated_rows: None,
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        tokio::time::sleep(READ_DELAY).await;
        let batch = self.batch_by_table[&part.selection.table].clone();
        Ok(Box::pin(futures::stream::iter(vec![Ok(batch)])))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps::default()
    }
}

struct WideWaveSink {
    mapper: BenchTypeMapper,
}

#[async_trait]
impl Sink for WideWaveSink {
    fn kind(&self) -> &'static str {
        "bench-wide-wave-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        tokio::time::sleep(PREPARE_DELAY).await;
        Ok(StageHandle {
            stage_id: format!("stage-{}", schema.table),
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
        let mut rows = 0_u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            rows += u64::try_from(batch.num_rows()).unwrap();
        }
        tokio::time::sleep(WRITE_DELAY).await;
        Ok(PartitionWrite {
            partition_id: part.id,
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
        tokio::time::sleep(COMMIT_DELAY).await;
        let total_rows = writes.iter().map(|w| w.rows_written).sum();
        Ok(CommitInfo {
            commit_id: handle.stage_id,
            total_rows,
            total_bytes: total_rows * 16,
            partitions_committed: writes.len(),
        })
    }

    async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

/// Baseline sequential wave execution: executes each table in `wave.tables` one at a time
/// using `WorkerRunner::run_coordinated_pool`.
async fn run_sequential_baseline(
    ctx: &Ctx,
    worker_count: usize,
    per_worker_budget_bytes: usize,
    source: Arc<dyn Source>,
    sink: Arc<dyn Sink>,
    plan: &CompiledPolicyPlan,
) {
    for wave in &plan.waves {
        for step in &wave.tables {
            let table_plan = &plan.tables[&step.table];
            let target_schema = TargetSchema {
                table: step.table.clone(),
                arrow_schema: table_plan.output_schema().unwrap(),
                primary_key: Vec::new(),
                destination_naming: None,
            };
            if step.mode == TableMode::Truncate {
                let stage = sink
                    .prepare(ctx, &target_schema, WriteMode::Raw)
                    .await
                    .unwrap();
                let _ = sink.commit(ctx, stage, Vec::new()).await.unwrap();
                continue;
            }
            let read_plan = source.plan(ctx, &table_plan.selection).await.unwrap();
            let stage = sink
                .prepare(ctx, &target_schema, WriteMode::Raw)
                .await
                .unwrap();
            let _ = WorkerRunner::run_coordinated_pool(
                ctx,
                worker_count,
                per_worker_budget_bytes,
                Arc::clone(&source),
                Arc::new(Vec::new()),
                Arc::clone(&sink),
                stage,
                read_plan.partitions,
            )
            .await
            .unwrap();
        }
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");

    let (source, plan) = WideWaveSource::build();
    let source: Arc<dyn Source> = Arc::new(source);
    let sink: Arc<dyn Sink> = Arc::new(WideWaveSink {
        mapper: BenchTypeMapper,
    });
    let per_worker_budget = 4 * 1024 * 1024;

    println!(
        "Wide wave benchmark: {LARGE_TABLES} large ({LARGE_PARTITIONS}p) + {SMALL_TABLES} small ({SMALL_PARTITIONS}p) + {TRUNCATE_TABLES} truncate tables"
    );
    println!("| workers | sequential baseline (ms) | shared wave pool (ms) | speedup |");
    println!("|--------:|-------------------------:|----------------------:|--------:|");

    for worker_count in [1usize, 2, 4] {
        let (baseline_ms, shared_ms) = rt.block_on(async {
            let ctx = Ctx::new(
                RunId::new(format!("bench-seq-{worker_count}")),
                Arc::new(ByteBudget::new(32 * 1024 * 1024).unwrap()),
                CancellationToken::new(),
            );
            let t0 = Instant::now();
            run_sequential_baseline(
                &ctx,
                worker_count,
                per_worker_budget,
                Arc::clone(&source),
                Arc::clone(&sink),
                &plan,
            )
            .await;
            let baseline = t0.elapsed().as_secs_f64() * 1_000.0;

            let ctx2 = Ctx::new(
                RunId::new(format!("bench-shared-{worker_count}")),
                Arc::new(ByteBudget::new(32 * 1024 * 1024).unwrap()),
                CancellationToken::new(),
            );
            let t1 = Instant::now();
            let _ = WorkerRunner::run_policy_plan(
                &ctx2,
                worker_count,
                per_worker_budget,
                DEFAULT_KEPT_KEY_MEMORY_BUDGET,
                Arc::clone(&source),
                Arc::clone(&sink),
                &plan,
                WriteMode::Raw,
                &BTreeMap::new(),
            )
            .await
            .expect("run_policy_plan");
            let shared = t1.elapsed().as_secs_f64() * 1_000.0;

            (baseline, shared)
        });

        let speedup = baseline_ms / shared_ms;
        println!(
            "| {worker_count:>7} | {baseline_ms:>24.1} | {shared_ms:>21.1} | {speedup:>6.2}x |"
        );
    }
}
