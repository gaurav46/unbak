//! `InMemoryStore::list_runs` pagination latency benchmark over 500 historical runs with
//! 256 partitions each (unfiltered and pipeline-filtered).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench list_runs_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::Instant;

use jiff::{SignedDuration, Timestamp};
use unbak_server::models::{PartitionStatus, Run, RunPartition, RunStatus, StartRunRequest};
use unbak_server::{InMemoryStore, MetadataStore, RunListParams};
use uuid::Uuid;

const DEFAULT_MAX_ATTEMPTS: u32 = 3;

async fn run_benchmark() {
    let store = InMemoryStore::new();
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/list-runs-bench",
        "list_runs latency benchmark",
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
    let template_spec = sample_run.partitions[0].spec.clone();
    let base_ts = Timestamp::now();
    let other_pipeline_id = Uuid::new_v4();

    for run_idx in 0..500u32 {
        let hist_run_id = Uuid::new_v4();
        let mut stored_parts = Vec::with_capacity(256);
        for part_idx in 0..256u32 {
            let part_id = Uuid::new_v4();
            let partition_id = format!("dbo.events:p{part_idx:04}");
            stored_parts.push(RunPartition {
                id: part_id,
                run_id: hist_run_id,
                partition_id,
                table_schema: "dbo".to_owned(),
                table_name: "events".to_owned(),
                spec: template_spec.clone(),
                status: PartitionStatus::Completed,
                lease_owner: None,
                lease_expires_at: None,
                next_attempt_at: None,
                attempts: 1,
                max_attempts: DEFAULT_MAX_ATTEMPTS,
                checkpoint: None,
                write_manifest: None,
                error_kind: None,
                error_detail: None,
                failure_origin: None,
                error_category: None,
                started_at: None,
                finished_at: None,
                wave_index: None,
                attempt_history: Vec::new(),
                memory_limit_bytes: None,
                stall_timeout_secs: None,
                rows_rejected: 0,
                rejection_reasons: BTreeMap::new(),
                dead_letter_artifacts: Vec::new(),
                dead_letter_policy: None,
            });
        }
        let run_ts = base_ts + SignedDuration::from_secs(i64::from(run_idx));
        let pipe_id = if run_idx.is_multiple_of(5) {
            other_pipeline_id
        } else {
            pipeline.id
        };
        store
            .seed_historical_run_for_bench(Run {
                workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
                id: hist_run_id,
                pipeline_id: Some(pipe_id),
                pipeline_name: Some(pipeline.name.clone()),
                connection_id: None,
                sink_id: None,
                policy_id: None,
                snapshot_id: None,
                policy_version_id: sample_run.policy_version_id,
                status: RunStatus::Committed,
                read_mode: sample_run.read_mode,
                stage_id: Some(format!("stage_hist_{run_idx}")),
                commit_id: Some(format!("commit_hist_{run_idx}")),
                key_versions: BTreeMap::new(),
                rows_in: 256,
                rows_out: 256,
                rows_rejected: 0,
                rejection_reasons: BTreeMap::new(),
                bytes_written: 4_096,
                triggered_by: op.id(),
                started_at: run_ts,
                finished_at: Some(run_ts),
                commit_started_at: None,
                commit_finished_at: None,
                post_job_started_at: None,
                wave_order: Vec::new(),
                partitions_total: 256,
                partitions_completed: 256,
                data_committed: true,
                post_job_results: Vec::new(),
                partitions: stored_parts,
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
            })
            .expect("seed historical run");
    }

    // Warmup
    let warm = store
        .list_runs(RunListParams {
            limit: Some(50),
            offset: Some(0),
            ..Default::default()
        })
        .await
        .expect("warmup");
    assert_eq!(warm.runs.len(), 50);

    let iterations = 50u32;
    let t_unfiltered = Instant::now();
    let mut with_parts_bytes = 0usize;
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(true),
                    ..Default::default()
                })
                .await
                .expect("list_runs unfiltered"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.runs[0].partitions.len(), 256);
        assert_eq!(page.runs[0].partitions_total, 256);
        assert_eq!(page.runs[0].partitions_completed, 256);
        if with_parts_bytes == 0 {
            with_parts_bytes = serde_json::to_vec(&page).expect("serialize full").len();
        }
    }
    let unfiltered_elapsed = t_unfiltered.elapsed();

    let t_no_parts = Instant::now();
    let mut without_parts_bytes = 0usize;
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("list_runs include_partitions=false"),
        );
        assert_eq!(page.runs.len(), 50);
        assert!(page.runs.iter().all(|r| r.partitions.is_empty()));
        assert_eq!(page.runs[0].partitions_total, 256);
        assert_eq!(page.runs[0].partitions_completed, 256);
        if without_parts_bytes == 0 {
            without_parts_bytes = serde_json::to_vec(&page).expect("serialize slim").len();
        }
    }
    let no_parts_elapsed = t_no_parts.elapsed();

    let t_pipeline = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    pipeline_id: Some(other_pipeline_id),
                    limit: Some(50),
                    offset: Some(0),
                    ..Default::default()
                })
                .await
                .expect("list_runs pipeline"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.runs[0].partitions.len(), 256);
    }
    let pipeline_elapsed = t_pipeline.elapsed();

    let payload_reduction_pct =
        (1.0 - (without_parts_bytes as f64 / with_parts_bytes as f64)) * 100.0;
    println!(
        "list_runs_latency (500 runs x 256 parts, limit=50, {iterations} iters): include_partitions=true avg={:.3}ms ({with_parts_bytes} bytes), include_partitions=false avg={:.3}ms ({without_parts_bytes} bytes, -{payload_reduction_pct:.2}%), pipeline_filtered_avg={:.3}ms",
        unfiltered_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        no_parts_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        pipeline_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
    );

    run_high_history_benchmark().await;
}

