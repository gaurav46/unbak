//! End-to-end contract test exercising `Source` -> `Transform` -> `Sink` through
//! `ConnectorRegistry`, proving:
//! 1. Deterministic planning (`plan` called twice produces identical `ReadPlan` & `PartitionId`s).
//! 2. Byte-identical partition re-read (Arrow IPC bytes match bit-for-bit).
//! 3. Mandatory projection pushdown (exact column order and complete exclusion of unselected columns).
//! 4. Duplicate partition rejection in `Sink::commit`.
//! 5. Zero ByteBudget leak after completion.

#![expect(clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use arrow_array::RecordBatch;
use arrow_array::array::{ArrayRef, Int64Array, StringArray};
use arrow_ipc::writer::StreamWriter;
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, ConnectorRegistry, Ctx, Error, KeyProvider,
    Partition, PartitionId, PartitionSpec, PartitionWrite, Projection, ReadMode, ReadPlan, RunId,
    SampleRequest, SecretBytes, Selection, SendableBatchStream, Sink, Source, SourceCaps,
    StageHandle, TableId, TableMeta, TargetSchema, Transform, TypeMapper, WriteMode, secret_bytes,
};
use unbak_types::{LogicalType, NativeType, TypeError};

struct InMemoryRow {
    row_id: i64,
    amount_cents: i64,
    secret_note: String,
}

struct InMemorySource {
    table: TableMeta,
    rows: Vec<InMemoryRow>,
    partition_size: usize,
}

impl InMemorySource {
    fn new(rows: Vec<InMemoryRow>, partition_size: usize) -> Self {
        let table = TableMeta {
            id: TableId::new("dbo", "synthetic_ledger"),
            columns: vec![
                ColumnMeta {
                    name: "row_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "amount_cents".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "secret_note".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("nvarchar").with_max_length(64),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["row_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(u64::try_from(rows.len()).expect("len")),
            estimated_bytes: Some(u64::try_from(rows.len() * 64).expect("bytes")),
        };
        Self {
            table,
            rows,
            partition_size,
        }
    }

    fn build_projected_batch(
        &self,
        projection: &Projection,
        slice: &[InMemoryRow],
    ) -> unbak_core::Result<RecordBatch> {
        let schema = self.table.projected_arrow_schema(projection)?;
        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(projection.len());

        // Enforce deny-by-default: only materialize projected columns, in exact requested order.
        for col in projection.columns() {
            match col.as_str() {
                "row_id" => {
                    let vals: Vec<i64> = slice.iter().map(|r| r.row_id).collect();
                    arrays.push(Arc::new(Int64Array::from(vals)));
                }
                "amount_cents" => {
                    let vals: Vec<i64> = slice.iter().map(|r| r.amount_cents).collect();
                    arrays.push(Arc::new(Int64Array::from(vals)));
                }
                "secret_note" => {
                    let vals: Vec<&str> = slice.iter().map(|r| r.secret_note.as_str()).collect();
                    arrays.push(Arc::new(StringArray::from(vals)));
                }
                other => {
                    return Err(Error::UnknownColumn {
                        table: self.table.id.to_string(),
                        column: other.to_owned(),
                    });
                }
            }
        }

        RecordBatch::try_new(schema, arrays)
            .map_err(|e| Error::arrow("InMemorySource::build_projected_batch", &e))
    }
}

#[async_trait]
impl Source for InMemorySource {
    fn kind(&self) -> &'static str {
        "in-memory-test"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(Catalog {
            source_kind: self.kind().to_owned(),
            database_name: Some("synthetic_db".to_owned()),
            snapshot_id: Some("snap-0001".to_owned()),
            tables: vec![self.table.clone()],
        })
    }

    async fn sample(
        &self,
        ctx: &Ctx,
        req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        if req.table != self.table.id {
            return Err(Error::data("InMemorySource::sample", "unknown table"));
        }
        let end = req.max_rows.min(self.rows.len());
        let permit = ctx.budget().acquire((end * 32).max(1)).await?;
        let batch = self.build_projected_batch(&req.projection, &self.rows[..end])?;
        drop(permit);
        Ok(Box::pin(futures::stream::iter(vec![Ok(batch)])))
    }

    async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
        if sel.table != self.table.id {
            return Err(Error::data("InMemorySource::plan", "unknown table"));
        }
        // Validate projection against catalog schema.
        let _ = sel.projection.resolve(&self.table)?;

        let mut partitions = Vec::new();
        let mut start = 0usize;
        let mut ordinal = 0u64;
        while start < self.rows.len() {
            let end = (start + self.partition_size).min(self.rows.len());
            let spec = PartitionSpec::Range {
                ordinal,
                start_offset: u64::try_from(start).expect("u64"),
                end_offset: u64::try_from(end).expect("u64"),
            };
            let est_bytes = u64::try_from((end - start) * 64).expect("u64");
            partitions.push(Partition::new(
                self.kind(),
                sel.clone(),
                spec,
                Some(est_bytes),
            ));
            start = end;
            ordinal += 1;
        }

        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: self.table.estimated_bytes,
            estimated_rows: self.table.estimated_rows,
            warnings: vec![],
        })
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let (start, end) = match part.spec {
            PartitionSpec::Range {
                start_offset,
                end_offset,
                ..
            } => (
                usize::try_from(start_offset).expect("usize"),
                usize::try_from(end_offset).expect("usize"),
            ),
            _ => {
                return Err(Error::data(
                    "InMemorySource::read",
                    "unsupported partition spec",
                ));
            }
        };
        let slice = self
            .rows
            .get(start..end)
            .ok_or_else(|| Error::data("InMemorySource::read", "partition range out of bounds"))?;
        let permit = ctx.budget().acquire((slice.len() * 64).max(1)).await?;
        let batch = self.build_projected_batch(&part.selection.projection, slice)?;
        drop(permit);
        Ok(Box::pin(futures::stream::iter(vec![Ok(batch)])))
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

