//! Proves ADR 0010 multi-worker determinism: executing a partitioned synthetic source across 4
//! concurrent workers produces byte-identical sink output to executing on 1 worker, respects
//! `ByteBudget`, and releases all budget permits on cancellation.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use arrow_array::{Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Error, Partition, PartitionId, PartitionSpec,
    PartitionWrite, Projection, ReadMode, ReadPlan, RunId, SampleRequest, Selection,
    SendableBatchStream, Sink, Source, SourceCaps, StageHandle, TableId, TableMeta, TargetSchema,
    Transform, TypeMapper, WriteMode,
};
use unbak_testkit::{CompareOrder, batches_to_ipc_stream, compare_batch_slices};
use unbak_types::{LogicalType, NativeType, TypeError};
use unbak_worker::{WorkerConfig, WorkerRunner};

/// Deterministic partitioned synthetic source producing 8 partitions x 125 rows = 1,000 rows.
struct PartitionedSyntheticSource {
    total_rows: u64,
    partition_count: u64,
}

impl PartitionedSyntheticSource {
    fn schema() -> SchemaRef {
        Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new("region_code", DataType::Utf8, false),
        ]))
    }
}

#[async_trait]
impl Source for PartitionedSyntheticSource {
    fn kind(&self) -> &'static str {
        "synthetic-partitioned"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(Catalog {
            source_kind: self.kind().to_owned(),
            database_name: Some("SyntheticDb".to_owned()),
            snapshot_id: Some("snap-v1".to_owned()),
            tables: vec![TableMeta {
                id: TableId::new("dbo", "patients"),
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
                        name: "region_code".to_owned(),
                        ordinal: 1,
                        native_type: NativeType::new("varchar(16)"),
                        logical_type: LogicalType::Utf8,
                        nullable: false,
                        is_primary_key: false,
                    },
                ],
                primary_key: vec!["patient_id".to_owned()],
                foreign_keys: vec![],
                estimated_rows: Some(self.total_rows),
                estimated_bytes: Some(self.total_rows * 32),
            }],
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
        let rows_per_part = self.total_rows / self.partition_count;
        let mut partitions = Vec::new();
        for ordinal in 0..self.partition_count {
            let start = ordinal * rows_per_part;
            let end = if ordinal + 1 == self.partition_count {
                self.total_rows
            } else {
                start + rows_per_part
            };
            let spec = PartitionSpec::Range {
                ordinal,
                start_offset: start,
                end_offset: end,
            };
            partitions.push(Partition::new(
                self.kind(),
                sel.clone(),
                spec,
                Some((end - start) * 32),
            ));
        }

        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: Some(self.total_rows * 32),
            estimated_rows: Some(self.total_rows),
            warnings: vec![],
        })
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        let (start, end) = match part.spec {
            PartitionSpec::Range {
                start_offset,
                end_offset,
                ..
            } => (start_offset, end_offset),
            _ => return Err(Error::data("synthetic_source", "expected Range spec")),
        };

        // Emit in small 25-row batches to exercise streaming + ByteBudget + concurrent scheduling.
        let mut batches = Vec::new();
        let mut cursor = start;
        while cursor < end {
            if ctx.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let batch_end = (cursor + 25).min(end);
            let ids: Vec<i64> = (cursor..batch_end)
                .map(|v| i64::try_from(v).expect("i64"))
                .collect();
            let regions: Vec<String> = (cursor..batch_end)
                .map(|v| format!("R{:02}", v % 10))
                .collect();
            let batch = RecordBatch::try_new(
                Self::schema(),
                vec![
                    Arc::new(Int64Array::from(ids)),
                    Arc::new(StringArray::from(regions)),
                ],
            )
            .map_err(|e| Error::arrow("synthetic_source", &e))?;
            batches.push(Ok(batch));
            cursor = batch_end;
        }

        Ok(Box::pin(futures::stream::iter(batches)))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            predicate_pushdown: false,
            partitionable: true,
            selective_read: true,
            columnstore: false,
            incremental: false,
        }
    }
}

