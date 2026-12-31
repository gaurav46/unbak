//! Wall-clock latency benchmark for batched scheduled pipeline commits and deferred discovery
//! resolution across 100 concurrent due/deferred pipelines.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench scheduled_pipeline_batch_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

mod common;

use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use unbak_server::models::{
    CompleteDiscoveryJobRequest, CreatePipelineRequest, LeaseDiscoveryJobRequest,
    ScheduledTickOutcome, TargetMode,
};
use unbak_server::{InMemoryStore, MetadataStore};

const PIPELINE_COUNT: usize = 100;
const BENCH_ITERATIONS: usize = 5;

async fn bench_evaluate_scheduled_pipelines(pipeline_count: usize, iterations: usize) -> Duration {
    let mut total = Duration::ZERO;

    for iter in 0..iterations {
        let store = InMemoryStore::new();
        let (op, base_pipeline) = common::setup_bench_pipeline(
            &store,
            "s3://bucket/scheduled-batch-bench",
            "benchmark policy for scheduled pipeline batching",
        )
        .await;

        let mut max_next_run: Option<Timestamp> = None;
        for idx in 0..pipeline_count {
            let p = store
                .create_pipeline(
                    &op,
                    CreatePipelineRequest {
                        name: format!("sched-bench-{iter}-{idx}"),
                        connection_id: base_pipeline.connection_id,
                        sink_id: base_pipeline.sink_id,
                        policy_id: base_pipeline.policy_id,
                        policy_version: base_pipeline.policy_version,
                        target_mode: TargetMode::Lake,
                        drift_policy: None,
                        pre_run_freshness_check_enabled: Some(false),
                        pre_run_freshness_limit_secs: None,
                        backfill_new_columns: false,
                        schedule_cron: Some("0 * * * *".to_owned()),
                        schedule_timezone: None,
                        schedules: None,
                        post_job_scripts: Vec::new(),
                        retry_max_attempts: None,
                        retry_initial_delay_secs: None,
                        retry_max_delay_secs: None,
                        retry_backoff_multiplier: None,
                        max_concurrent_partitions: None,
                        run_timeout_secs: None,
                        partition_timeout_secs: None,
                        stall_timeout_secs: None,
                        memory_limit_bytes: None,
                        destination_namespace_mode: None,
                        destination_namespace_format: None,
                        destination_table_prefix: None,
                        include_destination_metadata_columns: false,
                        dead_letter_policy: None,
                        tag_ids: Vec::new(),
                        worker_zone: None,
                    },
                )
                .await
                .expect("create scheduled pipeline");
            if let Some(next_run) = p.next_run_at {
                max_next_run = Some(match max_next_run {
                    Some(prev) => prev.max(next_run),
                    None => next_run,
                });
            }
        }

        let tick_now =
            max_next_run.expect("at least one next_run_at") + SignedDuration::from_secs(1);

        let started = Instant::now();
        let outcomes = store
            .evaluate_scheduled_pipelines(tick_now)
            .await
            .expect("evaluate_scheduled_pipelines");
        total += started.elapsed();

        assert_eq!(outcomes.len(), pipeline_count);
        assert!(
            outcomes
                .iter()
                .all(|o| matches!(o, ScheduledTickOutcome::Started { .. }))
        );
        let verify = store.verify_audit_log().await.expect("verify_audit_log");
        assert!(verify.chain_valid && verify.pqc_signatures_valid);
    }

    total / u32::try_from(iterations).expect("iterations fits u32")
}

