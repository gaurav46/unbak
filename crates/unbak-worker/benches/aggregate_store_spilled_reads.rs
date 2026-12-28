//! Benchmark measuring spilled `AggregateStore::lookup_digests` latency, throughput, and
//! coalesced page reads across 1 and 4 concurrent worker threads for both fence-indexed
//! (post-fix) and unindexed budget-exhausted fallback spilled buckets.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench aggregate_store_spilled_reads`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Instant;

use unbak_core::TableId;
use unbak_policy::AggregateId;
use unbak_worker::{AggregateAccum, AggregateStore, KeyDigest};

const PARENT_KEY_COUNT: usize = 16_384; // 256 pages of 64 entries (1 MiB sealed spill file)
const SPILL_BUDGET_BYTES: usize = 64 * 1024; // 64 KiB -> 1024 entries/run (~16 runs), 8 KiB fence index
const UNINDEXED_BUDGET_BYTES: usize = 8 * 1024; // 8 KiB < 256 * 32B + 64B headroom -> omits fence index
const LOOKUP_BATCH_SIZE: usize = 256;
const TOTAL_LOOKUP_BATCHES: usize = 64;

fn bench_agg_id(name: &str) -> AggregateId {
    AggregateId {
        child_table: TableId::new("dbo", name),
        child_key_columns: vec!["parent_id".to_owned()],
        child_column: "amount".to_owned(),
    }
}

fn populate_spilled_store(store: &AggregateStore, agg_id: &AggregateId) {
    // Insert in 4 chunks so multiple runs spill and merge on seal.
    let chunk_size = PARENT_KEY_COUNT / 4;
    for chunk_idx in 0..4 {
        let start = chunk_idx * chunk_size;
        let end = start + chunk_size;
        let mut local = BTreeMap::new();
        for i in start..end {
            let key = format!("PK-{i:08}");
            let digest = store.hash_key(key.as_bytes());
            local.insert(
                digest,
                AggregateAccum::Exact {
                    sum: i128::try_from(i).expect("i128") + 1,
                    scale: 0,
                    non_null_count: 1,
                },
            );
        }
        store
            .insert_sorted_entries(agg_id, local.into_iter().collect())
            .expect("insert_sorted_entries");
    }
}

fn build_lookup_batches(store: &AggregateStore) -> Vec<Vec<Option<KeyDigest>>> {
    let mut batches = Vec::with_capacity(TOTAL_LOOKUP_BATCHES);
    for b in 0..TOTAL_LOOKUP_BATCHES {
        let mut batch = Vec::with_capacity(LOOKUP_BATCH_SIZE);
        for i in 0..LOOKUP_BATCH_SIZE {
            let idx = (b * LOOKUP_BATCH_SIZE + i) % (PARENT_KEY_COUNT * 2);
            let key = format!("PK-{idx:08}");
            batch.push(Some(store.hash_key(key.as_bytes())));
        }
        batches.push(batch);
    }
    batches
}

fn run_concurrent_lookups(
    store: &Arc<AggregateStore>,
    agg_id: &AggregateId,
    batches: &Arc<Vec<Vec<Option<KeyDigest>>>>,
    worker_count: usize,
) -> (f64, usize, i128, u64) {
    let page_reads_before = store.spilled_page_reads(agg_id);
    let barrier = Arc::new(Barrier::new(worker_count));
    let start = Instant::now();
    let mut handles = Vec::with_capacity(worker_count);

    for worker_idx in 0..worker_count {
        let store = Arc::clone(store);
        let agg_id = agg_id.clone();
        let batches = Arc::clone(batches);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            let mut hit_count = 0usize;
            let mut sum_total = 0_i128;
            for (batch_idx, batch) in batches.iter().enumerate() {
                if batch_idx % worker_count != worker_idx {
                    continue;
                }
                let sums = store
                    .lookup_digests(&agg_id, batch)
                    .expect("lookup_digests");
                for accum in sums.into_iter().flatten() {
                    hit_count += 1;
                    if let AggregateAccum::Exact { sum, .. } = accum {
                        sum_total += sum;
                    }
                }
            }
            (hit_count, sum_total)
        }));
    }

    let mut total_hits = 0usize;
    let mut total_sum = 0_i128;
    for handle in handles {
        let (hits, sum) = handle.join().expect("worker thread panicked");
        total_hits += hits;
        total_sum += sum;
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1_000.0;
    let page_reads_delta = store
        .spilled_page_reads(agg_id)
        .saturating_sub(page_reads_before);
    (elapsed_ms, total_hits, total_sum, page_reads_delta)
}

