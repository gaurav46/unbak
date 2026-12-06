//! Exercises the v0 contracts end to end with an in-memory source, transform and sink:
//! registry → discover → plan → read each partition (twice, to check determinism) → transform →
//! prepare/write/commit.
#![allow(
    missing_docs,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing
)]

use std::sync::{Arc, Mutex};

use arrow::array::{Array, ArrayRef, Int32Array, StringArray};
use arrow::datatypes::SchemaRef;
use arrow::record_batch::RecordBatch;
use futures::StreamExt;
use unbak_core::types::mssql::MssqlTypeMapper;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, ConnectorConfig, ConnectorRegistry, Ctx, Error,
    LogicalType, NativeType, Partition, PartitionWrite, PlannedTable, Projection, ReadMode,
    ReadPlan, Result, RunId, SendableBatchStream, Sink, SinkFactory, Source, SourceCaps,
    SourceFactory, StageHandle, TableMeta, TableRef, TableSelection, TargetSchema, TargetTable,
    Transform, TypeMapper, WriteMode, async_trait, batch_stream,
};

const ROWS_PER_PARTITION: i32 = 4;
const PARTITIONS: i32 = 3;

struct MemSource;

impl MemSource {
    fn table() -> TableMeta {
        let col = |name: &str, ordinal, native: &str| {
            let native_type = NativeType::new(native);
            ColumnMeta {
                name: name.into(),
                ordinal,
                logical_type: MssqlTypeMapper.to_logical(&native_type).ok(),
                native_type,
                nullable: true,
            }
        };
        TableMeta {
            table: TableRef::new("dbo", "member"),
            columns: vec![
                col("id", 1, "int"),
                col("name", 2, "nvarchar"),
                col("x", 3, "xml"),
            ],
            primary_key: vec!["id".into()],
            foreign_keys: vec![],
            row_count_estimate: Some(12),
        }
    }
}

#[async_trait]
impl Source for MemSource {
    fn kind(&self) -> &'static str {
        "mem"
    }
    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            partitionable: true,
            ..SourceCaps::default()
        }
    }
    fn type_mapper(&self) -> &dyn TypeMapper {
        &MssqlTypeMapper
    }
    async fn discover(&self, _ctx: &Ctx) -> Result<Catalog> {
        Ok(Catalog {
            snapshot: Some("synthetic-1".into()),
            tables: vec![Self::table()],
        })
    }
    async fn plan(&self, _ctx: &Ctx, selection: &unbak_core::Selection) -> Result<ReadPlan> {
        let table = Self::table();
        let mut planned = Vec::new();
        let mut partitions = Vec::new();
        for sel in selection.tables() {
            let schema = table.arrow_schema(&sel.projection)?;
            planned.push(PlannedTable {
                table: sel.table.clone(),
                schema,
            });
            for p in 0..PARTITIONS {
                // Descriptor: the projection and the row range, both data-only.
                let descriptor = format!("{};{p}", sel.projection.columns().join(","));
                partitions.push(
                    Partition::new(self.kind(), descriptor.into_bytes())
                        .with_table(sel.table.clone()),
                );
            }
        }
        ReadPlan::new(ReadMode::Selective, planned, partitions)
    }
    async fn read(&self, ctx: &Ctx, partition: &Partition) -> Result<SendableBatchStream> {
        let descriptor = std::str::from_utf8(partition.descriptor())
            .map_err(|_| Error::invalid_input("partition descriptor", "not utf-8"))?;
        let (cols, index) = descriptor
            .split_once(';')
            .ok_or_else(|| Error::invalid_input("partition descriptor", "missing ';'"))?;
        let index: i32 = index
            .parse()
            .map_err(|_| Error::invalid_input("partition descriptor", "bad index"))?;
        let projection = Projection::new(cols.split(','))?;
        let schema = Self::table().arrow_schema(&projection)?;
        // Budget the batch before building it.
        let _permit = ctx.budget().acquire(1024).await?;
        let ids: Vec<i32> = (0..ROWS_PER_PARTITION)
            .map(|r| index * ROWS_PER_PARTITION + r)
            .collect();
        let columns: Vec<ArrayRef> = projection
            .columns()
            .iter()
            .map(|c| match c.as_str() {
                "id" => Arc::new(Int32Array::from(ids.clone())) as ArrayRef,
                _ => Arc::new(StringArray::from(
                    ids.iter()
                        .map(|i| format!("synthetic-{i}"))
                        .collect::<Vec<_>>(),
                )) as ArrayRef,
            })
            .collect();
        let batch =
            RecordBatch::try_new(schema, columns).map_err(|e| Error::arrow("build batch", &e))?;
        Ok(batch_stream(vec![Ok(batch)]))
    }
}

