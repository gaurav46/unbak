//! Proves ADR 0010 multi-worker determinism: executing a partitioned synthetic source across 4
//! concurrent workers produces byte-identical sink output to executing on 1 worker, respects
//! `ByteBudget`, and releases all budget permits on cancellation.

#![expect(clippy::expect_used)]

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
        destination_naming: None,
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

fn build_synthetic_multi_partition_lob_bak() -> Vec<u8> {
    use source_mssql_bak::lob::{
        BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
    };
    use source_mssql_bak::page::{PAGE_HEADER_SIZE, PAGE_SIZE};
    use source_mssql_bak::selective::PFS_FLAG_ALLOCATED;

    fn sys_rec(fixed: &[u8], name: Option<&str>) -> Vec<u8> {
        let mut r = vec![if name.is_some() { 0x30 } else { 0x10 }, 0x00];
        let fl = u16::try_from(4 + fixed.len()).expect("u16");
        r.extend_from_slice(&fl.to_le_bytes());
        r.extend_from_slice(fixed);
        r.extend_from_slice(&1u16.to_le_bytes());
        r.push(0);
        if let Some(n) = name {
            let utf16: Vec<u8> = n.encode_utf16().flat_map(u16::to_le_bytes).collect();
            r.extend_from_slice(&1u16.to_le_bytes());
            let end = u16::try_from(r.len() + 2 + utf16.len()).expect("u16");
            r.extend_from_slice(&end.to_le_bytes());
            r.extend_from_slice(&utf16);
        }
        r
    }

    fn data_page(obj_id: i32, idx: u16, pid: i32, recs: &[Vec<u8>]) -> [u8; PAGE_SIZE] {
        let mut p = [0u8; PAGE_SIZE];
        p[0] = 1;
        p[1] = 1;
        p[6..8].copy_from_slice(&idx.to_le_bytes());
        p[22..24].copy_from_slice(&u16::try_from(recs.len()).expect("u16").to_le_bytes());
        p[24..28].copy_from_slice(&obj_id.to_le_bytes());
        p[32..36].copy_from_slice(&pid.to_le_bytes());
        p[36..38].copy_from_slice(&1i16.to_le_bytes());
        let mut cur = PAGE_HEADER_SIZE;
        for (i, rec) in recs.iter().enumerate() {
            p[cur..cur + rec.len()].copy_from_slice(rec);
            let sp = PAGE_SIZE - 2 * (i + 1);
            p[sp..sp + 2].copy_from_slice(&u16::try_from(cur).expect("u16").to_le_bytes());
            cur += rec.len();
        }
        p
    }

    fn lob_page(obj_id: i32, pid: i32, body: &[u8]) -> [u8; PAGE_SIZE] {
        let mut p = [0u8; PAGE_SIZE];
        p[0] = 1;
        p[1] = 3;
        p[22..24].copy_from_slice(&1u16.to_le_bytes());
        p[24..28].copy_from_slice(&obj_id.to_le_bytes());
        p[32..36].copy_from_slice(&pid.to_le_bytes());
        p[36..38].copy_from_slice(&1i16.to_le_bytes());
        p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let fl = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body.len()).expect("u16");
        p[96] = 0x08;
        p[98..100].copy_from_slice(&fl.to_le_bytes());
        p[108..110].copy_from_slice(&3u16.to_le_bytes());
        p[110..110 + body.len()].copy_from_slice(body);
        p
    }

    let obj_id = 400i32;
    let hobt_id = 4000u64;
    let data_au = (1u64 << 48) | (u64::from(obj_id.cast_unsigned()) << 16);
    let lob_au = u64::from(obj_id.cast_unsigned()) << 16;

    let mut boot = [0u8; PAGE_SIZE];
    boot[0] = 1;
    boot[1] = 13;
    boot[32..36].copy_from_slice(&9i32.to_le_bytes());
    boot[36..38].copy_from_slice(&1i16.to_le_bytes());

    let mut obj = vec![0u8; 15];
    obj[0..4].copy_from_slice(&obj_id.to_le_bytes());
    obj[4..8].copy_from_slice(&1i32.to_le_bytes());
    obj[13..15].copy_from_slice(b"U ");

    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&16i64.to_le_bytes());

    let make_au = |auid: u64, ty: u8| {
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&auid.to_le_bytes());
        au[8] = ty;
        au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
        au[49..57].copy_from_slice(&8i64.to_le_bytes());
        sys_rec(&au, None)
    };
    let make_col = |cid: i32, xtype: u8, mlen: i16, name: &str| {
        let mut c = vec![0u8; 27];
        c[0..4].copy_from_slice(&obj_id.to_le_bytes());
        c[6..10].copy_from_slice(&cid.to_le_bytes());
        c[10] = xtype;
        c[15..17].copy_from_slice(&mlen.to_le_bytes());
        sys_rec(&c, Some(name))
    };
    let make_rc = |cid: i32, off: i16, nb: u16| {
        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rc[8..12].copy_from_slice(&cid.to_le_bytes());
        rc[12..16].copy_from_slice(&cid.to_le_bytes());
        rc[40..42].copy_from_slice(&off.to_le_bytes());
        rc[44..46].copy_from_slice(&nb.to_le_bytes());
        sys_rec(&rc, None)
    };

    let mut pfs = [0u8; PAGE_SIZE];
    pfs[0] = 1;
    pfs[1] = 11;
    pfs[22..24].copy_from_slice(&1u16.to_le_bytes());
    pfs[32..36].copy_from_slice(&1i32.to_le_bytes());
    pfs[36..38].copy_from_slice(&1i16.to_le_bytes());
    pfs[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    pfs[98..100].copy_from_slice(&8092u16.to_le_bytes());
    pfs[100..=100 + 50].fill(PFS_FLAG_ALLOCATED); // catalog and IAM pages
    for ext in [16usize, 18, 20, 22] {
        pfs[100 + ext * 8] = PFS_FLAG_ALLOCATED;
    }

    let mut iam = [0u8; PAGE_SIZE];
    iam[0] = 1;
    iam[1] = 10;
    iam[6..8].copy_from_slice(&1u16.to_le_bytes());
    iam[22..24].copy_from_slice(&2u16.to_le_bytes());
    iam[24..28].copy_from_slice(&obj_id.to_le_bytes());
    iam[32..36].copy_from_slice(&50i32.to_le_bytes());
    iam[36..38].copy_from_slice(&1i16.to_le_bytes());
    iam[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    iam[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
    iam[98..100].copy_from_slice(&94u16.to_le_bytes());
    iam[140..142].copy_from_slice(&1i16.to_le_bytes());
    iam[192..194].copy_from_slice(&7992u16.to_le_bytes());
    for ext in [16usize, 18, 20, 22] {
        iam[194 + ext / 8] |= 1u8 << (ext % 8);
    }

    let mut pages = vec![
        boot,
        data_page(27, 1, 9, &[sys_rec(&1i32.to_le_bytes(), Some("dbo"))]),
        data_page(34, 1, 10, &[sys_rec(&obj, Some("notes"))]),
        data_page(5, 0, 11, &[sys_rec(&rs, None)]),
        data_page(7, 0, 12, &[make_au(data_au, 1), make_au(lob_au, 2)]),
        data_page(
            41,
            1,
            13,
            &[make_col(1, 56, 4, "id"), make_col(2, 167, 8000, "note")],
        ),
        data_page(3, 0, 14, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]),
        pfs,
        iam,
    ];

    for (part_idx, ext) in [16i32, 18, 20, 22].into_iter().enumerate() {
        let mut recs = Vec::new();
        for row_i in 0..4i32 {
            let id = i32::try_from(part_idx).expect("i32") * 10 + row_i + 1;
            let lob_pid = 300 + id;
            let body = format!("part-{part_idx}-row-{id}-payload-").repeat(16);
            pages.push(lob_page(obj_id, lob_pid, body.as_bytes()));

            let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
            ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
            ptr[12..16].copy_from_slice(&u32::try_from(body.len()).expect("u32").to_le_bytes());
            ptr[16..20].copy_from_slice(&lob_pid.to_le_bytes());
            ptr[20..22].copy_from_slice(&1i16.to_le_bytes());

            let mut rec = vec![0x30, 0x00, 0x08, 0x00];
            rec.extend_from_slice(&id.to_le_bytes());
            rec.extend_from_slice(&2u16.to_le_bytes());
            rec.push(0);
            rec.extend_from_slice(&1u16.to_le_bytes());
            let ve = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16") | 0x8000;
            rec.extend_from_slice(&ve.to_le_bytes());
            rec.extend_from_slice(&ptr);
            recs.push(rec);
        }
        pages.push(data_page(obj_id, 1, ext * 8, &recs));
    }

    let mut mtf = Vec::new();
    let mut tape = vec![0u8; 60];
    tape[0..4].copy_from_slice(b"TAPE");
    tape[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&tape);
    let mut spad = [0u8; 22];
    spad[0..4].copy_from_slice(b"SPAD");
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]);
    let mut dblk = vec![0u8; 60];
    dblk[0..4].copy_from_slice(b"MSDA");
    dblk[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&dblk);
    let mqda_len = u64::try_from(pages.len() * PAGE_SIZE + 2).expect("u64");
    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    mtf.extend_from_slice(&mqda);
    mtf.extend_from_slice(&[0u8; 2]);
    for p in &pages {
        mtf.extend_from_slice(p);
    }
    mtf
}

