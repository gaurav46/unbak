//! `InMemoryStore::reap_timed_out_executions` latency benchmark over 10 active runs
//! of 5,000 partitions each (50,000 total partitions).
//!
//! Measures:
//! 1. No-op ticks (read-lock fast path when no run or leased partition has timed out).
//! 2. Timeout ticks (write-lock path when leased partitions expire and either schedule a retry
//!    or fail terminally and cancel leased siblings).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench timeout_watchdog_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

mod common;

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use unbak_server::models::{
    PartitionAttemptInterval, PartitionAttemptOutcome, PartitionStatus, Pipeline, PlannedReadMode,
    Run, RunPartition, RunStatus, UpdatePipelineRequest,
};
use unbak_server::{InMemoryStore, MetadataStore};
use uuid::Uuid;

const ACTIVE_RUNS: usize = 10;
const PARTITIONS_PER_RUN: usize = 5_000;
const LEASED_PER_RUN: usize = 4;
const PENDING_PER_RUN: usize = 16;
const PARTITION_TIMEOUT_SECS: u32 = 60;
const RUN_TIMEOUT_SECS: u32 = 3_600;

fn make_partition(
    run_id: Uuid,
    run_idx: usize,
    part_idx: usize,
    status: PartitionStatus,
    started_at: Timestamp,
    max_attempts: u32,
) -> RunPartition {
    let part_id = Uuid::from_u128(((run_idx as u128 + 1) << 32) | (part_idx as u128 + 1));
    let is_leased = status == PartitionStatus::Leased;
    let is_completed = status == PartitionStatus::Completed;
    let attempt_history = if is_leased {
        vec![PartitionAttemptInterval {
            attempt: 1,
            worker_id: format!("worker-{}", part_idx % 4),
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

    RunPartition {
        id: part_id,
        run_id,
        table_schema: "dbo".to_owned(),
        table_name: "events".to_owned(),
        spec: serde_json::json!({}),
        partition_id: format!("p{part_idx:05}"),
        wave_index: Some(0),
        status,
        lease_owner: is_leased.then(|| format!("worker-{}", part_idx % 4)),
        lease_expires_at: is_leased.then(|| started_at + SignedDuration::from_mins(5)),
        checkpoint: None,
        write_manifest: None,
        attempts: u32::from(is_leased || is_completed),
        max_attempts,
        next_attempt_at: None,
        error_kind: None,
        error_detail: None,
        failure_origin: None,
        error_category: None,
        started_at: (is_leased || is_completed).then_some(started_at),
        finished_at: is_completed.then(|| started_at + SignedDuration::from_secs(1)),
        attempt_history,
        memory_limit_bytes: None,
        stall_timeout_secs: None,
        rows_rejected: 0,
        rejection_reasons: BTreeMap::new(),
        dead_letter_artifacts: Vec::new(),
        dead_letter_policy: None,
    }
}

fn make_active_run(
    run_idx: usize,
    pipeline: &Pipeline,
    policy_version_id: Uuid,
    triggered_by: Uuid,
    base_ts: Timestamp,
    leased_max_attempts: u32,
) -> Run {
    let run_id = Uuid::from_u128(run_idx as u128 + 1);
    let completed_count = PARTITIONS_PER_RUN - LEASED_PER_RUN - PENDING_PER_RUN;
    let mut partitions = Vec::with_capacity(PARTITIONS_PER_RUN);
    for part_idx in 0..PARTITIONS_PER_RUN {
        let (status, max_attempts) = if part_idx < completed_count {
            (PartitionStatus::Completed, 3)
        } else if part_idx < completed_count + PENDING_PER_RUN {
            (PartitionStatus::Pending, 3)
        } else {
            (PartitionStatus::Leased, leased_max_attempts)
        };
        partitions.push(make_partition(
            run_id,
            run_idx,
            part_idx,
            status,
            base_ts,
            max_attempts,
        ));
    }

    Run {
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        id: run_id,
        pipeline_id: Some(pipeline.id),
        pipeline_name: Some(pipeline.name.clone()),
        connection_id: None,
        sink_id: None,
        policy_id: None,
        snapshot_id: None,
        policy_version_id,
        status: RunStatus::Running,
        read_mode: PlannedReadMode::Streaming,
        stage_id: Some(format!("stage_{run_id}")),
        commit_id: None,
        key_versions: BTreeMap::new(),
        rows_in: 0,
        rows_out: 0,
        rows_rejected: 0,
        rejection_reasons: BTreeMap::new(),
        bytes_written: 0,
        triggered_by,
        started_at: base_ts,
        finished_at: None,
        commit_started_at: None,
        commit_finished_at: None,
        post_job_started_at: None,
        wave_order: Vec::new(),
        partitions_total: u32::try_from(PARTITIONS_PER_RUN).expect("partitions_total fits u32"),
        partitions_completed: u32::try_from(completed_count).expect("completed_count fits u32"),
        data_committed: false,
        post_job_results: Vec::new(),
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
        partitions,
        diagnostic_logging: false,
        diagnostic_expires_at: None,
        diagnostic_reason: None,
        worker_zone: None,
    }
}

async fn setup_seeded_store(
    base_ts: Timestamp,
    leased_max_attempts: u32,
) -> (InMemoryStore, Timestamp) {
    let store = InMemoryStore::new();
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/timeout-watchdog-bench",
        "timeout watchdog latency benchmark",
    )
    .await;

    store
        .update_pipeline(
            &op,
            pipeline.id,
            UpdatePipelineRequest {
                name: None,
                connection_id: None,
                sink_id: None,
                policy_id: None,
                policy_version: None,
                target_mode: None,
                drift_policy: None,
                pre_run_freshness_check_enabled: None,
                pre_run_freshness_limit_secs: None,
                backfill_new_columns: None,
                schedule_cron: None,
                schedule_timezone: None,
                schedules: None,
                post_job_scripts: None,
                retry_max_attempts: None,
                retry_initial_delay_secs: None,
                retry_max_delay_secs: None,
                retry_backoff_multiplier: None,
                max_concurrent_partitions: None,
                run_timeout_secs: Some(Some(RUN_TIMEOUT_SECS)),
                partition_timeout_secs: Some(Some(PARTITION_TIMEOUT_SECS)),
                stall_timeout_secs: None,
                destination_namespace_mode: None,
                destination_namespace_format: None,
                destination_table_prefix: None,
                include_destination_metadata_columns: None,
                dead_letter_policy: None,
                tag_ids: None,
                memory_limit_bytes: None,
                worker_zone: None,
            },
        )
        .await
        .expect("configure pipeline timeouts");

    let pv_id = store
        .list_policy_versions(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            pipeline.policy_id,
            None,
            false,
        )
        .await
        .expect("list policy versions")[0]
        .id;

    for run_idx in 0..ACTIVE_RUNS {
        let run = make_active_run(
            run_idx,
            &pipeline,
            pv_id,
            op.id(),
            base_ts,
            leased_max_attempts,
        );
        store
            .seed_historical_run_for_bench(run)
            .expect("seed active run");
    }

    (store, base_ts)
}

async fn measure_timeout_ticks(
    iterations: u32,
    leased_max_attempts: u32,
    expected_outcomes: usize,
) -> Duration {
    let base_ts = Timestamp::now();
    let timeout_ts = base_ts + SignedDuration::from_secs(i64::from(PARTITION_TIMEOUT_SECS) + 1);
    let mut total = Duration::ZERO;
    for _ in 0..iterations {
        let (store, _) = setup_seeded_store(base_ts, leased_max_attempts).await;
        let t0 = Instant::now();
        let outcomes = black_box(
            store
                .reap_timed_out_executions(timeout_ts)
                .await
                .expect("reap_timed_out_executions"),
        );
        total += t0.elapsed();
        assert_eq!(outcomes.len(), expected_outcomes);
    }
    total
}

async fn run_benchmark() {
    let base_ts = Timestamp::now();
    let (store, _) = setup_seeded_store(base_ts, 3).await;

    // 1. No-op ticks (before partition_timeout_secs elapses).
    let noop_iters = 200u32;
    let noop_ts = base_ts + SignedDuration::from_secs(10);
    let t_noop = Instant::now();
    for _ in 0..noop_iters {
        let outcomes = black_box(
            store
                .reap_timed_out_executions(noop_ts)
                .await
                .expect("noop reap_timed_out_executions"),
        );
        assert!(outcomes.is_empty());
    }
    let noop_elapsed = t_noop.elapsed();

    // 2. Retrying partition timeout ticks (max_attempts = 3, attempts = 1 -> all 40 leased retry).
    let timeout_iters = 10u32;
    let retry_elapsed = measure_timeout_ticks(timeout_iters, 3, ACTIVE_RUNS * LEASED_PER_RUN).await;

    // 3. Terminal partition timeout ticks (max_attempts = 1, attempts = 1 -> 10 runs fail + cancel siblings).
    let terminal_elapsed = measure_timeout_ticks(timeout_iters, 1, ACTIVE_RUNS).await;

    println!(
        "timeout_watchdog_latency ({ACTIVE_RUNS} active runs x {PARTITIONS_PER_RUN} partitions): \
         noop_tick avg={:.3}us ({noop_iters} iters), \
         retry_timeout_tick avg={:.3}us ({timeout_iters} iters), \
         terminal_timeout_tick avg={:.3}us ({timeout_iters} iters)",
        noop_elapsed.as_secs_f64() * 1_000_000.0 / f64::from(noop_iters),
        retry_elapsed.as_secs_f64() * 1_000_000.0 / f64::from(timeout_iters),
        terminal_elapsed.as_secs_f64() * 1_000_000.0 / f64::from(timeout_iters),
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
