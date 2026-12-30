//! Repeatable benchmark measuring `WorkerRunner` dead-letter fallback wall-clock latency,
//! transform call count, and peak `ByteBudget` usage on 65,536-row batches under
//! `DeadLetterMode::QuarantineContinue`.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench dead_letter_bisect`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use arrow_array::{Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, CommitInfo, Ctx, Error, Partition, PartitionSpec, PartitionWrite,
    Projection, ReadMode, ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, Sink,
    Source, SourceCaps, StageHandle, TableId, TargetSchema, Transform, TypeMapper, WriteMode,
};
use unbak_keys::{KekMaterial, KekProvider, KeyError};
use unbak_server::models::{DeadLetterMode, DeadLetterPolicy};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::dead_letter::{DeadLetterContext, InMemoryDeadLetterStore};
use unbak_worker::{WorkerConfig, WorkerRunner};

const BATCH_ROWS: usize = 65_536;
const BAD_ROW_COUNTS: &[usize] = &[1, 8, 64];

fn bench_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("email", DataType::Utf8, false),
        Field::new("payload", DataType::Utf8, false),
    ]))
}

fn build_batch(num_rows: usize, bad_positions: &[usize]) -> RecordBatch {
    let bad_set: BTreeSet<usize> = bad_positions.iter().copied().collect();
    let ids: Vec<i64> = (0..num_rows)
        .map(|i| i64::try_from(i).expect("i64"))
        .collect();
    let emails: Vec<String> = (0..num_rows)
        .map(|i| {
            if bad_set.contains(&i) {
                format!("malformed-row-{i:06}")
            } else {
                format!("user{i:06}@example.org")
            }
        })
        .collect();
    let payloads: Vec<String> = (0..num_rows)
        .map(|i| format!("synthetic-payload-{i:06}-padding-to-represent-column-data"))
        .collect();

    RecordBatch::try_new(
        bench_schema(),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(emails)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .expect("valid bench batch")
}

fn spread_bad_positions(num_rows: usize, bad_count: usize) -> Vec<usize> {
    if bad_count == 0 {
        return Vec::new();
    }
    if bad_count == 1 {
        return vec![num_rows / 2];
    }
    let step = (num_rows - 1) / (bad_count - 1);
    (0..bad_count).map(|k| k * step).collect()
}

fn bench_partition(num_rows: usize) -> Partition {
    let table = TableId::new("dbo", "BenchPatients");
    let proj = Projection::for_table(
        &table,
        vec!["id".to_owned(), "email".to_owned(), "payload".to_owned()],
    )
    .expect("proj");
    Partition::new(
        "bench-src",
        Selection::new(table, proj),
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: u64::try_from(num_rows).expect("u64"),
        },
        None,
    )
}

fn bench_stage() -> StageHandle {
    StageHandle {
        stage_id: "stage-bench-dlq".to_owned(),
        target_table: TableId::new("dbo", "BenchPatients"),
        mode: WriteMode::Raw,
    }
}

struct SingleBatchSource {
    batch: RecordBatch,
}

#[async_trait]
impl Source for SingleBatchSource {
    fn kind(&self) -> &'static str {
        "bench-src"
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
            partitions: vec![bench_partition(self.batch.num_rows())],
            estimated_bytes: None,
            estimated_rows: None,
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, _part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        Ok(Box::pin(futures::stream::iter(vec![Ok(self
            .batch
            .clone())])))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            ..SourceCaps::default()
        }
    }
}

struct BenchTypeMapper;

impl TypeMapper for BenchTypeMapper {
    fn kind(&self) -> &'static str {
        "bench-sink"
    }

    fn to_sink_ddl(&self, logical: &LogicalType, _nullable: bool) -> Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

struct CountingSink;

#[async_trait]
impl Sink for CountingSink {
    fn kind(&self) -> &'static str {
        "bench-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        _target: &TargetSchema,
        _mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(bench_stage())
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _stage: &StageHandle,
        partition: &Partition,
        mut stream: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut rows_written = 0u64;
        let mut bytes_written = 0u64;
        while let Some(item) = stream.next().await {
            let batch = item?;
            rows_written =
                rows_written.saturating_add(u64::try_from(batch.num_rows()).unwrap_or(0));
            bytes_written = bytes_written
                .saturating_add(u64::try_from(batch.get_array_memory_size()).unwrap_or(0));
        }
        Ok(PartitionWrite {
            partition_id: partition.id,
            rows_written,
            bytes_written,
            artifact_ids: vec!["bench-artifact".to_owned()],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        _stage: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        Ok(CommitInfo {
            commit_id: "bench-commit".to_owned(),
            total_rows: writes.iter().map(|w| w.rows_written).sum(),
            total_bytes: writes.iter().map(|w| w.bytes_written).sum(),
            partitions_committed: writes.len(),
        })
    }

    async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &BenchTypeMapper
    }
}

