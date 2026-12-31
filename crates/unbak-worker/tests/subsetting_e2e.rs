//! End-to-end tests for `TableMode::Truncate` and FK-graph percentage subsetting in `unbak-worker`:
//! - Verifies 10% subsetting across `customers -> orders -> order_items -> products` produces zero
//!   orphaned foreign keys in both `LookupTableMode::Full` and `LookupTableMode::ReferencedOnly`.
//! - Verifies `TableMode::Truncate` emits zero rows with the exact compiled Arrow schema and performs
//!   zero source `plan` or `read` calls.
//! - Verifies hidden FK helper columns are stripped before sink output.
//! - Verifies single-worker vs 4-worker pools produce byte-identical output.
//! - Verifies `KeptKeyStore` disk spilling under a tiny memory budget produces identical output and
//!   cleans up temporary spill files.

#![expect(clippy::expect_used, clippy::unwrap_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use arrow_array::{Array, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::SchemaRef;
use async_trait::async_trait;
use futures::StreamExt;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Error, ForeignKeyMeta, KeyProvider,
    Partition, PartitionId, PartitionSpec, PartitionWrite, ReadMode, ReadPlan, RunId,
    SampleRequest, SecretBytes, Selection, SendableBatchStream, Sink, Source, SourceCaps,
    StageHandle, TableId, TableMeta, TargetSchema, Transform, TypeMapper, WriteMode,
};
use unbak_deid::DeidTransform;
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EnvironmentTag, LookupTableMode, PolicyCompiler,
    PolicySpec, PolicyState, RowPredicate, SubsetTarget, SubsettingConfig, TableMode, TablePolicy,
};
use unbak_testkit::{CompareOrder, batches_to_ipc_stream, compare_batch_slices};
use unbak_types::{LogicalType, NativeType, TypeError};
use unbak_worker::{DEFAULT_KEPT_KEY_MEMORY_BUDGET, WorkerRunner};

fn col(name: &str, ordinal: u32, lt: LogicalType, pk: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new("int"),
        logical_type: lt,
        nullable: !pk,
        is_primary_key: pk,
    }
}

struct MultiTableSyntheticSource {
    catalog: Catalog,
    batches_by_table: BTreeMap<TableId, RecordBatch>,
    partition_count: usize,
    audit_plan_calls: Arc<AtomicUsize>,
    audit_read_calls: Arc<AtomicUsize>,
}

impl MultiTableSyntheticSource {
    fn new(partition_count: usize) -> Self {
        let customers_id = TableId::new("dbo", "customers");
        let orders_id = TableId::new("dbo", "orders");
        let items_id = TableId::new("dbo", "order_items");
        let products_id = TableId::new("dbo", "products");
        let audit_id = TableId::new("dbo", "audit_logs");

        let customers_meta = TableMeta {
            id: customers_id.clone(),
            columns: vec![
                col("customer_id", 0, LogicalType::Int64, true),
                col("email", 1, LogicalType::Utf8, false),
            ],
            primary_key: vec!["customer_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(200),
            estimated_bytes: None,
        };
        let products_meta = TableMeta {
            id: products_id.clone(),
            columns: vec![
                col("product_id", 0, LogicalType::Int64, true),
                col("sku", 1, LogicalType::Utf8, false),
            ],
            primary_key: vec!["product_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(50),
            estimated_bytes: None,
        };
        let orders_meta = TableMeta {
            id: orders_id.clone(),
            columns: vec![
                col("order_id", 0, LogicalType::Int64, true),
                col("customer_id", 1, LogicalType::Int64, false),
                col("total_cents", 2, LogicalType::Int64, false),
            ],
            primary_key: vec!["order_id".to_owned()],
            foreign_keys: vec![ForeignKeyMeta {
                name: "fk_orders_customers".to_owned(),
                columns: vec!["customer_id".to_owned()],
                referenced_table: customers_id.clone(),
                referenced_columns: vec!["customer_id".to_owned()],
            }],
            estimated_rows: Some(600),
            estimated_bytes: None,
        };
        let items_meta = TableMeta {
            id: items_id.clone(),
            columns: vec![
                col("item_id", 0, LogicalType::Int64, true),
                col("order_id", 1, LogicalType::Int64, false),
                col("product_id", 2, LogicalType::Int64, false),
                col("qty", 3, LogicalType::Int32, false),
            ],
            primary_key: vec!["item_id".to_owned()],
            foreign_keys: vec![
                ForeignKeyMeta {
                    name: "fk_items_orders".to_owned(),
                    columns: vec!["order_id".to_owned()],
                    referenced_table: orders_id.clone(),
                    referenced_columns: vec!["order_id".to_owned()],
                },
                ForeignKeyMeta {
                    name: "fk_items_products".to_owned(),
                    columns: vec!["product_id".to_owned()],
                    referenced_table: products_id.clone(),
                    referenced_columns: vec!["product_id".to_owned()],
                },
            ],
            estimated_rows: Some(1200),
            estimated_bytes: None,
        };
        let audit_meta = TableMeta {
            id: audit_id.clone(),
            columns: vec![
                col("log_id", 0, LogicalType::Int64, true),
                col("message", 1, LogicalType::Utf8, false),
            ],
            primary_key: vec!["log_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(500),
            estimated_bytes: None,
        };

        // 200 customers (IDs 1..=200)
        let cust_ids: Vec<i64> = (1..=200).collect();
        let cust_emails: Vec<String> = cust_ids
            .iter()
            .map(|i| format!("user{i}@example.test"))
            .collect();
        let cust_batch = RecordBatch::try_new(
            customers_meta.to_arrow_schema().unwrap(),
            vec![
                Arc::new(Int64Array::from(cust_ids)),
                Arc::new(StringArray::from(cust_emails)),
            ],
        )
        .unwrap();

        // 50 products (IDs 1..=50)
        let prod_ids: Vec<i64> = (1..=50).collect();
        let prod_skus: Vec<String> = prod_ids.iter().map(|i| format!("SKU-{i:04}")).collect();
        let prod_batch = RecordBatch::try_new(
            products_meta.to_arrow_schema().unwrap(),
            vec![
                Arc::new(Int64Array::from(prod_ids)),
                Arc::new(StringArray::from(prod_skus)),
            ],
        )
        .unwrap();

        // 600 orders (3 orders per customer)
        let mut order_ids = Vec::with_capacity(600);
        let mut order_cust_ids = Vec::with_capacity(600);
        let mut order_totals = Vec::with_capacity(600);
        for c in 1..=200_i64 {
            for k in 0..3_i64 {
                order_ids.push((c - 1) * 3 + k + 1);
                order_cust_ids.push(c);
                order_totals.push((c * 100) + k);
            }
        }
        let orders_batch = RecordBatch::try_new(
            orders_meta.to_arrow_schema().unwrap(),
            vec![
                Arc::new(Int64Array::from(order_ids)),
                Arc::new(Int64Array::from(order_cust_ids)),
                Arc::new(Int64Array::from(order_totals)),
            ],
        )
        .unwrap();

        // 1200 order items (2 per order; product_id uses 1..=40 so products 41..=50 are unreferenced)
        let mut item_ids = Vec::with_capacity(1200);
        let mut item_order_ids = Vec::with_capacity(1200);
        let mut item_prod_ids = Vec::with_capacity(1200);
        let mut item_qtys = Vec::with_capacity(1200);
        for o in 1..=600_i64 {
            for k in 0..2_i64 {
                let id = (o - 1) * 2 + k + 1;
                item_ids.push(id);
                item_order_ids.push(o);
                item_prod_ids.push((id % 40) + 1);
                item_qtys.push(i32::try_from((k + 1) * 2).unwrap());
            }
        }
        let items_batch = RecordBatch::try_new(
            items_meta.to_arrow_schema().unwrap(),
            vec![
                Arc::new(Int64Array::from(item_ids)),
                Arc::new(Int64Array::from(item_order_ids)),
                Arc::new(Int64Array::from(item_prod_ids)),
                Arc::new(Int32Array::from(item_qtys)),
            ],
        )
        .unwrap();

        // 500 audit log rows (should never be scanned in Truncate mode)
        let log_ids: Vec<i64> = (1..=500).collect();
        let log_msgs: Vec<String> = log_ids.iter().map(|i| format!("event-{i}")).collect();
        let audit_batch = RecordBatch::try_new(
            audit_meta.to_arrow_schema().unwrap(),
            vec![
                Arc::new(Int64Array::from(log_ids)),
                Arc::new(StringArray::from(log_msgs)),
            ],
        )
        .unwrap();

        let mut batches_by_table = BTreeMap::new();
        batches_by_table.insert(customers_id, cust_batch);
        batches_by_table.insert(products_id, prod_batch);
        batches_by_table.insert(orders_id, orders_batch);
        batches_by_table.insert(items_id, items_batch);
        batches_by_table.insert(audit_id, audit_batch);

        Self {
            catalog: Catalog {
                source_kind: "synthetic-multi".to_owned(),
                database_name: Some("shop".to_owned()),
                snapshot_id: Some("snap-v1".to_owned()),
                tables: vec![
                    customers_meta,
                    products_meta,
                    orders_meta,
                    items_meta,
                    audit_meta,
                ],
            },
            batches_by_table,
            partition_count,
            audit_plan_calls: Arc::new(AtomicUsize::new(0)),
            audit_read_calls: Arc::new(AtomicUsize::new(0)),
        }
    }
}

#[async_trait]
impl Source for MultiTableSyntheticSource {
    fn kind(&self) -> &'static str {
        "synthetic-multi"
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
        if sel.table == TableId::new("dbo", "audit_logs") {
            self.audit_plan_calls.fetch_add(1, Ordering::SeqCst);
        }
        let batch = self
            .batches_by_table
            .get(&sel.table)
            .ok_or_else(|| Error::data("synthetic_plan", format!("unknown table {}", sel.table)))?;
        let total = batch.num_rows();
        let per_part = (total / self.partition_count).max(1);
        let mut partitions = Vec::new();
        for ordinal in 0..self.partition_count {
            let start = ordinal * per_part;
            if start >= total {
                break;
            }
            let end = if ordinal + 1 == self.partition_count {
                total
            } else {
                (start + per_part).min(total)
            };
            partitions.push(Partition::new(
                self.kind(),
                sel.clone(),
                PartitionSpec::Range {
                    ordinal: u64::try_from(ordinal).unwrap(),
                    start_offset: u64::try_from(start).unwrap(),
                    end_offset: u64::try_from(end).unwrap(),
                },
                None,
            ));
        }
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: None,
            estimated_rows: Some(u64::try_from(total).unwrap()),
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        if part.selection.table == TableId::new("dbo", "audit_logs") {
            self.audit_read_calls.fetch_add(1, Ordering::SeqCst);
        }
        let full = self
            .batches_by_table
            .get(&part.selection.table)
            .ok_or_else(|| {
                Error::data(
                    "synthetic_read",
                    format!("unknown table {}", part.selection.table),
                )
            })?;
        let (start, end) = match part.spec {
            PartitionSpec::Range {
                start_offset,
                end_offset,
                ..
            } => (
                usize::try_from(start_offset).unwrap(),
                usize::try_from(end_offset).unwrap(),
            ),
            _ => (0, full.num_rows()),
        };
        let sliced = full.slice(start, end.saturating_sub(start));
        let proj_indices: Vec<usize> = part
            .selection
            .projection
            .columns()
            .iter()
            .map(|c| sliced.schema().index_of(c).unwrap())
            .collect();
        let projected = sliced
            .project(&proj_indices)
            .map_err(|e| Error::arrow("project", &e))?;
        Ok(Box::pin(futures::stream::once(
            async move { Ok(projected) },
        )))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps::default()
    }
}

struct NoopKeyProvider;

#[async_trait]
impl KeyProvider for NoopKeyProvider {
    async fn get_key(&self, key_ref: &str) -> unbak_core::Result<SecretBytes> {
        Err(Error::data(
            "noop_keys",
            format!("unexpected key ref {key_ref}"),
        ))
    }
}

#[derive(Default)]
struct DummyTypeMapper;
impl TypeMapper for DummyTypeMapper {
    fn kind(&self) -> &'static str {
        "memory-multi"
    }
    fn to_sink_ddl(
        &self,
        _logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        Ok("TEXT".to_owned())
    }
}

#[derive(Default)]
struct MemoryMultiTableSink {
    mapper: DummyTypeMapper,
    schemas: Mutex<BTreeMap<TableId, SchemaRef>>,
    staged: Mutex<BTreeMap<(TableId, PartitionId), Vec<RecordBatch>>>,
    committed: Mutex<BTreeMap<TableId, Vec<RecordBatch>>>,
}

impl MemoryMultiTableSink {
    fn new() -> Self {
        Self {
            mapper: DummyTypeMapper,
            schemas: Mutex::new(BTreeMap::new()),
            staged: Mutex::new(BTreeMap::new()),
            committed: Mutex::new(BTreeMap::new()),
        }
    }

