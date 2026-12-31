//! Repeatable benchmark measuring `WorkerRunner` throughput (rows/sec, wall-clock ms) and
//! Tokio heartbeat p99 jitter when running `DeidTransform` with an async delayed sink.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench deid_pipeline_overlap`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::{Date32Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Error, KeyProvider, Partition, PartitionSpec,
    PartitionWrite, Projection, ReadMode, ReadPlan, RunId, SampleRequest, SecretBytes, Selection,
    SendableBatchStream, Sink, Source, SourceCaps, StageHandle, TableId, TableMeta, TargetSchema,
    Transform, TypeMapper, WriteMode,
};
use unbak_deid::DeidTransform;
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, PolicyCompiler, PolicySpec, PolicyState, TablePolicy,
};
use unbak_types::{LogicalType, NativeType, TypeError};
use unbak_worker::{WorkerConfig, WorkerRunner};

const KEY_TOKENIZE: &str = "bench-key-tokenize";
const KEY_FAKE: &str = "bench-key-fake";
const KEY_DATE_SHIFT: &str = "bench-key-date-shift";

const ROWS_PER_BATCH: usize = 1_000;
const BATCHES_PER_PARTITION: usize = 8;
const SINK_DELAY: Duration = Duration::from_millis(25);
const HEARTBEAT_PERIOD: Duration = Duration::from_millis(10);
const HIGH_BATCH_COUNT: usize = 64;
const HIGH_BATCH_SOURCE_DELAY: Duration = Duration::from_millis(4);
const HIGH_BATCH_SINK_DELAY: Duration = Duration::from_millis(4);

struct BenchKeyProvider {
    keys: BTreeMap<String, Vec<u8>>,
}

impl BenchKeyProvider {
    fn new() -> Self {
        let mut keys = BTreeMap::new();
        keys.insert(KEY_TOKENIZE.to_owned(), vec![0xA1; 32]);
        keys.insert(KEY_FAKE.to_owned(), vec![0xB2; 32]);
        keys.insert(KEY_DATE_SHIFT.to_owned(), vec![0xC3; 32]);
        Self { keys }
    }
}

#[async_trait]
impl KeyProvider for BenchKeyProvider {
    async fn get_key(&self, key_ref: &str) -> unbak_core::Result<SecretBytes> {
        let bytes = self
            .keys
            .get(key_ref)
            .ok_or_else(|| Error::data("bench_keys", format!("unknown key_ref `{key_ref}`")))?;
        Ok(SecretBytes::new(bytes.clone()))
    }
}

struct BenchSource {
    batch_template: RecordBatch,
    batches_per_partition: usize,
    per_batch_delay: Duration,
}