/// Synthetic transform that buckets `amount_cents` down to whole dollars (`amount_cents / 100 * 100`).
struct RoundAmountTransform;

impl Transform for RoundAmountTransform {
    fn name(&self) -> &'static str {
        "round_amount_to_dollar"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        let schema = batch.schema();
        let mut columns: Vec<ArrayRef> = Vec::with_capacity(batch.num_columns());
        for (idx, field) in schema.fields().iter().enumerate() {
            if field.name() == "amount_cents" {
                let arr = batch
                    .column(idx)
                    .as_any()
                    .downcast_ref::<Int64Array>()
                    .ok_or_else(|| Error::data("RoundAmountTransform", "expected Int64Array"))?;
                let rounded: Int64Array = arr.iter().map(|v| v.map(|x| (x / 100) * 100)).collect();
                columns.push(Arc::new(rounded));
            } else {
                columns.push(Arc::clone(batch.column(idx)));
            }
        }
        RecordBatch::try_new(schema, columns)
            .map_err(|e| Error::arrow("RoundAmountTransform::apply", &e))
    }
}

struct StubSinkMapper;

impl TypeMapper for StubSinkMapper {
    fn kind(&self) -> &'static str {
        "in-memory-sink"
    }

    fn to_sink_ddl(&self, logical: &LogicalType, nullable: bool) -> Result<String, TypeError> {
        let base = logical.to_string();
        if nullable {
            Ok(format!("Nullable({base})"))
        } else {
            Ok(base)
        }
    }
}

#[derive(Default)]
struct InMemorySinkState {
    staged: BTreeMap<String, BTreeMap<PartitionId, Vec<RecordBatch>>>,
    committed: BTreeMap<String, Vec<RecordBatch>>,
}

struct InMemorySink {
    mapper: StubSinkMapper,
    state: Mutex<InMemorySinkState>,
}

impl InMemorySink {
    fn new() -> Self {
        Self {
            mapper: StubSinkMapper,
            state: Mutex::new(InMemorySinkState::default()),
        }
    }

    fn committed_batches(&self, stage_id: &str) -> Vec<RecordBatch> {
        self.state
            .lock()
            .expect("lock")
            .committed
            .get(stage_id)
            .cloned()
            .unwrap_or_default()
    }
}

