//! Concurrent read (`list_pipelines`) and worker-polling (`heartbeat_partition`) tail latency
//! benchmark during heavy pipeline mutations (`create_pipeline`, `clone_pipeline`,
//! `update_pipeline`, `import_pipeline`, `update_pipeline_schedule`) with 32 post-job SQL scripts
//! of ~64 KiB each, 500 policy tables, and 10 timezone schedules.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench pipeline_mutation_contention`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApprovalDecisionRequest, ClonePipelineRequest, ColumnAction, CreateConnectionRequest,
    CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest,
    HeartbeatRequest, ImportPipelineOverrides, ImportPipelineRequest, LeasePartitionRequest,
    PipelineImportMode, PipelineScheduleEntryInput, PolicyColumnRule, PolicyDefinition,
    PolicyEnvironment, PolicyTableRule, PostJobFailurePolicy, PostJobScriptInput, Role,
    StartRunRequest, TableMode, TargetMode, UpdatePipelineRequest, UpdatePipelineScheduleRequest,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};
use uuid::Uuid;

const POLICY_TABLES: usize = 500;
const SCRIPT_COUNT: usize = 32;
const TARGET_SCRIPT_BYTES: usize = 64 * 1024;
const ITERATIONS: usize = 5;

async fn mk_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
    let raw_pw = format!("pw-{}", Uuid::new_v4());
    let pw = secret_string(&raw_pw);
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

fn build_large_scripts() -> Vec<PostJobScriptInput> {
    let stmt = "OPTIMIZE TABLE wide_deid.tbl_0000 FINAL;\n";
    let repeats = (TARGET_SCRIPT_BYTES / stmt.len()).saturating_sub(1);
    let mut sql = String::with_capacity(repeats * stmt.len());
    for _ in 0..repeats {
        sql.push_str(stmt);
    }
    assert!(sql.len() <= TARGET_SCRIPT_BYTES);
    (0..SCRIPT_COUNT)
        .map(|idx| PostJobScriptInput {
            id: None,
            name: format!("script_{idx:02}"),
            sql: sql.clone(),
            enabled: true,
            timeout_secs: 60,
            on_failure: PostJobFailurePolicy::FailRun,
        })
        .collect()
}

fn build_timezone_schedules() -> Vec<PipelineScheduleEntryInput> {
    let zones = [
        ("America/New_York", "15 2 * * 1-5"),
        ("America/Chicago", "20 3 * * 1-5"),
        ("America/Denver", "25 4 * * 1-5"),
        ("America/Los_Angeles", "30 5 * * 1-5"),
        ("Europe/London", "35 6 * * 1-5"),
        ("Europe/Berlin", "40 7 * * 1-5"),
        ("Asia/Tokyo", "45 8 * * 1-5"),
        ("Asia/Singapore", "50 9 * * 1-5"),
        ("Australia/Sydney", "55 10 * * 1-5"),
        ("UTC", "0 11 * * 1-5"),
    ];
    zones
        .iter()
        .enumerate()
        .map(|(i, (tz, cron))| PipelineScheduleEntryInput {
            id: None,
            label: Some(format!("sched-{i:02}")),
            cron: (*cron).to_owned(),
            timezone: Some((*tz).to_owned()),
            enabled: true,
        })
        .collect()
}

fn percentile_ms(samples: &mut [Duration], pct: f64) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.sort_unstable();
    let idx = ((samples.len() - 1) as f64 * pct).round() as usize;
    samples[idx.min(samples.len() - 1)].as_secs_f64() * 1_000.0
}

fn max_ms(samples: &[Duration]) -> f64 {
    samples
        .iter()
        .copied()
        .max()
        .unwrap_or_default()
        .as_secs_f64()
        * 1_000.0
}

