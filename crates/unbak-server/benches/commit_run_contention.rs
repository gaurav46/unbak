//! Exclusive `StoreInner` write-lock hold time and concurrent `get_run` latency benchmark for
//! `InMemoryStore::start_run_post_job`, `InMemoryStore::record_run_post_job_result` (10 scripts),
//! and `InMemoryStore::commit_run` across 1,000 and 10,000 completed partitions.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench commit_run_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use serde_json::json;
use unbak_server::models::{
    CommitRunRequest, PartitionStatus, PlannedReadMode, PostJobFailurePolicy, PostJobScriptStatus,
    RecordPostJobResultRequest, Run, RunPartition, RunStatus, StartPostJobRequest, StartRunRequest,
};
use unbak_server::{InMemoryStore, MetadataStore};
use uuid::Uuid;

fn percentile_us(sorted_ns: &[u64], pct: usize) -> f64 {
    if sorted_ns.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_ns.len() * pct) / 100).min(sorted_ns.len() - 1);
    sorted_ns[idx] as f64 / 1_000.0
}

fn build_completed_run(
    pipeline_id: Uuid,
    pipeline_name: String,
    policy_version_id: Uuid,
    triggered_by: Uuid,
    partition_count: usize,
) -> Run {
    let run_id = Uuid::new_v4();
    let now = Timestamp::now();
    let mut partitions = Vec::with_capacity(partition_count);
    for idx in 0..partition_count {
        partitions.push(RunPartition {
            id: Uuid::new_v4(),
            run_id,
            partition_id: format!("dbo.events:p{idx:05}"),
            table_schema: "dbo".to_owned(),
            table_name: "events".to_owned(),
            spec: json!({"partition": idx, "range": [idx * 1000, (idx + 1) * 1000]}),
            status: PartitionStatus::Completed,
            lease_owner: None,
            lease_expires_at: None,
            next_attempt_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: Some(now),
            finished_at: Some(now),
            wave_index: Some(0),
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
            stall_timeout_secs: None,
            rows_rejected: 0,
            rejection_reasons: BTreeMap::new(),
            dead_letter_artifacts: Vec::new(),
            dead_letter_policy: None,
        });
    }
    Run {
        id: run_id,
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        pipeline_id: Some(pipeline_id),
        pipeline_name: Some(pipeline_name),
        connection_id: None,
        sink_id: None,
        policy_id: None,
        snapshot_id: None,
        policy_version_id,
        status: RunStatus::Running,
        read_mode: PlannedReadMode::Selective,
        stage_id: Some(format!("stage-{run_id}")),
        commit_id: None,
        key_versions: BTreeMap::new(),
        rows_in: (partition_count as u64) * 1_000,
        rows_out: (partition_count as u64) * 1_000,
        rows_rejected: 0,
        rejection_reasons: BTreeMap::new(),
        bytes_written: (partition_count as u64) * 65_536,
        triggered_by,
        started_at: now,
        finished_at: None,
        commit_started_at: None,
        commit_finished_at: None,
        post_job_started_at: None,
        wave_order: Vec::new(),
        partitions_total: u32::try_from(partition_count).expect("u32"),
        partitions_completed: u32::try_from(partition_count).expect("u32"),
        data_committed: false,
        post_job_results: Vec::new(),
        partitions,
        destination_namespace_mode: None,
        destination_namespace_format: None,
        destination_table_prefix: None,
        include_destination_metadata_columns: false,
        dead_letter_policy: None,
        destination_targets: Vec::new(),
        selected_tables: None,
        policy_tables_total: None,
        clear_only: false,
        failure_reason: None,
        diagnostic_logging: false,
        diagnostic_expires_at: None,
        diagnostic_reason: None,
        worker_zone: None,
    }
}