fn main() {
    let total_lookups = TOTAL_LOOKUP_BATCHES * LOOKUP_BATCH_SIZE;

    // 1. Indexed spilled store (sparse 4 KiB fence index + coalesced page reads).
    let indexed_store =
        Arc::new(AggregateStore::in_temp_dir(SPILL_BUDGET_BYTES).expect("indexed store"));
    let indexed_id = bench_agg_id("bench_indexed_children");
    populate_spilled_store(&indexed_store, &indexed_id);
    let indexed_spills = indexed_store.spill_count();
    assert!(indexed_spills > 0, "expected spilled runs");

    let seal_start = Instant::now();
    indexed_store
        .seal_aggregate(&indexed_id)
        .expect("seal_aggregate indexed");
    let indexed_seal_ms = seal_start.elapsed().as_secs_f64() * 1_000.0;

    let indexed_batches = Arc::new(build_lookup_batches(&indexed_store));
    let (idx_1w_ms, idx_hits_1w, idx_sum_1w, idx_reads_1w) =
        run_concurrent_lookups(&indexed_store, &indexed_id, &indexed_batches, 1);
    let (idx_4w_ms, idx_hits_4w, idx_sum_4w, idx_reads_4w) =
        run_concurrent_lookups(&indexed_store, &indexed_id, &indexed_batches, 4);
    assert_eq!(idx_hits_1w, idx_hits_4w);
    assert_eq!(idx_sum_1w, idx_sum_4w);

    // 2. Unindexed fallback spilled store (ByteBudget too small for 256 fence keys + headroom).
    let unindexed_store =
        Arc::new(AggregateStore::in_temp_dir(UNINDEXED_BUDGET_BYTES).expect("unindexed store"));
    let unindexed_id = bench_agg_id("bench_unindexed_children");
    populate_spilled_store(&unindexed_store, &unindexed_id);
    let unindexed_spills = unindexed_store.spill_count();
    assert!(unindexed_spills > 0, "expected spilled runs");

    let unindexed_seal_start = Instant::now();
    unindexed_store
        .seal_aggregate(&unindexed_id)
        .expect("seal_aggregate unindexed");
    let unindexed_seal_ms = unindexed_seal_start.elapsed().as_secs_f64() * 1_000.0;

    let unindexed_batches = Arc::new(build_lookup_batches(&unindexed_store));
    let (unidx_1w_ms, unidx_hits_1w, unidx_sum_1w, unidx_reads_1w) =
        run_concurrent_lookups(&unindexed_store, &unindexed_id, &unindexed_batches, 1);
    let (unidx_4w_ms, unidx_hits_4w, unidx_sum_4w, unidx_reads_4w) =
        run_concurrent_lookups(&unindexed_store, &unindexed_id, &unindexed_batches, 4);

    assert_eq!(unidx_hits_1w, unidx_hits_4w);
    assert_eq!(unidx_sum_1w, unidx_sum_4w);
    assert_eq!(
        idx_hits_1w, unidx_hits_1w,
        "indexed vs unindexed hit parity"
    );
    assert_eq!(idx_sum_1w, unidx_sum_1w, "indexed vs unindexed sum parity");
    assert_eq!(unidx_reads_1w, 0);
    assert_eq!(unidx_reads_4w, 0);

    println!(
        "indexed_spilled_reads   (spills={indexed_spills}, seal={indexed_seal_ms:.2}ms, lookups={total_lookups}, hits={idx_hits_1w}, page_reads_1w={idx_reads_1w}, page_reads_4w={idx_reads_4w}): \
         1w={idx_1w_ms:.2}ms ({:.0} lookups/s), 4w={idx_4w_ms:.2}ms ({:.0} lookups/s), speedup={:.2}x",
        total_lookups as f64 / (idx_1w_ms / 1_000.0),
        total_lookups as f64 / (idx_4w_ms / 1_000.0),
        idx_1w_ms / idx_4w_ms,
    );
    println!(
        "unindexed_spilled_reads (spills={unindexed_spills}, seal={unindexed_seal_ms:.2}ms, lookups={total_lookups}, hits={unidx_hits_1w}): \
         1w={unidx_1w_ms:.2}ms ({:.0} lookups/s), 4w={unidx_4w_ms:.2}ms ({:.0} lookups/s), speedup={:.2}x",
        total_lookups as f64 / (unidx_1w_ms / 1_000.0),
        total_lookups as f64 / (unidx_4w_ms / 1_000.0),
        unidx_1w_ms / unidx_4w_ms,
    );
    println!(
        "indexed_vs_unindexed_1w_speedup={:.2}x, indexed_vs_unindexed_4w_speedup={:.2}x",
        unidx_1w_ms / idx_1w_ms,
        unidx_4w_ms / idx_4w_ms,
    );
}
