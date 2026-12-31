//! `InMemoryStore` blocking active-run lookup latency benchmark over 10,000 historical
//! terminal runs across pipelines and policy versions.
//!
//! Measures `evaluate_scheduled_pipelines`, `update_pipeline`, and `archive_policy`.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench active_runs_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

mod common;

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::Instant;

use jiff::{SignedDuration, Timestamp};
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApprovalDecisionRequest, ColumnAction, CreatePipelineRequest, CreatePolicyRequest,
    CreatePolicyVersionRequest, DriftPolicy, PlannedReadMode, PolicyColumnRule, PolicyDefinition,
    PolicyEnvironment, PolicyTableRule, Role, Run, RunStatus, TableMode, TargetMode,
    UpdatePipelineRequest, UpdatePipelineScheduleRequest,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, ServerError, hash_password_async,
    secret_string,
};
use uuid::Uuid;

async fn mk_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
    let pw = secret_string("synthetic-pw-123");
    let hash = hash_password_async(pw).await.expect("hash");
    let profile = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");
    AuthUser::interactive(profile)
}

fn make_run(
    id: Uuid,
    pipeline_id: Option<Uuid>,
    pipeline_name: Option<String>,
    policy_version_id: Uuid,
    status: RunStatus,
    triggered_by: Uuid,
    started_at: Timestamp,
) -> Run {
    let finished_at = matches!(
        status,
        RunStatus::Committed | RunStatus::Aborted | RunStatus::Failed
    )
    .then_some(started_at);
    Run {
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        id,
        pipeline_id,
        pipeline_name,
        connection_id: None,
        sink_id: None,
        policy_id: None,
        snapshot_id: None,
        policy_version_id,
        status,
        read_mode: PlannedReadMode::Streaming,
        stage_id: Some(format!("stage_{id}")),
        commit_id: (status == RunStatus::Committed).then(|| format!("commit_{id}")),
        key_versions: BTreeMap::new(),
        rows_in: 100,
        rows_out: 100,
        rows_rejected: 0,
        rejection_reasons: BTreeMap::new(),
        bytes_written: 1_024,
        triggered_by,
        started_at,
        finished_at,
        commit_started_at: None,
        commit_finished_at: None,
        post_job_started_at: None,
        wave_order: Vec::new(),
        partitions_total: 0,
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
        partitions: Vec::new(),
        diagnostic_logging: false,
        diagnostic_expires_at: None,
        diagnostic_reason: None,
        worker_zone: None,
    }
}