struct CountingEmailValidationTransform {
    calls: Arc<AtomicUsize>,
}

impl Transform for CountingEmailValidationTransform {
    fn name(&self) -> &'static str {
        "validate_email"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        let emails = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("email column");
        for idx in 0..emails.len() {
            if !emails.value(idx).contains('@') {
                return Err(Error::data("validate_email", "invalid email format"));
            }
        }
        Ok(batch)
    }
}

struct StaticBenchKekProvider {
    kek_id: String,
    key: [u8; 32],
}

#[async_trait]
impl KekProvider for StaticBenchKekProvider {
    async fn active_kek_id(&self) -> unbak_keys::Result<String> {
        Ok(self.kek_id.clone())
    }

    async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<KekMaterial> {
        if kek_id != self.kek_id {
            return Err(KeyError::KekNotFound {
                kek_id: kek_id.to_owned(),
            });
        }
        KekMaterial::from_bytes(kek_id, self.key.to_vec())
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("build tokio runtime");

    rt.block_on(async {
        let runner = WorkerRunner::new(WorkerConfig::new("bench-dlq-worker")).expect("runner");
        let kek: Arc<dyn KekProvider> = Arc::new(StaticBenchKekProvider {
            kek_id: "bench-dlq-kek".to_owned(),
            key: [0x5A; 32],
        });
        let stage = bench_stage();
        let partition = bench_partition(BATCH_ROWS);

        println!("=== dead_letter_bisect benchmark (batch_rows={BATCH_ROWS}) ===");
        for &bad_count in BAD_ROW_COUNTS {
            let bad_positions = spread_bad_positions(BATCH_ROWS, bad_count);
            let batch = build_batch(BATCH_ROWS, &bad_positions);
            let batch_bytes = batch.get_array_memory_size();
            let source = SingleBatchSource { batch };
            let sink = CountingSink;
            let calls = Arc::new(AtomicUsize::new(0));
            let transforms: Vec<Arc<dyn Transform>> =
                vec![Arc::new(CountingEmailValidationTransform {
                    calls: Arc::clone(&calls),
                })];
            let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
            let dlq_ctx = DeadLetterContext {
                policy: DeadLetterPolicy {
                    mode: DeadLetterMode::QuarantineContinue,
                    max_rejected_rows_per_partition: Some(1_000),
                    uri_prefix: Some("s3://bench-dlq/unbak/dlq".to_owned()),
                    encryption_key_id: Some("bench-dlq-kek".to_owned()),
                    encryption_key_version: Some(1),
                    allowed_columns: vec!["id".to_owned()],
                },
                store: dlq_store,
                kek_provider: Some(Arc::clone(&kek)),
                run_id: format!("bench-run-k{bad_count}"),
                partition_id: format!("bench-part-k{bad_count}"),
                attempt: 1,
                excluded_columns: BTreeSet::new(),
            };

            // Use a 256 MiB budget so even worst-case scenarios can be measured cleanly;
            // peak_in_use reports the actual ByteBudget high-water mark.
            let budget = Arc::new(ByteBudget::new(256 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new(format!("bench-dlq-k{bad_count}")),
                Arc::clone(&budget),
                CancellationToken::new(),
            );

            let start = Instant::now();
            let result = runner
                .execute_partition_with_dead_letter(
                    &ctx,
                    &source,
                    &transforms,
                    &sink,
                    &stage,
                    &partition,
                    None,
                    None,
                    Some(dlq_ctx),
                )
                .await;
            let wall_ms = start.elapsed().as_secs_f64() * 1000.0;
            let budget_stats = budget.stats();
            let transform_calls = calls.load(Ordering::Relaxed);

            match result {
                Ok(report) => {
                    assert_eq!(
                        report.stats.rows_rejected,
                        u64::try_from(bad_count).expect("u64")
                    );
                    assert_eq!(
                        report.stats.rows_out,
                        u64::try_from(BATCH_ROWS - bad_count).expect("u64")
                    );
                    assert_eq!(budget_stats.in_use, 0);
                    println!(
                        "k={bad_count:>2}: status=ok, wall_ms={wall_ms:>8.2}, \
                         transform_calls={transform_calls:>6}, batch_bytes={batch_bytes}, \
                         peak_budget_bytes={}, peak_to_batch_ratio={:.2}x",
                        budget_stats.peak_in_use,
                        budget_stats.peak_in_use as f64 / batch_bytes as f64,
                    );
                }
                Err(err) => {
                    println!(
                        "k={bad_count:>2}: status=err({err}), wall_ms={wall_ms:>8.2}, \
                         transform_calls={transform_calls:>6}, batch_bytes={batch_bytes}, \
                         peak_budget_bytes={}, peak_to_batch_ratio={:.2}x",
                        budget_stats.peak_in_use,
                        budget_stats.peak_in_use as f64 / batch_bytes as f64,
                    );
                }
            }
        }
    });
}