async fn run_high_history_benchmark() {
    const TOTAL_RUNS: u32 = 10_000;
    const WINDOW_START_IDX: u32 = 5_000;
    const WINDOW_LEN: u32 = 100;

    let store = InMemoryStore::new();
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/list-runs-high-history-bench",
        "list_runs high-history latency benchmark",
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
    let base_ts = Timestamp::now() + SignedDuration::from_secs(10);

    let mut target_run_id = Uuid::nil();
    for run_idx in 0..TOTAL_RUNS {
        let hist_run_id = Uuid::new_v4();
        if run_idx == WINDOW_START_IDX {
            target_run_id = hist_run_id;
        }
        let run_ts = base_ts + SignedDuration::from_secs(i64::from(run_idx));
        let status = if run_idx.is_multiple_of(4) {
            RunStatus::Failed
        } else {
            RunStatus::Committed
        };
        store
            .seed_historical_run_for_bench(Run {
                workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
                id: hist_run_id,
                pipeline_id: Some(pipeline.id),
                pipeline_name: Some(pipeline.name.clone()),
                connection_id: None,
                sink_id: None,
                policy_id: None,
                snapshot_id: None,
                policy_version_id: sample_run.policy_version_id,
                status,
                read_mode: sample_run.read_mode,
                stage_id: Some(format!("stage_hh_{run_idx}")),
                commit_id: Some(format!("commit_hh_{run_idx}")),
                key_versions: BTreeMap::new(),
                rows_in: 64,
                rows_out: 64,
                rows_rejected: 0,
                rejection_reasons: BTreeMap::new(),
                bytes_written: 1_024,
                triggered_by: op.id(),
                started_at: run_ts,
                finished_at: Some(run_ts),
                commit_started_at: None,
                commit_finished_at: None,
                post_job_started_at: None,
                wave_order: Vec::new(),
                partitions_total: 1,
                partitions_completed: 1,
                data_committed: false,
                post_job_results: Vec::new(),
                partitions: Vec::new(),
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
            })
            .expect("seed high-history run");
    }

    let window_from = base_ts + SignedDuration::from_secs(i64::from(WINDOW_START_IDX));
    let window_to =
        base_ts + SignedDuration::from_secs(i64::from(WINDOW_START_IDX + WINDOW_LEN - 1));
    let exact_uuid_query = format!("run-{target_run_id}");

    // Warmup
    let warm = store
        .list_runs(RunListParams {
            limit: Some(50),
            offset: Some(0),
            include_partitions: Some(false),
            ..Default::default()
        })
        .await
        .expect("high-history warmup");
    assert_eq!(warm.total, u64::from(TOTAL_RUNS) + 1);

    let iterations = 200u32;

    let t_unfiltered = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history unfiltered"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.total, u64::from(TOTAL_RUNS) + 1);
    }
    let unfiltered_elapsed = t_unfiltered.elapsed();

    let t_ws_unfiltered = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    workspace_id: Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history workspace unfiltered"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.total, u64::from(TOTAL_RUNS) + 1);
    }
    let ws_unfiltered_elapsed = t_ws_unfiltered.elapsed();

    let t_status_only = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    status: Some(RunStatus::Failed),
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history status-only"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.total, u64::from(TOTAL_RUNS / 4));
    }
    let status_only_elapsed = t_status_only.elapsed();

    let t_ws_status = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    workspace_id: Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
                    status: Some(RunStatus::Failed),
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history workspace status"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.total, u64::from(TOTAL_RUNS / 4));
    }
    let ws_status_elapsed = t_ws_status.elapsed();

    let t_ws_pipeline_status = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    workspace_id: Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
                    pipeline_id: Some(pipeline.id),
                    status: Some(RunStatus::Failed),
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history workspace pipeline+status"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.total, u64::from(TOTAL_RUNS / 4));
    }
    let ws_pipeline_status_elapsed = t_ws_pipeline_status.elapsed();

    let t_exact_uuid = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    q: Some(exact_uuid_query.clone()),
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history exact-uuid"),
        );
        assert_eq!(page.runs.len(), 1);
        assert_eq!(page.total, 1);
        assert_eq!(page.runs[0].id, target_run_id);
    }
    let exact_uuid_elapsed = t_exact_uuid.elapsed();

    let t_window = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    from: Some(window_from),
                    to: Some(window_to),
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history time window"),
        );
        assert_eq!(page.runs.len(), 50);
        assert_eq!(page.total, u64::from(WINDOW_LEN));
    }
    let window_elapsed = t_window.elapsed();

    let t_status_window = Instant::now();
    for _ in 0..iterations {
        let page = black_box(
            store
                .list_runs(RunListParams {
                    status: Some(RunStatus::Failed),
                    from: Some(window_from),
                    to: Some(window_to),
                    limit: Some(50),
                    offset: Some(0),
                    include_partitions: Some(false),
                    ..Default::default()
                })
                .await
                .expect("high-history status+window"),
        );
        assert_eq!(page.runs.len(), 25);
        assert_eq!(page.total, 25);
    }
    let status_window_elapsed = t_status_window.elapsed();

    println!(
        "list_runs_high_history ({TOTAL_RUNS} runs, include_partitions=false, limit=50, {iterations} iters): unfiltered_avg={:.4}ms, ws_unfiltered_avg={:.4}ms, status_only_avg={:.4}ms, ws_status_avg={:.4}ms, ws_pipeline_status_avg={:.4}ms, exact_uuid_avg={:.4}ms, narrow_window_avg={:.4}ms, status_and_window_avg={:.4}ms",
        unfiltered_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        ws_unfiltered_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        status_only_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        ws_status_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        ws_pipeline_status_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        exact_uuid_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        window_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
        status_window_elapsed.as_secs_f64() * 1000.0 / f64::from(iterations),
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
