//! Concurrent `InMemoryStore::get_run` reader throughput and latency benchmark alongside
//! idle `lease_next_partition` worker polls (20 and 100 concurrent pollers).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench lease_partition_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use unbak_server::models::{LeasePartitionRequest, StartRunRequest};
use unbak_server::{InMemoryStore, MetadataStore};

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/lease-contention-bench",
        "lease_next_partition contention benchmark",
    )
    .await;
    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(64),
                selected_tables: None,
            },
        )
        .await
        .expect("start run");

    let t0 = Timestamp::now();
    // Lease every partition with a long TTL so subsequent worker polls are idle.
    for i in 0..64 {
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("worker-{i}"),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(3600),
                },
                t0,
            )
            .await
            .expect("lease");
        assert!(leased.is_some());
    }

    let reader_tasks = 8usize;
    let reads_per_reader = 2_000usize;
    let poll_ts = t0 + SignedDuration::from_secs(5);

    for poller_count in [20usize, 100usize] {
        let stop = Arc::new(AtomicBool::new(false));
        let idle_polls = Arc::new(AtomicU64::new(0));
        let mut poller_handles = Vec::with_capacity(poller_count);
        for i in 0..poller_count {
            let st = Arc::clone(&store);
            let stop_flag = Arc::clone(&stop);
            let polls = Arc::clone(&idle_polls);
            let worker_id = format!("idle-poller-{i}");
            poller_handles.push(tokio::spawn(async move {
                while !stop_flag.load(Ordering::Relaxed) {
                    let res = st
                        .lease_next_partition(
                            LeasePartitionRequest {
                                worker_id: worker_id.clone(),
                                run_id: None,
                                lease_ttl_secs: Some(60),
                            },
                            poll_ts,
                        )
                        .await
                        .expect("idle poll");
                    assert!(res.is_none());
                    polls.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                }
            }));
        }

        // Let pollers warm up briefly before timing readers.
        tokio::time::sleep(Duration::from_millis(20)).await;

        let started = Instant::now();
        let mut reader_handles = Vec::with_capacity(reader_tasks);
        for _ in 0..reader_tasks {
            let st = Arc::clone(&store);
            let rid = run.id;
            reader_handles.push(tokio::spawn(async move {
                let mut samples_ns = Vec::with_capacity(reads_per_reader);
                for _ in 0..reads_per_reader {
                    let t = Instant::now();
                    let fetched = st.get_run(rid).await.expect("get_run");
                    assert_eq!(fetched.partitions.len(), 64);
                    let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                    samples_ns.push(elapsed_ns);
                }
                samples_ns
            }));
        }

        let mut all_samples_ns = Vec::with_capacity(reader_tasks * reads_per_reader);
        for h in reader_handles {
            all_samples_ns.extend(h.await.expect("reader join"));
        }
        let wall = started.elapsed();

        stop.store(true, Ordering::Relaxed);
        for h in poller_handles {
            h.await.expect("poller join");
        }

        all_samples_ns.sort_unstable();
        let total_reads = all_samples_ns.len();
        let p50_us = all_samples_ns[(total_reads * 50) / 100] as f64 / 1_000.0;
        let p95_us = all_samples_ns[(total_reads * 95) / 100] as f64 / 1_000.0;
        let p99_us = all_samples_ns[(total_reads * 99) / 100] as f64 / 1_000.0;
        let max_us = *all_samples_ns.last().unwrap_or(&0) as f64 / 1_000.0;
        let throughput = total_reads as f64 / wall.as_secs_f64();
        let polls = idle_polls.load(Ordering::Relaxed);

        println!(
            "pollers={poller_count:>3} reads={total_reads} wall_ms={:.2} throughput={throughput:.0} reads/s p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us idle_polls={polls}",
            wall.as_secs_f64() * 1_000.0
        );
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
