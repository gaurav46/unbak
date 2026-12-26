//! Benchmark measuring spilled `KeptKeyStore::contains_digests` throughput and wall-clock runtime
//! across 1 and 4 concurrent worker threads.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench kept_key_store_spilled_reads`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Instant;

use unbak_core::TableId;
use unbak_policy::KeySetId;
use unbak_worker::{KeptKeyStore, KeyDigest};

const PARENT_KEY_COUNT: usize = 16_384;
const SPILL_BUDGET_BYTES: usize = 32 * 1024; // 32 KiB -> 1024 digests/chunk (~16 chunks)
const LOOKUP_BATCH_SIZE: usize = 256;
const TOTAL_LOOKUP_BATCHES: usize = 64;

fn build_lookup_batches(store: &KeptKeyStore) -> Vec<Vec<Option<KeyDigest>>> {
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
    store: &Arc<KeptKeyStore>,
    key_set: &KeySetId,
    batches: &Arc<Vec<Vec<Option<KeyDigest>>>>,
    worker_count: usize,
) -> (f64, usize) {
    let barrier = Arc::new(Barrier::new(worker_count));
    let start = Instant::now();
    let mut handles = Vec::with_capacity(worker_count);

    for worker_idx in 0..worker_count {
        let store = Arc::clone(store);
        let key_set = key_set.clone();
        let batches = Arc::clone(batches);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            let mut matched_count = 0usize;
            for (batch_idx, batch) in batches.iter().enumerate() {
                if batch_idx % worker_count != worker_idx {
                    continue;
                }
                let hits = store
                    .contains_digests(&key_set, batch)
                    .expect("contains_digests");
                matched_count += hits.into_iter().filter(|&b| b).count();
            }
            matched_count
        }));
    }

    let mut total_hits = 0usize;
    for handle in handles {
        total_hits += handle.join().expect("worker thread panicked");
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1_000.0;
    (elapsed_ms, total_hits)
}

fn main() {
    let store = Arc::new(KeptKeyStore::in_temp_dir(SPILL_BUDGET_BYTES).expect("store"));
    let key_set = KeySetId {
        source_table: TableId::new("dbo", "bench_parents"),
        columns: vec!["id".to_owned()],
    };

    let keys: Vec<Vec<u8>> = (0..PARENT_KEY_COUNT)
        .map(|i| format!("PK-{i:08}").into_bytes())
        .collect();
    let store_digests: Vec<KeyDigest> = keys.iter().map(|key| store.hash_key(key)).collect();
    store
        .insert_digests(&key_set, store_digests)
        .expect("insert_digests");
    let spills = store.spill_count();

    let batches = Arc::new(build_lookup_batches(&store));
    let total_lookups = TOTAL_LOOKUP_BATCHES * LOOKUP_BATCH_SIZE;

    let (unsealed_1w, unsealed_hits_1w) = run_concurrent_lookups(&store, &key_set, &batches, 1);
    let (unsealed_4w, unsealed_hits_4w) = run_concurrent_lookups(&store, &key_set, &batches, 4);
    assert_eq!(
        unsealed_hits_1w, unsealed_hits_4w,
        "unsealed 1w and 4w match counts must be identical"
    );

    let seal_start = Instant::now();
    store.seal_key_set(&key_set).expect("seal_key_set");
    let seal_ms = seal_start.elapsed().as_secs_f64() * 1_000.0;

    let (ms_1w, hits_1w) = run_concurrent_lookups(&store, &key_set, &batches, 1);
    let (ms_4w, hits_4w) = run_concurrent_lookups(&store, &key_set, &batches, 4);
    assert_eq!(
        hits_1w, hits_4w,
        "sealed 1w and 4w match counts must be identical"
    );
    assert_eq!(
        hits_1w, unsealed_hits_1w,
        "sealed and unsealed match counts must be identical"
    );

    // Evicted-sealed scenario: fit the entire parent key set in memory, seal it, then force
    // eviction via `complete_sealed_spill` by inserting a second key set under budget pressure.
    let evicted_budget_bytes = PARENT_KEY_COUNT * 32;
    let evicted_store =
        Arc::new(KeptKeyStore::in_temp_dir(evicted_budget_bytes).expect("evicted store"));
    let evicted_ks = KeySetId {
        source_table: TableId::new("dbo", "bench_evicted_parents"),
        columns: vec!["id".to_owned()],
    };
    let pressure_ks = KeySetId {
        source_table: TableId::new("dbo", "bench_pressure_parents"),
        columns: vec!["id".to_owned()],
    };
    let evicted_digests: Vec<KeyDigest> =
        keys.iter().map(|key| evicted_store.hash_key(key)).collect();
    evicted_store
        .insert_digests(&evicted_ks, evicted_digests)
        .expect("insert evicted_ks");
    assert_eq!(
        evicted_store.spill_count(),
        0,
        "evicted_ks must fit in memory before sealing"
    );
    evicted_store
        .seal_key_set(&evicted_ks)
        .expect("seal evicted_ks");
    let pressure_digests: Vec<KeyDigest> = (0..64)
        .map(|i| evicted_store.hash_key(format!("PRESSURE-{i:08}").as_bytes()))
        .collect();
    evicted_store
        .insert_digests(&pressure_ks, pressure_digests)
        .expect("insert pressure_ks");
    assert!(
        evicted_store.spill_count() > 0,
        "pressure insert must evict sealed in-memory bucket to disk"
    );

    let evicted_batches = Arc::new(build_lookup_batches(&evicted_store));
    let (evicted_1w, evicted_hits_1w) =
        run_concurrent_lookups(&evicted_store, &evicted_ks, &evicted_batches, 1);
    let (evicted_4w, evicted_hits_4w) =
        run_concurrent_lookups(&evicted_store, &evicted_ks, &evicted_batches, 4);
    assert_eq!(
        evicted_hits_1w, evicted_hits_4w,
        "evicted-sealed 1w and 4w match counts must be identical"
    );
    assert_eq!(
        evicted_hits_1w, hits_1w,
        "evicted-sealed and normal sealed match counts must be identical"
    );

    println!(
        "unsealed_spilled_reads (spills={spills}, lookups={total_lookups}, hits={unsealed_hits_1w}): \
         1w={unsealed_1w:.2}ms ({:.0} lookups/s), 4w={unsealed_4w:.2}ms ({:.0} lookups/s), speedup={:.2}x",
        total_lookups as f64 / (unsealed_1w / 1_000.0),
        total_lookups as f64 / (unsealed_4w / 1_000.0),
        unsealed_1w / unsealed_4w,
    );
    println!(
        "sealed_spilled_reads   (seal={seal_ms:.2}ms, lookups={total_lookups}, hits={hits_1w}): \
         1w={ms_1w:.2}ms ({:.0} lookups/s), 4w={ms_4w:.2}ms ({:.0} lookups/s), speedup={:.2}x",
        total_lookups as f64 / (ms_1w / 1_000.0),
        total_lookups as f64 / (ms_4w / 1_000.0),
        ms_1w / ms_4w,
    );
    println!(
        "evicted_sealed_reads   (spills={}, lookups={total_lookups}, hits={evicted_hits_1w}): \
         1w={evicted_1w:.2}ms ({:.0} lookups/s), 4w={evicted_4w:.2}ms ({:.0} lookups/s), speedup={:.2}x",
        evicted_store.spill_count(),
        total_lookups as f64 / (evicted_1w / 1_000.0),
        total_lookups as f64 / (evicted_4w / 1_000.0),
        evicted_1w / evicted_4w,
    );
}
