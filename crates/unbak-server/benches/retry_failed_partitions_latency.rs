//! `InMemoryStore::retry_failed_partitions` targeted retry latency benchmark over runs with
//! thousands of failed partitions.
//!
//! Measures targeted retries by `partition_id` and by canonical `Uuid` for both
//! `RunStatus::Running` and `RunStatus::Failed` runs.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench retry_failed_partitions_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::Instant;

use jiff::Timestamp;
use unbak_server::models::{
    PartitionStatus, RetryFailedPartitionsRequest, Run, RunPartition, RunStatus, StartRunRequest,
};
use unbak_server::{InMemoryStore, MetadataStore};
use uuid::Uuid;

const DEFAULT_MAX_ATTEMPTS: u32 = 3;
const TOTAL_PARTITIONS: usize = 4_000;
const BATCH_SIZE: usize = 100;
const RUNNING_BATCHES_PER_KIND: usize = 20;
const FAILED_RUN_ITERS: usize = 10;

fn build_failed_run(
    run_id: Uuid,
    template: &Run,
    status: RunStatus,
    now: Timestamp,
) -> (Run, Vec<(String, Uuid)>) {
    let template_spec = &template.partitions[0].spec;
    let mut stored_parts = Vec::with_capacity(TOTAL_PARTITIONS);
    let mut keys = Vec::with_capacity(TOTAL_PARTITIONS);
    for idx in 0..TOTAL_PARTITIONS {
        let row_id = Uuid::new_v4();
        let partition_id = format!("dbo.events:p{idx:05}");
        keys.push((partition_id.clone(), row_id));
        stored_parts.push(RunPartition {
            id: row_id,
            run_id,
            partition_id,
            table_schema: "dbo".to_owned(),
            table_name: "events".to_owned(),
            spec: template_spec.clone(),
            status: PartitionStatus::Failed,
            lease_owner: None,
            lease_expires_at: None,
            next_attempt_at: None,
            attempts: DEFAULT_MAX_ATTEMPTS,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            checkpoint: None,
            write_manifest: None,
            error_kind: Some("transient".to_owned()),
            error_detail: Some("synthetic timeout".to_owned()),
            failure_origin: None,
            error_category: None,
            started_at: Some(now),
            finished_at: Some(now),
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
            stall_timeout_secs: None,
            rows_rejected: 0,
            rejection_reasons: std::collections::BTreeMap::new(),
            dead_letter_artifacts: Vec::new(),
            dead_letter_policy: None,
        });
    }
    let finished_at = (status == RunStatus::Failed).then_some(now);
    let run = Run {
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        id: run_id,
        pipeline_id: template.pipeline_id,
        pipeline_name: template.pipeline_name.clone(),
        connection_id: None,
        sink_id: None,
        policy_id: None,
        snapshot_id: None,
        policy_version_id: template.policy_version_id,
        status,
        read_mode: template.read_mode,
        stage_id: Some(format!("stage_{run_id}")),
        commit_id: None,
        key_versions: BTreeMap::new(),
        rows_in: 0,
        rows_out: 0,
        rows_rejected: 0,
        rejection_reasons: std::collections::BTreeMap::new(),
        bytes_written: 0,
        triggered_by: template.triggered_by,
        started_at: now,
        finished_at,
        commit_started_at: None,
        commit_finished_at: None,
        post_job_started_at: None,
        wave_order: Vec::new(),
        partitions_total: u32::try_from(TOTAL_PARTITIONS).expect("partition count fits u32"),
        partitions_completed: 0,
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
        diagnostic_logging: false,
        diagnostic_expires_at: None,
        diagnostic_reason: None,
        partitions: stored_parts,
        worker_zone: None,
    };
    (run, keys)
}

