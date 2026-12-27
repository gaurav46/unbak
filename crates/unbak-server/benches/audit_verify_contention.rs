//! Audit verification (`verify_audit_log`) and cold `list_audit` latency and lock-contention
//! benchmark on a 2,048-entry `ML-DSA-65`-signed audit log under concurrent `append_audit` load.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench audit_verify_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;
use unbak_server::store::AuditListParams;
use unbak_server::{AuditEvent, InMemoryStore, MetadataStore};
use uuid::Uuid;

const SEED_ENTRIES: usize = 2_048;

fn synthetic_audit_event(actor_id: Uuid, idx: usize) -> AuditEvent {
    AuditEvent {
        actor_id: Some(actor_id),
        actor_role: "operator".to_owned(),
        action: if idx.is_multiple_of(3) {
            "policy.approve".to_owned()
        } else if idx % 3 == 1 {
            "run.start".to_owned()
        } else {
            "catalog.doc.upsert".to_owned()
        },
        resource_kind: "pipeline".to_owned(),
        resource_id: format!("pipe-{idx:05}"),
        metadata: json!({
            "pipeline_id": actor_id.to_string(),
            "batch": idx / 32,
            "nested": {
                "zeta": idx,
                "alpha": format!("synthetic-payload-{idx:05}"),
                "flags": [true, false, idx % 7],
                "escaped": "line1\nline2\t\"quoted\"\\path"
            },
            "tags": ["synthetic", "audit-bench", "pqc"]
        }),
        ..Default::default()
    }
}

async fn seed_signed_audit_log(store: &InMemoryStore, count: usize) -> Uuid {
    let actor_id = Uuid::new_v4();
    // Seed concurrently in bounded chunks so the audit worker batches signing efficiently.
    let chunk_size = 64usize;
    let mut seeded = 0usize;
    while seeded < count {
        let end = (seeded + chunk_size).min(count);
        let mut handles = Vec::with_capacity(end - seeded);
        for idx in seeded..end {
            let st = store.clone();
            handles.push(tokio::spawn(async move {
                st.append_audit(synthetic_audit_event(actor_id, idx))
                    .await
                    .expect("seed append_audit");
            }));
        }
        for h in handles {
            h.await.expect("seed join");
        }
        seeded = end;
    }
    actor_id
}

fn print_latency_stats(label: &str, mut samples_ns: Vec<u64>, wall: Duration, extra: &str) {
    if samples_ns.is_empty() {
        println!(
            "{label}: ops=0 wall={:.1}ms {extra}",
            wall.as_secs_f64() * 1_000.0
        );
        return;
    }
    samples_ns.sort_unstable();
    let total = samples_ns.len();
    let p50_us = samples_ns[(total * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(total * 95) / 100] as f64 / 1_000.0;
    let p99_us = samples_ns[(total * 99) / 100] as f64 / 1_000.0;
    let max_us = samples_ns[total - 1] as f64 / 1_000.0;
    let ops_per_sec = total as f64 / wall.as_secs_f64();
    println!(
        "{label}: ops={total} wall={wall_ms:.1}ms throughput={ops_per_sec:.1}/s \
         p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us {extra}",
        wall_ms = wall.as_secs_f64() * 1_000.0,
    );
}

fn spawn_concurrent_appenders(
    store: &Arc<InMemoryStore>,
    actor_id: Uuid,
    stop: &Arc<AtomicBool>,
    workers: usize,
) -> Vec<tokio::task::JoinHandle<Vec<u64>>> {
    let mut handles = Vec::with_capacity(workers);
    for w in 0..workers {
        let st = Arc::clone(store);
        let stop_flag = Arc::clone(stop);
        handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(256);
            let mut seq = SEED_ENTRIES + w * 100_000;
            while !stop_flag.load(Ordering::Relaxed) {
                let t = Instant::now();
                st.append_audit(synthetic_audit_event(actor_id, seq))
                    .await
                    .expect("concurrent append_audit");
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                seq += 1;
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            samples_ns
        }));
    }
    handles
}