/// Deterministic transform that masks/generalizes `region_code` (e.g. `R07` -> `ZONE-7`).
struct RegionGeneralizeTransform;

impl Transform for RegionGeneralizeTransform {
    fn name(&self) -> &'static str {
        "generalize_region"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        let id_col = batch.column(0).clone();
        let region_arr = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .ok_or_else(|| Error::data("generalize_region", "expected Utf8 region_code"))?;
        let mapped: Vec<String> = (0..region_arr.len())
            .map(|i| {
                let raw = region_arr.value(i);
                format!("ZONE-{}", raw.trim_start_matches('R'))
            })
            .collect();
        RecordBatch::try_new(
            batch.schema(),
            vec![id_col, Arc::new(StringArray::from(mapped))],
        )
        .map_err(|e| Error::arrow("generalize_region", &e))
    }
}

struct DummyTypeMapper;

impl TypeMapper for DummyTypeMapper {
    fn kind(&self) -> &'static str {
        "memory-ipc"
    }

    fn to_sink_ddl(&self, logical: &LogicalType, nullable: bool) -> Result<String, TypeError> {
        let base = match logical {
            LogicalType::Int64 => "INT64",
            LogicalType::Utf8 => "STRING",
            _ => "BYTES",
        };
        if nullable {
            Ok(format!("NULLABLE({base})"))
        } else {
            Ok(base.to_owned())
        }
    }
}

type StagedPartitionMap = BTreeMap<PartitionId, (Vec<RecordBatch>, Vec<u8>)>;

/// Deterministic in-memory sink storing per-partition Arrow batches and canonical IPC bytes.
struct DeterministicMemorySink {
    mapper: DummyTypeMapper,
    staged: Mutex<StagedPartitionMap>,
    committed_bytes: Mutex<Vec<u8>>,
    committed_batches: Mutex<Vec<RecordBatch>>,
}

impl DeterministicMemorySink {
    fn new() -> Self {
        Self {
            mapper: DummyTypeMapper,
            staged: Mutex::new(BTreeMap::new()),
            committed_bytes: Mutex::new(Vec::new()),
            committed_batches: Mutex::new(Vec::new()),
        }
    }

    fn committed_ipc_bytes(&self) -> Vec<u8> {
        self.committed_bytes.lock().expect("lock").clone()
    }

    fn committed_batches(&self) -> Vec<RecordBatch> {
        self.committed_batches.lock().expect("lock").clone()
    }
}

#[async_trait]
impl Sink for DeterministicMemorySink {
    fn kind(&self) -> &'static str {
        "memory-ipc"
    }

    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: format!("stage-{}", ctx.run_id()),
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
        let mut collected = Vec::new();
        let mut rows = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            rows += u64::try_from(batch.num_rows()).expect("rows");
            collected.push(batch);
        }
        let schema = PartitionedSyntheticSource::schema();
        let ipc_bytes = batches_to_ipc_stream(&schema, &collected)
            .map_err(|e| Error::data("memory_sink", e.to_string()))?;
        let bytes_written = u64::try_from(ipc_bytes.len()).expect("len");
        self.staged
            .lock()
            .expect("lock")
            .insert(part.id, (collected, ipc_bytes));

        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written,
            artifact_ids: vec![format!("part-{}.arrow", part.id.to_hex())],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        let staged = self.staged.lock().expect("lock");
        let mut all_batches = Vec::new();
        let mut total_rows = 0u64;
        let mut total_bytes = 0u64;

        for w in &writes {
            let (batches, _) = staged
                .get(&w.partition_id)
                .ok_or_else(|| Error::data("memory_sink_commit", "missing staged partition"))?;
            all_batches.extend(batches.iter().cloned());
            total_rows += w.rows_written;
            total_bytes += w.bytes_written;
        }

        let schema = PartitionedSyntheticSource::schema();
        let canonical_ipc = batches_to_ipc_stream(&schema, &all_batches)
            .map_err(|e| Error::data("memory_sink_commit", e.to_string()))?;
        *self.committed_bytes.lock().expect("lock") = canonical_ipc;
        *self.committed_batches.lock().expect("lock") = all_batches;

        Ok(CommitInfo {
            commit_id: format!("commit-{}", handle.stage_id),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes,
        })
    }

    async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
        self.staged.lock().expect("lock").clear();
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

