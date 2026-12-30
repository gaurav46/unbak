//! Concurrent `InMemoryStore::get_run`, `lease_next_partition`, and `list_run_logs` latency
//! benchmark while active workers continuously push 200-entry partition log batches.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench run_logs_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use unbak_server::models::{
    LeasePartitionRequest, PushPartitionLogItem, PushPartitionLogsRequest, RunLogLevel,
    StartRunRequest,
};
use unbak_server::store::{
    DEFAULT_RUN_LOGS_PAGE_LIMIT, MAX_RUN_LOG_BATCH_ENTRIES, RunLogListParams,
};
use unbak_server::{InMemoryStore, MetadataStore};

fn build_synthetic_log_batch(worker_idx: usize, ts: Timestamp) -> Vec<PushPartitionLogItem> {
    (0..MAX_RUN_LOG_BATCH_ENTRIES)
        .map(|i| PushPartitionLogItem {
            timestamp: Some(ts),
            level: if i.is_multiple_of(20) {
                RunLogLevel::Warn
            } else {
                RunLogLevel::Info
            },
            stage: format!("decode-stage-{worker_idx}"),
            message: format!(
                "processed batch {i} from postgres://synthetic_user:synthetic_pass@db.local:5432/app \
                 with Authorization: Bearer synthetic_tok_{i} api_key=synthetic_key_{i} \
                 and token unbak_pat_synthetic1234567890abcdef"
            ),
        })
        .collect()
}

