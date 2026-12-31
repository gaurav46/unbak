//! Integration tests for the pre-run schema freshness discovery gate before
//! scheduled pipelines.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use jiff::SignedDuration;
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    CatalogColumnDto, CatalogTableDto, CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse,
    DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS, DiscoveryJob, DiscoveryJobStatus, DiscoveryJobTrigger,
    DriftPolicy, LeaseDiscoveryJobResponse, LoginResponse, Pipeline, Policy, PolicyVersion, Role,
    RunListResponse, RunStatus, ScheduledTickOutcome,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    run_scheduler_tick, secret_string,
};
use uuid::Uuid;

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = match body {
        Some(val) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(val.to_string()))
            .expect("request"),
        None => builder.body(Body::empty()).expect("request"),
    };

    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read body");
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, json_val)
}

async fn create_and_login(
    app: &Router,
    store: &InMemoryStore,
    username: &str,
    password: &str,
    roles: Vec<Role>,
) -> String {
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash password");
    let is_worker = roles.contains(&Role::Operator);
    let user = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");
    if is_worker {
        store
            .mark_service_account(user.id)
            .await
            .expect("mark worker service account");
    }

    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

fn col(
    ordinal: u32,
    name: &str,
    native_type: &str,
    logical_type: &str,
    nullable: bool,
    is_primary_key: bool,
) -> CatalogColumnDto {
    CatalogColumnDto {
        id: Uuid::new_v4(),
        ordinal,
        name: name.to_owned(),
        native_type: native_type.to_owned(),
        logical_type: logical_type.to_owned(),
        nullable,
        is_primary_key,
        unsupported_reason: None,
        classification_label: None,
        description: None,
    }
}

struct Fixture {
    app: Router,
    store: Arc<InMemoryStore>,
    events: unbak_server::EventHub,
    admin_tok: String,
    operator_tok: String,
    connection_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
}

async fn setup_fixture() -> Fixture {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let events = state.events.clone();
    let app = build_router(state);

    let admin_tok = create_and_login(
        &app,
        &store,
        "admin-fresh",
        &format!("{}!", Uuid::new_v4()),
        vec![Role::Admin],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward-fresh",
        &format!("{}!", Uuid::new_v4()),
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver-fresh",
        &format!("{}!", Uuid::new_v4()),
        vec![Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator-fresh",
        &format!("{}!", Uuid::new_v4()),
        vec![Role::Operator],
    )
    .await;

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "ehr-replica-pg",
            "kind": "postgres",
            "config": { "host": "db.example.test", "database": "ehr" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let connection_id: Uuid = serde_json::from_value(body["id"].clone()).expect("connection_id");

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "lake-sink",
            "kind": "iceberg",
            "object_store_url": "s3://bucket/warehouse",
            "config": { "warehouse": "s3://bucket/warehouse" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(body["id"].clone()).expect("sink_id");

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "freshness-policy",
            "environment": "lower-env",
            "connection_id": connection_id,
            "sink_id": sink_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy: {body}");
    let policy: Policy = serde_json::from_value(body).expect("policy");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "public",
                    "table_name": "patients",
                    "columns": [
                        { "column": "id", "action": "keep", "classification": "public" },
                        { "column": "dob", "action": "keep", "classification": "public" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create version: {body}");
    let pv: PolicyVersion = serde_json::from_value(body).expect("pv");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/{}/submit", policy.id, pv.version),
        Some(&steward_tok),
        Some(json!({ "comment": "ready for approval" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "submit version: {body}");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/approve",
            policy.id, pv.version
        ),
        Some(&approver_tok),
        Some(json!({ "comment": "approved" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    Fixture {
        app,
        store,
        events,
        admin_tok,
        operator_tok,
        connection_id,
        sink_id,
        policy_id: policy.id,
    }
}

async fn get_pipeline(fx: &Fixture, id: Uuid) -> Pipeline {
    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines",
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let pipelines: Vec<Pipeline> = serde_json::from_value(body).expect("pipelines");
    pipelines
        .into_iter()
        .find(|p| p.id == id)
        .expect("pipeline present")
}

async fn run_manual_discovery(
    fx: &Fixture,
    worker_id: &str,
    snapshot_key: &str,
    tables: Vec<CatalogTableDto>,
) -> CompleteDiscoveryJobResponse {
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/connections/{}/discover", fx.connection_id),
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job: DiscoveryJob = serde_json::from_value(body).expect("discovery job");
    assert_eq!(job.trigger_source, DiscoveryJobTrigger::Manual);

    complete_pending_discovery_job(fx, job.id, worker_id, snapshot_key, tables).await
}

async fn complete_pending_discovery_job(
    fx: &Fixture,
    expected_job_id: Uuid,
    worker_id: &str,
    snapshot_key: &str,
    tables: Vec<CatalogTableDto>,
) -> CompleteDiscoveryJobResponse {
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": worker_id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let lease: LeaseDiscoveryJobResponse = serde_json::from_value(body).expect("lease");
    let leased = lease.lease.expect("expected leased discovery job");
    assert_eq!(leased.job.id, expected_job_id);

    let complete_req = CompleteDiscoveryJobRequest {
        worker_id: worker_id.to_owned(),
        snapshot_key: snapshot_key.to_owned(),
        database_name: Some("ehr".to_owned()),
        backup_lsn: None,
        tables,
        suggestions: Vec::new(),
        table_samples: Vec::new(),
        json_schemas: Vec::new(),
    };
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/discovery/{expected_job_id}/complete"),
        Some(&fx.operator_tok),
        Some(serde_json::to_value(&complete_req).expect("serialize")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    serde_json::from_value(body).expect("complete response")
}

#[tokio::test]
async fn pipeline_pre_run_freshness_defaults_validation_and_patch() {
    let fx = setup_fixture().await;

    // 1. Default drift_policy (block_breaking) enables pre-run freshness check at 900s.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "default-block-breaking",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let p_default: Pipeline = serde_json::from_value(body).expect("pipeline");
    assert_eq!(p_default.drift_policy, DriftPolicy::BlockBreaking);
    assert!(p_default.pre_run_freshness_check_enabled);
    assert_eq!(
        p_default.pre_run_freshness_limit_secs,
        DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS
    );

    // 2. drift_policy = warn defaults pre_run_freshness_check_enabled to false.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "warn-only-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "drift_policy": "warn",
            "destination_table_prefix": "warn_only_"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let p_warn: Pipeline = serde_json::from_value(body).expect("pipeline");
    assert!(!p_warn.pre_run_freshness_check_enabled);
    assert_eq!(
        p_warn.pre_run_freshness_limit_secs,
        DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS
    );

    // 3. Out-of-bounds freshness limit rejected.
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "too-short-limit",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "pre_run_freshness_limit_secs": 30
        })),
    )
    .await;
    assert!(status.is_client_error());

    // 4. PATCH updates both fields.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", p_default.id),
        Some(&fx.operator_tok),
        Some(json!({
            "pre_run_freshness_check_enabled": false,
            "pre_run_freshness_limit_secs": 3600
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let patched: Pipeline = serde_json::from_value(body).expect("patched");
    assert!(!patched.pre_run_freshness_check_enabled);
    assert_eq!(patched.pre_run_freshness_limit_secs, 3600);

    // 5. Clone inherits and allows overriding freshness settings.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", patched.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "cloned-freshness",
            "destination_table_prefix": "cloned_fresh_",
            "pre_run_freshness_check_enabled": true,
            "pre_run_freshness_limit_secs": 1800
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let cloned: Pipeline = serde_json::from_value(body).expect("cloned");
    assert!(cloned.pre_run_freshness_check_enabled);
    assert_eq!(cloned.pre_run_freshness_limit_secs, 1800);
}

#[tokio::test]
async fn pre_run_freshness_defers_stale_deduplicates_and_resolves_on_completion() {
    let fx = setup_fixture().await;

    // Seed an initial snapshot on the connection.
    let baseline_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "public".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["id".to_owned()],
        estimated_rows: Some(100),
        estimated_bytes: Some(8192),
        description: None,
        columns: vec![
            col(1, "id", "bigint", "int64", false, true),
            col(2, "dob", "date", "date", true, false),
        ],
        foreign_keys: Vec::new(),
    }];
    let initial = run_manual_discovery(&fx, "worker-init", "snap-1", baseline_tables).await;
    let initial_snapshot_at = initial.snapshot.discovered_at;

    // Create two scheduled pipelines on the same connection:
    // - pipe_block: drift_policy = block_breaking, pre-run freshness enabled (limit 900s)
    // - pipe_warn: drift_policy = warn, pre-run freshness explicitly enabled (limit 900s)
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "nightly-block-breaking",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "drift_policy": "block_breaking",
            "pre_run_freshness_check_enabled": true,
            "pre_run_freshness_limit_secs": 900,
            "schedule_cron": "0 * * * *"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pipe_block: Pipeline = serde_json::from_value(body).expect("pipe_block");

    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "nightly-warn-fresh",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "drift_policy": "warn",
            "destination_table_prefix": "nightly_warn_",
            "pre_run_freshness_check_enabled": true,
            "pre_run_freshness_limit_secs": 900,
            "schedule_cron": "0 * * * *"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pipe_warn: Pipeline = serde_json::from_value(body).expect("pipe_warn");

    // Advance time 2 hours past the initial snapshot so it is stale (> 15m).
    let due_slot = pipe_block.next_run_at.expect("next_run_at");
    let stale_now = std::cmp::max(
        due_slot,
        initial_snapshot_at
            .checked_add(SignedDuration::from_hours(2))
            .expect("add 2h"),
    );

    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, stale_now)
        .await
        .expect("scheduler tick");
    assert_eq!(outcomes.len(), 2);

    // Both pipelines must defer and share ONE scheduler-initiated discovery job.
    let mut job_ids = Vec::new();
    let mut queued_new_count = 0usize;
    for outcome in &outcomes {
        match outcome {
            ScheduledTickOutcome::Deferred {
                pipeline,
                discovery_job,
                queued_new_job,
            } => {
                assert_eq!(discovery_job.trigger_source, DiscoveryJobTrigger::Scheduler);
                assert_eq!(discovery_job.requested_by, None);
                assert_eq!(discovery_job.status, DiscoveryJobStatus::Pending);
                assert_eq!(
                    pipeline.pending_freshness_discovery_job_id,
                    Some(discovery_job.id)
                );
                assert_eq!(
                    pipeline.pending_freshness_snapshot_at,
                    Some(initial_snapshot_at)
                );
                job_ids.push(discovery_job.id);
                if *queued_new_job {
                    queued_new_count += 1;
                }
            }
            other => panic!("expected Deferred outcome, got {other:?}"),
        }
    }
    assert_eq!(job_ids[0], job_ids[1], "must deduplicate discovery job");
    assert_eq!(queued_new_count, 1, "only one job should be newly queued");
    let shared_job_id = job_ids[0];

    // Complete the discovery job with a BREAKING schema change (column `dob` dropped).
    let drifted_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "public".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["id".to_owned()],
        estimated_rows: Some(100),
        estimated_bytes: Some(4096),
        description: None,
        columns: vec![col(1, "id", "bigint", "int64", false, true)],
        foreign_keys: Vec::new(),
    }];
    let completed = complete_pending_discovery_job(
        &fx,
        shared_job_id,
        "worker-fresh",
        "snap-2-drifted",
        drifted_tables,
    )
    .await;
    assert_eq!(completed.breaking_changes_detected, 1);
    assert_eq!(completed.job.trigger_source, DiscoveryJobTrigger::Scheduler);

    // Verify immediate post-discovery resolution:
    // - pipe_block must have NO runs started and pending_freshness_discovery_job_id cleared.
    // - pipe_warn must have 1 run started immediately and pending_freshness_discovery_job_id cleared.
    let updated_block = get_pipeline(&fx, pipe_block.id).await;
    assert_eq!(updated_block.pending_freshness_discovery_job_id, None);
    assert!(
        updated_block.next_run_at.expect("next_run_at") > due_slot,
        "blocked pipeline should advance next_run_at"
    );

    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs?pipeline_id={}", pipe_block.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let block_runs: RunListResponse = serde_json::from_value(body).expect("block_runs");
    assert!(
        block_runs.runs.is_empty(),
        "breaking drift must block deferred scheduled run"
    );

    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs?pipeline_id={}", pipe_warn.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let warn_runs: RunListResponse = serde_json::from_value(body).expect("warn_runs");
    assert_eq!(
        warn_runs.runs.len(),
        1,
        "warn pipeline must start immediately after discovery completes"
    );
    assert_eq!(warn_runs.runs[0].status, RunStatus::Planned);
}

#[tokio::test]
async fn pre_run_freshness_handles_failure_cancellation_and_timeout() {
    let fx = setup_fixture().await;

    // No snapshot exists yet on fx.connection_id.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "missing-snapshot-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "drift_policy": "block_breaking",
            "pre_run_freshness_check_enabled": true,
            "pre_run_freshness_limit_secs": 900,
            "schedule_cron": "*/15 * * * *"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pipe: Pipeline = serde_json::from_value(body).expect("pipe");
    let slot_1 = pipe.next_run_at.expect("slot_1");

    // 1. Defer due to missing snapshot, then worker fails discovery job.
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, slot_1)
        .await
        .expect("tick 1");
    assert_eq!(outcomes.len(), 1);
    let job_1_id = match &outcomes[0] {
        ScheduledTickOutcome::Deferred {
            pipeline,
            discovery_job,
            ..
        } => {
            assert_eq!(pipeline.pending_freshness_snapshot_at, None);
            assert_eq!(discovery_job.trigger_source, DiscoveryJobTrigger::Scheduler);
            discovery_job.id
        }
        other => panic!("expected Deferred, got {other:?}"),
    };

    // Lease and fail job 1.
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-fail" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/discovery/{job_1_id}/fail"),
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-fail", "error_detail": "connection refused" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Deferred pipeline must immediately clear pending state and advance to slot_2.
    let after_fail = get_pipeline(&fx, pipe.id).await;
    assert_eq!(after_fail.pending_freshness_discovery_job_id, None);
    let slot_2 = after_fail.next_run_at.expect("slot_2");
    assert!(slot_2 > slot_1);

    // 2. Defer at slot_2, then operator cancels the discovery job.
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, slot_2)
        .await
        .expect("tick 2");
    let job_2_id = match &outcomes[0] {
        ScheduledTickOutcome::Deferred { discovery_job, .. } => discovery_job.id,
        other => panic!("expected Deferred, got {other:?}"),
    };

    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        &format!(
            "/api/connections/{}/discovery-jobs/{job_2_id}/cancel",
            fx.connection_id
        ),
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let after_cancel = get_pipeline(&fx, pipe.id).await;
    assert_eq!(after_cancel.pending_freshness_discovery_job_id, None);
    let slot_3 = after_cancel.next_run_at.expect("slot_3");
    assert!(slot_3 > slot_2);

    // 3. Defer at slot_3, then advance > 300s without any worker leasing -> timeout skip.
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, slot_3)
        .await
        .expect("tick 3");
    assert!(matches!(outcomes[0], ScheduledTickOutcome::Deferred { .. }));

    let after_timeout = slot_3
        .checked_add(SignedDuration::from_secs(310))
        .expect("add 310s");
    let outcomes = run_scheduler_tick(fx.store.as_ref(), &fx.events, after_timeout)
        .await
        .expect("tick after timeout");
    assert_eq!(outcomes.len(), 1);
    match &outcomes[0] {
        ScheduledTickOutcome::Skipped {
            pipeline, reason, ..
        } => {
            assert_eq!(*reason, "freshness_check_timed_out");
            assert_eq!(pipeline.pending_freshness_discovery_job_id, None);
        }
        other => panic!("expected Skipped(freshness_check_timed_out), got {other:?}"),
    }
}