async fn run_benchmark() {
    let store = InMemoryStore::new();
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/retry-failed-bench",
        "retry_failed_partitions latency benchmark",
    )
    .await;

    let sample_run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(1),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start sample_run");
    let now = Timestamp::now();

    // 1. Targeted retries on a RunStatus::Running run with 4,000 failed partitions.
    let running_run_id = Uuid::new_v4();
    let (running_run, running_keys) =
        build_failed_run(running_run_id, &sample_run, RunStatus::Running, now);
    store
        .seed_historical_run_for_bench(running_run)
        .expect("seed running run");

    let by_pid_batches: Vec<Vec<String>> = (0..RUNNING_BATCHES_PER_KIND)
        .map(|batch_idx| {
            let start = batch_idx * BATCH_SIZE;
            running_keys[start..start + BATCH_SIZE]
                .iter()
                .map(|(pid, _)| pid.clone())
                .collect()
        })
        .collect();
    let by_uuid_batches: Vec<Vec<String>> = (0..RUNNING_BATCHES_PER_KIND)
        .map(|batch_idx| {
            let start = (RUNNING_BATCHES_PER_KIND + batch_idx) * BATCH_SIZE;
            running_keys[start..start + BATCH_SIZE]
                .iter()
                .map(|(_, row_id)| row_id.to_string())
                .collect()
        })
        .collect();

    let t_running_pid = Instant::now();
    for batch in by_pid_batches {
        let updated = black_box(
            store
                .retry_failed_partitions(
                    &op,
                    running_run_id,
                    RetryFailedPartitionsRequest {
                        partition_ids: Some(batch),
                        additional_attempts: Some(1),
                        reset_checkpoint: false,
                    },
                )
                .await
                .expect("retry by partition_id"),
        );
        assert_eq!(updated.status, RunStatus::Running);
    }
    let running_pid_elapsed = t_running_pid.elapsed();

    let t_running_uuid = Instant::now();
    for batch in by_uuid_batches {
        let updated = black_box(
            store
                .retry_failed_partitions(
                    &op,
                    running_run_id,
                    RetryFailedPartitionsRequest {
                        partition_ids: Some(batch),
                        additional_attempts: Some(1),
                        reset_checkpoint: false,
                    },
                )
                .await
                .expect("retry by uuid"),
        );
        assert_eq!(updated.status, RunStatus::Running);
    }
    let running_uuid_elapsed = t_running_uuid.elapsed();

    // 2. Targeted retries transitioning RunStatus::Failed -> RunStatus::Running.
    let mut failed_runs = Vec::with_capacity(FAILED_RUN_ITERS);
    for _ in 0..FAILED_RUN_ITERS {
        let failed_run_id = Uuid::new_v4();
        let (failed_run, keys) =
            build_failed_run(failed_run_id, &sample_run, RunStatus::Failed, now);
        store
            .seed_historical_run_for_bench(failed_run)
            .expect("seed failed run");
        let target_batch: Vec<String> = keys[TOTAL_PARTITIONS - BATCH_SIZE..]
            .iter()
            .map(|(pid, _)| pid.clone())
            .collect();
        failed_runs.push((failed_run_id, target_batch));
    }

    let t_failed = Instant::now();
    for (failed_run_id, batch) in failed_runs {
        let updated = black_box(
            store
                .retry_failed_partitions(
                    &op,
                    failed_run_id,
                    RetryFailedPartitionsRequest {
                        partition_ids: Some(batch),
                        additional_attempts: Some(1),
                        reset_checkpoint: false,
                    },
                )
                .await
                .expect("retry failed run"),
        );
        assert_eq!(updated.status, RunStatus::Running);
    }
    let failed_elapsed = t_failed.elapsed();

    println!(
        "retry_failed_partitions_latency ({TOTAL_PARTITIONS} parts, batch={BATCH_SIZE}): \
         running_by_partition_id avg={:.3}ms ({RUNNING_BATCHES_PER_KIND} iters), \
         running_by_uuid avg={:.3}ms ({RUNNING_BATCHES_PER_KIND} iters), \
         failed_to_running avg={:.3}ms ({FAILED_RUN_ITERS} iters)",
        running_pid_elapsed.as_secs_f64() * 1000.0 / RUNNING_BATCHES_PER_KIND as f64,
        running_uuid_elapsed.as_secs_f64() * 1000.0 / RUNNING_BATCHES_PER_KIND as f64,
        failed_elapsed.as_secs_f64() * 1000.0 / FAILED_RUN_ITERS as f64,
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
