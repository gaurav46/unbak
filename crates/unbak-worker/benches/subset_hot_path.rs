//! Reproducible before-and-after benchmark for the subsetting hot paths:
//! 1. `RootSampleTransform::apply` (1 and 4 worker threads)
//! 2. Multi-FK `ForeignKeyFilterTransform::apply` under `All` and `Any` (1 and 4 worker threads)
//! 3. Spilled `KeptKeyStore::insert_digests` under tight `ByteBudget` pressure (1 and 4 worker threads)
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench subset_hot_path`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Instant;

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use unbak_core::{TableId, Transform};
use unbak_policy::{ForeignKeyFilter, KeySetExport, KeySetId};
use unbak_worker::{
    FilterCombineMode, ForeignKeyFilterTransform, KeptKeyStore, KeyDigest, RootSampleTransform,
};

const ROOT_BATCHES: usize = 32;
const ROOT_BATCH_ROWS: usize = 4_096;

const FK_BATCHES: usize = 32;
const FK_BATCH_ROWS: usize = 4_096;
const FK_PARENT_ROWS: usize = 16_384;

const SPILL_INSERT_BATCHES: usize = 64;
const SPILL_INSERT_BATCH_SIZE: usize = 512;
const SPILL_BUDGET_BYTES: usize = 32 * 1024; // 32 KiB -> 1024 digests/chunk (~32 spills)

fn build_root_batches() -> Vec<RecordBatch> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("tenant", DataType::Utf8, false),
        Field::new("payload", DataType::Utf8, false),
    ]));
    let mut batches = Vec::with_capacity(ROOT_BATCHES);
    for b in 0..ROOT_BATCHES {
        let base = (b * ROOT_BATCH_ROWS) as i64;
        let ids: Vec<i64> = (0..ROOT_BATCH_ROWS).map(|i| base + i as i64).collect();
        let tenants: Vec<String> = (0..ROOT_BATCH_ROWS)
            .map(|i| format!("tenant-{}", (b * ROOT_BATCH_ROWS + i) % 64))
            .collect();
        let payloads: Vec<String> = (0..ROOT_BATCH_ROWS)
            .map(|i| format!("row-payload-{:08}", b * ROOT_BATCH_ROWS + i))
            .collect();
        batches.push(
            RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(Int64Array::from(ids)),
                    Arc::new(StringArray::from(tenants)),
                    Arc::new(StringArray::from(payloads)),
                ],
            )
            .expect("root batch"),
        );
    }
    batches
}

fn bench_root_sample(batches: &Arc<Vec<RecordBatch>>, worker_count: usize) -> (f64, usize) {
    let store = Arc::new(KeptKeyStore::in_temp_dir(16 * 1024 * 1024).expect("store"));
    let table = TableId::new("dbo", "bench_root_customers");
    let export = KeySetExport {
        id: KeySetId {
            source_table: table.clone(),
            columns: vec!["id".to_owned(), "tenant".to_owned()],
        },
    };
    let transform = Arc::new(RootSampleTransform::new(
        table,
        10.0,
        "bench-seed-v1".to_owned(),
        vec!["id".to_owned(), "tenant".to_owned()],
        None,
        Vec::new(),
        vec![export],
        store,
    ));

    let barrier = Arc::new(Barrier::new(worker_count));
    let start = Instant::now();
    let mut handles = Vec::with_capacity(worker_count);
    for worker_idx in 0..worker_count {
        let batches = Arc::clone(batches);
        let transform = Arc::clone(&transform);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            let mut kept_rows = 0usize;
            for (batch_idx, batch) in batches.iter().enumerate() {
                if batch_idx % worker_count != worker_idx {
                    continue;
                }
                let out = transform.apply(batch.clone()).expect("root sample apply");
                kept_rows += out.num_rows();
            }
            kept_rows
        }));
    }
    let mut total_kept = 0usize;
    for h in handles {
        total_kept += h.join().expect("worker panicked");
    }
    (start.elapsed().as_secs_f64() * 1_000.0, total_kept)
}

fn build_fk_batches() -> Vec<RecordBatch> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("child_id", DataType::Int64, false),
        Field::new("parent_a", DataType::Int64, false),
        Field::new("parent_b", DataType::Int64, false),
        Field::new("parent_c", DataType::Utf8, false),
    ]));
    let mut batches = Vec::with_capacity(FK_BATCHES);
    for b in 0..FK_BATCHES {
        let base = (b * FK_BATCH_ROWS) as i64;
        let child_ids: Vec<i64> = (0..FK_BATCH_ROWS).map(|i| base + i as i64).collect();
        // ~10% of rows match parent_a (0..FK_PARENT_ROWS/10), ~50% match parent_b, ~50% match parent_c.
        let parent_a: Vec<i64> = (0..FK_BATCH_ROWS)
            .map(|i| ((b * FK_BATCH_ROWS + i) % (FK_PARENT_ROWS * 10)) as i64)
            .collect();
        let parent_b: Vec<i64> = (0..FK_BATCH_ROWS)
            .map(|i| ((b * FK_BATCH_ROWS + i) % (FK_PARENT_ROWS * 2)) as i64)
            .collect();
        let parent_c: Vec<String> = (0..FK_BATCH_ROWS)
            .map(|i| format!("SKU-{:06}", (b * FK_BATCH_ROWS + i) % (FK_PARENT_ROWS * 2)))
            .collect();
        batches.push(
            RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(Int64Array::from(child_ids)),
                    Arc::new(Int64Array::from(parent_a)),
                    Arc::new(Int64Array::from(parent_b)),
                    Arc::new(StringArray::from(parent_c)),
                ],
            )
            .expect("fk batch"),
        );
    }
    batches
}

fn populate_fk_store() -> (Arc<KeptKeyStore>, Vec<ForeignKeyFilter>) {
    let store = Arc::new(KeptKeyStore::in_temp_dir(16 * 1024 * 1024).expect("store"));

    let ks_a = KeySetId {
        source_table: TableId::new("dbo", "parent_a"),
        columns: vec!["parent_a".to_owned()],
    };
    let ks_b = KeySetId {
        source_table: TableId::new("dbo", "parent_b"),
        columns: vec!["parent_b".to_owned()],
    };
    let ks_c = KeySetId {
        source_table: TableId::new("dbo", "parent_c"),
        columns: vec!["parent_c".to_owned()],
    };

    // Populate via RootSampleTransform (100% sample) so keys use the exact canonical encoder.
    let schema_a = Arc::new(Schema::new(vec![Field::new(
        "parent_a",
        DataType::Int64,
        false,
    )]));
    let batch_a = RecordBatch::try_new(
        schema_a,
        vec![Arc::new(Int64Array::from(
            (0..FK_PARENT_ROWS as i64).collect::<Vec<_>>(),
        ))],
    )
    .expect("batch_a");
    RootSampleTransform::new(
        ks_a.source_table.clone(),
        100.0,
        "seed".to_owned(),
        vec!["parent_a".to_owned()],
        None,
        Vec::new(),
        vec![KeySetExport { id: ks_a.clone() }],
        Arc::clone(&store),
    )
    .apply(batch_a)
    .expect("populate a");
    store.seal_key_set(&ks_a).expect("seal a");

    let schema_b = Arc::new(Schema::new(vec![Field::new(
        "parent_b",
        DataType::Int64,
        false,
    )]));
    let batch_b = RecordBatch::try_new(
        schema_b,
        vec![Arc::new(Int64Array::from(
            (0..FK_PARENT_ROWS as i64).collect::<Vec<_>>(),
        ))],
    )
    .expect("batch_b");
    RootSampleTransform::new(
        ks_b.source_table.clone(),
        100.0,
        "seed".to_owned(),
        vec!["parent_b".to_owned()],
        None,
        Vec::new(),
        vec![KeySetExport { id: ks_b.clone() }],
        Arc::clone(&store),
    )
    .apply(batch_b)
    .expect("populate b");
    store.seal_key_set(&ks_b).expect("seal b");

    let schema_c = Arc::new(Schema::new(vec![Field::new(
        "parent_c",
        DataType::Utf8,
        false,
    )]));
    let batch_c = RecordBatch::try_new(
        schema_c,
        vec![Arc::new(StringArray::from(
            (0..FK_PARENT_ROWS)
                .map(|i| format!("SKU-{i:06}"))
                .collect::<Vec<_>>(),
        ))],
    )
    .expect("batch_c");
    RootSampleTransform::new(
        ks_c.source_table.clone(),
        100.0,
        "seed".to_owned(),
        vec!["parent_c".to_owned()],
        None,
        Vec::new(),
        vec![KeySetExport { id: ks_c.clone() }],
        Arc::clone(&store),
    )
    .apply(batch_c)
    .expect("populate c");
    store.seal_key_set(&ks_c).expect("seal c");

    let filters = vec![
        ForeignKeyFilter {
            constraint_name: "fk_parent_a".to_owned(),
            local_columns: vec!["parent_a".to_owned()],
            referenced_key_set: ks_a,
        },
        ForeignKeyFilter {
            constraint_name: "fk_parent_b".to_owned(),
            local_columns: vec!["parent_b".to_owned()],
            referenced_key_set: ks_b,
        },
        ForeignKeyFilter {
            constraint_name: "fk_parent_c".to_owned(),
            local_columns: vec!["parent_c".to_owned()],
            referenced_key_set: ks_c,
        },
    ];
    (store, filters)
}

fn bench_fk_filter(
    store: &Arc<KeptKeyStore>,
    filters: &[ForeignKeyFilter],
    mode: FilterCombineMode,
    batches: &Arc<Vec<RecordBatch>>,
    worker_count: usize,
) -> (f64, usize) {
    let transform = Arc::new(ForeignKeyFilterTransform::new(
        filters.to_vec(),
        mode,
        Vec::new(),
        Vec::new(),
        Arc::clone(store),
    ));

    let barrier = Arc::new(Barrier::new(worker_count));
    let start = Instant::now();
    let mut handles = Vec::with_capacity(worker_count);
    for worker_idx in 0..worker_count {
        let batches = Arc::clone(batches);
        let transform = Arc::clone(&transform);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            let mut kept_rows = 0usize;
            for (batch_idx, batch) in batches.iter().enumerate() {
                if batch_idx % worker_count != worker_idx {
                    continue;
                }
                let out = transform.apply(batch.clone()).expect("fk filter apply");
                kept_rows += out.num_rows();
            }
            kept_rows
        }));
    }
    let mut total_kept = 0usize;
    for h in handles {
        total_kept += h.join().expect("worker panicked");
    }
    (start.elapsed().as_secs_f64() * 1_000.0, total_kept)
}

fn build_spill_insert_batches(store: &KeptKeyStore) -> Vec<Vec<KeyDigest>> {
    let mut batches = Vec::with_capacity(SPILL_INSERT_BATCHES);
    for b in 0..SPILL_INSERT_BATCHES {
        let mut digests = Vec::with_capacity(SPILL_INSERT_BATCH_SIZE);
        for i in 0..SPILL_INSERT_BATCH_SIZE {
            let idx = b * SPILL_INSERT_BATCH_SIZE + i;
            let key = format!("SPILL-PK-{idx:08}");
            digests.push(store.hash_key(key.as_bytes()));
        }
        batches.push(digests);
    }
    batches
}

fn bench_spilled_insert(worker_count: usize) -> (f64, u64) {
    let store = Arc::new(KeptKeyStore::in_temp_dir(SPILL_BUDGET_BYTES).expect("store"));
    let batches = Arc::new(build_spill_insert_batches(&store));
    let key_sets: Vec<KeySetId> = (0..worker_count)
        .map(|w| KeySetId {
            source_table: TableId::new("dbo", format!("spill_table_{w}")),
            columns: vec!["id".to_owned()],
        })
        .collect();

    let barrier = Arc::new(Barrier::new(worker_count));
    let start = Instant::now();
    let mut handles = Vec::with_capacity(worker_count);
    for (worker_idx, key_set) in key_sets.into_iter().enumerate() {
        let store = Arc::clone(&store);
        let batches = Arc::clone(&batches);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            for (batch_idx, batch) in batches.iter().enumerate() {
                if batch_idx % worker_count != worker_idx {
                    continue;
                }
                store
                    .insert_digests(&key_set, batch.clone())
                    .expect("insert_digests");
            }
        }));
    }
    for h in handles {
        h.join().expect("worker panicked");
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1_000.0;
    let spills = store.spill_count();
    (elapsed_ms, spills)
}

fn main() {
    let root_batches = Arc::new(build_root_batches());
    let root_rows = ROOT_BATCHES * ROOT_BATCH_ROWS;
    let (root_1w, root_kept_1w) = bench_root_sample(&root_batches, 1);
    let (root_4w, root_kept_4w) = bench_root_sample(&root_batches, 4);
    assert_eq!(root_kept_1w, root_kept_4w);

    let (fk_store, fk_filters) = populate_fk_store();
    let fk_batches = Arc::new(build_fk_batches());
    let fk_rows = FK_BATCHES * FK_BATCH_ROWS;
    let (fk_all_1w, fk_all_kept_1w) = bench_fk_filter(
        &fk_store,
        &fk_filters,
        FilterCombineMode::All,
        &fk_batches,
        1,
    );
    let (fk_all_4w, fk_all_kept_4w) = bench_fk_filter(
        &fk_store,
        &fk_filters,
        FilterCombineMode::All,
        &fk_batches,
        4,
    );
    assert_eq!(fk_all_kept_1w, fk_all_kept_4w);

    let (fk_any_1w, fk_any_kept_1w) = bench_fk_filter(
        &fk_store,
        &fk_filters,
        FilterCombineMode::Any,
        &fk_batches,
        1,
    );
    let (fk_any_4w, fk_any_kept_4w) = bench_fk_filter(
        &fk_store,
        &fk_filters,
        FilterCombineMode::Any,
        &fk_batches,
        4,
    );
    assert_eq!(fk_any_kept_1w, fk_any_kept_4w);

    let spill_keys = SPILL_INSERT_BATCHES * SPILL_INSERT_BATCH_SIZE;
    let (spill_1w, spills_1w) = bench_spilled_insert(1);
    let (spill_4w, spills_4w) = bench_spilled_insert(4);

    println!(
        "root_sample          (rows={root_rows}, kept={root_kept_1w}): \
         1w={root_1w:.2}ms ({:.0} rows/s), 4w={root_4w:.2}ms ({:.0} rows/s), speedup={:.2}x",
        root_rows as f64 / (root_1w / 1_000.0),
        root_rows as f64 / (root_4w / 1_000.0),
        root_1w / root_4w,
    );
    println!(
        "fk_filter_all        (rows={fk_rows}, kept={fk_all_kept_1w}): \
         1w={fk_all_1w:.2}ms ({:.0} rows/s), 4w={fk_all_4w:.2}ms ({:.0} rows/s), speedup={:.2}x",
        fk_rows as f64 / (fk_all_1w / 1_000.0),
        fk_rows as f64 / (fk_all_4w / 1_000.0),
        fk_all_1w / fk_all_4w,
    );
    println!(
        "fk_filter_any        (rows={fk_rows}, kept={fk_any_kept_1w}): \
         1w={fk_any_1w:.2}ms ({:.0} rows/s), 4w={fk_any_4w:.2}ms ({:.0} rows/s), speedup={:.2}x",
        fk_rows as f64 / (fk_any_1w / 1_000.0),
        fk_rows as f64 / (fk_any_4w / 1_000.0),
        fk_any_1w / fk_any_4w,
    );
    println!(
        "spilled_insert_digests (keys={spill_keys}, spills_1w={spills_1w}, spills_4w={spills_4w}): \
         1w={spill_1w:.2}ms ({:.0} keys/s), 4w={spill_4w:.2}ms ({:.0} keys/s), speedup={:.2}x",
        spill_keys as f64 / (spill_1w / 1_000.0),
        spill_keys as f64 / (spill_4w / 1_000.0),
        spill_1w / spill_4w,
    );
}