struct MemSourceFactory;
impl SourceFactory for MemSourceFactory {
    fn kind(&self) -> &'static str {
        "mem"
    }
    fn create(&self, _config: &ConnectorConfig) -> Result<Arc<dyn Source>> {
        Ok(Arc::new(MemSource))
    }
}

/// Replaces every string with a fixed token: a stand-in for de-identification.
struct Redact;
impl Transform for Redact {
    fn name(&self) -> &str {
        "redact"
    }
    fn output_schema(&self, input: &SchemaRef) -> Result<SchemaRef> {
        Ok(Arc::clone(input))
    }
    fn apply(&self, batch: RecordBatch) -> Result<RecordBatch> {
        let columns = batch
            .columns()
            .iter()
            .map(|c| match c.as_any().downcast_ref::<StringArray>() {
                Some(s) => Arc::new(StringArray::from(vec!["tok"; s.len()])) as ArrayRef,
                None => Arc::clone(c),
            })
            .collect();
        RecordBatch::try_new(batch.schema(), columns).map_err(|e| Error::arrow("redact", &e))
    }
}

#[derive(Default)]
struct MemSink {
    committed: Mutex<Vec<RecordBatch>>,
    staged: Mutex<Vec<RecordBatch>>,
}

struct NoDdl;
impl TypeMapper for NoDdl {
    fn system(&self) -> &str {
        "mem"
    }
}

#[async_trait]
impl Sink for MemSink {
    fn kind(&self) -> &'static str {
        "mem"
    }
    fn type_mapper(&self) -> &dyn TypeMapper {
        &NoDdl
    }
    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        _mode: WriteMode,
    ) -> Result<StageHandle> {
        Ok(StageHandle {
            run_id: ctx.run_id().clone(),
            sink_kind: self.kind().into(),
            state: schema.tables.len().to_le_bytes().to_vec(),
        })
    }
    async fn write(
        &self,
        _ctx: &Ctx,
        _handle: &StageHandle,
        partition: &Partition,
        mut batches: SendableBatchStream,
    ) -> Result<PartitionWrite> {
        let mut rows = 0_u64;
        while let Some(batch) = batches.next().await {
            let batch = batch?;
            rows += u64::try_from(batch.num_rows()).unwrap();
            self.staged.lock().unwrap().push(batch);
        }
        Ok(PartitionWrite {
            partition: partition.id(),
            rows,
            bytes: 0,
            manifest: partition.id().as_bytes().to_vec(),
        })
    }
    async fn commit(
        &self,
        _ctx: &Ctx,
        _handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> Result<CommitInfo> {
        PartitionWrite::check_unique(&writes)?;
        let staged = std::mem::take(&mut *self.staged.lock().unwrap());
        self.committed.lock().unwrap().extend(staged);
        Ok(CommitInfo {
            rows: writes.iter().map(|w| w.rows).sum(),
            partitions: u64::try_from(writes.len()).unwrap(),
            snapshot: None,
        })
    }
    async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> Result<()> {
        self.staged.lock().unwrap().clear();
        Ok(())
    }
}