async fn run_benchmark() {
    let store = InMemoryStore::new();
    let (op, pipeline_scheduled) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/active-runs-bench",
        "active_runs latency benchmark",
    )
    .await;

    let steward = mk_user(&store, "bench-steward-2", vec![Role::DataSteward]).await;
    let approver = mk_user(&store, "bench-approver-2", vec![Role::Approver]).await;

    // Enable an every-minute schedule on `pipeline_scheduled`.
    store
        .update_pipeline_schedule(
            &op,
            pipeline_scheduled.id,
            UpdatePipelineScheduleRequest {
                schedule_cron: Some(Some("* * * * *".to_owned())),
                schedule_timezone: None,
                schedule_enabled: Some(true),
                ..Default::default()
            },
        )
        .await
        .expect("enable schedule");

    // Second pipeline (no active runs) for benchmarking `update_pipeline`.
    let pipeline_update = store
        .create_pipeline(
            &op,
            CreatePipelineRequest {
                name: "bench-pipe-update".to_owned(),
                connection_id: pipeline_scheduled.connection_id,
                sink_id: pipeline_scheduled.sink_id,
                policy_id: pipeline_scheduled.policy_id,
                policy_version: pipeline_scheduled.policy_version,
                target_mode: TargetMode::Lake,
                drift_policy: None,
                pre_run_freshness_check_enabled: None,
                pre_run_freshness_limit_secs: None,
                backfill_new_columns: false,
                schedule_cron: None,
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
        .expect("create pipeline_update");

    // Dedicated unreferenced policy for benchmarking `archive_policy`.
    let policy_archive = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-policy-archive".to_owned(),
                description: "archive_policy latency benchmark".to_owned(),
                connection_id: pipeline_scheduled.connection_id,
                sink_id: pipeline_scheduled.sink_id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("create policy_archive");
    let pv_archive = store
        .create_policy_version(
            &steward,
            policy_archive.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables: vec![PolicyTableRule {
                        schema_name: "dbo".to_owned(),
                        table_name: "events".to_owned(),
                        mode: TableMode::DeIdentify,
                        incremental: None,
                        entity_type: None,
                        entity_key_column: None,
                        columns: vec![PolicyColumnRule {
                            column: "id".to_owned(),
                            output_name: None,
                            classification: Some(ClassificationLabel::Public),
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: false,
                            locked_for_children: false,
                        }],
                        rows: vec![],
                        where_filter: None,
                    }],
                    subsetting: None,
                    virtual_foreign_keys: Vec::new(),
                },
                override_patch: None,
            },
        )
        .await
        .expect("create pv_archive");
    store
        .submit_policy_version(&steward, policy_archive.id, pv_archive.version)
        .await
        .expect("submit pv_archive");
    store
        .approve_policy_version(
            &approver,
            policy_archive.id,
            pv_archive.version,
            ApprovalDecisionRequest {
                comment: "approved".to_owned(),
            },
        )
        .await
        .expect("approve pv_archive");

    let primary_pv_id = store
        .list_policy_versions(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            pipeline_scheduled.policy_id,
            None,
            false,
        )
        .await
        .expect("list policy versions")[0]
        .id;

    let base_ts = Timestamp::now();
    // Seed 10,000 historical terminal runs across both pipelines and both policy versions.
    // Use deterministic low UUIDs (1..=10_000) so the blocking active run on `policy_archive`
    // (at `Uuid::from_u128(u128::MAX)`) sits at the end of `runs`.
    for idx in 0..10_000u32 {
        let run_id = Uuid::from_u128(u128::from(idx) + 1);
        let run_ts = base_ts - SignedDuration::from_secs(i64::from(20_000 - idx));
        let (pid, pname, pvid) = if idx < 5_000 {
            (
                Some(pipeline_scheduled.id),
                Some(pipeline_scheduled.name.clone()),
                primary_pv_id,
            )
        } else if idx < 9_000 {
            (
                Some(pipeline_update.id),
                Some(pipeline_update.name.clone()),
                primary_pv_id,
            )
        } else {
            (
                Some(pipeline_update.id),
                Some(pipeline_update.name.clone()),
                pv_archive.id,
            )
        };
        store
            .seed_historical_run_for_bench(make_run(
                run_id,
                pid,
                pname,
                pvid,
                RunStatus::Committed,
                op.id(),
                run_ts,
            ))
            .expect("seed historical run");
    }

    // Seed one blocking active run on `pipeline_scheduled` newer than all historical runs.
    store
        .seed_historical_run_for_bench(make_run(
            Uuid::from_u128(100_001),
            Some(pipeline_scheduled.id),
            Some(pipeline_scheduled.name.clone()),
            primary_pv_id,
            RunStatus::Running,
            op.id(),
            base_ts,
        ))
        .expect("seed active scheduled run");

    // Seed one blocking active run on `policy_archive` at the highest UUID.
    store
        .seed_historical_run_for_bench(make_run(
            Uuid::from_u128(u128::MAX),
            None,
            Some("deleted-pipe".to_owned()),
            pv_archive.id,
            RunStatus::Running,
            op.id(),
            base_ts,
        ))
        .expect("seed active archive run");

    let iterations = 200u32;

    // 1. evaluate_scheduled_pipelines
    let mut tick_now = base_ts + SignedDuration::from_mins(2);
    let t_sched = Instant::now();
    for _ in 0..iterations {
        let outcomes = black_box(
            store
                .evaluate_scheduled_pipelines(tick_now)
                .await
                .expect("evaluate_scheduled_pipelines"),
        );
        assert_eq!(outcomes.len(), 1);
        tick_now += SignedDuration::from_mins(1);
    }
    let sched_elapsed = t_sched.elapsed();

    // 2. update_pipeline
    let t_update = Instant::now();
    for iter in 0..iterations {
        let drift_policy = if iter.is_multiple_of(2) {
            DriftPolicy::Warn
        } else {
            DriftPolicy::BlockBreaking
        };
        let updated = black_box(
            store
                .update_pipeline(
                    &op,
                    pipeline_update.id,
                    UpdatePipelineRequest {
                        name: None,
                        connection_id: None,
                        sink_id: None,
                        policy_id: None,
                        policy_version: None,
                        target_mode: None,
                        drift_policy: Some(drift_policy),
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
                        run_timeout_secs: None,
                        partition_timeout_secs: None,
                        stall_timeout_secs: None,
                        memory_limit_bytes: None,
                        destination_namespace_mode: None,
                        destination_namespace_format: None,
                        destination_table_prefix: None,
                        include_destination_metadata_columns: None,
                        dead_letter_policy: None,
                        tag_ids: None,
                        worker_zone: None,
                    },
                )
                .await
                .expect("update_pipeline"),
        );
        assert_eq!(updated.drift_policy, drift_policy);
    }
    let update_elapsed = t_update.elapsed();

    // 3. archive_policy
    let t_archive = Instant::now();
    for _ in 0..iterations {
        let err = black_box(
            store
                .archive_policy(&steward, policy_archive.id)
                .await
                .expect_err("archive_policy should conflict on active run"),
        );
        assert!(matches!(err, ServerError::Conflict(_)));
    }
    let archive_elapsed = t_archive.elapsed();

    println!(
        "active_runs_latency (10,000 historical runs, {iterations} iters): evaluate_scheduled_pipelines avg={:.3}us, update_pipeline avg={:.3}us, archive_policy avg={:.3}us",
        sched_elapsed.as_secs_f64() * 1_000_000.0 / f64::from(iterations),
        update_elapsed.as_secs_f64() * 1_000_000.0 / f64::from(iterations),
        archive_elapsed.as_secs_f64() * 1_000_000.0 / f64::from(iterations),
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