impl BenchSource {
    fn schema() -> SchemaRef {
        Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new("first_name", DataType::Utf8, false),
            Field::new("last_name", DataType::Utf8, false),
            Field::new("ssn", DataType::Utf8, false),
            Field::new("dob", DataType::Date32, false),
        ]))
    }

    fn table_meta() -> TableMeta {
        TableMeta {
            id: TableId::new("dbo", "bench_patients"),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "first_name".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("varchar(64)"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "last_name".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("varchar(64)"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "ssn".to_owned(),
                    ordinal: 3,
                    native_type: NativeType::new("varchar(16)"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "dob".to_owned(),
                    ordinal: 4,
                    native_type: NativeType::new("date"),
                    logical_type: LogicalType::Date32,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some((ROWS_PER_BATCH * BATCHES_PER_PARTITION) as u64),
            estimated_bytes: None,
        }
    }

    fn new(rows_per_batch: usize, batches_per_partition: usize) -> Self {
        Self::with_delay(rows_per_batch, batches_per_partition, Duration::ZERO)
    }

    fn with_delay(
        rows_per_batch: usize,
        batches_per_partition: usize,
        per_batch_delay: Duration,
    ) -> Self {
        let ids: Vec<i64> = (0..rows_per_batch)
            .map(|i| i64::try_from(i + 1).expect("i64"))
            .collect();
        let first_names: Vec<String> = (0..rows_per_batch)
            .map(|i| format!("SynthFirst{i:05}"))
            .collect();
        let last_names: Vec<String> = (0..rows_per_batch)
            .map(|i| format!("SynthLast{i:05}"))
            .collect();
        let ssns: Vec<String> = (0..rows_per_batch)
            .map(|i| {
                format!(
                    "{:03}-{:02}-{:04}",
                    (i % 899) + 100,
                    (i % 89) + 10,
                    i % 10000
                )
            })
            .collect();
        let dobs: Vec<i32> = (0..rows_per_batch)
            .map(|i| 3_650 + i32::try_from(i % 15_000).expect("i32"))
            .collect();

        let batch_template = RecordBatch::try_new(
            Self::schema(),
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(StringArray::from(first_names)),
                Arc::new(StringArray::from(last_names)),
                Arc::new(StringArray::from(ssns)),
                Arc::new(Date32Array::from(dobs)),
            ],
        )
        .expect("synthetic bench batch");

        Self {
            batch_template,
            batches_per_partition,
            per_batch_delay,
        }
    }
}

#[async_trait]
impl Source for BenchSource {
    fn kind(&self) -> &'static str {
        "bench-synthetic"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(Catalog {
            source_kind: self.kind().to_owned(),
            database_name: Some("BenchDb".to_owned()),
            snapshot_id: Some("snap-bench".to_owned()),
            tables: vec![Self::table_meta()],
        })
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        Ok(Box::pin(futures::stream::empty()))
    }

    async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
        let part = Partition::new(
            self.kind(),
            sel.clone(),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: (ROWS_PER_BATCH * self.batches_per_partition) as u64,
            },
            None,
        );
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions: vec![part],
            estimated_bytes: None,
            estimated_rows: None,
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, _part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        let template = self.batch_template.clone();
        let total = self.batches_per_partition;
        let delay = self.per_batch_delay;
        if delay.is_zero() {
            let batches: Vec<unbak_core::Result<RecordBatch>> =
                (0..total).map(|_| Ok(template.clone())).collect();
            return Ok(Box::pin(futures::stream::iter(batches)));
        }
        let stream = futures::stream::unfold(0usize, move |idx| {
            let template = template.clone();
            async move {
                if idx >= total {
                    return None;
                }
                tokio::time::sleep(delay).await;
                Some((Ok(template), idx + 1))
            }
        });
        Ok(Box::pin(stream))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            ..SourceCaps::default()
        }
    }
}

