//! `InMemoryStore::list_runs` pagination latency benchmark over 500 historical runs with
//! 256 partitions each (unfiltered and pipeline-filtered).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench list_runs_latency`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::Instant;

use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApprovalDecisionRequest, ColumnAction, CreateConnectionRequest, CreatePipelineRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest, PartitionStatus, Pipeline,
    PolicyColumnRule, PolicyDefinition, PolicyEnvironment, PolicyTableRule, Role, Run,
    RunPartition, RunStatus, StartRunRequest, TargetMode,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, RunListParams, hash_password_async,
    secret_string,
};
use uuid::Uuid;

const DEFAULT_MAX_ATTEMPTS: u32 = 3;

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
    AuthUser { profile }
}

async fn setup_bench_pipeline(store: &InMemoryStore) -> (AuthUser, Pipeline) {
    let steward = mk_user(store, "bench-steward", vec![Role::DataSteward]).await;
    let approver = mk_user(store, "bench-approver", vec![Role::Approver]).await;
    let op = mk_user(store, "bench-op", vec![Role::Operator]).await;

    let conn = store
        .create_connection(
            &op,
            CreateConnectionRequest {
                name: "bench-src".to_owned(),
                kind: "mssql-bak".to_owned(),
                config: json!({}),
                secret_id: None,
            },
        )
        .await
        .expect("conn");
    let sink = store
        .create_sink(
            &op,
            CreateSinkRequest {
                name: "bench-dst".to_owned(),
                kind: "iceberg".to_owned(),
                config: json!({}),
                secret_id: None,
                object_store_url: Some("s3://bucket/list-runs-bench".to_owned()),
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-policy".to_owned(),
                description: "list_runs latency benchmark".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                environment: PolicyEnvironment::LowerEnv,
                target_mode: TargetMode::Lake,
            },
        )
        .await
        .expect("policy");
    let tables = vec![PolicyTableRule {
        schema_name: "dbo".to_owned(),
        table_name: "events".to_owned(),
        mode: unbak_server::models::TableMode::DeIdentify,
        entity_type: None,
        entity_key_column: None,
        columns: vec![PolicyColumnRule {
            column: "id".to_owned(),
            classification: Some(ClassificationLabel::Public),
            action: ColumnAction::Keep,
            entity_type: None,
            key_name: None,
            transform_params: None,
            preset_id: None,
        }],
        rows: vec![],
    }];
    let pv = store
        .create_policy_version(
            &steward,
            policy.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables,
                    subsetting: None,
                },
            },
        )
        .await
        .expect("pv");
    store
        .submit_policy_version(&steward, policy.id, pv.version)
        .await
        .expect("submit");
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
        .expect("approve");
    let pipeline = store
        .create_pipeline(
            &op,
            CreatePipelineRequest {
                name: "bench-pipe".to_owned(),
                connection_id: conn.id,
                sink_id: sink.id,
                policy_id: policy.id,
                policy_version: pv.version,
                target_mode: TargetMode::Lake,
                drift_policy: None,
                schedule_cron: None,
                schedule_timezone: None,
            },
        )
        .await
        .expect("pipeline");
    (op, pipeline)
}

async fn run_benchmark() {
    let store = InMemoryStore::new();
    let (op, pipeline) = setup_bench_pipeline(&store).await;

    let sample_run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(1),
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
                attempts: 1,
                max_attempts: DEFAULT_MAX_ATTEMPTS,
                checkpoint: None,
                write_manifest: None,
                error_kind: None,
                error_detail: None,
            });
        }
        let run_ts = base_ts + SignedDuration::from_secs(i64::from(run_idx));
        let pipe_id = if run_idx % 5 == 0 {
            other_pipeline_id
        } else {
            pipeline.id
        };
        store
            .seed_historical_run_for_bench(Run {
                id: hist_run_id,
                pipeline_id: Some(pipe_id),
                pipeline_name: Some(pipeline.name.clone()),
                snapshot_id: None,
                policy_version_id: sample_run.policy_version_id,
                status: RunStatus::Committed,
                read_mode: sample_run.read_mode,
                stage_id: Some(format!("stage_hist_{run_idx}")),
                commit_id: Some(format!("commit_hist_{run_idx}")),
                key_versions: BTreeMap::new(),
                rows_in: 256,
                rows_out: 256,
                bytes_written: 4_096,
                triggered_by: op.id(),
                started_at: run_ts,
                finished_at: Some(run_ts),
                partitions_total: 256,
                partitions_completed: 256,
                partitions: stored_parts,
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
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
