//! Shared benchmark fixture setup helpers for `unbak-server` benchmarks.

#![expect(clippy::expect_used)]

use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ApprovalDecisionRequest, ColumnAction, CreateConnectionRequest, CreatePipelineRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest, Pipeline, PolicyColumnRule,
    PolicyDefinition, PolicyEnvironment, PolicyTableRule, Role, TargetMode,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, hash_password_async, secret_string,
};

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

/// Seeds synthetic users, a connection, an Iceberg sink, an approved policy, and a pipeline in
/// `store` for server benchmarks.
pub async fn setup_bench_pipeline(
    store: &InMemoryStore,
    object_store_url: &str,
    policy_description: &str,
) -> (AuthUser, Pipeline) {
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
                ssh_tunnel_secret_id: None,
                worker_zone: None,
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
                ssh_tunnel_secret_id: None,
                object_store_url: Some(object_store_url.to_owned()),
                worker_zone: None,
            },
        )
        .await
        .expect("sink");
    let policy = store
        .create_policy(
            &steward,
            CreatePolicyRequest {
                name: "bench-policy".to_owned(),
                description: policy_description.to_owned(),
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
    }];
    let pv = store
        .create_policy_version(
            &steward,
            policy.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables,
                    subsetting: None,
                    virtual_foreign_keys: Vec::new(),
                },
                override_patch: None,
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
        .expect("pipeline");
    (op, pipeline)
}