async fn bench_case(partition_count: usize) {
    let store = Arc::new(InMemoryStore::new());
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/commit-run-contention-bench",
        "commit_run contention benchmark",
    )
    .await;

    // Seed a small companion run for concurrent `get_run` readers so reader latency isolates
    // `StoreInner` exclusive write-lock contention from large-run hydration.
    let reader_run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(8),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start reader run");

    let policy_version_id = reader_run.policy_version_id;
    let iterations = 5usize;

    // Pre-seed all runs before starting concurrent `get_run` readers so reader latency isolates
    // `start_run_post_job`, `record_run_post_job_result`, and `commit_run` from fixture seeding.
    let mut run_ids = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let run = build_completed_run(
            pipeline.id,
            pipeline.name.clone(),
            policy_version_id,
            op.id(),
            partition_count,
        );
        let run_id = run.id;
        store
            .seed_historical_run_for_bench(run)
            .expect("seed completed run");
        run_ids.push(run_id);
    }

    let mut start_post_job_hold_ns = Vec::with_capacity(iterations);
    let mut record_post_job_hold_ns = Vec::with_capacity(iterations * 10);
    let mut commit_hold_ns = Vec::with_capacity(iterations);

    let stop = Arc::new(AtomicBool::new(false));
    let mut reader_handles = Vec::with_capacity(4);
    for _ in 0..4 {
        let st = Arc::clone(&store);
        let stop_flag = Arc::clone(&stop);
        let rid = reader_run.id;
        reader_handles.push(tokio::spawn(async move {
            let mut samples_ns = Vec::with_capacity(8_192);
            while !stop_flag.load(Ordering::Relaxed) {
                let t = Instant::now();
                let fetched = st.get_run(rid).await.expect("get_run");
                assert_eq!(fetched.partitions.len(), 8);
                let elapsed_ns = u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX);
                samples_ns.push(elapsed_ns);
                tokio::task::yield_now().await;
            }
            samples_ns
        }));
    }

    tokio::time::sleep(Duration::from_millis(10)).await;

    for (iter, run_id) in run_ids.into_iter().enumerate() {
        store.reset_inner_write_lock_hold_ns();
        let started = store
            .start_run_post_job(
                &op,
                run_id,
                StartPostJobRequest {
                    commit_id: format!("commit-{iter}"),
                },
            )
            .await
            .expect("start_run_post_job");
        assert_eq!(started.partitions.len(), partition_count);
        start_post_job_hold_ns.push(store.inner_write_lock_hold_ns());

        for script_idx in 0..10 {
            store.reset_inner_write_lock_hold_ns();
            let updated = store
                .record_run_post_job_result(
                    &op,
                    run_id,
                    RecordPostJobResultRequest {
                        script_id: Uuid::new_v4(),
                        script_name: format!("post_script_{script_idx:02}.sql"),
                        destination_kind: "iceberg".to_owned(),
                        status: PostJobScriptStatus::Succeeded,
                        on_failure: PostJobFailurePolicy::WarnContinue,
                        duration_ms: 12,
                        output_summary: None,
                        error_summary: None,
                    },
                )
                .await
                .expect("record_run_post_job_result");
            assert_eq!(updated.partitions.len(), partition_count);
            record_post_job_hold_ns.push(store.inner_write_lock_hold_ns());
        }

        store.reset_inner_write_lock_hold_ns();
        let committed = store
            .commit_run(
                &op,
                run_id,
                CommitRunRequest {
                    commit_id: format!("commit-{iter}"),
                    leak_scan_passed: true,
                    fuzzy_pages_measured: 0,
                    post_job_results: Vec::new(),
                },
            )
            .await
            .expect("commit_run");
        assert_eq!(committed.partitions.len(), partition_count);
        commit_hold_ns.push(store.inner_write_lock_hold_ns());
    }

    stop.store(true, Ordering::Relaxed);
    let mut reader_samples_ns = Vec::new();
    for h in reader_handles {
        reader_samples_ns.extend(h.await.expect("reader join"));
    }

    start_post_job_hold_ns.sort_unstable();
    record_post_job_hold_ns.sort_unstable();
    commit_hold_ns.sort_unstable();
    reader_samples_ns.sort_unstable();

    println!(
        "partitions={partition_count:>5} | \
         start_post_job wlock p50={sp50:>7.1}us max={smax:>7.1}us | \
         record_post_job(x10) wlock p50={rp50:>7.1}us max={rmax:>7.1}us | \
         commit_run wlock p50={cp50:>7.1}us max={cmax:>7.1}us | \
         get_run(reads={reads:>6}) p50={gp50:>6.1}us p99={gp99:>7.1}us max={gmax:>7.1}us",
        sp50 = percentile_us(&start_post_job_hold_ns, 50),
        smax = percentile_us(&start_post_job_hold_ns, 100),
        rp50 = percentile_us(&record_post_job_hold_ns, 50),
        rmax = percentile_us(&record_post_job_hold_ns, 100),
        cp50 = percentile_us(&commit_hold_ns, 50),
        cmax = percentile_us(&commit_hold_ns, 100),
        reads = reader_samples_ns.len(),
        gp50 = percentile_us(&reader_samples_ns, 50),
        gp99 = percentile_us(&reader_samples_ns, 99),
        gmax = percentile_us(&reader_samples_ns, 100),
    );
}

async fn run_benchmark() {
    for partition_count in [1_000usize, 10_000usize] {
        bench_case(partition_count).await;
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