struct MemSinkFactory(Arc<MemSink>);
impl SinkFactory for MemSinkFactory {
    fn kind(&self) -> &'static str {
        "mem"
    }
    fn create(&self, _config: &ConnectorConfig) -> Result<Arc<dyn Sink>> {
        Ok(Arc::clone(&self.0) as Arc<dyn Sink>)
    }
}

async fn collect(stream: SendableBatchStream) -> Vec<RecordBatch> {
    stream.map(|b| b.unwrap()).collect().await
}

#[tokio::test]
async fn pipeline_honours_projection_and_is_deterministic() {
    let sink_state = Arc::new(MemSink::default());
    let mut registry = ConnectorRegistry::new();
    registry
        .register_source(Arc::new(MemSourceFactory))
        .unwrap();
    registry
        .register_sink(Arc::new(MemSinkFactory(Arc::clone(&sink_state))))
        .unwrap();
    assert!(
        registry
            .register_source(Arc::new(MemSourceFactory))
            .is_err()
    );
    assert!(
        registry
            .source("nope", &ConnectorConfig::default())
            .is_err()
    );

    let config = ConnectorConfig::default();
    let source = registry.source("mem", &config).unwrap();
    let sink = registry.sink("mem", &config).unwrap();
    let budget = ByteBudget::new(1 << 20).unwrap();
    let ctx = Ctx::new(RunId::new("run-test").unwrap(), budget.clone());

    let catalog = source.discover(&ctx).await.unwrap();
    let table = catalog.table(&TableRef::new("dbo", "member")).unwrap();
    // The xml column has no logical type and cannot be selected.
    assert!(table.column("x").unwrap().logical_type.is_none());

    let selection = unbak_core::Selection::new(vec![TableSelection {
        table: table.table.clone(),
        projection: Projection::new(["name", "id"]).unwrap(),
    }])
    .unwrap();
    let plan = source.plan(&ctx, &selection).await.unwrap();
    let again = source.plan(&ctx, &selection).await.unwrap();
    assert_eq!(plan, again, "planning is a pure function of the input");
    assert_eq!(plan.partitions().len(), 3);

    let target = TargetSchema {
        tables: vec![TargetTable {
            table: TableRef::new("lower", "member"),
            schema: Arc::clone(&plan.tables()[0].schema),
        }],
    };
    let handle = sink
        .prepare(&ctx, &target, WriteMode::Replace)
        .await
        .unwrap();
    let mut writes = Vec::new();
    for partition in plan.partitions() {
        let first = collect(source.read(&ctx, partition).await.unwrap()).await;
        let second = collect(source.read(&ctx, partition).await.unwrap()).await;
        assert_eq!(first, second, "re-reading a partition is byte-identical");
        for batch in &first {
            let names: Vec<_> = batch
                .schema()
                .fields()
                .iter()
                .map(|f| f.name().clone())
                .collect();
            assert_eq!(names, ["name", "id"], "only projected columns, in order");
        }
        let transformed: Vec<_> = first
            .into_iter()
            .map(|b| Redact.apply(b).map_err(|e| e.to_string()))
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        let stream = batch_stream(transformed.into_iter().map(Ok).collect::<Vec<_>>());
        writes.push(sink.write(&ctx, &handle, partition, stream).await.unwrap());
    }
    let mut dup = writes.clone();
    dup.push(writes[0].clone());
    assert!(PartitionWrite::check_unique(&dup).is_err());

    let info = sink.commit(&ctx, handle, writes).await.unwrap();
    assert_eq!(
        info.rows,
        u64::try_from(ROWS_PER_PARTITION * PARTITIONS).unwrap()
    );
    assert_eq!(info.partitions, 3);
    let committed = sink_state.committed.lock().unwrap();
    let names = committed[0]
        .column(0)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    assert_eq!(names.value(0), "tok");
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak > 0);
    assert_eq!(
        LogicalType::from_arrow_field(committed[0].schema().field(1)).unwrap(),
        LogicalType::Int32
    );
}