async fn run_mssql_lob_pool(
    bak_bytes: Vec<u8>,
    worker_count: usize,
) -> (CommitInfo, Vec<u8>, Vec<RecordBatch>) {
    use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};

    let cfg = MssqlBakConfig {
        read_mode: Some(ReadMode::Selective),
        extents_per_selective_partition: 1,
        lob_cache_bytes: 16 * 1024, // 2-page LRU cache exercises evictions
        ..MssqlBakConfig::default()
    };
    let source: Arc<dyn Source> = Arc::new(MssqlBakSource::from_bytes(bak_bytes).with_config(cfg));
    let sink = Arc::new(DeterministicMemorySink::new());
    let transforms: Arc<Vec<Arc<dyn Transform>>> = Arc::new(Vec::new());
    let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new(format!("lob-pool-w{worker_count}")),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let table = TableId::new("dbo", "notes");
    let sel = Selection::new(
        table.clone(),
        Projection::for_table(&table, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert_eq!(plan.partitions.len(), 4);

    let target_schema = TargetSchema {
        table,
        arrow_schema: Arc::new(Schema::new(vec![
            Field::new("id", arrow_schema::DataType::Int32, false),
            Field::new("note", arrow_schema::DataType::Utf8, true),
        ])),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let stage = sink
        .prepare(&ctx, &target_schema, WriteMode::Raw)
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

    assert_eq!(reports.len(), 4);
    assert_eq!(commit.partitions_committed, 4);
    assert_eq!(commit.total_rows, 16);
    assert_eq!(budget.stats().in_use, 0);
    (commit, sink.committed_ipc_bytes(), sink.committed_batches())
}

#[tokio::test]
async fn mssql_bak_lazy_lob_single_vs_multi_worker_produces_byte_identical_partitions() {
    let bak = build_synthetic_multi_partition_lob_bak();
    let (commit_1, bytes_1, batches_1) = run_mssql_lob_pool(bak.clone(), 1).await;
    let (commit_4, bytes_4, batches_4) = run_mssql_lob_pool(bak, 4).await;

    assert_eq!(commit_1.total_rows, commit_4.total_rows);
    assert_eq!(commit_1.total_bytes, commit_4.total_bytes);
    assert_eq!(
        bytes_1, bytes_4,
        "1-worker and 4-worker lazy LOB runs must produce byte-identical partition outputs"
    );
    compare_batch_slices(&batches_1, &batches_4, CompareOrder::Exact)
        .expect("exact Arrow batch parity");
}
