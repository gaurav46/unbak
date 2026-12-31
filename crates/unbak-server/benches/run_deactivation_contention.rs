//! Exclusive `StoreInner` write-lock hold time and concurrent `get_run` latency benchmark for
//! `InMemoryStore::abort_run` and `InMemoryStore::reap_timed_out_executions` (run timeout and
//! terminal partition timeout) on runs with 1,000 and 10,000 partitions (mostly completed,
//! few active leases/pending/delayed retries).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench run_deactivation_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use unbak_server::models::{
    AbortRunRequest, PartitionAttemptInterval, PartitionAttemptOutcome, PartitionStatus,
    PlannedReadMode, Run, RunPartition, RunStatus, StartRunRequest, UpdatePipelineRequest,
};
use unbak_server::{InMemoryStore, MetadataStore};
use uuid::Uuid;

const LEASED_COUNT: usize = 4;
const PENDING_COUNT: usize = 8;
const DELAYED_COUNT: usize = 4;
const PARTITION_TIMEOUT_SECS: u32 = 60;
const RUN_TIMEOUT_SECS: u32 = 3_600;

fn percentile_us(sorted_ns: &[u64], pct: usize) -> f64 {
    if sorted_ns.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_ns.len() * pct) / 100).min(sorted_ns.len() - 1);
    sorted_ns[idx] as f64 / 1_000.0
}