async fn run_benchmark() {
    println!("Seeding {SEED_ENTRIES} ML-DSA-65 signed audit entries...");
    let seed_start = Instant::now();
    let store_verify = Arc::new(InMemoryStore::new());
    let actor_id = seed_signed_audit_log(&store_verify, SEED_ENTRIES).await;
    println!(
        "Seeded {SEED_ENTRIES} entries in {:.1}ms",
        seed_start.elapsed().as_secs_f64() * 1_000.0
    );

    // 1. Cold `verify_audit_log` under concurrent `append_audit` load.
    {
        let stop = Arc::new(AtomicBool::new(false));
        let writers = spawn_concurrent_appenders(&store_verify, actor_id, &stop, 2);
        tokio::time::sleep(Duration::from_millis(10)).await;

        let t0 = Instant::now();
        let report = store_verify
            .verify_audit_log()
            .await
            .expect("cold verify_audit_log");
        let cold_elapsed = t0.elapsed();
        assert!(report.chain_valid && report.pqc_signatures_valid);
        assert!(report.entries_checked >= u64::try_from(SEED_ENTRIES).expect("u64"));

        stop.store(true, Ordering::Relaxed);
        let mut append_samples = Vec::new();
        for h in writers {
            append_samples.extend(h.await.expect("writer join"));
        }

        println!(
            "cold verify_audit_log: wall={:.2}ms entries_checked={} signed_entries={}",
            cold_elapsed.as_secs_f64() * 1_000.0,
            report.entries_checked,
            report.signed_entries,
        );
        print_latency_stats(
            "  concurrent append_audit during cold verify_audit_log",
            append_samples,
            cold_elapsed,
            "",
        );
    }

    // 2. Steady-state (warm) `verify_audit_log` with no new writes (20 iterations).
    {
        // Warm checkpoint once after writers stopped.
        let warm_seed = store_verify
            .verify_audit_log()
            .await
            .expect("warm seed verify");
        assert!(warm_seed.chain_valid && warm_seed.pqc_signatures_valid);

        let iters = 20usize;
        let mut samples_ns = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        for _ in 0..iters {
            let t = Instant::now();
            let report = store_verify
                .verify_audit_log()
                .await
                .expect("steady verify_audit_log");
            assert!(report.chain_valid && report.pqc_signatures_valid);
            assert_eq!(report.entries_checked, warm_seed.entries_checked);
            assert_eq!(report.signed_entries, warm_seed.signed_entries);
            let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
            samples_ns.push(elapsed_ns);
        }
        let wall = wall_start.elapsed();
        print_latency_stats(
            "steady-state verify_audit_log (no new writes)",
            samples_ns,
            wall,
            &format!("entries_checked={}", warm_seed.entries_checked),
        );
    }

    // 3. Steady-state `verify_audit_log` under concurrent `append_audit` load (10 iterations).
    {
        let stop = Arc::new(AtomicBool::new(false));
        let writers = spawn_concurrent_appenders(&store_verify, actor_id, &stop, 2);
        tokio::time::sleep(Duration::from_millis(10)).await;

        let iters = 10usize;
        let mut verify_samples = Vec::with_capacity(iters);
        let wall_start = Instant::now();
        let mut last_checked = 0u64;
        for _ in 0..iters {
            let t = Instant::now();
            let report = store_verify
                .verify_audit_log()
                .await
                .expect("incremental verify_audit_log");
            assert!(report.chain_valid && report.pqc_signatures_valid);
            last_checked = report.entries_checked;
            let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
            verify_samples.push(elapsed_ns);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let wall = wall_start.elapsed();

        stop.store(true, Ordering::Relaxed);
        let mut append_samples = Vec::new();
        for h in writers {
            append_samples.extend(h.await.expect("writer join"));
        }

        print_latency_stats(
            "incremental verify_audit_log (under concurrent append_audit)",
            verify_samples,
            wall,
            &format!("last_entries_checked={last_checked}"),
        );
        print_latency_stats(
            "  concurrent append_audit during incremental verify_audit_log",
            append_samples,
            wall,
            "",
        );
    }

    // 4. Cold `list_audit` on a fresh unverified 2,048-entry store under concurrent `append_audit`.
    {
        let store_list = Arc::new(InMemoryStore::new());
        let list_actor = seed_signed_audit_log(&store_list, SEED_ENTRIES).await;

        let stop = Arc::new(AtomicBool::new(false));
        let writers = spawn_concurrent_appenders(&store_list, list_actor, &stop, 2);
        tokio::time::sleep(Duration::from_millis(10)).await;

        let t0 = Instant::now();
        let page = store_list
            .list_audit(AuditListParams {
                limit: Some(50),
                ..Default::default()
            })
            .await
            .expect("cold list_audit");
        let cold_list_elapsed = t0.elapsed();
        assert!(page.chain_valid && page.pqc_verified);
        assert_eq!(page.entries.len(), 50);

        stop.store(true, Ordering::Relaxed);
        let mut append_samples = Vec::new();
        for h in writers {
            append_samples.extend(h.await.expect("writer join"));
        }

        println!(
            "cold list_audit (limit=50): wall={:.2}ms total={}",
            cold_list_elapsed.as_secs_f64() * 1_000.0,
            page.total,
        );
        print_latency_stats(
            "  concurrent append_audit during cold list_audit",
            append_samples,
            cold_list_elapsed,
            "",
        );
    }
}

fn main() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    runtime.block_on(run_benchmark());
}
