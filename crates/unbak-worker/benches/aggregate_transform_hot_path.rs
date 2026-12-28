//! Reproducible before-and-after benchmark for `AggregateAccumulatingTransform::apply` and
//! `AggregateInjectTransform::apply` when 1, 4, or 8 cross-table sum columns share a join key.
//!
//! Compares:
//! - Baseline accumulate: calling `AggregateStore::accumulate_batch` independently per exported
//!   column (re-encoding keys, recomputing HMAC-SHA256 digests, and building a fresh `BTreeMap`
//!   per column).
//! - Grouped accumulate: `AggregateAccumulatingTransform::apply` encoding/hashing/sorting each
//!   distinct join key once per batch and accumulating sorted key runs directly.
//! - Baseline inject: applying one single-import `AggregateInjectTransform` per batch per column
//!   (re-hashing `parent_key_columns` per import and rebuilding the Arrow `Schema` per batch).
//! - Grouped + cached inject: a single multi-import `AggregateInjectTransform::apply` hashing
//!   `parent_key_columns` once per batch and reusing the cached output `SchemaRef`.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench aggregate_transform_hot_path`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_array::{ArrayRef, Int64Array, RecordBatch};
use arrow_schema::{DataType, Field, Schema};
use unbak_core::{TableId, Transform};
use unbak_policy::{AggregateExport, AggregateId, AggregateImport, EmptyGroupFallback};
use unbak_worker::{AggregateAccumulatingTransform, AggregateInjectTransform, AggregateStore};

const CHILD_BATCHES: usize = 16;
const CHILD_BATCH_ROWS: usize = 4_096;
const PARENT_BATCHES: usize = 16;
const PARENT_BATCH_ROWS: usize = 2_048;
const DISTINCT_KEYS: usize = 8_192;

fn make_exports(col_count: usize) -> Vec<AggregateExport> {
    (0..col_count)
        .map(|c| AggregateExport {
            id: AggregateId {
                child_table: TableId::new("dbo", "bench_order_lines"),
                child_column: format!("metric_{c}"),
                child_key_columns: vec!["customer_id".to_owned()],
            },
        })
        .collect()
}

fn make_imports(exports: &[AggregateExport]) -> Vec<AggregateImport> {
    exports
        .iter()
        .enumerate()
        .map(|(c, export)| AggregateImport {
            id: export.id.clone(),
            parent_key_columns: vec!["customer_id".to_owned()],
            target_column: format!("sum_metric_{c}"),
            on_empty_group: EmptyGroupFallback::Zero,
            preserve_nulls: false,
        })
        .collect()
}

fn build_child_batches(col_count: usize) -> Vec<RecordBatch> {
    let mut fields = vec![Field::new("customer_id", DataType::Int64, false)];
    for c in 0..col_count {
        fields.push(Field::new(format!("metric_{c}"), DataType::Int64, false));
    }
    let schema = Arc::new(Schema::new(fields));

    let mut batches = Vec::with_capacity(CHILD_BATCHES);
    for b in 0..CHILD_BATCHES {
        let keys: Vec<i64> = (0..CHILD_BATCH_ROWS)
            .map(|r| ((b * CHILD_BATCH_ROWS + r) % DISTINCT_KEYS) as i64)
            .collect();
        let mut columns: Vec<ArrayRef> = Vec::with_capacity(1 + col_count);
        columns.push(Arc::new(Int64Array::from(keys)));
        for c in 0..col_count {
            let vals: Vec<i64> = (0..CHILD_BATCH_ROWS)
                .map(|r| ((r + c + 1) % 100) as i64)
                .collect();
            columns.push(Arc::new(Int64Array::from(vals)));
        }
        batches.push(RecordBatch::try_new(Arc::clone(&schema), columns).expect("child batch"));
    }
    batches
}

fn build_parent_batches(col_count: usize) -> Vec<RecordBatch> {
    let mut fields = vec![Field::new("customer_id", DataType::Int64, false)];
    for c in 0..col_count {
        fields.push(Field::new(
            format!("sum_metric_{c}"),
            DataType::Int64,
            false,
        ));
    }
    let schema = Arc::new(Schema::new(fields));

    let mut batches = Vec::with_capacity(PARENT_BATCHES);
    for b in 0..PARENT_BATCHES {
        let keys: Vec<i64> = (0..PARENT_BATCH_ROWS)
            .map(|r| ((b * PARENT_BATCH_ROWS + r) % DISTINCT_KEYS) as i64)
            .collect();
        let mut columns: Vec<ArrayRef> = Vec::with_capacity(1 + col_count);
        columns.push(Arc::new(Int64Array::from(keys)));
        for _ in 0..col_count {
            columns.push(Arc::new(Int64Array::from(vec![0_i64; PARENT_BATCH_ROWS])));
        }
        batches.push(RecordBatch::try_new(Arc::clone(&schema), columns).expect("parent batch"));
    }
    batches
}