fn print_latency_stats(label: &str, mut samples_ns: Vec<u64>, wall: Duration, extra: &str) {
    samples_ns.sort_unstable();
    let total = samples_ns.len();
    let p50_us = samples_ns[(total * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(total * 95) / 100] as f64 / 1_000.0;
    let p99_us = samples_ns[(total * 99) / 100] as f64 / 1_000.0;
    let max_us = samples_ns[total - 1] as f64 / 1_000.0;
    let ops_per_sec = total as f64 / wall.as_secs_f64();
    println!(
        "{label}: ops={total} wall={wall_ms:.1}ms throughput={ops_per_sec:.0}/s \
         p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us {extra}",
        wall_ms = wall.as_secs_f64() * 1_000.0,
    );
}

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/run-logs-contention-bench",
        "run_logs contention benchmark",
    )
    .await;
    let log_worker_count = 4usize;
    let lease_ops = 200usize;
    let total_partitions = log_worker_count + lease_ops;

    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(u32::try_from(total_partitions).expect("u32")),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");

    let t0 = Timestamp::now();
    let mut leased_for_logs = Vec::with_capacity(log_worker_count);
    for i in 0..log_worker_count {
        let worker_id = format!("log-worker-{i}");
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: worker_id.clone(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(3600),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                t0,
            )
            .await
            .expect("lease")
            .expect("partition");
        leased_for_logs.push((worker_id, leased.id));
    }

    let stop = Arc::new(AtomicBool::new(false));
    let batches_pushed = Arc::new(AtomicU64::new(0));
    let mut shipper_handles = Vec::with_capacity(log_worker_count);
    for (idx, (worker_id, part_row_id)) in leased_for_logs.into_iter().enumerate() {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let counter = Arc::clone(&batches_pushed);
        let template_entries = build_synthetic_log_batch(idx, t0);
        shipper_handles.push(tokio::spawn(async move {
            while !stop_flag.load(Ordering::Relaxed) {
                let req = PushPartitionLogsRequest {
                    worker_id: worker_id.clone(),
                    entries: template_entries.clone(),
                };
                st.push_partition_logs(part_row_id, req, t0)
                    .await
                    .expect("push_partition_logs");
                counter.fetch_add(1, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(8)).await;
            }
        }));
    }

    // Let log shippers warm up before timing metadata operations.
    tokio::time::sleep(Duration::from_millis(40)).await;

    // 1. Measure concurrent `get_run` metadata read latency over a 400ms window.
    let reader_tasks = 4usize;
    let read_window = Duration::from_millis(400);
    let batches_before_reads = batches_pushed.load(Ordering::Relaxed);
    let started = Instant::now();
    let mut reader_handles = Vec::with_capacity(reader_tasks);
    for _ in 0..reader_tasks {
        let st = Arc::clone(&store);
        let rid = run.id;
        reader_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(2_000);
            let deadline = Instant::now() + read_window;
            while Instant::now() < deadline {
                let t = Instant::now();
                let fetched = st.get_run(rid).await.expect("get_run");
                assert_eq!(fetched.partitions.len(), total_partitions);
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                tokio::task::yield_now().await;
            }
            samples_ns
        }));
    }
    let mut read_samples = Vec::new();
    for h in reader_handles {
        read_samples.extend(h.await.expect("reader join"));
    }
    let read_wall = started.elapsed();
    let batches_during_reads = batches_pushed.load(Ordering::Relaxed) - batches_before_reads;
    print_latency_stats(
        "get_run (under 4x200-entry log shippers)",
        read_samples,
        read_wall,
        &format!("log_batches={batches_during_reads}"),
    );

    // 2. Measure concurrent `lease_next_partition` latency across 200 pending partitions.
    let lease_ts = t0 + SignedDuration::from_secs(5);
    let batches_before_leases = batches_pushed.load(Ordering::Relaxed);
    let lease_started = Instant::now();
    let mut lease_samples = Vec::with_capacity(lease_ops);
    for i in 0..lease_ops {
        let t = Instant::now();
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: format!("bench-leaser-{i}"),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(60),
                    default_memory_limit_bytes: None,
                    effective_memory_ceiling_bytes: None,
                    zone: None,
                },
                lease_ts,
            )
            .await
            .expect("lease_next_partition");
        assert!(leased.is_some());
        let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
        lease_samples.push(elapsed_ns);
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let lease_wall = lease_started.elapsed();
    let batches_during_leases = batches_pushed.load(Ordering::Relaxed) - batches_before_leases;
    print_latency_stats(
        "lease_next_partition (under 4x200-entry log shippers)",
        lease_samples,
        lease_wall,
        &format!("log_batches={batches_during_leases}"),
    );

    // 3. Measure concurrent unfiltered `list_run_logs` poll latency (limit=200).
    let batches_before_unfiltered = batches_pushed.load(Ordering::Relaxed);
    let unfiltered_started = Instant::now();
    let mut unfiltered_handles = Vec::with_capacity(reader_tasks);
    for _ in 0..reader_tasks {
        let st = Arc::clone(&store);
        let rid = run.id;
        unfiltered_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(2_000);
            let deadline = Instant::now() + read_window;
            while Instant::now() < deadline {
                let t = Instant::now();
                let resp = st
                    .list_run_logs(
                        rid,
                        RunLogListParams {
                            limit: Some(DEFAULT_RUN_LOGS_PAGE_LIMIT),
                            ..Default::default()
                        },
                    )
                    .await
                    .expect("list_run_logs unfiltered");
                assert!(!resp.entries.is_empty());
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                tokio::task::yield_now().await;
            }
            samples_ns
        }));
    }
    let mut unfiltered_samples = Vec::new();
    for h in unfiltered_handles {
        unfiltered_samples.extend(h.await.expect("unfiltered reader join"));
    }
    let unfiltered_wall = unfiltered_started.elapsed();
    let batches_during_unfiltered =
        batches_pushed.load(Ordering::Relaxed) - batches_before_unfiltered;
    print_latency_stats(
        "list_run_logs unfiltered poll (under 4x200-entry log shippers)",
        unfiltered_samples,
        unfiltered_wall,
        &format!("log_batches={batches_during_unfiltered}"),
    );

    // 4. Measure concurrent cursor-paginated `list_run_logs` latency (limit=200).
    let batches_before_cursor = batches_pushed.load(Ordering::Relaxed);
    let cursor_started = Instant::now();
    let mut cursor_handles = Vec::with_capacity(reader_tasks);
    for _ in 0..reader_tasks {
        let st = Arc::clone(&store);
        let rid = run.id;
        cursor_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(2_000);
            let deadline = Instant::now() + read_window;
            let mut cursor: Option<u64> = None;
            while Instant::now() < deadline {
                if cursor.is_none() {
                    let seed = st
                        .list_run_logs(
                            rid,
                            RunLogListParams {
                                limit: Some(DEFAULT_RUN_LOGS_PAGE_LIMIT),
                                ..Default::default()
                            },
                        )
                        .await
                        .expect("list_run_logs seed cursor");
                    cursor = seed.next_cursor;
                }
                let t = Instant::now();
                let resp = st
                    .list_run_logs(
                        rid,
                        RunLogListParams {
                            cursor,
                            limit: Some(DEFAULT_RUN_LOGS_PAGE_LIMIT),
                            ..Default::default()
                        },
                    )
                    .await
                    .expect("list_run_logs cursor");
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                cursor = resp.next_cursor;
                tokio::task::yield_now().await;
            }
            samples_ns
        }));
    }
    let mut cursor_samples = Vec::new();
    for h in cursor_handles {
        cursor_samples.extend(h.await.expect("cursor reader join"));
    }
    let cursor_wall = cursor_started.elapsed();
    let batches_during_cursor = batches_pushed.load(Ordering::Relaxed) - batches_before_cursor;
    print_latency_stats(
        "list_run_logs cursor page (under 4x200-entry log shippers)",
        cursor_samples,
        cursor_wall,
        &format!("log_batches={batches_during_cursor}"),
    );

    // 5. Measure concurrent filtered text search `list_run_logs` latency (mixed-case q, limit=200).
    let batches_before_search = batches_pushed.load(Ordering::Relaxed);
    let search_started = Instant::now();
    let mut search_handles = Vec::with_capacity(reader_tasks);
    for _ in 0..reader_tasks {
        let st = Arc::clone(&store);
        let rid = run.id;
        search_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(2_000);
            let deadline = Instant::now() + read_window;
            while Instant::now() < deadline {
                let t = Instant::now();
                let resp = st
                    .list_run_logs(
                        rid,
                        RunLogListParams {
                            q: Some("PROCESSED BATCH 19".to_owned()),
                            limit: Some(DEFAULT_RUN_LOGS_PAGE_LIMIT),
                            ..Default::default()
                        },
                    )
                    .await
                    .expect("list_run_logs search");
                assert!(resp.total_matching > 0);
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                tokio::task::yield_now().await;
            }
            samples_ns
        }));
    }
    let mut search_samples = Vec::new();
    for h in search_handles {
        search_samples.extend(h.await.expect("search reader join"));
    }
    let search_wall = search_started.elapsed();
    let batches_during_search = batches_pushed.load(Ordering::Relaxed) - batches_before_search;
    print_latency_stats(
        "list_run_logs filtered search (under 4x200-entry log shippers)",
        search_samples,
        search_wall,
        &format!("log_batches={batches_during_search}"),
    );

    stop.store(true, Ordering::Relaxed);
    for h in shipper_handles {
        h.await.expect("shipper join");
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(8)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