async fn run_with_workers(worker_count: usize) -> (CommitInfo, Vec<u8>, Vec<RecordBatch>) {
    let source = Arc::new(PartitionedSyntheticSource {
        total_rows: 1000,
        partition_count: 8,
    });
    let sink = Arc::new(DeterministicMemorySink::new());
    let transforms: Arc<Vec<Arc<dyn Transform>>> =
        Arc::new(vec![Arc::new(RegionGeneralizeTransform)]);

    let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(RunId::new("run-determinism"), Arc::clone(&budget), cancel);

    let table = TableId::new("dbo", "patients");
    let projection = Projection::for_table(
        &table,
        vec!["patient_id".to_owned(), "region_code".to_owned()],
    )
    .expect("projection");
    let sel = Selection::new(table.clone(), projection);
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert_eq!(plan.partitions.len(), 8);

    let target_schema = TargetSchema {
        table,
        arrow_schema: PartitionedSyntheticSource::schema(),
        primary_key: vec!["patient_id".to_owned()],
    };
    let stage = sink
        .prepare(&ctx, &target_schema, WriteMode::Lake)
        .await
        .expect("prepare");

    let (commit, reports) = WorkerRunner::run_coordinated_pool(
        &ctx,
        worker_count,
        1024 * 1024,
        source,
        transforms,
        sink.clone(),
        stage,
        plan.partitions,
    )
    .await
    .expect("coordinated pool");

    assert_eq!(reports.len(), 8);
    assert_eq!(commit.partitions_committed, 8);
    assert_eq!(commit.total_rows, 1000);
    assert_eq!(budget.stats().in_use, 0);

    // Every partition report carries column lineage for the transform chain.
    for r in &reports {
        assert_eq!(r.lineage.len(), 2);
        assert_eq!(r.lineage[0].rule, "generalize_region");
    }

    (commit, sink.committed_ipc_bytes(), sink.committed_batches())
}

#[tokio::test]
async fn four_concurrent_workers_produce_byte_identical_output_to_one_worker() {
    let (commit_1, bytes_1, batches_1) = run_with_workers(1).await;
    let (commit_4, bytes_4, batches_4) = run_with_workers(4).await;

    assert_eq!(commit_1.total_rows, commit_4.total_rows);
    assert_eq!(commit_1.total_bytes, commit_4.total_bytes);
    assert_eq!(
        bytes_1, bytes_4,
        "4 concurrent workers MUST produce byte-identical IPC output to 1 worker"
    );

    compare_batch_slices(&batches_1, &batches_4, CompareOrder::Exact)
        .expect("oracle diff must be exact");
}

#[tokio::test]
async fn cancellation_halts_partition_and_releases_all_byte_budget() {
    let source = PartitionedSyntheticSource {
        total_rows: 200,
        partition_count: 2,
    };
    let sink = DeterministicMemorySink::new();
    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    cancel.cancel();

    let ctx = Ctx::new(RunId::new("run-cancel"), Arc::clone(&budget), cancel);
    let table = TableId::new("dbo", "patients");
    let proj = Projection::for_table(
        &table,
        vec!["patient_id".to_owned(), "region_code".to_owned()],
    )
    .expect("proj");
    let sel = Selection::new(table.clone(), proj);
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    let stage = StageHandle {
        stage_id: "stage-cancel".to_owned(),
        target_table: table,
        mode: WriteMode::Raw,
    };

    let runner = WorkerRunner::new(WorkerConfig::new("w-cancel")).expect("runner");
    let err = runner
        .execute_partition(&ctx, &source, &[], &sink, &stage, &plan.partitions[0])
        .await
        .expect_err("cancelled partition must error");
    assert!(matches!(
        err,
        unbak_worker::WorkerError::Core(Error::Cancelled)
    ));
    assert_eq!(
        budget.stats().in_use,
        0,
        "cancellation must release 100% of ByteBudget"
    );
}