async fn measure_under_contention<F, Fut>(
    label: &str,
    store: &Arc<InMemoryStore>,
    leased_partition_id: Uuid,
    mutation_fn: F,
) where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let stop = Arc::new(AtomicBool::new(false));

    let read_store = Arc::clone(store);
    let read_stop = Arc::clone(&stop);
    let reader_task = tokio::spawn(async move {
        let mut samples = Vec::new();
        while !read_stop.load(Ordering::Relaxed) {
            let start = Instant::now();
            let _ = read_store.list_pipelines().await.expect("list_pipelines");
            samples.push(start.elapsed());
            tokio::task::yield_now().await;
        }
        samples
    });

    let hb_store = Arc::clone(store);
    let hb_stop = Arc::clone(&stop);
    let hb_task = tokio::spawn(async move {
        let mut samples = Vec::new();
        while !hb_stop.load(Ordering::Relaxed) {
            let start = Instant::now();
            let _ = hb_store
                .heartbeat_partition(
                    leased_partition_id,
                    HeartbeatRequest {
                        worker_id: "bench-hb-worker".to_owned(),
                        lease_ttl_secs: Some(3600),
                        checkpoint: None,
                    },
                    Timestamp::now(),
                )
                .await
                .expect("heartbeat_partition");
            samples.push(start.elapsed());
            tokio::task::yield_now().await;
        }
        samples
    });

    let mut_start = Instant::now();
    mutation_fn().await;
    let mut_elapsed = mut_start.elapsed();

    stop.store(true, Ordering::Relaxed);
    let mut read_samples = reader_task.await.expect("reader task");
    let mut hb_samples = hb_task.await.expect("heartbeat task");

    println!(
        "pipeline_mutation_contention [{label}]: mutation_total={:.2}ms | list_pipelines(n={}) p50={:.3}ms p99={:.3}ms max={:.3}ms | heartbeat_partition(n={}) p50={:.3}ms p99={:.3}ms max={:.3}ms",
        mut_elapsed.as_secs_f64() * 1_000.0,
        read_samples.len(),
        percentile_ms(&mut read_samples, 0.50),
        percentile_ms(&mut read_samples, 0.99),
        max_ms(&read_samples),
        hb_samples.len(),
        percentile_ms(&mut hb_samples, 0.50),
        percentile_ms(&mut hb_samples, 0.99),
        max_ms(&hb_samples),
    );
}

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let (op, bg_pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://synthetic-bench/pipeline-mutation-contention",
        "Contention benchmark background pipeline",
    )
    .await;

    let run = store
        .start_run(
            &op,
            bg_pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(1),
                selected_tables: None,
                diagnostic_logging: false,
                diagnostic_reason: None,
            },
        )
        .await
        .expect("start run");
    let leased = store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "bench-hb-worker".to_owned(),
                lease_ttl_secs: Some(3600),
                run_id: Some(run.id),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            Timestamp::now(),
        )
        .await
        .expect("lease partition")
        .expect("leased partition");
    let leased_partition_id = leased.id;

    let admin = mk_user(&store, "pipe-bench-admin", vec![Role::Admin]).await;
    let steward = mk_user(&store, "pipe-bench-steward", vec![Role::DataSteward]).await;
    let approver = mk_user(&store, "pipe-bench-approver", vec![Role::Approver]).await;

    let conn = store
        .create_connection(
            &admin,
            CreateConnectionRequest {
                name: "pipe-bench-conn".to_owned(),
                kind: "mssql_bak".to_owned(),
                config: json!({ "path": "/backups/wide.bak" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("conn");
    let sink = store
        .create_sink(
            &admin,
            CreateSinkRequest {
                name: "pipe-bench-ch-sink".to_owned(),
                kind: "clickhouse".to_owned(),
                config: json!({ "endpoint": "http://127.0.0.1:8123", "database": "wide_deid" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                object_store_url: None,
                worker_zone: None,
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "pipe-bench-policy".to_owned(),
                description: "Wide policy for pipeline mutation contention benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::ProdAnalytics,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");

    let wide_definition = PolicyDefinition {
        tables: (0..POLICY_TABLES)
            .map(|t| PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: format!("tbl_{t:04}"),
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
                rows: Vec::new(),
                where_filter: None,
            })
            .collect(),
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };
    let pv = store
        .create_policy_version(
            &steward,
            policy.id,
            CreatePolicyVersionRequest {
                definition: wide_definition,
                override_patch: None,
            },
        )
        .await
        .expect("create pv");
    store
        .submit_policy_version(&steward, policy.id, pv.version)
        .await
        .expect("submit pv");
    store
        .approve_policy_version(
            &approver,
            policy.id,
            pv.version,
            ApprovalDecisionRequest {
                comment: "approved".to_owned(),
            },
        )
        .await
        .expect("approve pv");

    let scripts = build_large_scripts();
    let schedules = build_timezone_schedules();

    // 1. create_pipeline
    let mut created_ids = Vec::with_capacity(ITERATIONS);
    measure_under_contention("create_pipeline", &store, leased_partition_id, || async {
        for i in 0..ITERATIONS {
            let p = store
                .create_pipeline(
                    &op,
                    CreatePipelineRequest {
                        name: format!("bench-create-{i}"),
                        connection_id: conn.id,
                        sink_id: sink.id,
                        policy_id: policy.id,
                        policy_version: pv.version,
                        target_mode: TargetMode::Lake,
                        drift_policy: None,
                        pre_run_freshness_check_enabled: None,
                        pre_run_freshness_limit_secs: None,
                        backfill_new_columns: false,
                        schedule_cron: None,
                        schedule_timezone: None,
                        schedules: Some(schedules.clone()),
                        post_job_scripts: scripts.clone(),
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
                        destination_table_prefix: Some("p_".to_owned()),
                        include_destination_metadata_columns: false,
                        dead_letter_policy: None,
                        tag_ids: Vec::new(),
                        worker_zone: None,
                    },
                )
                .await
                .expect("create_pipeline");
            created_ids.push(p.id);
        }
    })
    .await;

    let source_pipeline_id = created_ids[0];

    // 2. clone_pipeline
    measure_under_contention("clone_pipeline", &store, leased_partition_id, || async {
        for i in 0..ITERATIONS {
            store
                .clone_pipeline(
                    &op,
                    source_pipeline_id,
                    ClonePipelineRequest {
                        name: format!("bench-clone-{i}"),
                        connection_id: None,
                        sink_id: None,
                        policy_id: None,
                        policy_version: None,
                        target_mode: None,
                        drift_policy: None,
                        pre_run_freshness_check_enabled: None,
                        pre_run_freshness_limit_secs: None,
                        schedule_cron: None,
                        schedule_timezone: None,
                        schedule_enabled: Some(true),
                        schedules: Some(schedules.clone()),
                        destination_namespace_mode: None,
                        destination_namespace_format: None,
                        destination_table_prefix: None,
                        include_destination_metadata_columns: None,
                        dead_letter_policy: None,
                        backfill_new_columns: None,
                        tag_ids: None,
                        link_to_parent: false,
                    },
                )
                .await
                .expect("clone_pipeline");
        }
    })
    .await;

    // 3. update_pipeline
    measure_under_contention("update_pipeline", &store, leased_partition_id, || async {
        for _ in 0..ITERATIONS {
            store
                .update_pipeline(
                    &op,
                    source_pipeline_id,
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
                        schedules: Some(schedules.clone()),
                        post_job_scripts: Some(scripts.clone()),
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
                .expect("update_pipeline");
        }
    })
    .await;

    // 4. import_pipeline
    let exported = store
        .export_pipeline(op.workspace_id, source_pipeline_id)
        .await
        .expect("export_pipeline");
    measure_under_contention("import_pipeline", &store, leased_partition_id, || async {
        for i in 0..ITERATIONS {
            store
                .import_pipeline(
                    &op,
                    ImportPipelineRequest {
                        export: exported.clone(),
                        mode: PipelineImportMode::Create,
                        target_pipeline_id: None,
                        overrides: Some(ImportPipelineOverrides {
                            name: Some(format!("bench-import-{i}")),
                            connection_id: None,
                            sink_id: None,
                            policy_id: None,
                            policy_version: None,
                            tag_ids: None,
                        }),
                        activate_schedule: true,
                    },
                )
                .await
                .expect("import_pipeline");
        }
    })
    .await;

    // 5. update_pipeline_schedule
    measure_under_contention(
        "update_pipeline_schedule",
        &store,
        leased_partition_id,
        || async {
            for _ in 0..ITERATIONS {
                store
                    .update_pipeline_schedule(
                        &op,
                        source_pipeline_id,
                        UpdatePipelineScheduleRequest {
                            schedule_cron: None,
                            schedule_timezone: None,
                            schedule_enabled: None,
                            schedules: Some(schedules.clone()),
                            failure_warning_count: None,
                            failure_warning_window_hours: None,
                            failure_auto_disable_count: None,
                            failure_auto_disable_window_hours: None,
                            retry_max_attempts: None,
                            retry_initial_delay_secs: None,
                            retry_max_delay_secs: None,
                            retry_backoff_multiplier: None,
                            max_concurrent_partitions: None,
                            run_timeout_secs: None,
                            partition_timeout_secs: None,
                            stall_timeout_secs: None,
                            memory_limit_bytes: None,
                        },
                    )
                    .await
                    .expect("update_pipeline_schedule");
            }
        },
    )
    .await;
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
