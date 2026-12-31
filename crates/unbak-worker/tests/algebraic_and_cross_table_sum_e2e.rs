//! End-to-end tests for native Arrow `ColumnRule::Algebraic` and wave-based
//! `ColumnRule::CrossTableSum` execution in `unbak-worker`:
//! 1. `Noise` on `subtotal`/`tax` + `Algebraic("subtotal + tax")` on `total` across `Int64`,
//!    `Float64`, and `Decimal128(18, 2)` columns.
//! 2. `CrossTableSum` without subsetting: verifies `transactions` executes in Wave 0 before
//!    `customers` in Wave 1 and writes exact masked sums (plus empty-group fallback).
//! 3. 10% subsetting on `customers` + `CrossTableSum` from `transactions`: verifies 3-wave
//!    execution (`Wave 0: customers key_scan_only`, `Wave 1: transactions filtered + masked +
//!    accumulated`, `Wave 2: customers single atomic sink commit with exact masked sums`).

#![expect(clippy::unwrap_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use arrow_array::{Array, Decimal128Array, Float64Array, Int64Array, RecordBatch};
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
    AlgebraicNullPolicy, ClassificationLabel, ColumnPolicy, ColumnRule, DivisionByZeroBehavior,
    EmptyGroupFallback, EnvironmentTag, FiniteF64, LookupTableMode, NoiseMode,
    OutOfSubsetTableMode, PolicyCompiler, PolicySpec, PolicyState, SubsetTarget, SubsettingConfig,
    TableMode, TablePolicy,
};
use unbak_types::{LogicalType, NativeType, TypeError};
use unbak_worker::{DEFAULT_KEPT_KEY_MEMORY_BUDGET, WorkerRunner};

fn col(name: &str, ordinal: u32, lt: LogicalType, pk: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new("numeric"),
        logical_type: lt,
        nullable: !pk,
        is_primary_key: pk,
    }
}

fn ff(v: f64) -> FiniteF64 {
    FiniteF64::new(v).unwrap()
}

fn classify_catalog(catalog: &Catalog) -> BTreeMap<TableId, BTreeMap<String, ClassificationLabel>> {
    let mut out = BTreeMap::new();
    for t in &catalog.tables {
        let mut cols = BTreeMap::new();
        for c in &t.columns {
            let label = if c.is_primary_key || c.name.ends_with("_id") {
                ClassificationLabel::Public
            } else {
                ClassificationLabel::Pii
            };
            cols.insert(c.name.clone(), label);
        }
        out.insert(t.id.clone(), cols);
    }
    out
}

struct InMemorySource {
    catalog: Catalog,
    batches_by_table: BTreeMap<TableId, RecordBatch>,
    partition_count: usize,
}