async fn bench_resolve_deferred_pipelines(pipeline_count: usize, iterations: usize) -> Duration {
    let mut total = Duration::ZERO;

    for iter in 0..iterations {
        let store = InMemoryStore::new();
        let (op, base_pipeline) = common::setup_bench_pipeline(
            &store,
            "s3://bucket/deferred-batch-bench",
            "benchmark policy for deferred discovery batching",
        )
        .await;

        let mut max_next_run: Option<Timestamp> = None;
        for idx in 0..pipeline_count {
            let p = store
                .create_pipeline(
                    &op,
                    CreatePipelineRequest {
                        name: format!("deferred-bench-{iter}-{idx}"),
                        connection_id: base_pipeline.connection_id,
                        sink_id: base_pipeline.sink_id,
                        policy_id: base_pipeline.policy_id,
                        policy_version: base_pipeline.policy_version,
                        target_mode: TargetMode::Lake,
                        drift_policy: None,
                        pre_run_freshness_check_enabled: Some(true),
                        pre_run_freshness_limit_secs: Some(60),
                        backfill_new_columns: false,
                        schedule_cron: Some("0 * * * *".to_owned()),
                        schedule_timezone: None,
                        schedules: None,
                        post_job_scripts: Vec::new(),
                        retry_max_attempts: None,
                        retry_initial_delay_secs: None,
                        retry_max_delay_secs: None,
                        retry_backoff_multiplier: None,
                        max_concurrent_partitions: None,
                        run_timeout_secs: None,
                        partition_timeout_secs: None,
                        stall_timeout_secs: None,
                        memory_limit_bytes: None,
                        destination_namespace_mode: None,
                        destination_namespace_format: None,
                        destination_table_prefix: None,
                        include_destination_metadata_columns: false,
                        dead_letter_policy: None,
                        tag_ids: Vec::new(),
                        worker_zone: None,
                    },
                )
                .await
                .expect("create deferred pipeline");
            if let Some(next_run) = p.next_run_at {
                max_next_run = Some(match max_next_run {
                    Some(prev) => prev.max(next_run),
                    None => next_run,
                });
            }
        }

        let tick_now =
            max_next_run.expect("at least one next_run_at") + SignedDuration::from_secs(1);

        // First tick defers all pipelines onto a single shared freshness discovery job.
        let deferred_outcomes = store
            .evaluate_scheduled_pipelines(tick_now)
            .await
            .expect("defer pipelines");
        assert_eq!(deferred_outcomes.len(), pipeline_count);
        let job_id = deferred_outcomes
            .first()
            .and_then(|o| match o {
                ScheduledTickOutcome::Deferred { discovery_job, .. } => Some(discovery_job.id),
                _ => None,
            })
            .expect("expected deferred outcome");

        let leased = store
            .lease_next_discovery_job(
                LeaseDiscoveryJobRequest {
                    worker_id: "bench-worker".to_owned(),
                    lease_ttl_secs: Some(60),
                    zone: None,
                },
                tick_now,
            )
            .await
            .expect("lease discovery job")
            .expect("job available");
        assert_eq!(leased.job.id, job_id);

        store
            .complete_discovery_job(
                &op,
                job_id,
                CompleteDiscoveryJobRequest {
                    worker_id: "bench-worker".to_owned(),
                    snapshot_key: format!("s3://bucket/snap-{iter}.bak"),
                    database_name: Some("bench_db".to_owned()),
                    backup_lsn: None,
                    tables: Vec::new(),
                    suggestions: Vec::new(),
                    table_samples: Vec::new(),
                    json_schemas: Vec::new(),
                },
            )
            .await
            .expect("complete discovery job");

        let started = Instant::now();
        let outcomes = store
            .resolve_deferred_pipelines_for_discovery_job(
                job_id,
                tick_now + SignedDuration::from_secs(5),
            )
            .await
            .expect("resolve_deferred_pipelines_for_discovery_job");
        total += started.elapsed();

        assert_eq!(outcomes.len(), pipeline_count);
        assert!(
            outcomes
                .iter()
                .all(|o| matches!(o, ScheduledTickOutcome::Started { .. }))
        );
        let verify = store.verify_audit_log().await.expect("verify_audit_log");
        assert!(verify.chain_valid && verify.pqc_signatures_valid);
    }

    total / u32::try_from(iterations).expect("iterations fits u32")
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");

    rt.block_on(async {
        let eval_avg = bench_evaluate_scheduled_pipelines(PIPELINE_COUNT, BENCH_ITERATIONS).await;
        let resolve_avg = bench_resolve_deferred_pipelines(PIPELINE_COUNT, BENCH_ITERATIONS).await;
        println!(
            "scheduled_pipeline_batch_latency ({PIPELINE_COUNT} pipelines, {BENCH_ITERATIONS} iters): \
             evaluate_scheduled_pipelines avg={:.2}ms, resolve_deferred_pipelines_for_discovery_job avg={:.2}ms",
            eval_avg.as_secs_f64() * 1_000.0,
            resolve_avg.as_secs_f64() * 1_000.0,
        );
    });
}