#[async_trait]
impl Sink for InMemorySink {
    fn kind(&self) -> &'static str {
        "in-memory-sink"
    }

    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        let stage_id = format!("stage:{}:{}", ctx.run_id(), schema.table);
        self.state
            .lock()
            .expect("lock")
            .staged
            .insert(stage_id.clone(), BTreeMap::new());
        Ok(StageHandle {
            stage_id,
            target_table: schema.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut collected = Vec::new();
        let mut rows_written = 0u64;
        let mut bytes_written = 0u64;

        while let Some(item) = batches.next().await {
            let batch = item?;
            let batch_bytes = batch.get_array_memory_size().max(1);
            let permit = ctx.budget().acquire(batch_bytes).await?;
            rows_written = rows_written
                .checked_add(u64::try_from(batch.num_rows()).expect("u64"))
                .ok_or_else(|| Error::bug("row count overflow"))?;
            bytes_written = bytes_written
                .checked_add(u64::try_from(batch_bytes).expect("u64"))
                .ok_or_else(|| Error::bug("byte count overflow"))?;
            collected.push(batch);
            drop(permit);
        }

        let mut guard = self.state.lock().expect("lock");
        let stage = guard
            .staged
            .get_mut(&handle.stage_id)
            .ok_or_else(|| Error::bug("unknown stage handle"))?;
        if stage.contains_key(&part.id) {
            return Err(Error::DuplicatePartition {
                partition_id: part.id.to_hex(),
            });
        }
        stage.insert(part.id, collected);

        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written,
            bytes_written,
            artifact_ids: vec![format!("part-{}", part.id)],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        let mut seen = BTreeSet::new();
        let mut total_rows = 0u64;
        let mut total_bytes = 0u64;

        for w in &writes {
            if !seen.insert(w.partition_id) {
                return Err(Error::DuplicatePartition {
                    partition_id: w.partition_id.to_hex(),
                });
            }
            total_rows = total_rows
                .checked_add(w.rows_written)
                .ok_or_else(|| Error::bug("commit row overflow"))?;
            total_bytes = total_bytes
                .checked_add(w.bytes_written)
                .ok_or_else(|| Error::bug("commit byte overflow"))?;
        }

        let mut guard = self.state.lock().expect("lock");
        let stage = guard
            .staged
            .remove(&handle.stage_id)
            .ok_or_else(|| Error::bug("unknown stage handle"))?;
        let mut published = Vec::new();
        for w in &writes {
            if let Some(batches) = stage.get(&w.partition_id) {
                published.extend(batches.iter().cloned());
            }
        }
        guard.committed.insert(handle.stage_id.clone(), published);

        Ok(CommitInfo {
            commit_id: format!("commit:{}", handle.stage_id),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes,
        })
    }

    async fn abort(&self, _ctx: &Ctx, handle: StageHandle) -> unbak_core::Result<()> {
        self.state
            .lock()
            .expect("lock")
            .staged
            .remove(&handle.stage_id);
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

struct StubKeyProvider;

#[async_trait]
impl KeyProvider for StubKeyProvider {
    async fn get_key(&self, key_id: &str) -> unbak_core::Result<SecretBytes> {
        if key_id == "tok-v1" {
            Ok(secret_bytes(vec![0x42; 32]))
        } else {
            Err(Error::KeyNotFound {
                key_id: key_id.to_owned(),
            })
        }
    }
}

fn serialize_batches_ipc(batches: &[RecordBatch]) -> Vec<u8> {
    assert!(!batches.is_empty());
    let mut buf = Vec::new();
    let mut writer = StreamWriter::try_new(&mut buf, &batches[0].schema()).expect("ipc writer");
    for batch in batches {
        writer.write(batch).expect("ipc write");
    }
    writer.finish().expect("ipc finish");
    buf
}

#[tokio::test]
async fn end_to_end_contract_pipeline_enforces_all_invariants() {
    let rows: Vec<InMemoryRow> = (1..=10)
        .map(|i| InMemoryRow {
            row_id: i,
            amount_cents: i * 100 + 37,
            secret_note: format!("SENSITIVE_CANARY_{i}"),
        })
        .collect();

    let source = Arc::new(InMemorySource::new(rows, 4));
    let sink = Arc::new(InMemorySink::new());

    let mut registry = ConnectorRegistry::new();
    registry.register_source(source).expect("register source");
    registry.register_sink(Arc::clone(&sink) as Arc<dyn Sink>);

    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("run-contract-001"),
        Arc::clone(&budget),
        CancellationToken::new(),
    )
    .with_key_provider(Arc::new(StubKeyProvider));

    // Verify KeyProvider wiring and redaction.
    let key = ctx
        .key_provider()
        .expect("kp")
        .get_key("tok-v1")
        .await
        .expect("key");
    assert_eq!(format!("{key:?}"), "<redacted>");
    assert_eq!(key.expose_secret().len(), 32);

    let src = registry.source("in-memory-test").expect("source");
    let dst = registry.sink("in-memory-sink").expect("sink");
    assert_eq!(
        dst.type_mapper()
            .to_sink_ddl(&LogicalType::Int64, false)
            .expect("ddl"),
        "int64"
    );

    let catalog = src.discover(&ctx).await.expect("discover");
    let table = catalog
        .table(&TableId::new("dbo", "synthetic_ledger"))
        .expect("table");

    // Request non-default column order and exclude `secret_note`.
    let projection = Projection::for_table(
        &table.id,
        vec!["amount_cents".to_owned(), "row_id".to_owned()],
    )
    .expect("projection");
    let selection = Selection::new(table.id.clone(), projection);

    // 1. Deterministic planning: two calls produce identical ReadPlan and PartitionIds.
    let plan_a = src.plan(&ctx, &selection).await.expect("plan A");
    let plan_b = src.plan(&ctx, &selection).await.expect("plan B");
    assert_eq!(plan_a, plan_b);
    assert_eq!(plan_a.partitions.len(), 3); // 4 + 4 + 2 = 10 rows

    // 2. Byte-identical partition re-read + projection pushdown order & exclusion.
    let first_part = &plan_a.partitions[0];
    let read_once: Vec<RecordBatch> = src
        .read(&ctx, first_part)
        .await
        .expect("read 1")
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .collect::<unbak_core::Result<Vec<_>>>()
        .expect("batches 1");
    let read_twice: Vec<RecordBatch> = src
        .read(&ctx, first_part)
        .await
        .expect("read 2")
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .collect::<unbak_core::Result<Vec<_>>>()
        .expect("batches 2");

    assert_eq!(
        serialize_batches_ipc(&read_once),
        serialize_batches_ipc(&read_twice),
        "re-reading a partition must yield byte-identical Arrow IPC output"
    );

    // Verify exact projection column order and exclusion of unselected `secret_note`.
    let projected_schema = read_once[0].schema();
    let field_names: Vec<&str> = projected_schema
        .fields()
        .iter()
        .map(|f| f.name().as_str())
        .collect();
    assert_eq!(field_names, vec!["amount_cents", "row_id"]);
    assert!(projected_schema.index_of("secret_note").is_err());

    // 3. Full pipeline: prepare -> (read -> transform -> write) per partition -> commit.
    let transform: Arc<dyn Transform> = Arc::new(RoundAmountTransform);
    let out_schema = transform
        .output_schema(&projected_schema)
        .expect("transform output schema");
    assert_eq!(
        out_schema,
        Arc::new(Schema::new(vec![
            Field::new("amount_cents", DataType::Int64, false),
            Field::new("row_id", DataType::Int64, false),
        ]))
    );

    let target_schema = TargetSchema {
        table: table.id.clone(),
        arrow_schema: out_schema,
        primary_key: vec!["row_id".to_owned()],
        destination_naming: None,
    };
    let handle = dst
        .prepare(&ctx, &target_schema, WriteMode::Raw)
        .await
        .expect("prepare");

    let mut writes = Vec::with_capacity(plan_a.partitions.len());
    for part in &plan_a.partitions {
        let raw_stream = src.read(&ctx, part).await.expect("read");
        let t = Arc::clone(&transform);
        let transformed: SendableBatchStream = Box::pin(raw_stream.map(move |item| {
            let batch = item?;
            t.apply(batch)
        }));
        let pw = dst
            .write(&ctx, &handle, part, transformed)
            .await
            .expect("write");
        writes.push(pw);
    }

    // 4. Duplicate partition rejection in commit (and in write).
    let mut dup_writes = writes.clone();
    dup_writes.push(writes[0].clone());
    let dup_err = dst
        .commit(&ctx, handle.clone(), dup_writes)
        .await
        .expect_err("duplicate partition must be rejected");
    assert!(matches!(dup_err, Error::DuplicatePartition { .. }));

    // Valid commit succeeds and publishes transformed rows.
    let commit = dst
        .commit(&ctx, handle.clone(), writes)
        .await
        .expect("commit");
    assert_eq!(commit.partitions_committed, 3);
    assert_eq!(commit.total_rows, 10);

    let committed = sink.committed_batches(&handle.stage_id);
    assert_eq!(committed.len(), 3);
    let first_amounts = committed[0]
        .column(0)
        .as_any()
        .downcast_ref::<Int64Array>()
        .expect("amount_cents");
    assert_eq!(first_amounts.values(), &[100, 200, 300, 400]);

    // 5. Zero ByteBudget leak after pipeline completes.
    assert_eq!(budget.stats().in_use, 0);
    assert_eq!(budget.available(), 1024 * 1024);
}