struct BenchMapper;
impl TypeMapper for BenchMapper {
    fn kind(&self) -> &'static str {
        "bench-delayed-sink"
    }

    fn to_sink_ddl(
        &self,
        logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

struct AsyncDelayedSink {
    mapper: BenchMapper,
    per_batch_delay: Duration,
}

impl AsyncDelayedSink {
    fn new(per_batch_delay: Duration) -> Self {
        Self {
            mapper: BenchMapper,
            per_batch_delay,
        }
    }
}

#[async_trait]
impl Sink for AsyncDelayedSink {
    fn kind(&self) -> &'static str {
        "bench-delayed-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: "stage-bench".to_owned(),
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
        let mut bytes = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            tokio::time::sleep(self.per_batch_delay).await;
            rows += u64::try_from(batch.num_rows()).unwrap_or(0);
            bytes += u64::try_from(batch.get_array_memory_size()).unwrap_or(0);
        }
        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written: bytes,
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
            commit_id: format!("commit-{}", handle.stage_id),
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

async fn build_deid_transform() -> Arc<dyn Transform> {
    let table_meta = BenchSource::table_meta();
    let table_id = table_meta.id.clone();

    let policy = PolicySpec {
        subsetting: None,
        id: "pol-bench-deid".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Patient),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "last_name",
                    ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::LastName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "ssn",
                    ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: true,
                    },
                ),
                ColumnPolicy::new(
                    "dob",
                    ColumnRule::DateShift {
                        key_ref: KEY_DATE_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: true,
                        consistent_with: None,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let mut classifications = BTreeMap::new();
    classifications.insert("patient_id".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("first_name".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("last_name".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("ssn".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("dob".to_owned(), ClassificationLabel::PhiQuasi);

    let plan = PolicyCompiler::compile(&policy, &table_meta, &classifications)
        .expect("compile bench policy");
    let keys = BenchKeyProvider::new();
    let transform = DeidTransform::from_plan(plan, &keys)
        .await
        .expect("build DeidTransform");
    Arc::new(transform)
}

fn make_partitions(count: u64) -> Vec<Partition> {
    let table = TableId::new("dbo", "bench_patients");
    let proj = Projection::for_table(
        &table,
        vec![
            "patient_id".to_owned(),
            "first_name".to_owned(),
            "last_name".to_owned(),
            "ssn".to_owned(),
            "dob".to_owned(),
        ],
    )
    .expect("proj");
    (0..count)
        .map(|ordinal| {
            Partition::new(
                "bench-synthetic",
                Selection::new(table.clone(), proj.clone()),
                PartitionSpec::Range {
                    ordinal,
                    start_offset: ordinal * (ROWS_PER_BATCH * BATCHES_PER_PARTITION) as u64,
                    end_offset: (ordinal + 1) * (ROWS_PER_BATCH * BATCHES_PER_PARTITION) as u64,
                },
                None,
            )
        })
        .collect()
}

fn percentile_ms(sorted_ms: &[f64], pct: f64) -> f64 {
    if sorted_ms.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_ms.len() as f64 - 1.0) * pct).round() as usize;
    sorted_ms[idx.min(sorted_ms.len() - 1)]
}

fn main() {
    let worker_threads = 2usize;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads)
        .enable_all()
        .build()
        .expect("build multi-thread tokio runtime");

    rt.block_on(async move {
        let transform = build_deid_transform().await;
        let source = Arc::new(BenchSource::new(ROWS_PER_BATCH, BATCHES_PER_PARTITION));
        let sink = Arc::new(AsyncDelayedSink::new(SINK_DELAY));
        let stage = StageHandle {
            stage_id: "stage-bench".to_owned(),
            target_table: TableId::new("dbo", "bench_patients"),
            mode: WriteMode::Raw,
        };

        // 1. Measure single-batch DeidTransform CPU time for reference.
        let t_cpu = Instant::now();
        let _ = transform
            .apply(source.batch_template.clone())
            .expect("single batch deid");
        let single_batch_cpu_ms = t_cpu.elapsed().as_secs_f64() * 1000.0;

        // 2. Single-partition execution benchmark.
        let single_part = make_partitions(1).pop().expect("one partition");
        let runner = WorkerRunner::new(WorkerConfig::new("bench-w0")).expect("runner");
        let ctx_single = Ctx::new(
            RunId::new("bench-single"),
            Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let transforms_slice = vec![Arc::clone(&transform)];

        let t_single = Instant::now();
        let report = runner
            .execute_partition(
                &ctx_single,
                source.as_ref(),
                &transforms_slice,
                sink.as_ref(),
                &stage,
                &single_part,
            )
            .await
            .expect("single partition execute");
        let single_wall = t_single.elapsed();
        let single_rows_per_sec = report.stats.rows_out as f64 / single_wall.as_secs_f64();

        // 3. Coordinated pool benchmark (worker_count == worker_threads) + 10ms heartbeat monitor.
        let partitions = make_partitions(4);
        let ctx_pool = Ctx::new(
            RunId::new("bench-pool"),
            Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let hb_stop = CancellationToken::new();
        let hb_stop_clone = hb_stop.clone();

        let hb_task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(HEARTBEAT_PERIOD);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await;
            let mut prev = Instant::now();
            let mut jitters_ms = Vec::new();
            loop {
                tokio::select! {
                    () = hb_stop_clone.cancelled() => break,
                    _ = interval.tick() => {
                        let now = Instant::now();
                        let delta = now.duration_since(prev);
                        prev = now;
                        let jitter = delta.saturating_sub(HEARTBEAT_PERIOD);
                        jitters_ms.push(jitter.as_secs_f64() * 1000.0);
                    }
                }
            }
            jitters_ms
        });

        let t_pool = Instant::now();
        let (commit_info, _reports) = WorkerRunner::run_coordinated_pool(
            &ctx_pool,
            worker_threads,
            64 * 1024 * 1024,
            source,
            Arc::new(vec![Arc::clone(&transform)]),
            sink,
            stage.clone(),
            partitions,
        )
        .await
        .expect("pool execute");
        let pool_wall = t_pool.elapsed();
        hb_stop.cancel();
        let mut jitters_ms = hb_task.await.expect("heartbeat task");
        jitters_ms.sort_by(|a, b| a.total_cmp(b));

        let pool_rows_per_sec = commit_info.total_rows as f64 / pool_wall.as_secs_f64();
        let p50_jitter = percentile_ms(&jitters_ms, 0.50);
        let p99_jitter = percentile_ms(&jitters_ms, 0.99);
        let max_jitter = jitters_ms.last().copied().unwrap_or(0.0);

        // 4. High-batch-count benchmark with simulated source latency to measure
        //    source -> transform -> sink three-stage pipeline overlap.
        let delayed_source = Arc::new(BenchSource::with_delay(
            ROWS_PER_BATCH,
            HIGH_BATCH_COUNT,
            HIGH_BATCH_SOURCE_DELAY,
        ));
        let fast_sink = Arc::new(AsyncDelayedSink::new(HIGH_BATCH_SINK_DELAY));
        let high_batch_part = make_partitions(1).pop().expect("one partition");
        let ctx_high_batch = Ctx::new(
            RunId::new("bench-high-batch-source-latency"),
            Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget")),
            CancellationToken::new(),
        );
        let high_batch_transforms = vec![Arc::clone(&transform)];

        let t_high_batch = Instant::now();
        let high_batch_report = runner
            .execute_partition(
                &ctx_high_batch,
                delayed_source.as_ref(),
                &high_batch_transforms,
                fast_sink.as_ref(),
                &stage,
                &high_batch_part,
            )
            .await
            .expect("high-batch source-latency execute");
        let high_batch_wall = t_high_batch.elapsed();
        let high_batch_rows_per_sec =
            high_batch_report.stats.rows_out as f64 / high_batch_wall.as_secs_f64();

        println!("=== deid_pipeline_overlap benchmark ===");
        println!(
            "config: rows_per_batch={ROWS_PER_BATCH}, batches_per_partition={BATCHES_PER_PARTITION}, \
             sink_delay_ms={}, worker_threads={worker_threads}, single_batch_deid_ms={single_batch_cpu_ms:.2}",
            SINK_DELAY.as_millis()
        );
        println!(
            "single_partition: rows={}, wall_ms={:.2}, throughput_rows_per_sec={:.1}",
            report.stats.rows_out,
            single_wall.as_secs_f64() * 1000.0,
            single_rows_per_sec
        );
        println!(
            "coordinated_pool (4 parts, {worker_threads} workers): rows={}, wall_ms={:.2}, \
             throughput_rows_per_sec={:.1}, hb_ticks={}, hb_p50_jitter_ms={p50_jitter:.2}, \
             hb_p99_jitter_ms={p99_jitter:.2}, hb_max_jitter_ms={max_jitter:.2}",
            commit_info.total_rows,
            pool_wall.as_secs_f64() * 1000.0,
            pool_rows_per_sec,
            jitters_ms.len(),
        );
        println!(
            "high_batch_source_latency (batches={HIGH_BATCH_COUNT}, source_delay_ms={}, \
             sink_delay_ms={}): rows={}, wall_ms={:.2}, throughput_rows_per_sec={:.1}",
            HIGH_BATCH_SOURCE_DELAY.as_millis(),
            HIGH_BATCH_SINK_DELAY.as_millis(),
            high_batch_report.stats.rows_out,
            high_batch_wall.as_secs_f64() * 1000.0,
            high_batch_rows_per_sec,
        );
    });
}