#[async_trait]
impl Source for InMemorySource {
    fn kind(&self) -> &'static str {
        "in-memory-e2e"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(self.catalog.clone())
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        Err(Error::data("sample", "not supported in e2e test"))
    }

    async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
        let batch = self
            .batches_by_table
            .get(&sel.table)
            .ok_or_else(|| Error::data("in_memory_plan", format!("unknown table {}", sel.table)))?;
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
        let full = self
            .batches_by_table
            .get(&part.selection.table)
            .ok_or_else(|| {
                Error::data(
                    "in_memory_read",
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

#[derive(Default)]
struct DummyTypeMapper;

impl TypeMapper for DummyTypeMapper {
    fn kind(&self) -> &'static str {
        "recording-memory"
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
struct RecordingSink {
    mapper: DummyTypeMapper,
    schemas: Mutex<BTreeMap<TableId, SchemaRef>>,
    staged: Mutex<BTreeMap<(TableId, PartitionId), Vec<RecordBatch>>>,
    committed: Mutex<BTreeMap<TableId, Vec<RecordBatch>>>,
    prepare_counts: Mutex<BTreeMap<TableId, usize>>,
    commit_counts: Mutex<BTreeMap<TableId, usize>>,
}

impl RecordingSink {
    fn new() -> Self {
        Self::default()
    }

    fn committed_batches(&self, table: &TableId) -> Vec<RecordBatch> {
        self.committed
            .lock()
            .unwrap()
            .get(table)
            .cloned()
            .unwrap_or_default()
    }

    fn commit_count(&self, table: &TableId) -> usize {
        self.commit_counts
            .lock()
            .unwrap()
            .get(table)
            .copied()
            .unwrap_or(0)
    }

    fn prepare_count(&self, table: &TableId) -> usize {
        self.prepare_counts
            .lock()
            .unwrap()
            .get(table)
            .copied()
            .unwrap_or(0)
    }
}

#[async_trait]
impl Sink for RecordingSink {
    fn kind(&self) -> &'static str {
        "recording-memory"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        *self
            .prepare_counts
            .lock()
            .unwrap()
            .entry(schema.table.clone())
            .or_insert(0) += 1;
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
            rows += b.num_rows() as u64;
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
        *self
            .commit_counts
            .lock()
            .unwrap()
            .entry(handle.target_table.clone())
            .or_insert(0) += 1;
        let mut all_batches = Vec::new();
        let mut total_rows = 0;
        let mut staged = self.staged.lock().unwrap();
        for w in &writes {
            total_rows += w.rows_written;
            if let Some(batches) = staged.remove(&(handle.target_table.clone(), w.partition_id)) {
                all_batches.extend(batches);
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

struct DeterministicKeyProvider;

#[async_trait]
impl KeyProvider for DeterministicKeyProvider {
    async fn get_key(&self, key_name: &str) -> unbak_core::Result<SecretBytes> {
        let mut bytes = [0_u8; 32];
        for (i, b) in key_name.as_bytes().iter().enumerate() {
            bytes[i % 32] ^= b.wrapping_add(0x5A);
        }
        Ok(SecretBytes::new(bytes.to_vec()))
    }
}

fn build_customers_transactions_source(
    num_customers: usize,
    tx_per_customer: usize,
    empty_customer_id: Option<i64>,
) -> InMemorySource {
    let customers_id = TableId::new("dbo", "customers");
    let tx_id = TableId::new("dbo", "transactions");

    let customers_meta = TableMeta {
        id: customers_id.clone(),
        columns: vec![
            col("customer_id", 0, LogicalType::Int64, true),
            col(
                "total_sales",
                1,
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
        ],
        primary_key: vec!["customer_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(num_customers as u64),
        estimated_bytes: None,
    };

    let tx_meta = TableMeta {
        id: tx_id.clone(),
        columns: vec![
            col("tx_id", 0, LogicalType::Int64, true),
            col("customer_id", 1, LogicalType::Int64, false),
            col(
                "amount",
                2,
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
        ],
        primary_key: vec!["tx_id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "fk_tx_customers".to_owned(),
            columns: vec!["customer_id".to_owned()],
            referenced_table: customers_id.clone(),
            referenced_columns: vec!["customer_id".to_owned()],
        }],
        estimated_rows: Some((num_customers * tx_per_customer) as u64),
        estimated_bytes: None,
    };

    let cust_ids: Vec<i64> = (1..=(num_customers as i64)).collect();
    // Deliberately bogus source totals (999999 = $9,999.99) to prove CrossTableSum overwrites them.
    let cust_totals: Vec<Option<i128>> = cust_ids.iter().map(|_| Some(999_999)).collect();
    let cust_batch = RecordBatch::try_new(
        customers_meta.to_arrow_schema().unwrap(),
        vec![
            Arc::new(Int64Array::from(cust_ids.clone())),
            Arc::new(
                Decimal128Array::from(cust_totals)
                    .with_precision_and_scale(18, 2)
                    .unwrap(),
            ),
        ],
    )
    .unwrap();

    let mut tx_ids = Vec::new();
    let mut tx_cust_ids = Vec::new();
    let mut tx_amounts = Vec::new();
    let mut next_tx_id = 1_i64;
    for &cid in &cust_ids {
        if Some(cid) == empty_customer_id {
            continue;
        }
        for k in 0..tx_per_customer {
            tx_ids.push(next_tx_id);
            tx_cust_ids.push(cid);
            tx_amounts.push(Some(i128::from(cid) * 1000 + (k as i128 + 1) * 250));
            next_tx_id += 1;
        }
    }
    let tx_batch = RecordBatch::try_new(
        tx_meta.to_arrow_schema().unwrap(),
        vec![
            Arc::new(Int64Array::from(tx_ids)),
            Arc::new(Int64Array::from(tx_cust_ids)),
            Arc::new(
                Decimal128Array::from(tx_amounts)
                    .with_precision_and_scale(18, 2)
                    .unwrap(),
            ),
        ],
    )
    .unwrap();

    let mut batches_by_table = BTreeMap::new();
    batches_by_table.insert(customers_id, cust_batch);
    batches_by_table.insert(tx_id, tx_batch);

    InMemorySource {
        catalog: Catalog {
            source_kind: "in-memory-e2e".to_owned(),
            database_name: Some("e2e_db".to_owned()),
            snapshot_id: None,
            tables: vec![customers_meta, tx_meta],
        },
        batches_by_table,
        partition_count: 4,
    }
}

#[tokio::test]
async fn algebraic_rule_after_noise_produces_exact_sums_across_int64_float64_and_decimal128() {
    let orders_id = TableId::new("dbo", "orders");
    let orders_meta = TableMeta {
        id: orders_id.clone(),
        columns: vec![
            col("order_id", 0, LogicalType::Int64, true),
            col("subtotal_i64", 1, LogicalType::Int64, false),
            col("tax_i64", 2, LogicalType::Int64, false),
            col("total_i64", 3, LogicalType::Int64, false),
            col("subtotal_f64", 4, LogicalType::Float64, false),
            col("tax_f64", 5, LogicalType::Float64, false),
            col("total_f64", 6, LogicalType::Float64, false),
            col(
                "subtotal_dec",
                7,
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
            col(
                "tax_dec",
                8,
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
            col(
                "total_dec",
                9,
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
        ],
        primary_key: vec!["order_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(50),
        estimated_bytes: None,
    };

    let n = 50_i64;
    let order_ids: Vec<i64> = (1..=n).collect();
    let sub_i64: Vec<i64> = (1..=n).map(|i| i * 1000).collect();
    let tax_i64: Vec<i64> = (1..=n).map(|i| i * 80).collect();
    let tot_i64: Vec<i64> = vec![0; n as usize];

    let sub_f64: Vec<f64> = (1..=n).map(|i| (i as f64) * 10.5).collect();
    let tax_f64: Vec<f64> = (1..=n).map(|i| (i as f64) * 0.85).collect();
    let tot_f64: Vec<f64> = vec![0.0; n as usize];

    let sub_dec: Vec<Option<i128>> = (1..=n).map(|i| Some(i128::from(i) * 10_000)).collect();
    let tax_dec: Vec<Option<i128>> = (1..=n).map(|i| Some(i128::from(i) * 825)).collect();
    let tot_dec: Vec<Option<i128>> = vec![Some(0); n as usize];

    let batch = RecordBatch::try_new(
        orders_meta.to_arrow_schema().unwrap(),
        vec![
            Arc::new(Int64Array::from(order_ids)),
            Arc::new(Int64Array::from(sub_i64)),
            Arc::new(Int64Array::from(tax_i64)),
            Arc::new(Int64Array::from(tot_i64)),
            Arc::new(Float64Array::from(sub_f64)),
            Arc::new(Float64Array::from(tax_f64)),
            Arc::new(Float64Array::from(tot_f64)),
            Arc::new(
                Decimal128Array::from(sub_dec)
                    .with_precision_and_scale(18, 2)
                    .unwrap(),
            ),
            Arc::new(
                Decimal128Array::from(tax_dec)
                    .with_precision_and_scale(18, 2)
                    .unwrap(),
            ),
            Arc::new(
                Decimal128Array::from(tot_dec)
                    .with_precision_and_scale(18, 2)
                    .unwrap(),
            ),
        ],
    )
    .unwrap();

    let mut batches_by_table = BTreeMap::new();
    batches_by_table.insert(orders_id.clone(), batch);
    let source = Arc::new(InMemorySource {
        catalog: Catalog {
            source_kind: "in-memory-e2e".to_owned(),
            database_name: Some("e2e_db".to_owned()),
            snapshot_id: None,
            tables: vec![orders_meta],
        },
        batches_by_table,
        partition_count: 2,
    });
    let sink = Arc::new(RecordingSink::new());

    let noise_rule = |key: &str| ColumnRule::Noise {
        mode: NoiseMode::Multiplicative,
        scale: ff(0.10),
        min: Some(ff(0.0)),
        max: None,
        consistent: true,
        key_ref: Some(key.to_owned()),
        consistent_with: None,
        preserve_nulls: true,
    };
    let alg_rule = |expr: &str| ColumnRule::Algebraic {
        expression: expr.to_owned(),
        on_null_reference: AlgebraicNullPolicy::PropagateNull,
        on_divide_by_zero: DivisionByZeroBehavior::Null,
        preserve_nulls: false,
    };

    let policy = PolicySpec {
        id: "pol-alg-e2e".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        virtual_foreign_keys: vec![],
        tables: vec![TablePolicy {
            table: orders_id.clone(),
            mode: TableMode::DeIdentify,
            // Deliberately list `total_*` BEFORE `subtotal_*`/`tax_*` to prove topological order.
            columns: vec![
                ColumnPolicy::new("order_id", ColumnRule::Keep),
                ColumnPolicy::new("total_i64", alg_rule("subtotal_i64 + tax_i64")),
                ColumnPolicy::new("subtotal_i64", noise_rule("k_sub_i64")),
                ColumnPolicy::new("tax_i64", noise_rule("k_tax_i64")),
                ColumnPolicy::new("total_f64", alg_rule("subtotal_f64 + tax_f64")),
                ColumnPolicy::new("subtotal_f64", noise_rule("k_sub_f64")),
                ColumnPolicy::new("tax_f64", noise_rule("k_tax_f64")),
                ColumnPolicy::new("total_dec", alg_rule("subtotal_dec + tax_dec")),
                ColumnPolicy::new("subtotal_dec", noise_rule("k_sub_dec")),
                ColumnPolicy::new("tax_dec", noise_rule("k_tax_dec")),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        subsetting: None,
    };

    let cls = classify_catalog(&source.catalog);
    let plan =
        PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile_policy");
    let tplan = plan.tables.get(&orders_id).expect("orders plan");
    let out_schema = tplan.output_schema().unwrap();
    let eval_names: Vec<&str> = tplan
        .evaluation_order
        .iter()
        .map(|&idx| out_schema.field(idx).name().as_str())
        .collect();
    let pos = |name: &str| eval_names.iter().position(|&c| c == name).unwrap();
    assert!(pos("subtotal_i64") < pos("total_i64"));
    assert!(pos("tax_i64") < pos("total_i64"));
    assert!(pos("subtotal_dec") < pos("total_dec"));
    assert!(pos("tax_dec") < pos("total_dec"));

    let kp = DeterministicKeyProvider;
    let mut table_transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
    let deid = DeidTransform::from_plan(tplan.clone(), &kp)
        .await
        .expect("deid");
    table_transforms.insert(orders_id.clone(), vec![Arc::new(deid)]);

    let ctx = Ctx::new(
        RunId::new("run-alg-e2e"),
        Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );
    WorkerRunner::run_policy_plan(
        &ctx,
        2,
        4 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &table_transforms,
    )
    .await
    .expect("run_policy_plan");

    let out_batches = sink.committed_batches(&orders_id);
    let mut rows_checked = 0_usize;
    for b in &out_batches {
        let s_i64 = b
            .column_by_name("subtotal_i64")
            .unwrap()
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let t_i64 = b
            .column_by_name("tax_i64")
            .unwrap()
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let tot_i64 = b
            .column_by_name("total_i64")
            .unwrap()
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();

        let s_f64 = b
            .column_by_name("subtotal_f64")
            .unwrap()
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let t_f64 = b
            .column_by_name("tax_f64")
            .unwrap()
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let tot_f64 = b
            .column_by_name("total_f64")
            .unwrap()
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();

        let s_dec = b
            .column_by_name("subtotal_dec")
            .unwrap()
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        let t_dec = b
            .column_by_name("tax_dec")
            .unwrap()
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        let tot_dec = b
            .column_by_name("total_dec")
            .unwrap()
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();

        for i in 0..b.num_rows() {
            assert_eq!(tot_i64.value(i), s_i64.value(i) + t_i64.value(i));
            assert!((tot_f64.value(i) - (s_f64.value(i) + t_f64.value(i))).abs() < 1e-12);
            assert_eq!(tot_dec.value(i), s_dec.value(i) + t_dec.value(i));
            rows_checked += 1;
        }
    }
    assert_eq!(rows_checked, n as usize);
}

#[tokio::test]
async fn cross_table_sum_without_subsetting_runs_child_before_parent_and_writes_exact_masked_totals()
 {
    let customers_id = TableId::new("dbo", "customers");
    let tx_id = TableId::new("dbo", "transactions");
    // Customer 42 has zero transactions to verify EmptyGroupFallback::Zero.
    let source = Arc::new(build_customers_transactions_source(60, 4, Some(42)));
    let sink = Arc::new(RecordingSink::new());

    let policy = PolicySpec {
        id: "pol-xsum-e2e".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        virtual_foreign_keys: vec![],
        tables: vec![
            TablePolicy {
                table: customers_id.clone(),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "total_sales",
                        ColumnRule::CrossTableSum {
                            child_table: tx_id.clone(),
                            child_column: "amount".to_owned(),
                            child_key_columns: vec!["customer_id".to_owned()],
                            parent_key_columns: vec!["customer_id".to_owned()],
                            foreign_key_name: Some("fk_tx_customers".to_owned()),
                            on_empty_group: EmptyGroupFallback::Zero,
                            preserve_nulls: false,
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
                table: tx_id.clone(),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("tx_id", ColumnRule::Keep),
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "amount",
                        ColumnRule::Noise {
                            mode: NoiseMode::Multiplicative,
                            scale: ff(0.15),
                            min: Some(ff(1.0)),
                            max: None,
                            consistent: true,
                            key_ref: Some("k_tx_amount".to_owned()),
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        subsetting: None,
    };

    let cls = classify_catalog(&source.catalog);
    let plan =
        PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile_policy");

    // Even with subsetting disabled, CrossTableSum schedules transactions in Wave 0 and customers in Wave 1.
    assert_eq!(plan.waves.len(), 2);
    assert_eq!(plan.waves[0].tables.len(), 1);
    assert_eq!(plan.waves[0].tables[0].table, tx_id);
    assert!(!plan.waves[0].tables[0].key_scan_only);
    assert_eq!(plan.waves[1].tables.len(), 1);
    assert_eq!(plan.waves[1].tables[0].table, customers_id);
    assert!(!plan.waves[1].tables[0].key_scan_only);

    let kp = DeterministicKeyProvider;
    let mut table_transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
    for (tid, tplan) in &plan.tables {
        let deid = DeidTransform::from_plan(tplan.clone(), &kp)
            .await
            .expect("deid");
        table_transforms.insert(tid.clone(), vec![Arc::new(deid)]);
    }

    let ctx = Ctx::new(
        RunId::new("run-xsum-e2e"),
        Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );
    WorkerRunner::run_policy_plan(
        &ctx,
        4,
        4 * 1024 * 1024,
        DEFAULT_KEPT_KEY_MEMORY_BUDGET,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &table_transforms,
    )
    .await
    .expect("run_policy_plan");

    // Recompute expected sums directly from committed masked transactions.
    let mut expected_sums: BTreeMap<i64, i128> = BTreeMap::new();
    for b in sink.committed_batches(&tx_id) {
        let cids = b
            .column_by_name("customer_id")
            .unwrap()
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let amts = b
            .column_by_name("amount")
            .unwrap()
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        for i in 0..b.num_rows() {
            *expected_sums.entry(cids.value(i)).or_insert(0) += amts.value(i);
        }
    }

    let mut seen_customers = BTreeSet::new();
    for b in sink.committed_batches(&customers_id) {
        let cids = b
            .column_by_name("customer_id")
            .unwrap()
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let totals = b
            .column_by_name("total_sales")
            .unwrap()
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        for i in 0..b.num_rows() {
            let cid = cids.value(i);
            seen_customers.insert(cid);
            let expected = expected_sums.get(&cid).copied().unwrap_or(0);
            assert_eq!(
                totals.value(i),
                expected,
                "customer {cid} total_sales mismatch"
            );
        }
    }
    assert_eq!(seen_customers.len(), 60);
    assert!(seen_customers.contains(&42));
    assert_eq!(sink.commit_count(&tx_id), 1);
    assert_eq!(sink.commit_count(&customers_id), 1);
}

#[tokio::test]
async fn subsetting_10_percent_with_cross_table_sum_uses_key_scan_only_and_single_atomic_commit() {
    let customers_id = TableId::new("dbo", "customers");
    let tx_id = TableId::new("dbo", "transactions");
    let source = Arc::new(build_customers_transactions_source(200, 5, None));
    let sink = Arc::new(RecordingSink::new());

    let policy = PolicySpec {
        id: "pol-subset-xsum-e2e".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        virtual_foreign_keys: vec![],
        tables: vec![
            TablePolicy {
                table: customers_id.clone(),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "total_sales",
                        ColumnRule::CrossTableSum {
                            child_table: tx_id.clone(),
                            child_column: "amount".to_owned(),
                            child_key_columns: vec!["customer_id".to_owned()],
                            parent_key_columns: vec!["customer_id".to_owned()],
                            foreign_key_name: Some("fk_tx_customers".to_owned()),
                            on_empty_group: EmptyGroupFallback::Zero,
                            preserve_nulls: false,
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
                table: tx_id.clone(),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("tx_id", ColumnRule::Keep),
                    ColumnPolicy::new("customer_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "amount",
                        ColumnRule::Noise {
                            mode: NoiseMode::Multiplicative,
                            scale: ff(0.12),
                            min: Some(ff(1.0)),
                            max: None,
                            consistent: true,
                            key_ref: Some("k_tx_amount_subset".to_owned()),
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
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
                target_table: customers_id.clone(),
                sample_percent: 10.0,
                root_predicate: None,
            }],
            seed_ref: "deterministic-seed-xsum".to_owned(),
            lookup_mode: LookupTableMode::Full,
            out_of_subset_mode: OutOfSubsetTableMode::Full,
            cycle_break_edges: vec![],
            virtual_foreign_keys: vec![],
        }),
    };

    let cls = classify_catalog(&source.catalog);
    let plan =
        PolicyCompiler::compile_policy(&policy, &source.catalog, &cls).expect("compile_policy");

    // 3 waves:
    // Wave 0: customers (key_scan_only = true)
    // Wave 1: transactions (filtered & masked & accumulated)
    // Wave 2: customers (key_scan_only = false, injects exact sums & writes once)
    assert_eq!(plan.waves.len(), 3, "expected 3 waves for subset + rollup");
    assert_eq!(plan.waves[0].tables.len(), 1);
    assert_eq!(plan.waves[0].tables[0].table, customers_id);
    assert!(plan.waves[0].tables[0].key_scan_only);

    assert_eq!(plan.waves[1].tables.len(), 1);
    assert_eq!(plan.waves[1].tables[0].table, tx_id);
    assert!(!plan.waves[1].tables[0].key_scan_only);

    assert_eq!(plan.waves[2].tables.len(), 1);
    assert_eq!(plan.waves[2].tables[0].table, customers_id);
    assert!(!plan.waves[2].tables[0].key_scan_only);

    let kp = DeterministicKeyProvider;
    let mut table_transforms: BTreeMap<TableId, Vec<Arc<dyn Transform>>> = BTreeMap::new();
    for (tid, tplan) in &plan.tables {
        let deid = DeidTransform::from_plan(tplan.clone(), &kp)
            .await
            .expect("deid");
        table_transforms.insert(tid.clone(), vec![Arc::new(deid)]);
    }

    let ctx = Ctx::new(
        RunId::new("run-subset-xsum-e2e"),
        Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap()),
        CancellationToken::new(),
    );
    // Use tight 2 KB kept-key/aggregate budget to also exercise ByteBudget spilling!
    WorkerRunner::run_policy_plan(
        &ctx,
        4,
        4 * 1024 * 1024,
        2048,
        Arc::clone(&source) as Arc<dyn Source>,
        Arc::clone(&sink) as Arc<dyn Sink>,
        &plan,
        WriteMode::Raw,
        &table_transforms,
    )
    .await
    .expect("run_policy_plan");

    // Customers must be prepared and committed EXACTLY ONCE (Wave 0 key_scan_only does zero sink writes).
    assert_eq!(sink.prepare_count(&customers_id), 1);
    assert_eq!(sink.commit_count(&customers_id), 1);
    assert_eq!(sink.commit_count(&tx_id), 1);

    let mut expected_sums: BTreeMap<i64, i128> = BTreeMap::new();
    let mut tx_customer_ids = BTreeSet::new();
    for b in sink.committed_batches(&tx_id) {
        let cids = b
            .column_by_name("customer_id")
            .unwrap()
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let amts = b
            .column_by_name("amount")
            .unwrap()
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        for i in 0..b.num_rows() {
            let cid = cids.value(i);
            tx_customer_ids.insert(cid);
            *expected_sums.entry(cid).or_insert(0) += amts.value(i);
        }
    }

    let mut kept_customer_ids = BTreeSet::new();
    for b in sink.committed_batches(&customers_id) {
        let cids = b
            .column_by_name("customer_id")
            .unwrap()
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let totals = b
            .column_by_name("total_sales")
            .unwrap()
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        for i in 0..b.num_rows() {
            let cid = cids.value(i);
            kept_customer_ids.insert(cid);
            let expected = expected_sums.get(&cid).copied().unwrap_or(0);
            assert_eq!(
                totals.value(i),
                expected,
                "kept customer {cid} total_sales mismatch"
            );
        }
    }

    // ~10% of 200 customers (strictly subsetted, non-empty).
    assert!(
        !kept_customer_ids.is_empty() && kept_customer_ids.len() < 60,
        "expected ~10% subset of 200 customers, got {}",
        kept_customer_ids.len()
    );
    // Zero orphaned transactions.
    assert!(tx_customer_ids.is_subset(&kept_customer_ids));
}