    fn committed_batches(&self, table: &TableId) -> Vec<RecordBatch> {
        self.committed
            .lock()
            .unwrap()
            .get(table)
            .cloned()
            .unwrap_or_default()
    }

    fn committed_schema(&self, table: &TableId) -> Option<SchemaRef> {
        self.schemas.lock().unwrap().get(table).cloned()
    }
}

#[async_trait]
impl Sink for MemoryMultiTableSink {
    fn kind(&self) -> &'static str {
        "memory-multi"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        self.schemas
            .lock()
            .unwrap()
            .insert(schema.table.clone(), Arc::clone(&schema.arrow_schema));
        Ok(StageHandle {
            stage_id: format!("stage-{}", schema.table),
            target_table: schema.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut collected = Vec::new();
        let mut rows: u64 = 0;
        while let Some(item) = batches.next().await {
            let b = item?;
            rows += u64::try_from(b.num_rows()).unwrap();
            collected.push(b);
        }
        self.staged
            .lock()
            .unwrap()
            .insert((handle.target_table.clone(), part.id), collected);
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
        let mut all_batches = Vec::new();
        let mut total_rows = 0;
        let mut staged = self.staged.lock().unwrap();
        for w in &writes {
            total_rows += w.rows_written;
            if let Some(mut bs) = staged.remove(&(handle.target_table.clone(), w.partition_id)) {
                all_batches.append(&mut bs);
            }
        }
        self.committed
            .lock()
            .unwrap()
            .insert(handle.target_table.clone(), all_batches);
        Ok(CommitInfo {
            commit_id: format!("commit-{}", handle.target_table),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes: total_rows * 16,
        })
    }

    async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

fn build_policy_and_cls(
    lookup_mode: LookupTableMode,
) -> (
    PolicySpec,
    BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
) {
    let policy = PolicySpec {
        id: "pol-subset-e2e".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        virtual_foreign_keys: Vec::new(),
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "customers"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "email",
                        ColumnRule::Redact {
                            keep_last: 4,
                            mask_char: '*',
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "orders"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("order_id", ColumnRule::Keep),
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new("total_cents", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "order_items"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("item_id", ColumnRule::Keep),
                    ColumnPolicy::new("order_id", ColumnRule::Keep),
                    ColumnPolicy::new("product_id", ColumnRule::Keep),
                    ColumnPolicy::new("qty", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "products"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("product_id", ColumnRule::Keep),
                    ColumnPolicy::new("sku", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "audit_logs"),
                mode: TableMode::Truncate,
                columns: vec![
                    ColumnPolicy::new("log_id", ColumnRule::Keep),
                    ColumnPolicy::new("message", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: Some(SubsettingConfig {
            targets: vec![SubsetTarget {
                target_table: TableId::new("dbo", "customers"),
                sample_percent: 10.0,
                root_predicate: None,
            }],
            seed_ref: "deterministic-seed-v1".to_owned(),
            lookup_mode,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![],
        }),
    };

    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "customers"),
            BTreeMap::from([
                ("customer_id".to_owned(), ClassificationLabel::Public),
                ("email".to_owned(), ClassificationLabel::Pii),
            ]),
        ),
        (
            TableId::new("dbo", "orders"),
            BTreeMap::from([
                ("order_id".to_owned(), ClassificationLabel::Public),
                ("customer_id".to_owned(), ClassificationLabel::Public),
                ("total_cents".to_owned(), ClassificationLabel::Public),
            ]),
        ),
        (
            TableId::new("dbo", "order_items"),
            BTreeMap::from([
                ("item_id".to_owned(), ClassificationLabel::Public),
                ("order_id".to_owned(), ClassificationLabel::Public),
                ("product_id".to_owned(), ClassificationLabel::Public),
                ("qty".to_owned(), ClassificationLabel::Public),
            ]),
        ),
        (
            TableId::new("dbo", "products"),
            BTreeMap::from([
                ("product_id".to_owned(), ClassificationLabel::Public),
                ("sku".to_owned(), ClassificationLabel::Public),
            ]),
        ),
        (
            TableId::new("dbo", "audit_logs"),
            BTreeMap::from([
                ("log_id".to_owned(), ClassificationLabel::Public),
                ("message".to_owned(), ClassificationLabel::Public),
            ]),
        ),
    ]);

    (policy, cls)
}

fn collect_i64_col(batches: &[RecordBatch], col_name: &str) -> BTreeSet<i64> {
    let mut out = BTreeSet::new();
    for b in batches {
        let idx = b.schema().index_of(col_name).unwrap();
        let arr = b.column(idx).as_any().downcast_ref::<Int64Array>().unwrap();
        for i in 0..arr.len() {
            if !arr.is_null(i) {
                out.insert(arr.value(i));
            }
        }
    }
    out
}

async fn run_subset_scenario(
    worker_count: usize,
    lookup_mode: LookupTableMode,
    kept_key_budget: usize,
) -> (
    Arc<MultiTableSyntheticSource>,
    Arc<MemoryMultiTableSink>,
    unbak_worker::MultiTableExecutionReport,
) {
    let source = Arc::new(MultiTableSyntheticSource::new(4));
    let sink = Arc::new(MemoryMultiTableSink::new());
    let (policy, cls) = build_policy_and_cls(lookup_mode);
    let plan = PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile");

    let kp = NoopKeyProvider;
    let mut table_transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
    for (tid, tplan) in &plan.tables {
        let deid = DeidTransform::from_plan(tplan.clone(), &kp)
            .await
            .expect("deid");
        table_transforms.insert(tid.clone(), vec![Arc::new(deid)]);
    }

    let ctx = Ctx::new(
        RunId::new("run-subset-e2e"),
        Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );

    let report = WorkerRunner::run_policy_plan(
        &ctx,
        worker_count,
        8 * 1024 * 1024,
        kept_key_budget,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &table_transforms,
    )
    .await
    .expect("run_policy_plan");

    (source, sink, report)
}

#[tokio::test]
async fn subsetting_preserves_referential_integrity_truncates_without_scan_and_is_worker_deterministic()
 {
    let (src_1, sink_1, rep_1) = run_subset_scenario(
        1,
        LookupTableMode::ReferencedOnly,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
    )
    .await;
    let (src_4, sink_4, rep_4) = run_subset_scenario(
        4,
        LookupTableMode::ReferencedOnly,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
    )
    .await;
    // Tiny kept-key budget (64 bytes) forces disk spilling!
    let (_src_spill, sink_spill, rep_spill) =
        run_subset_scenario(4, LookupTableMode::ReferencedOnly, 64).await;

    // 1. Truncate table performed 0 source plan/read calls and emitted 0 rows with exact schema.
    assert_eq!(src_1.audit_plan_calls.load(Ordering::SeqCst), 0);
    assert_eq!(src_1.audit_read_calls.load(Ordering::SeqCst), 0);
    assert_eq!(src_4.audit_plan_calls.load(Ordering::SeqCst), 0);
    assert_eq!(src_4.audit_read_calls.load(Ordering::SeqCst), 0);

    let audit_id = TableId::new("dbo", "audit_logs");
    assert_eq!(rep_1.table_reports[&audit_id].commit_info.total_rows, 0);
    assert!(sink_1.committed_batches(&audit_id).is_empty());
    let audit_schema = sink_1.committed_schema(&audit_id).expect("audit schema");
    assert_eq!(audit_schema.fields().len(), 2);
    assert_eq!(audit_schema.field(0).name(), "log_id");
    assert_eq!(audit_schema.field(1).name(), "message");

    // 2. Referential integrity: zero orphaned foreign keys across customers -> orders -> order_items -> products.
    let cust_ids = collect_i64_col(
        &sink_1.committed_batches(&TableId::new("dbo", "customers")),
        "customer_id",
    );
    let order_ids = collect_i64_col(
        &sink_1.committed_batches(&TableId::new("dbo", "orders")),
        "order_id",
    );
    let order_cust_ids = collect_i64_col(
        &sink_1.committed_batches(&TableId::new("dbo", "orders")),
        "customer_id",
    );
    let item_order_ids = collect_i64_col(
        &sink_1.committed_batches(&TableId::new("dbo", "order_items")),
        "order_id",
    );
    let item_prod_ids = collect_i64_col(
        &sink_1.committed_batches(&TableId::new("dbo", "order_items")),
        "product_id",
    );
    let prod_ids = collect_i64_col(
        &sink_1.committed_batches(&TableId::new("dbo", "products")),
        "product_id",
    );

    assert!(!cust_ids.is_empty() && cust_ids.len() < 200);
    // Every kept order references a kept customer (zero orphans).
    assert!(order_cust_ids.is_subset(&cust_ids));
    // Every kept customer has 3 orders.
    assert_eq!(order_ids.len(), cust_ids.len() * 3);
    // Every kept order_item references a kept order and a kept product (zero orphans).
    assert!(item_order_ids.is_subset(&order_ids));
    assert!(item_prod_ids.is_subset(&prod_ids));
    // In ReferencedOnly mode, products contains ONLY products referenced by kept order_items.
    assert_eq!(prod_ids, item_prod_ids);

    // 3. Single-worker vs 4-worker vs disk-spilling runs produce byte-identical Arrow IPC output.
    assert!(
        rep_spill.kept_key_spills > 0,
        "expected disk spills under 64B budget"
    );
    assert_eq!(rep_1.wave_order, rep_4.wave_order);
    for tid in [
        TableId::new("dbo", "customers"),
        TableId::new("dbo", "orders"),
        TableId::new("dbo", "order_items"),
        TableId::new("dbo", "products"),
    ] {
        let schema = sink_1.committed_schema(&tid).unwrap();
        let b1 = sink_1.committed_batches(&tid);
        let b4 = sink_4.committed_batches(&tid);
        let bs = sink_spill.committed_batches(&tid);
        compare_batch_slices(&b1, &b4, CompareOrder::Exact).expect("1w == 4w");
        compare_batch_slices(&b1, &bs, CompareOrder::Exact).expect("1w == spill");
        assert_eq!(
            batches_to_ipc_stream(&schema, &b1).unwrap(),
            batches_to_ipc_stream(&schema, &b4).unwrap(),
            "IPC bytes must match for {tid}"
        );
        assert_eq!(
            batches_to_ipc_stream(&schema, &b1).unwrap(),
            batches_to_ipc_stream(&schema, &bs).unwrap(),
            "spilled IPC bytes must match for {tid}"
        );
    }

    // 4. In LookupTableMode::Full, all 50 products are retained.
    let (_src_full, sink_full, _rep_full) =
        run_subset_scenario(2, LookupTableMode::Full, DEFAULT_KEPT_KEY_MEMORY_BUDGET).await;
    let full_prod_ids = collect_i64_col(
        &sink_full.committed_batches(&TableId::new("dbo", "products")),
        "product_id",
    );
    assert_eq!(full_prod_ids.len(), 50);
}

struct ActiveCounterGuard {
    active: Arc<AtomicUsize>,
}

impl ActiveCounterGuard {
    fn enter(active: &Arc<AtomicUsize>, peak: &Arc<AtomicUsize>) -> Self {
        let now = active.fetch_add(1, Ordering::SeqCst) + 1;
        peak.fetch_max(now, Ordering::SeqCst);
        Self {
            active: Arc::clone(active),
        }
    }
}

impl Drop for ActiveCounterGuard {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}

fn build_independent_wave_plan(
    table_names: &[&str],
    truncate_tables: &[&str],
) -> (Catalog, unbak_policy::CompiledPolicyPlan) {
    let mut tables = Vec::new();
    let mut table_policies = Vec::new();

    for &name in table_names {
        let tid = TableId::new("dbo", name);
        tables.push(TableMeta {
            id: tid.clone(),
            columns: vec![
                col("id", 0, LogicalType::Int64, true),
                col("label", 1, LogicalType::Utf8, false),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(10),
            estimated_bytes: None,
        });
        let mode = if truncate_tables.contains(&name) {
            TableMode::Truncate
        } else {
            TableMode::DeIdentify
        };
        table_policies.push(TablePolicy {
            table: tid,
            mode,
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new("label", ColumnRule::Keep),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        });
    }

    let mut cls = BTreeMap::new();
    for t in &tables {
        cls.insert(
            t.id.clone(),
            BTreeMap::from([
                ("id".to_owned(), ClassificationLabel::Public),
                ("label".to_owned(), ClassificationLabel::Public),
            ]),
        );
    }

    let catalog = Catalog {
        source_kind: "synthetic-wave".to_owned(),
        database_name: Some("wave_db".to_owned()),
        snapshot_id: Some("snap-wave".to_owned()),
        tables,
    };

    let policy = PolicySpec {
        id: "pol-wave-test".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: table_policies,
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };
    let compiled =
        PolicyCompiler::compile_policy(&policy, &catalog, &cls).expect("compile wave policy");
    (catalog, compiled)
}

fn make_two_col_batch(schema: SchemaRef, start_id: i64, rows: usize) -> RecordBatch {
    let ids: Vec<i64> = (start_id..start_id + i64::try_from(rows).unwrap()).collect();
    let labels: Vec<String> = ids.iter().map(|i| format!("row-{i}")).collect();
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(labels)),
        ],
    )
    .unwrap()
}

struct BarrierWaveSource {
    catalog: Catalog,
    batches_by_table: BTreeMap<TableId, RecordBatch>,
    partitions_per_table: usize,
    plan_barrier: Arc<tokio::sync::Barrier>,
    read_barrier: Arc<tokio::sync::Barrier>,
    active_reads: Arc<AtomicUsize>,
    peak_active_reads: Arc<AtomicUsize>,
}

#[async_trait]
impl Source for BarrierWaveSource {
    fn kind(&self) -> &'static str {
        "synthetic-wave-barrier"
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
        // Requires both independent tables to enter `source.plan` concurrently.
        self.plan_barrier.wait().await;
        let batch = self.batches_by_table.get(&sel.table).unwrap();
        let total = batch.num_rows();
        let per_part = (total / self.partitions_per_table).max(1);
        let mut partitions = Vec::new();
        for ordinal in 0..self.partitions_per_table {
            let start = ordinal * per_part;
            let end = if ordinal + 1 == self.partitions_per_table {
                total
            } else {
                (start + per_part).min(total)
            };
            partitions.push(Partition::new(
                self.kind(),
                sel.clone(),
                PartitionSpec::Range {
                    ordinal: u64::try_from(ordinal).unwrap(),
                    start_offset: u64::try_from(start).unwrap(),
                    end_offset: u64::try_from(end).unwrap(),
                },
                None,
            ));
        }
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: None,
            estimated_rows: Some(u64::try_from(total).unwrap()),
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        let _guard = ActiveCounterGuard::enter(&self.active_reads, &self.peak_active_reads);
        let (ordinal, start, end) = match part.spec {
            PartitionSpec::Range {
                ordinal,
                start_offset,
                end_offset,
            } => (
                ordinal,
                usize::try_from(start_offset).unwrap(),
                usize::try_from(end_offset).unwrap(),
            ),
            _ => unreachable!("range partition expected"),
        };
        if ordinal == 0 {
            // Requires both independent tables to enter `source.read` concurrently.
            self.read_barrier.wait().await;
        }
        let full = self.batches_by_table.get(&part.selection.table).unwrap();
        let sliced = full.slice(start, end - start);
        Ok(Box::pin(futures::stream::iter(vec![Ok(sliced)])))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps::default()
    }
}

struct BarrierWaveSink {
    mapper: DummyTypeMapper,
    prepare_barrier: Arc<tokio::sync::Barrier>,
    barrier_tables: BTreeSet<TableId>,
    active_prepares: Arc<AtomicUsize>,
    peak_active_prepares: Arc<AtomicUsize>,
    committed: Mutex<BTreeMap<TableId, Vec<RecordBatch>>>,
    staged: Mutex<BTreeMap<String, BTreeMap<PartitionId, Vec<RecordBatch>>>>,
}

#[async_trait]
impl Sink for BarrierWaveSink {
    fn kind(&self) -> &'static str {
        "synthetic-wave-barrier-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        _mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        let _guard = ActiveCounterGuard::enter(&self.active_prepares, &self.peak_active_prepares);
        if self.barrier_tables.contains(&schema.table) {
            // Requires both independent tables to enter `sink.prepare` concurrently.
            self.prepare_barrier.wait().await;
        }
        let stage_id = format!("stage-{}", schema.table);
        self.staged
            .lock()
            .unwrap()
            .insert(stage_id.clone(), BTreeMap::new());
        Ok(StageHandle {
            stage_id,
            target_table: schema.table.clone(),
            mode: WriteMode::Raw,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut collected = Vec::new();
        let mut rows = 0_u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            rows += u64::try_from(batch.num_rows()).unwrap();
            collected.push(batch);
        }
        self.staged
            .lock()
            .unwrap()
            .entry(handle.stage_id.clone())
            .or_default()
            .insert(part.id, collected);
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
        let parts = self
            .staged
            .lock()
            .unwrap()
            .remove(&handle.stage_id)
            .unwrap_or_default();
        let mut rows = 0_u64;
        let mut out = Vec::new();
        for w in &writes {
            rows += w.rows_written;
            if let Some(batches) = parts.get(&w.partition_id) {
                out.extend(batches.iter().cloned());
            }
        }
        self.committed
            .lock()
            .unwrap()
            .insert(handle.target_table, out);
        Ok(CommitInfo {
            commit_id: handle.stage_id,
            total_rows: rows,
            total_bytes: rows * 16,
            partitions_committed: writes.len(),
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

#[tokio::test]
async fn wave_executes_independent_tables_concurrently_without_exceeding_worker_count() {
    let (catalog, plan) =
        build_independent_wave_plan(&["alpha", "beta", "gamma_truncate"], &["gamma_truncate"]);
    assert_eq!(plan.waves.len(), 1);

    let alpha_id = TableId::new("dbo", "alpha");
    let beta_id = TableId::new("dbo", "beta");
    let gamma_id = TableId::new("dbo", "gamma_truncate");

    let mut batches_by_table = BTreeMap::new();
    for tmeta in &catalog.tables {
        batches_by_table.insert(
            tmeta.id.clone(),
            make_two_col_batch(tmeta.to_arrow_schema().unwrap(), 1, 12),
        );
    }

    let worker_count = 2;
    let source = Arc::new(BarrierWaveSource {
        catalog,
        batches_by_table,
        partitions_per_table: 3,
        plan_barrier: Arc::new(tokio::sync::Barrier::new(2)),
        read_barrier: Arc::new(tokio::sync::Barrier::new(2)),
        active_reads: Arc::new(AtomicUsize::new(0)),
        peak_active_reads: Arc::new(AtomicUsize::new(0)),
    });
    let sink = Arc::new(BarrierWaveSink {
        mapper: DummyTypeMapper,
        prepare_barrier: Arc::new(tokio::sync::Barrier::new(2)),
        barrier_tables: BTreeSet::from([alpha_id.clone(), beta_id.clone()]),
        active_prepares: Arc::new(AtomicUsize::new(0)),
        peak_active_prepares: Arc::new(AtomicUsize::new(0)),
        committed: Mutex::new(BTreeMap::new()),
        staged: Mutex::new(BTreeMap::new()),
    });

    let ctx = Ctx::new(
        RunId::new("run-wave-concurrency"),
        Arc::new(ByteBudget::new(8 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );

    let report = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        WorkerRunner::run_policy_plan(
            &ctx,
            worker_count,
            2 * 1024 * 1024,
            DEFAULT_KEPT_KEY_MEMORY_BUDGET,
            Arc::clone(&source) as Arc<dyn Source>,
            Arc::clone(&sink) as Arc<dyn Sink>,
            &plan,
            WriteMode::Raw,
            &BTreeMap::new(),
        ),
    )
    .await
    .expect("two independent tables must overlap in plan, prepare, and read (timed out)")
    .expect("run_policy_plan");

    assert_eq!(
        report.wave_order,
        vec![vec![alpha_id.clone(), beta_id.clone(), gamma_id.clone()]]
    );
    assert_eq!(report.table_reports[&alpha_id].commit_info.total_rows, 12);
    assert_eq!(report.table_reports[&beta_id].commit_info.total_rows, 12);
    assert_eq!(report.table_reports[&gamma_id].commit_info.total_rows, 0);
    assert!(source.peak_active_reads.load(Ordering::SeqCst) <= worker_count);
    assert!(sink.peak_active_prepares.load(Ordering::SeqCst) <= worker_count);
    assert_eq!(source.peak_active_reads.load(Ordering::SeqCst), 2);
}

struct FailingWaveSource {
    catalog: Catalog,
    fail_table: TableId,
    read_barrier: Arc<tokio::sync::Barrier>,
    peer_cancel_tokens: Mutex<BTreeMap<TableId, CancellationToken>>,
    plan_notify_table: Option<(TableId, Arc<tokio::sync::Notify>)>,
}

#[async_trait]
impl Source for FailingWaveSource {
    fn kind(&self) -> &'static str {
        "synthetic-wave-failing"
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
        if let Some((target, notify)) = &self.plan_notify_table
            && *target == sel.table
        {
            notify.notify_waiters();
        }
        let partitions = (0..2_u64)
            .map(|ordinal| {
                Partition::new(
                    self.kind(),
                    sel.clone(),
                    PartitionSpec::Range {
                        ordinal,
                        start_offset: ordinal * 5,
                        end_offset: (ordinal + 1) * 5,
                    },
                    None,
                )
            })
            .collect();
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: None,
            estimated_rows: Some(10),
            warnings: vec![],
        })
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        let table = &part.selection.table;
        if *table != self.fail_table {
            self.peer_cancel_tokens
                .lock()
                .unwrap()
                .insert(table.clone(), ctx.cancel().clone());
        }
        // Synchronize all 3 tables so peers are actively running when `fail_table` errors.
        self.read_barrier.wait().await;
        if *table == self.fail_table {
            return Err(Error::transient(
                "injected_read_failure",
                "simulated partition read error",
            ));
        }
        ctx.cancel().cancelled().await;
        Err(Error::Cancelled)
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps::default()
    }
}

struct AbortTrackingSink {
    mapper: DummyTypeMapper,
    fail_prepare_table: Option<TableId>,
    fail_prepare_wait: Option<Arc<tokio::sync::Notify>>,
    aborted: Mutex<Vec<StageHandle>>,
    committed: Mutex<Vec<TableId>>,
}

#[async_trait]
impl Sink for AbortTrackingSink {
    fn kind(&self) -> &'static str {
        "synthetic-abort-tracking-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        _mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        if self.fail_prepare_table.as_ref() == Some(&schema.table) {
            if let Some(notify) = &self.fail_prepare_wait {
                notify.notified().await;
            }
            return Err(Error::transient(
                "injected_prepare_failure",
                "simulated sink prepare failure",
            ));
        }
        Ok(StageHandle {
            stage_id: format!("stage-{}", schema.table),
            target_table: schema.table.clone(),
            mode: WriteMode::Raw,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _handle: &StageHandle,
        part: &Partition,
        _batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: 0,
            bytes_written: 0,
            artifact_ids: vec![],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        self.committed.lock().unwrap().push(handle.target_table);
        Ok(CommitInfo {
            commit_id: handle.stage_id,
            total_rows: 0,
            total_bytes: 0,
            partitions_committed: writes.len(),
        })
    }

    async fn abort(&self, _ctx: &Ctx, handle: StageHandle) -> unbak_core::Result<()> {
        self.aborted.lock().unwrap().push(handle);
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

#[tokio::test]
async fn wave_error_cancels_peer_tables_and_aborts_all_uncommitted_stages() {
    let (catalog, plan) = build_independent_wave_plan(&["t1", "t2", "t3"], &[]);
    let t1 = TableId::new("dbo", "t1");
    let t2 = TableId::new("dbo", "t2");
    let t3 = TableId::new("dbo", "t3");

    let source = Arc::new(FailingWaveSource {
        catalog,
        fail_table: t1.clone(),
        read_barrier: Arc::new(tokio::sync::Barrier::new(3)),
        peer_cancel_tokens: Mutex::new(BTreeMap::new()),
        plan_notify_table: None,
    });
    let sink = Arc::new(AbortTrackingSink {
        mapper: DummyTypeMapper,
        fail_prepare_table: None,
        fail_prepare_wait: None,
        aborted: Mutex::new(Vec::new()),
        committed: Mutex::new(Vec::new()),
    });

    let parent_cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("run-wave-failure"),
        Arc::new(ByteBudget::new(8 * 1024 * 1024).unwrap()),
        parent_cancel.clone(),
    );

    let err = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        WorkerRunner::run_policy_plan(
            &ctx,
            3,
            2 * 1024 * 1024,
            DEFAULT_KEPT_KEY_MEMORY_BUDGET,
            Arc::clone(&source) as Arc<dyn Source>,
            Arc::clone(&sink) as Arc<dyn Sink>,
            &plan,
            WriteMode::Raw,
            &BTreeMap::new(),
        ),
    )
    .await
    .expect("wave failure must cancel peers promptly without hanging")
    .expect_err("expected wave failure");

    assert!(err.to_string().contains("simulated partition read error"));
    // Wave uses a child token so parent ctx cancellation token remains uncancelled.
    assert!(!parent_cancel.is_cancelled());

    let peer_tokens = source.peer_cancel_tokens.lock().unwrap();
    assert!(
        peer_tokens
            .get(&t2)
            .is_some_and(CancellationToken::is_cancelled),
        "peer table t2 must be cancelled via wave child token"
    );
    assert!(
        peer_tokens
            .get(&t3)
            .is_some_and(CancellationToken::is_cancelled),
        "peer table t3 must be cancelled via wave child token"
    );

    let aborted_tables: BTreeSet<TableId> = sink
        .aborted
        .lock()
        .unwrap()
        .iter()
        .map(|h| h.target_table.clone())
        .collect();
    assert_eq!(aborted_tables, BTreeSet::from([t1, t2, t3]));
    assert!(sink.committed.lock().unwrap().is_empty());
}

#[tokio::test]
async fn wave_prepare_error_aborts_already_prepared_peer_stages() {
    let (catalog, plan) = build_independent_wave_plan(&["p1", "p2", "p3"], &[]);
    let p1 = TableId::new("dbo", "p1");
    let p2 = TableId::new("dbo", "p2");
    let p3 = TableId::new("dbo", "p3");

    // With worker_count = 2, p1 finishes sink.prepare and registers its stage before that
    // worker picks up p3's source.plan; p3 then releases p2 to fail in sink.prepare.
    let p1_prepared = Arc::new(tokio::sync::Notify::new());
    let source = Arc::new(FailingWaveSource {
        catalog,
        fail_table: p2.clone(),
        read_barrier: Arc::new(tokio::sync::Barrier::new(1)),
        peer_cancel_tokens: Mutex::new(BTreeMap::new()),
        plan_notify_table: Some((p3, Arc::clone(&p1_prepared))),
    });
    let sink = Arc::new(AbortTrackingSink {
        mapper: DummyTypeMapper,
        fail_prepare_table: Some(p2),
        fail_prepare_wait: Some(p1_prepared),
        aborted: Mutex::new(Vec::new()),
        committed: Mutex::new(Vec::new()),
    });

    let ctx = Ctx::new(
        RunId::new("run-wave-prepare-failure"),
        Arc::new(ByteBudget::new(8 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );

    let err = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        WorkerRunner::run_policy_plan(
            &ctx,
            2,
            2 * 1024 * 1024,
            DEFAULT_KEPT_KEY_MEMORY_BUDGET,
            Arc::clone(&source) as Arc<dyn Source>,
            Arc::clone(&sink) as Arc<dyn Sink>,
            &plan,
            WriteMode::Raw,
            &BTreeMap::new(),
        ),
    )
    .await
    .expect("prepare failure must complete promptly")
    .expect_err("expected prepare failure");

    assert!(err.to_string().contains("simulated sink prepare failure"));
    let aborted_tables: BTreeSet<TableId> = sink
        .aborted
        .lock()
        .unwrap()
        .iter()
        .map(|h| h.target_table.clone())
        .collect();
    assert!(
        aborted_tables.contains(&p1),
        "already-prepared peer stage p1 must be aborted, got {aborted_tables:?}"
    );
}

#[tokio::test]
async fn preserve_destination_skips_source_and_sink_completely_and_reports_zero_rows() {
    let source = Arc::new(MultiTableSyntheticSource::new(2));
    let sink = Arc::new(MemoryMultiTableSink::new());
    let (mut policy, cls) = build_policy_and_cls(LookupTableMode::Full);

    let audit_id = TableId::new("dbo", "audit_logs");
    let audit_policy = policy
        .tables
        .iter_mut()
        .find(|t| t.table == audit_id)
        .expect("audit_logs policy");
    audit_policy.mode = TableMode::PreserveDestination;

    let plan = PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile");

    let kp = NoopKeyProvider;
    let mut table_transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
    for (tid, tplan) in &plan.tables {
        let deid = DeidTransform::from_plan(tplan.clone(), &kp)
            .await
            .expect("deid");
        table_transforms.insert(tid.clone(), vec![Arc::new(deid)]);
    }

    let ctx = Ctx::new(
        RunId::new("run-preserve-destination-e2e"),
        Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );

    let report = WorkerRunner::run_policy_plan(
        &ctx,
        2,
        8 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &table_transforms,
    )
    .await
    .expect("run_policy_plan");

    // Zero source.plan and source.read calls for the preserved table.
    assert_eq!(source.audit_plan_calls.load(Ordering::SeqCst), 0);
    assert_eq!(source.audit_read_calls.load(Ordering::SeqCst), 0);

    // Zero sink.prepare, sink.write, and sink.commit calls for the preserved table.
    assert!(
        !sink.schemas.lock().unwrap().contains_key(&audit_id),
        "sink.prepare must not be called for PreserveDestination table"
    );
    assert!(
        !sink
            .staged
            .lock()
            .unwrap()
            .keys()
            .any(|(tid, _)| tid == &audit_id),
        "sink.write must not be called for PreserveDestination table"
    );
    assert!(
        !sink.committed.lock().unwrap().contains_key(&audit_id),
        "sink.commit must not be called for PreserveDestination table"
    );

    // Execution report records PreserveDestination with zero rows, bytes, and partitions.
    let audit_report = report
        .table_reports
        .get(&audit_id)
        .expect("TableExecutionReport for preserved table");
    assert_eq!(audit_report.mode, TableMode::PreserveDestination);
    assert_eq!(audit_report.commit_info.total_rows, 0);
    assert_eq!(audit_report.commit_info.total_bytes, 0);
    assert_eq!(audit_report.commit_info.partitions_committed, 0);
    assert!(audit_report.partition_reports.is_empty());

    // Non-preserved tables still executed and committed normally.
    assert!(
        sink.committed
            .lock()
            .unwrap()
            .contains_key(&TableId::new("dbo", "customers"))
    );
}

#[tokio::test]
async fn related_parent_and_child_targets_retain_union_and_cascade_to_grandchildren() {
    let source = Arc::new(MultiTableSyntheticSource::new(4));
    let policy = PolicySpec {
        id: "pol-union-e2e".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        virtual_foreign_keys: Vec::new(),
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "customers"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new("email", ColumnRule::Null),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "orders"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("order_id", ColumnRule::Keep),
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new("total_cents", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "order_items"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("item_id", ColumnRule::Keep),
                    ColumnPolicy::new("order_id", ColumnRule::Keep),
                    ColumnPolicy::new("product_id", ColumnRule::Keep),
                    ColumnPolicy::new("qty", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "products"),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("product_id", ColumnRule::Keep),
                    ColumnPolicy::new("sku", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        // Target 1: 10% of customers.
        // Target 2: 100% of high-value orders (total_cents >= 15000).
        // Orders should retain the UNION of orders belonging to kept customers AND orders with total_cents >= 15000.
        subsetting: Some(SubsettingConfig {
            targets: vec![
                SubsetTarget {
                    target_table: TableId::new("dbo", "customers"),
                    sample_percent: 10.0,
                    root_predicate: None,
                },
                SubsetTarget {
                    target_table: TableId::new("dbo", "orders"),
                    sample_percent: 100.0,
                    root_predicate: Some(RowPredicate::parse("total_cents >= 15000").unwrap()),
                },
            ],
            seed_ref: "union-e2e-seed".to_owned(),
            lookup_mode: LookupTableMode::ReferencedOnly,
            out_of_subset_mode: unbak_policy::OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![],
        }),
    };
    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "customers"),
            BTreeMap::from([
                ("customer_id".to_owned(), ClassificationLabel::Public),
                ("email".to_owned(), ClassificationLabel::Pii),
            ]),
        ),
        (
            TableId::new("dbo", "orders"),
            BTreeMap::from([
                ("order_id".to_owned(), ClassificationLabel::Public),
                ("customer_id".to_owned(), ClassificationLabel::Public),
                ("total_cents".to_owned(), ClassificationLabel::Public),
            ]),
        ),
        (
            TableId::new("dbo", "order_items"),
            BTreeMap::from([
                ("item_id".to_owned(), ClassificationLabel::Public),
                ("order_id".to_owned(), ClassificationLabel::Public),
                ("product_id".to_owned(), ClassificationLabel::Public),
                ("qty".to_owned(), ClassificationLabel::Public),
            ]),
        ),
        (
            TableId::new("dbo", "products"),
            BTreeMap::from([
                ("product_id".to_owned(), ClassificationLabel::Public),
                ("sku".to_owned(), ClassificationLabel::Public),
            ]),
        ),
    ]);

    let plan =
        PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile union plan");
    // Wave 0: customers, Wave 1: orders (union), Wave 2: order_items, Wave 3: products
    assert_eq!(plan.waves.len(), 4);
    assert_eq!(
        plan.waves[0].tables[0].table,
        TableId::new("dbo", "customers")
    );
    assert_eq!(plan.waves[1].tables[0].table, TableId::new("dbo", "orders"));

    let sink = Arc::new(MemoryMultiTableSink::new());
    let ctx = Ctx::new(
        RunId::new("run-union-e2e"),
        Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );

    let _report = WorkerRunner::run_policy_plan(
        &ctx,
        2,
        2 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &BTreeMap::new(),
    )
    .await
    .expect("run union plan");

    let committed = sink.committed.lock().unwrap();
    let kept_customers =
        collect_i64_col(&committed[&TableId::new("dbo", "customers")], "customer_id");
    assert!(!kept_customers.is_empty() && kept_customers.len() < 200);

    let kept_order_ids = collect_i64_col(&committed[&TableId::new("dbo", "orders")], "order_id");

    // Compute expected union directly from source orders data:
    // keep order if (customer_id in kept_customers) OR (total_cents >= 15000).
    let mut expected_order_ids = BTreeSet::new();
    let mut only_from_parent = 0usize;
    let mut only_from_child_rule = 0usize;
    let orders_batch = &source.batches_by_table[&TableId::new("dbo", "orders")];
    let oid = orders_batch
        .column_by_name("order_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap();
    let cid = orders_batch
        .column_by_name("customer_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap();
    let total = orders_batch
        .column_by_name("total_cents")
        .unwrap()
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap();
    for i in 0..orders_batch.num_rows() {
        let from_parent = kept_customers.contains(&cid.value(i));
        let from_rule = total.value(i) >= 15_000;
        if from_parent || from_rule {
            expected_order_ids.insert(oid.value(i));
            if from_parent && !from_rule {
                only_from_parent += 1;
            } else if from_rule && !from_parent {
                only_from_child_rule += 1;
            }
        }
    }
    assert!(
        only_from_parent > 0,
        "test must exercise parent-referenced rows not matching child rule"
    );
    assert!(
        only_from_child_rule > 0,
        "test must exercise child-targeted rows whose parent was not sampled"
    );
    assert_eq!(kept_order_ids, expected_order_ids);

    // Grandchild order_items must cascade from the full union set of kept_order_ids.
    let kept_item_order_ids =
        collect_i64_col(&committed[&TableId::new("dbo", "order_items")], "order_id");
    assert!(!kept_item_order_ids.is_empty());
    assert!(kept_item_order_ids.is_subset(&kept_order_ids));
    // Verify at least one grandchild item came from a child-rule-only order.
    let mut expected_item_order_ids = BTreeSet::new();
    let items_batch = &source.batches_by_table[&TableId::new("dbo", "order_items")];
    let item_oid = items_batch
        .column_by_name("order_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap();
    for i in 0..items_batch.num_rows() {
        if expected_order_ids.contains(&item_oid.value(i)) {
            expected_item_order_ids.insert(item_oid.value(i));
        }
    }
    assert_eq!(kept_item_order_ids, expected_item_order_ids);
}

#[tokio::test]
async fn clear_only_run_truncates_without_source_reads_or_post_job_scripts() {
    struct FailOnSourceAccess {
        catalog: Catalog,
        plan_calls: AtomicUsize,
        read_calls: AtomicUsize,
    }

    #[async_trait]
    impl Source for FailOnSourceAccess {
        fn kind(&self) -> &'static str {
            "fail-on-access"
        }

        fn capabilities(&self) -> SourceCaps {
            SourceCaps::default()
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

        async fn plan(&self, _ctx: &Ctx, _sel: &Selection) -> unbak_core::Result<ReadPlan> {
            self.plan_calls.fetch_add(1, Ordering::SeqCst);
            Err(Error::bug("clear-only runs must never call source.plan"))
        }

        async fn read(
            &self,
            _ctx: &Ctx,
            _part: &Partition,
        ) -> unbak_core::Result<SendableBatchStream> {
            self.read_calls.fetch_add(1, Ordering::SeqCst);
            Err(Error::bug("clear-only runs must never call source.read"))
        }
    }

    let base_source = MultiTableSyntheticSource::new(2);
    let source = Arc::new(FailOnSourceAccess {
        catalog: base_source.catalog.clone(),
        plan_calls: AtomicUsize::new(0),
        read_calls: AtomicUsize::new(0),
    });

    let policy = PolicySpec {
        id: "pol-clear-only".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                table: TableId::new("dbo", "customers"),
                mode: TableMode::DeIdentify,
                row_rules: vec![],
                columns: vec![ColumnPolicy::new("customer_id", ColumnRule::Keep)],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                table: TableId::new("dbo", "orders"),
                mode: TableMode::DeIdentify,
                row_rules: vec![],
                columns: vec![ColumnPolicy::new("order_id", ColumnRule::Keep)],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };

    let cls = BTreeMap::from([
        (
            TableId::new("dbo", "customers"),
            BTreeMap::from([("customer_id".to_owned(), ClassificationLabel::Public)]),
        ),
        (
            TableId::new("dbo", "orders"),
            BTreeMap::from([("order_id".to_owned(), ClassificationLabel::Public)]),
        ),
    ]);

    let plan = PolicyCompiler::compile_policy(&policy, &source.catalog, &cls)
        .expect("compile clear-only policy");

    let post_job_scripts = vec![unbak_worker::PostJobScriptSpec {
        id: uuid::Uuid::new_v4(),
        name: "post-sync-check".to_owned(),
        sql: "SELECT 1".to_owned(),
        enabled: true,
        on_failure: unbak_worker::PostJobFailurePolicy::FailRun,
        timeout: std::time::Duration::from_secs(5),
    }];

    // 1. Full clear: both tables truncated, 0 source calls, 0 rows written, 0 post-job scripts run.
    let sink = Arc::new(MemoryMultiTableSink::new());
    let ctx = Ctx::new(
        RunId::new("run-clear-all"),
        Arc::new(ByteBudget::new(8 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );
    let report = WorkerRunner::run_policy_plan_clear_only(
        &ctx,
        2,
        2 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &BTreeMap::new(),
        &post_job_scripts,
        None,
        None,
    )
    .await
    .expect("run full clear_only plan");

    assert_eq!(source.plan_calls.load(Ordering::SeqCst), 0);
    assert_eq!(source.read_calls.load(Ordering::SeqCst), 0);
    assert!(report.post_job.outcomes.is_empty());
    assert!(!report.post_job.failed);
    assert_eq!(report.table_reports.len(), 2);
    for table_report in report.table_reports.values() {
        assert_eq!(table_report.mode, TableMode::Truncate);
        assert_eq!(table_report.commit_info.total_rows, 0);
    }
    {
        let committed = sink.committed.lock().unwrap();
        assert_eq!(committed.len(), 2);
        assert!(committed[&TableId::new("dbo", "customers")].is_empty());
        assert!(committed[&TableId::new("dbo", "orders")].is_empty());
    }

    // 2. Single-table clear: only dbo.orders is truncated; dbo.customers is untouched.
    let sink_single = Arc::new(MemoryMultiTableSink::new());
    let selected = std::collections::HashSet::from([TableId::new("dbo", "orders")]);
    let report_single = WorkerRunner::run_policy_plan_clear_only(
        &ctx,
        2,
        2 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink_single) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &BTreeMap::new(),
        &post_job_scripts,
        None,
        Some(&selected),
    )
    .await
    .expect("run single-table clear_only plan");

    assert_eq!(source.plan_calls.load(Ordering::SeqCst), 0);
    assert_eq!(source.read_calls.load(Ordering::SeqCst), 0);
    assert!(report_single.post_job.outcomes.is_empty());
    assert_eq!(report_single.table_reports.len(), 1);
    assert!(
        report_single
            .table_reports
            .contains_key(&TableId::new("dbo", "orders"))
    );
    {
        let committed = sink_single.committed.lock().unwrap();
        assert_eq!(committed.len(), 1);
        assert!(committed.contains_key(&TableId::new("dbo", "orders")));
        assert!(!committed.contains_key(&TableId::new("dbo", "customers")));
    }
}

#[tokio::test]
async fn sub_one_percent_sampling_is_accurate_deterministic_and_nested() {
    use arrow_schema::{DataType, Field, Schema};
    use unbak_worker::subset::{KeptKeyStore, RootSampleTransform};

    // 1. Direct RootSampleTransform accuracy & monotonic nesting across 10,000 rows:
    //    0.5% (~50 rows) must be a strict/non-empty subset of 1.0% (~100 rows) and 33.33% (~3,333 rows).
    let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
    let ids: Vec<i64> = (1..=10_000).collect();
    let batch = RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(Int64Array::from(ids))])
        .expect("build batch");

    let sample_ids = |pct: f64| -> BTreeSet<i64> {
        let store = Arc::new(
            KeptKeyStore::new(DEFAULT_KEPT_KEY_MEMORY_BUDGET, std::env::temp_dir())
                .expect("key store"),
        );
        let transform = RootSampleTransform::new(
            TableId::new("dbo", "customers"),
            pct,
            "sub-one-percent-seed".to_owned(),
            vec!["id".to_owned()],
            None,
            vec![],
            vec![],
            store,
        );
        let out = transform.apply(batch.clone()).expect("apply sample");
        collect_i64_col(&[out], "id")
    };

    let kept_half = sample_ids(0.5);
    let kept_half_repeat = sample_ids(0.5);
    let kept_one = sample_ids(1.0);
    let kept_third = sample_ids(33.33);

    assert_eq!(
        kept_half, kept_half_repeat,
        "0.5% sampling must be deterministic"
    );
    assert!(
        (20..=90).contains(&kept_half.len()),
        "expected ~50 rows (0.5% of 10,000), got {}",
        kept_half.len()
    );
    assert!(
        (60..=150).contains(&kept_one.len()),
        "expected ~100 rows (1.0% of 10,000), got {}",
        kept_one.len()
    );
    assert!(
        (3_100..=3_550).contains(&kept_third.len()),
        "expected ~3,333 rows (33.33% of 10,000), got {}",
        kept_third.len()
    );
    assert!(
        kept_half.is_subset(&kept_one),
        "0.5% sample must nest inside 1.0% sample for the same seed"
    );
    assert!(
        kept_one.is_subset(&kept_third),
        "1.0% sample must nest inside 33.33% sample for the same seed"
    );

    // 2. Full WorkerRunner E2E at 0.5% preserves FK integrity and nests inside 10.0%.
    let run_with_pct = |pct: f64| async move {
        let source = Arc::new(MultiTableSyntheticSource::new(2));
        let sink = Arc::new(MemoryMultiTableSink::new());
        let (mut policy, cls) = build_policy_and_cls(LookupTableMode::ReferencedOnly);
        policy.subsetting.as_mut().unwrap().targets[0].sample_percent = pct;
        let plan = PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile");
        let kp = NoopKeyProvider;
        let mut table_transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
        for (tid, tplan) in &plan.tables {
            let deid = DeidTransform::from_plan(tplan.clone(), &kp)
                .await
                .expect("deid");
            table_transforms.insert(tid.clone(), vec![Arc::new(deid)]);
        }
        let ctx = Ctx::new(
            RunId::new("run-sub-one-pct"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
            CancellationToken::new(),
        );
        WorkerRunner::run_policy_plan(
            &ctx,
            2,
            8 * 1024 * 1024,
            DEFAULT_KEPT_KEY_MEMORY_BUDGET,
            Arc::clone(&source) as Arc<dyn Source>,
            Arc::clone(&sink) as Arc<dyn Sink>,
            &plan,
            WriteMode::Raw,
            &table_transforms,
        )
        .await
        .expect("run_policy_plan");
        sink
    };

    let sink_half = run_with_pct(0.5).await;
    let sink_ten = run_with_pct(10.0).await;

    let half_committed = sink_half.committed.lock().unwrap();
    let ten_committed = sink_ten.committed.lock().unwrap();
    let half_customers = collect_i64_col(
        &half_committed[&TableId::new("dbo", "customers")],
        "customer_id",
    );
    let ten_customers = collect_i64_col(
        &ten_committed[&TableId::new("dbo", "customers")],
        "customer_id",
    );
    let half_order_customers = collect_i64_col(
        &half_committed[&TableId::new("dbo", "orders")],
        "customer_id",
    );

    assert!(half_customers.is_subset(&ten_customers));
    assert!(half_order_customers.is_subset(&half_customers));
}

#[tokio::test]
async fn out_of_subset_mode_truncate_skips_source_scan_and_preserves_schema() {
    use unbak_policy::OutOfSubsetTableMode;

    let source = Arc::new(MultiTableSyntheticSource::new(4));
    let sink = Arc::new(MemoryMultiTableSink::new());
    let (mut policy, cls) = build_policy_and_cls(LookupTableMode::Full);

    // Switch unconnected `dbo.audit_logs` from explicit Truncate to DeIdentify so truncation is
    // driven solely by `out_of_subset_mode: OutOfSubsetTableMode::Truncate`.
    let audit_id = TableId::new("dbo", "audit_logs");
    let audit_policy = policy
        .tables
        .iter_mut()
        .find(|t| t.table == audit_id)
        .expect("audit_logs table policy");
    audit_policy.mode = TableMode::DeIdentify;
    policy.subsetting.as_mut().unwrap().out_of_subset_mode = OutOfSubsetTableMode::Truncate;

    let plan = PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile");
    let kp = NoopKeyProvider;
    let mut table_transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
    for (tid, tplan) in &plan.tables {
        let deid = DeidTransform::from_plan(tplan.clone(), &kp)
            .await
            .expect("deid");
        table_transforms.insert(tid.clone(), vec![Arc::new(deid)]);
    }

    let ctx = Ctx::new(
        RunId::new("run-out-of-subset-truncate"),
        Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );

    let report = WorkerRunner::run_policy_plan(
        &ctx,
        2,
        8 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &table_transforms,
    )
    .await
    .expect("run_policy_plan");

    // Unconnected DeIdentify table `dbo.audit_logs` performed 0 source plan/read calls.
    assert_eq!(source.audit_plan_calls.load(Ordering::SeqCst), 0);
    assert_eq!(source.audit_read_calls.load(Ordering::SeqCst), 0);
    assert_eq!(report.table_reports[&audit_id].mode, TableMode::Truncate);
    assert_eq!(report.table_reports[&audit_id].commit_info.total_rows, 0);

    // Sink received intact schema for `dbo.audit_logs` with 0 rows.
    let schemas = sink.schemas.lock().unwrap();
    let committed = sink.committed.lock().unwrap();
    let audit_schema = schemas.get(&audit_id).expect("audit_logs schema prepared");
    assert_eq!(audit_schema.fields().len(), 2);
    assert_eq!(audit_schema.field(0).name(), "log_id");
    assert_eq!(audit_schema.field(1).name(), "message");
    assert!(committed[&audit_id].is_empty());

    // Upstream lookup table `dbo.products` remains protected and retains all 50 rows under LookupTableMode::Full.
    let product_rows: usize = committed[&TableId::new("dbo", "products")]
        .iter()
        .map(RecordBatch::num_rows)
        .sum();
    assert_eq!(product_rows, 50);
}