fn build_active_run(
    pipeline_id: Uuid,
    pipeline_name: String,
    policy_version_id: Uuid,
    triggered_by: Uuid,
    started_at: Timestamp,
    partition_count: usize,
    leased_max_attempts: u32,
) -> Run {
    let run_id = Uuid::new_v4();
    let completed_count = partition_count - LEASED_COUNT - PENDING_COUNT - DELAYED_COUNT;
    let mut partitions = Vec::with_capacity(partition_count);
    for idx in 0..partition_count {
        let (status, next_attempt_at, max_attempts) = if idx < completed_count {
            (PartitionStatus::Completed, None, 3)
        } else if idx < completed_count + PENDING_COUNT {
            (PartitionStatus::Pending, None, 3)
        } else if idx < completed_count + PENDING_COUNT + DELAYED_COUNT {
            (
                PartitionStatus::Pending,
                Some(started_at + SignedDuration::from_mins(5)),
                3,
            )
        } else {
            (PartitionStatus::Leased, None, leased_max_attempts)
        };
        let is_leased = status == PartitionStatus::Leased;
        let is_completed = status == PartitionStatus::Completed;
        let attempt_history = if is_leased {
            vec![PartitionAttemptInterval {
                attempt: 1,
                worker_id: format!("worker-{}", idx % 4),
                started_at,
                finished_at: None,
                outcome: PartitionAttemptOutcome::Running,
                error_kind: None,
            }]
        } else if is_completed {
            vec![PartitionAttemptInterval {
                attempt: 1,
                worker_id: "worker-0".to_owned(),
                started_at,
                finished_at: Some(started_at + SignedDuration::from_secs(1)),
                outcome: PartitionAttemptOutcome::Completed,
                error_kind: None,
            }]
        } else {
            Vec::new()
        };
        partitions.push(RunPartition {
            id: Uuid::new_v4(),
            run_id,
            partition_id: format!("dbo.events:p{idx:05}"),
            table_schema: "dbo".to_owned(),
            table_name: "events".to_owned(),
            spec: json!({"partition": idx, "range": [idx * 1000, (idx + 1) * 1000]}),
            status,
            lease_owner: is_leased.then(|| format!("worker-{}", idx % 4)),
            lease_expires_at: is_leased.then(|| started_at + SignedDuration::from_mins(10)),
            next_attempt_at,
            attempts: u32::from(is_leased || is_completed),
            max_attempts,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: (is_leased || is_completed).then_some(started_at),
            finished_at: is_completed.then(|| started_at + SignedDuration::from_secs(1)),
            wave_index: Some(0),
            attempt_history,
            memory_limit_bytes: None,
            stall_timeout_secs: None,
            rows_rejected: 0,
            rejection_reasons: std::collections::BTreeMap::new(),
            dead_letter_artifacts: Vec::new(),
            dead_letter_policy: None,
        });
    }
    Run {
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        id: run_id,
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
        rows_in: (completed_count as u64) * 1_000,
        rows_out: (completed_count as u64) * 1_000,
        rows_rejected: 0,
        rejection_reasons: BTreeMap::new(),
        bytes_written: (completed_count as u64) * 65_536,
        triggered_by,
        started_at,
        finished_at: None,
        commit_started_at: None,
        commit_finished_at: None,
        post_job_started_at: None,
        wave_order: Vec::new(),
        partitions_total: u32::try_from(partition_count).expect("u32"),
        partitions_completed: u32::try_from(completed_count).expect("u32"),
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
        "s3://bucket/run-deactivation-contention-bench",
        "run deactivation contention benchmark",
    )
    .await;

    store
        .update_pipeline(
            &op,
            pipeline.id,
            UpdatePipelineRequest {
                run_timeout_secs: Some(Some(RUN_TIMEOUT_SECS)),
                partition_timeout_secs: Some(Some(PARTITION_TIMEOUT_SECS)),
                ..Default::default()
            },
        )
        .await
        .expect("configure pipeline timeouts");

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

    let base_ts = Timestamp::now();
    let mut abort_run_ids = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let run = build_active_run(
            pipeline.id,
            pipeline.name.clone(),
            policy_version_id,
            op.id(),
            base_ts,
            partition_count,
            3,
        );
        let run_id = run.id;
        store
            .seed_historical_run_for_bench(run)
            .expect("seed abort run");
        abort_run_ids.push(run_id);
    }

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

    // 1. abort_run write-lock hold time
    let mut abort_hold_ns = Vec::with_capacity(iterations);
    for run_id in abort_run_ids {
        store.reset_inner_write_lock_hold_ns();
        let aborted = store
            .abort_run(
                &op,
                run_id,
                AbortRunRequest {
                    reason: "benchmark abort".to_owned(),
                },
            )
            .await
            .expect("abort_run");
        assert_eq!(aborted.partitions.len(), partition_count);
        abort_hold_ns.push(store.inner_write_lock_hold_ns());
    }

    stop.store(true, Ordering::Relaxed);
    let mut reader_samples_ns = Vec::new();
    for h in reader_handles {
        reader_samples_ns.extend(h.await.expect("reader join"));
    }

    // 2. Run-timeout watchdog write-lock hold time (fresh store per iteration)
    let mut run_timeout_hold_ns = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let st = InMemoryStore::new();
        let (u, p) = common::setup_bench_pipeline(
            &st,
            "s3://bucket/run-timeout-bench",
            "run timeout benchmark",
        )
        .await;
        st.update_pipeline(
            &u,
            p.id,
            UpdatePipelineRequest {
                run_timeout_secs: Some(Some(RUN_TIMEOUT_SECS)),
                ..Default::default()
            },
        )
        .await
        .expect("configure run timeout");
        let pv_id = st
            .list_policy_versions(
                unbak_server::models::DEFAULT_WORKSPACE_ID,
                p.policy_id,
                None,
                false,
            )
            .await
            .expect("list pv")[0]
            .id;
        let run = build_active_run(
            p.id,
            p.name.clone(),
            pv_id,
            u.id(),
            base_ts,
            partition_count,
            3,
        );
        st.seed_historical_run_for_bench(run)
            .expect("seed run timeout");
        st.reset_inner_write_lock_hold_ns();
        let outcomes = st
            .reap_timed_out_executions(
                base_ts + SignedDuration::from_secs(i64::from(RUN_TIMEOUT_SECS) + 1),
            )
            .await
            .expect("reap run timeout");
        assert_eq!(outcomes.len(), 1);
        run_timeout_hold_ns.push(st.inner_write_lock_hold_ns());
    }

    // 3. Terminal partition-timeout watchdog write-lock hold time (fresh store per iteration)
    let mut part_timeout_hold_ns = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let st = InMemoryStore::new();
        let (u, p) = common::setup_bench_pipeline(
            &st,
            "s3://bucket/part-timeout-bench",
            "part timeout benchmark",
        )
        .await;
        st.update_pipeline(
            &u,
            p.id,
            UpdatePipelineRequest {
                partition_timeout_secs: Some(Some(PARTITION_TIMEOUT_SECS)),
                ..Default::default()
            },
        )
        .await
        .expect("configure part timeout");
        let pv_id = st
            .list_policy_versions(
                unbak_server::models::DEFAULT_WORKSPACE_ID,
                p.policy_id,
                None,
                false,
            )
            .await
            .expect("list pv")[0]
            .id;
        let run = build_active_run(
            p.id,
            p.name.clone(),
            pv_id,
            u.id(),
            base_ts,
            partition_count,
            1,
        );
        st.seed_historical_run_for_bench(run)
            .expect("seed part timeout");
        st.reset_inner_write_lock_hold_ns();
        let outcomes = st
            .reap_timed_out_executions(
                base_ts + SignedDuration::from_secs(i64::from(PARTITION_TIMEOUT_SECS) + 1),
            )
            .await
            .expect("reap part timeout");
        assert_eq!(outcomes.len(), 1);
        part_timeout_hold_ns.push(st.inner_write_lock_hold_ns());
    }

    abort_hold_ns.sort_unstable();
    run_timeout_hold_ns.sort_unstable();
    part_timeout_hold_ns.sort_unstable();
    reader_samples_ns.sort_unstable();

    println!(
        "partitions={partition_count:>5} | \
         abort_run wlock p50={ap50:>7.1}us max={amax:>7.1}us | \
         run_timeout wlock p50={rp50:>7.1}us max={rmax:>7.1}us | \
         part_timeout wlock p50={pp50:>7.1}us max={pmax:>7.1}us | \
         get_run(reads={reads:>6}) p50={gp50:>6.1}us p99={gp99:>7.1}us max={gmax:>7.1}us",
        ap50 = percentile_us(&abort_hold_ns, 50),
        amax = percentile_us(&abort_hold_ns, 100),
        rp50 = percentile_us(&run_timeout_hold_ns, 50),
        rmax = percentile_us(&run_timeout_hold_ns, 100),
        pp50 = percentile_us(&part_timeout_hold_ns, 50),
        pmax = percentile_us(&part_timeout_hold_ns, 100),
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