fn bench_accumulate_baseline(
    batches: &[RecordBatch],
    exports: &[AggregateExport],
) -> (f64, Arc<AggregateStore>) {
    let store = Arc::new(AggregateStore::in_temp_dir(64 * 1024 * 1024).expect("store"));
    let start = Instant::now();
    for batch in batches {
        for export in exports {
            let val_col = batch
                .column_by_name(&export.id.child_column)
                .expect("child column");
            store
                .accumulate_batch(
                    &export.id,
                    batch,
                    &export.id.child_key_columns,
                    val_col.as_ref(),
                )
                .expect("baseline accumulate_batch");
        }
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1_000.0;
    for export in exports {
        store.seal_aggregate(&export.id).expect("seal");
    }
    (elapsed_ms, store)
}

fn bench_accumulate_grouped(
    batches: &[RecordBatch],
    exports: &[AggregateExport],
) -> (f64, Arc<AggregateStore>) {
    let store = Arc::new(AggregateStore::in_temp_dir(64 * 1024 * 1024).expect("store"));
    let transform = AggregateAccumulatingTransform::new(
        Vec::new(),
        Vec::new(),
        exports.to_vec(),
        Arc::clone(&store),
    );
    let start = Instant::now();
    for batch in batches {
        let out = transform.apply(batch.clone()).expect("grouped accumulate");
        black_box(out.num_rows());
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1_000.0;
    for export in exports {
        store.seal_aggregate(&export.id).expect("seal");
    }
    (elapsed_ms, store)
}

fn bench_inject_baseline(
    batches: &[RecordBatch],
    imports: &[AggregateImport],
    store: &Arc<AggregateStore>,
) -> (f64, i64) {
    let start = Instant::now();
    let mut checksum = 0_i64;
    for batch in batches {
        let mut current = batch.clone();
        for import in imports {
            let single = AggregateInjectTransform::new(vec![import.clone()], Arc::clone(store));
            current = single.apply(current).expect("baseline inject");
        }
        checksum = checksum.wrapping_add(batch_checksum(&current));
    }
    (start.elapsed().as_secs_f64() * 1_000.0, checksum)
}

fn bench_inject_grouped(
    batches: &[RecordBatch],
    imports: &[AggregateImport],
    store: &Arc<AggregateStore>,
) -> (f64, i64) {
    let transform = AggregateInjectTransform::new(imports.to_vec(), Arc::clone(store));
    let start = Instant::now();
    let mut checksum = 0_i64;
    for batch in batches {
        let out = transform.apply(batch.clone()).expect("grouped inject");
        checksum = checksum.wrapping_add(batch_checksum(&out));
    }
    (start.elapsed().as_secs_f64() * 1_000.0, checksum)
}

fn batch_checksum(batch: &RecordBatch) -> i64 {
    let mut total = 0_i64;
    for col_idx in 1..batch.num_columns() {
        let arr = batch
            .column(col_idx)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("Int64Array");
        for &v in arr.values() {
            total = total.wrapping_add(v);
        }
    }
    total
}

fn main() {
    let child_rows = CHILD_BATCHES * CHILD_BATCH_ROWS;
    let parent_rows = PARENT_BATCHES * PARENT_BATCH_ROWS;

    for col_count in [1_usize, 4, 8] {
        let exports = make_exports(col_count);
        let imports = make_imports(&exports);
        let child_batches = build_child_batches(col_count);
        let parent_batches = build_parent_batches(col_count);

        let (acc_base_ms, base_store) = bench_accumulate_baseline(&child_batches, &exports);
        let (acc_opt_ms, opt_store) = bench_accumulate_grouped(&child_batches, &exports);

        let (inj_base_ms, base_checksum) =
            bench_inject_baseline(&parent_batches, &imports, &base_store);
        let (inj_opt_ms, opt_checksum) =
            bench_inject_grouped(&parent_batches, &imports, &opt_store);
        assert_eq!(
            base_checksum, opt_checksum,
            "baseline and grouped transforms must produce identical sums for {col_count} columns"
        );

        println!(
            "cols={col_count} accumulate (rows={child_rows}): \
             baseline={acc_base_ms:.2}ms, grouped={acc_opt_ms:.2}ms, speedup={:.2}x",
            acc_base_ms / acc_opt_ms
        );
        println!(
            "cols={col_count} inject     (rows={parent_rows}): \
             baseline={inj_base_ms:.2}ms, grouped={inj_opt_ms:.2}ms, speedup={:.2}x",
            inj_base_ms / inj_opt_ms
        );
    }
}
