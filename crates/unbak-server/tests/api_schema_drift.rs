//! Integration tests for the persisted schema drift ledger, pipeline drift gates,
//! `SchemaDriftDetected` realtime broadcast, RBAC/audit enforcement, and policy auto-resolution.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::events::RealtimeEventKind;
use unbak_server::models::{
    ApplySchemaChangesToDraftResponse, AuditListResponse, AuditVerifyResponse, CatalogColumnDto,
    CatalogTableDto, ColumnAction, CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse,
    DiscoveryJob, DriftPolicy, DryRunResponse, LeaseDiscoveryJobResponse, LoginResponse, Pipeline,
    Policy, PolicyVersion, PolicyVersionState, Role, Run, ScheduledTickOutcome, SchemaChange,
    SchemaChangeKind, SchemaChangeSeverity, SchemaChangeStatus,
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
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");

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

async fn run_discovery(
    app: &Router,
    admin_tok: &str,
    operator_tok: &str,
    conn_id: Uuid,
    worker_id: &str,
    snapshot_key: &str,
    tables: Vec<CatalogTableDto>,
) -> (
    DiscoveryJob,
    CompleteDiscoveryJobRequest,
    CompleteDiscoveryJobResponse,
) {
    let (status, job_val) = send_json(
        app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job: DiscoveryJob = serde_json::from_value(job_val).expect("job");

    let (status, lease_val) = send_json(
        app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(operator_tok),
        Some(json!({ "worker_id": worker_id, "lease_ttl_secs": 120 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let leased: LeaseDiscoveryJobResponse = serde_json::from_value(lease_val).expect("lease");
    assert_eq!(leased.lease.expect("leased job").job.id, job.id);

    let complete_req = CompleteDiscoveryJobRequest {
        worker_id: worker_id.to_owned(),
        snapshot_key: snapshot_key.to_owned(),
        database_name: Some("SyntheticClinic".to_owned()),
        backup_lsn: Some("lsn-1".to_owned()),
        tables,
        suggestions: Vec::new(),
        table_samples: Vec::new(),
    };
    let (status, complete_val) = send_json(
        app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", job.id),
        Some(operator_tok),
        Some(serde_json::to_value(&complete_req).expect("serialize")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let completed: CompleteDiscoveryJobResponse =
        serde_json::from_value(complete_val).expect("completed");
    (job, complete_req, completed)
}

#[tokio::test]
async fn schema_drift_ledger_pipeline_gates_idempotent_retry_and_auto_resolve() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let events = state.events.clone();
    let mut events_rx = state.events.subscribe();
    let app = build_router(state);

    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.drift",
        "SyntheticPass!1234",
        vec![Role::Viewer],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.drift",
        "SyntheticPass!1234",
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.drift",
        "SyntheticPass!1234",
        vec![Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.drift",
        "SyntheticPass!1234",
        vec![Role::Operator],
    )
    .await;
    let admin_tok = create_and_login(
        &app,
        &store,
        "admin.drift",
        "SyntheticPass!1234",
        vec![Role::Admin],
    )
    .await;

    // 1. Create connection and sink.
    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "drift-conn",
            "kind": "mssql_bak",
            "config": { "path": "/backups/clinic.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn_id");

    let (status, sink_val) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "drift-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://127.0.0.1:8123", "database": "clinic_deid" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink_id");

    // 2. Discover first snapshot -> zero drift records, zero SchemaDriftDetected events.
    let snap1_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "Patients".to_owned(),
        primary_key: vec!["patient_id".to_owned()],
        estimated_rows: Some(100),
        estimated_bytes: Some(16_384),
        description: None,
        columns: vec![
            col(0, "patient_id", "bigint", "int64", false, true),
            col(1, "legacy_mrn", "varchar(20)", "utf8", true, false),
            col(2, "zip_code", "char(5)", "utf8", true, false),
        ],
        foreign_keys: Vec::new(),
    }];
    let (_job1, _req1, snap1) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-drift-1",
        "clinic_20261127.bak",
        snap1_tables,
    )
    .await;
    assert_eq!(snap1.schema_changes_detected, 0);
    assert_eq!(snap1.breaking_changes_detected, 0);

    // Drain broadcast events and ensure no SchemaDriftDetected was emitted for snapshot 1.
    while let Ok(ev) = events_rx.try_recv() {
        assert_ne!(ev.event.kind, RealtimeEventKind::SchemaDriftDetected);
    }

    // 3. Author & approve lower-env policy v1 allow-listing patient_id, legacy_mrn, zip_code.
    let (status, pol_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "Lower-Env Clinical De-ID",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "target_mode": "raw",
            "environment": "lower-env"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(pol_val).expect("policy");

    let (status, pv1_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        { "column": "patient_id", "action": "tokenize", "classification": "phi.direct", "key_name": "patient-key" },
                        { "column": "legacy_mrn", "action": "tokenize", "classification": "phi.direct", "key_name": "patient-key" },
                        { "column": "zip_code", "action": "generalize", "classification": "phi.quasi" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pv1: PolicyVersion = serde_json::from_value(pv1_val).expect("pv1");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/submit",
            policy.id, pv1.version
        ),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/approve",
            policy.id, pv1.version
        ),
        Some(&approver_tok),
        Some(json!({ "comment": "Approved v1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 4. Create pipeline without explicit drift_policy -> defaults to block_breaking for lower_env.
    let (status, pipe_val) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&operator_tok),
        Some(json!({
            "name": "clinic-deid-pipe",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy.id,
            "policy_version": pv1.version,
            "target_mode": "raw",
            "schedule_cron": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pipeline: Pipeline = serde_json::from_value(pipe_val).expect("pipeline");
    assert_eq!(pipeline.drift_policy, DriftPolicy::BlockBreaking);

    // Drain prior events before second snapshot discovery.
    while events_rx.try_recv().is_ok() {}

    // 5. Discover second snapshot with:
    //    - dropped column: legacy_mrn (breaking, impacts policy)
    //    - changed column type: zip_code char(5) -> varchar(10) (breaking, impacts policy)
    //    - added column: preferred_pronouns (non_breaking, not in allow-list)
    let snap2_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "Patients".to_owned(),
        primary_key: vec!["patient_id".to_owned()],
        estimated_rows: Some(120),
        estimated_bytes: Some(20_480),
        description: None,
        columns: vec![
            col(0, "patient_id", "bigint", "int64", false, true),
            col(1, "zip_code", "varchar(10)", "utf8", true, false),
            col(2, "preferred_pronouns", "nvarchar(40)", "utf8", true, false),
        ],
        foreign_keys: Vec::new(),
    }];
    let (job2, req2, snap2) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-drift-1",
        "clinic_20261204.bak",
        snap2_tables,
    )
    .await;
    assert_eq!(snap2.schema_changes_detected, 3);
    assert_eq!(snap2.breaking_changes_detected, 2);

    // Verify SchemaDriftDetected event was broadcast.
    let mut drift_events = Vec::new();
    while let Ok(ev) = events_rx.try_recv() {
        if ev.event.kind == RealtimeEventKind::SchemaDriftDetected {
            drift_events.push(ev.event.clone());
        }
    }
    assert_eq!(drift_events.len(), 1);
    assert_eq!(drift_events[0].screen, "catalog");
    assert_eq!(drift_events[0].resource_id, snap2.snapshot.id.to_string());
    assert!(drift_events[0].summary.contains("3 schema change(s)"));
    assert!(drift_events[0].summary.contains("2 breaking"));

    // 6. Retry the exact same complete_discovery_job -> no duplicate drift records, no duplicate event.
    let (status, retry_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", job2.id),
        Some(&operator_tok),
        Some(serde_json::to_value(&req2).expect("serialize")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let retried: CompleteDiscoveryJobResponse = serde_json::from_value(retry_val).expect("retried");
    assert_eq!(retried.snapshot.id, snap2.snapshot.id);
    assert!(
        events_rx.try_recv().is_err(),
        "idempotent retry must not re-broadcast events"
    );

    // 7. List schema changes via GET /api/schema-changes with filters.
    let (status, changes_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?connection_id={conn_id}&status=unresolved"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let changes: Vec<SchemaChange> = serde_json::from_value(changes_val).expect("changes");
    assert_eq!(changes.len(), 3);

    let removed = changes
        .iter()
        .find(|c| c.change_kind == SchemaChangeKind::ColumnRemoved)
        .expect("removed");
    assert_eq!(removed.column_name.as_deref(), Some("legacy_mrn"));
    assert_eq!(removed.severity, SchemaChangeSeverity::Breaking);
    assert_eq!(removed.affected_policy_ids, vec![policy.id]);

    let retyped = changes
        .iter()
        .find(|c| c.change_kind == SchemaChangeKind::TypeChanged)
        .expect("retyped");
    assert_eq!(retyped.column_name.as_deref(), Some("zip_code"));
    assert_eq!(retyped.severity, SchemaChangeSeverity::Breaking);
    assert_eq!(retyped.previous_native_type.as_deref(), Some("char(5)"));
    assert_eq!(retyped.new_native_type.as_deref(), Some("varchar(10)"));
    assert_eq!(retyped.affected_policy_ids, vec![policy.id]);

    let added = changes
        .iter()
        .find(|c| c.change_kind == SchemaChangeKind::ColumnAdded)
        .expect("added");
    assert_eq!(added.column_name.as_deref(), Some("preferred_pronouns"));
    assert_eq!(added.severity, SchemaChangeSeverity::NonBreaking);
    assert!(added.affected_policy_ids.is_empty());

    // Filter by severity=breaking returns only the 2 breaking changes.
    let (status, breaking_val) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/schema-changes?snapshot_id={}&severity=breaking",
            snap2.snapshot.id
        ),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let breaking: Vec<SchemaChange> = serde_json::from_value(breaking_val).expect("breaking");
    assert_eq!(breaking.len(), 2);

    // 8. Dry-run returns human-readable drift warnings.
    let (status, dry_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{}/dry-run", pipeline.id),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let dry_run: DryRunResponse = serde_json::from_value(dry_val).expect("dry_run");
    assert_eq!(dry_run.warnings.len(), 2);
    assert!(dry_run.warnings.iter().any(|w| w.contains("legacy_mrn")));
    assert!(dry_run.warnings.iter().any(|w| w.contains("zip_code")));

    // 9. start_run is blocked with HTTP 409 naming the unresolved breaking change IDs.
    let (status, err_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipeline.id),
        Some(&operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let err_msg = err_val["error"]["message"].as_str().expect("error message");
    assert!(err_msg.contains(&removed.id.to_string()));
    assert!(err_msg.contains(&retyped.id.to_string()));

    // 9b. Cron scheduler due-pipeline ticks also enforce drift_policy gates (skip with
    //     `schema_drift_blocked`, never bypassing unresolved breaking drift).
    let (status, sched_val) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipeline.id),
        Some(&admin_tok),
        Some(json!({ "schedule_cron": "*/5 * * * *", "schedule_enabled": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "enable schedule: {sched_val}");
    let scheduled_pipe: Pipeline = serde_json::from_value(sched_val).expect("scheduled pipeline");
    let due_at = scheduled_pipe
        .next_run_at
        .expect("enabled schedule must have next_run_at");

    let outcomes = run_scheduler_tick(store.as_ref(), &events, due_at)
        .await
        .expect("scheduler tick");
    assert_eq!(outcomes.len(), 1);
    match &outcomes[0] {
        ScheduledTickOutcome::Skipped {
            pipeline: skipped_pipe,
            reason,
            active_run_id,
        } => {
            assert_eq!(skipped_pipe.id, pipeline.id);
            assert_eq!(*reason, "schema_drift_blocked");
            assert_eq!(*active_run_id, None);
            assert!(
                skipped_pipe.next_run_at.is_some_and(|next| next > due_at),
                "scheduler must advance next_run_at after drift skip"
            );
        }
        other => panic!("expected schema_drift_blocked skip, got {other:?}"),
    }

    // Clear schedule so subsequent steps remain isolated.
    let (status, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", pipeline.id),
        Some(&admin_tok),
        Some(json!({ "schedule_cron": null, "schedule_enabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 10. RBAC on resolve: Viewer is rejected with 403; invalid status=unresolved is 422.
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/schema-changes/{}/resolve", removed.id),
        Some(&viewer_tok),
        Some(json!({ "status": "acknowledged", "note": "viewer attempt" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/schema-changes/{}/resolve", removed.id),
        Some(&steward_tok),
        Some(json!({ "status": "unresolved" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 11. Steward acknowledges `removed`, and approves a new policy v2 addressing `retyped` -> auto-resolves!
    let (status, ack_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/schema-changes/{}/resolve", removed.id),
        Some(&steward_tok),
        Some(json!({ "status": "acknowledged", "note": "Verified column deprecation" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let acked: SchemaChange = serde_json::from_value(ack_val).expect("acked");
    assert_eq!(acked.status, SchemaChangeStatus::Acknowledged);
    assert_eq!(
        acked.resolution_note.as_deref(),
        Some("Verified column deprecation")
    );

    // Approve policy v2 (removes legacy_mrn, keeps zip_code) -> auto-resolves `retyped`!
    let (status, pv2_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        { "column": "patient_id", "action": "tokenize", "classification": "phi.direct", "key_name": "patient-key" },
                        { "column": "zip_code", "action": "generalize", "classification": "phi.quasi" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pv2: PolicyVersion = serde_json::from_value(pv2_val).expect("pv2");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/submit",
            policy.id, pv2.version
        ),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/approve",
            policy.id, pv2.version
        ),
        Some(&approver_tok),
        Some(json!({ "comment": "Updated policy for schema v2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Verify `retyped` is now Resolved, while `added` remains Unresolved (non-breaking).
    let (status, post_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap2.snapshot.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let post_changes: Vec<SchemaChange> = serde_json::from_value(post_val).expect("post_changes");
    let retyped_after = post_changes
        .iter()
        .find(|c| c.id == retyped.id)
        .expect("retyped_after");
    assert_eq!(retyped_after.status, SchemaChangeStatus::Resolved);
    let added_after = post_changes
        .iter()
        .find(|c| c.id == added.id)
        .expect("added_after");
    assert_eq!(added_after.status, SchemaChangeStatus::Unresolved);

    // 12. Create a pipeline bound to the newly approved policy v2 (auto-defaults to block_breaking)
    //     and verify start_run succeeds because both breaking changes are cleared (even though the
    //     non-breaking column_added change remains unresolved).
    let (status, pipe2_val) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&admin_tok),
        Some(json!({
            "name": "drift-gated-pipeline-v2",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy.id,
            "policy_version": 2,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pipeline_v2: Pipeline = serde_json::from_value(pipe2_val).expect("pipeline_v2");
    assert_eq!(pipeline_v2.drift_policy, DriftPolicy::BlockBreaking);

    let (status, run_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipeline_v2.id),
        Some(&operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let run: Run = serde_json::from_value(run_val).expect("run");
    assert_eq!(run.pipeline_id, Some(pipeline_v2.id));

    // 13. Verify hash-chained & ML-DSA-65 signed audit log integrity.
    let (status, verify_val) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verified: AuditVerifyResponse = serde_json::from_value(verify_val).expect("verify");
    assert!(verified.chain_valid);
    assert!(verified.pqc_signatures_valid);
}

#[tokio::test]
async fn apply_schema_changes_to_draft_lifecycle_and_guardrails() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let app = build_router(state);

    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.apply",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Viewer],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.apply",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.apply",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Approver],
    )
    .await;
    let dual_tok = create_and_login(
        &app,
        &store,
        "dual.apply",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::DataSteward, Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.apply",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Operator],
    )
    .await;
    let admin_tok = create_and_login(
        &app,
        &store,
        "admin.apply",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Admin],
    )
    .await;

    // Create two connections and one sink so we can verify mixed-connection rejection.
    let (status, conn1_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "apply-conn-1",
            "kind": "mssql_bak",
            "config": { "path": "/backups/apply1.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn1_id: Uuid = serde_json::from_value(conn1_val["id"].clone()).expect("conn1_id");

    let (status, conn2_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "apply-conn-2",
            "kind": "mssql_bak",
            "config": { "path": "/backups/apply2.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn2_id: Uuid = serde_json::from_value(conn2_val["id"].clone()).expect("conn2_id");

    let (status, sink_val) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "apply-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://127.0.0.1:8123", "database": "apply_deid" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink_id");

    let make_col = |name: &str, logical: &str, native: &str, cls: Option<&str>| CatalogColumnDto {
        id: Uuid::new_v4(),
        name: name.to_owned(),
        ordinal: 0,
        native_type: native.to_owned(),
        logical_type: logical.to_owned(),
        nullable: true,
        is_primary_key: name == "patient_id",
        unsupported_reason: None,
        description: None,
        classification_label: cls.map(str::to_owned),
    };

    // Baseline snapshot on conn1.
    let snap1_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "Patients".to_owned(),
        primary_key: vec!["patient_id".to_owned()],
        estimated_rows: Some(100),
        estimated_bytes: Some(16_384),
        description: None,
        columns: vec![
            make_col("patient_id", "int64", "bigint", Some("phi.direct")),
            make_col("legacy_fax", "utf8", "varchar(32)", Some("pii")),
        ],
        foreign_keys: Vec::new(),
    }];
    run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn1_id,
        "worker-apply-1",
        "apply-snap-1",
        snap1_tables,
    )
    .await;

    // Create & approve policy v1 on conn1 (lower-env).
    let (status, policy_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "apply-drift-policy",
            "description": "Synthetic policy for apply-to-draft test",
            "connection_id": conn1_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(policy_val).expect("policy");

    let (status, pv1_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        { "column": "patient_id", "action": "tokenize", "classification": "phi.direct", "key_name": "patient-key" },
                        { "column": "legacy_fax", "action": "redact", "classification": "pii" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pv1: PolicyVersion = serde_json::from_value(pv1_val).expect("pv1");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/submit",
            policy.id, pv1.version
        ),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/approve",
            policy.id, pv1.version
        ),
        Some(&approver_tok),
        Some(json!({ "comment": "Initial v1 approval" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Snapshot 2 on conn1: remove legacy_fax, add unclassified loyalty_tier, add PII referral_email, add new table dbo.AuditNotes.
    let snap2_tables = vec![
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            primary_key: vec!["patient_id".to_owned()],
            estimated_rows: Some(120),
            estimated_bytes: Some(20_480),
            description: None,
            columns: vec![
                make_col("patient_id", "int64", "bigint", Some("phi.direct")),
                make_col("loyalty_tier", "utf8", "varchar(32)", None),
                make_col("referral_email", "utf8", "varchar(128)", Some("pii")),
            ],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "AuditNotes".to_owned(),
            primary_key: vec!["note_id".to_owned()],
            estimated_rows: Some(50),
            estimated_bytes: Some(8_192),
            description: None,
            columns: vec![
                make_col("note_id", "int64", "bigint", Some("public")),
                make_col(
                    "free_notes",
                    "utf8",
                    "varchar(max)",
                    Some("free_text_possible_phi"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
    ];
    let (_, _, snap2) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn1_id,
        "worker-apply-1",
        "apply-snap-2",
        snap2_tables,
    )
    .await;

    // Also create a schema change on conn2 to verify mixed-connection rejection.
    run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn2_id,
        "worker-apply-2",
        "conn2-snap-1",
        vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Orders".to_owned(),
            primary_key: vec!["order_id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![make_col("order_id", "int64", "bigint", Some("public"))],
            foreign_keys: Vec::new(),
        }],
    )
    .await;
    let (_, _, conn2_snap2) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn2_id,
        "worker-apply-2",
        "conn2-snap-2",
        vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Orders".to_owned(),
            primary_key: vec!["order_id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![
                make_col("order_id", "int64", "bigint", Some("public")),
                make_col("promo_code", "utf8", "varchar(32)", None),
            ],
            foreign_keys: Vec::new(),
        }],
    )
    .await;

    let (status, conn1_changes_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap2.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let conn1_changes: Vec<SchemaChange> =
        serde_json::from_value(conn1_changes_val).expect("conn1_changes");
    let removed_fax = conn1_changes
        .iter()
        .find(|c| {
            c.change_kind == SchemaChangeKind::ColumnRemoved
                && c.column_name.as_deref() == Some("legacy_fax")
        })
        .expect("removed_fax");
    let added_loyalty = conn1_changes
        .iter()
        .find(|c| {
            c.change_kind == SchemaChangeKind::ColumnAdded
                && c.column_name.as_deref() == Some("loyalty_tier")
        })
        .expect("added_loyalty");
    let added_email = conn1_changes
        .iter()
        .find(|c| {
            c.change_kind == SchemaChangeKind::ColumnAdded
                && c.column_name.as_deref() == Some("referral_email")
        })
        .expect("added_email");
    let added_table = conn1_changes
        .iter()
        .find(|c| c.change_kind == SchemaChangeKind::TableAdded && c.table_name == "AuditNotes")
        .expect("added_table");

    let (status, conn2_changes_val) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/schema-changes?snapshot_id={}",
            conn2_snap2.snapshot.id
        ),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let conn2_changes: Vec<SchemaChange> =
        serde_json::from_value(conn2_changes_val).expect("conn2_changes");
    let conn2_change = conn2_changes.first().expect("conn2_change");

    // 1. Viewer lacks policies:author -> 403 Forbidden.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&viewer_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [added_loyalty.id],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 2. Empty schema_change_ids -> 422.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 3. Mixed source connections -> 422.
    let (status, mixed_err) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [added_loyalty.id, conn2_change.id],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        mixed_err
            .to_string()
            .contains("different source connections"),
        "expected mixed connection error, got {mixed_err}"
    );

    // 4. Lower-env guard still forbids `keep` override on sensitive PII/PHI column.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [added_email.id],
            "column_overrides": [{
                "schema_name": "dbo",
                "table_name": "Patients",
                "column_name": "referral_email",
                "action": "keep",
                "classification": "phi.direct"
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 5. Stage a Draft v2 with dual-role user applying removed_fax, added_loyalty (no override -> safe Drop),
    //    added_email (classified PII -> safe Fake in lower-env), and added_table (AuditNotes).
    let (status, staged_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&dual_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [removed_fax.id, added_loyalty.id, added_email.id, added_table.id],
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "unexpected response: {staged_val}"
    );
    let staged: ApplySchemaChangesToDraftResponse =
        serde_json::from_value(staged_val).expect("staged response");
    assert_eq!(staged.policy_id, policy.id);
    assert_eq!(staged.base_version, Some(1));
    assert_eq!(staged.draft_version.version, 2);
    assert_eq!(staged.draft_version.state, PolicyVersionState::Draft);
    assert_eq!(staged.applied_schema_change_ids.len(), 4);

    let patients_tbl = staged
        .draft_version
        .definition
        .tables
        .iter()
        .find(|t| t.schema_name == "dbo" && t.table_name == "Patients")
        .expect("Patients table");
    // legacy_fax removed
    assert!(
        !patients_tbl
            .columns
            .iter()
            .any(|c| c.column == "legacy_fax"),
        "stale legacy_fax rule should be pruned"
    );
    // loyalty_tier (unclassified) defaults to explicit exclusion (`drop`), never raw `keep`
    let loyalty_rule = patients_tbl
        .columns
        .iter()
        .find(|c| c.column == "loyalty_tier")
        .expect("loyalty_tier rule");
    assert_eq!(loyalty_rule.action, ColumnAction::Drop);
    // referral_email (pii + email in lower-env) defaults to `fake`
    let email_rule = patients_tbl
        .columns
        .iter()
        .find(|c| c.column == "referral_email")
        .expect("referral_email rule");
    assert_eq!(email_rule.action, ColumnAction::Fake);

    // AuditNotes table added with safe defaults (note_id=public->keep, free_notes=free_text_possible_phi->drop)
    let notes_tbl = staged
        .draft_version
        .definition
        .tables
        .iter()
        .find(|t| t.schema_name == "dbo" && t.table_name == "AuditNotes")
        .expect("AuditNotes table");
    let free_notes_rule = notes_tbl
        .columns
        .iter()
        .find(|c| c.column == "free_notes")
        .expect("free_notes rule");
    assert_eq!(free_notes_rule.action, ColumnAction::Drop);

    // 5b. Verify explicit per-column override works on a follow-up draft v3 (e.g. overriding loyalty_tier -> redact).
    let (status, staged_override_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [added_loyalty.id],
            "column_overrides": [{
                "schema_name": "dbo",
                "table_name": "Patients",
                "column_name": "loyalty_tier",
                "action": "redact"
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let staged_override: ApplySchemaChangesToDraftResponse =
        serde_json::from_value(staged_override_val).expect("staged_override");
    assert_eq!(staged_override.draft_version.version, 3);
    let override_loyalty = staged_override
        .draft_version
        .definition
        .tables
        .iter()
        .find(|t| t.schema_name == "dbo" && t.table_name == "Patients")
        .expect("Patients table in v3")
        .columns
        .iter()
        .find(|c| c.column == "loyalty_tier")
        .expect("loyalty_tier in v3");
    assert_eq!(override_loyalty.action, ColumnAction::Redact);

    // 6. Verify audit log entry links the new draft PolicyVersion to applied schema_change_ids.
    let (status, audit_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=schema_change.apply_to_draft",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit_resp: AuditListResponse = serde_json::from_value(audit_val).expect("audit_resp");
    assert_eq!(audit_resp.entries.len(), 2);
    let entry = audit_resp
        .entries
        .iter()
        .find(|e| e.resource_id == staged.draft_version.id.to_string())
        .expect("audit entry for v2 draft");
    assert_eq!(entry.resource_kind, "policy_version");
    assert_eq!(
        entry.metadata["schema_change_ids"].as_array().map(Vec::len),
        Some(4)
    );

    // 7. Submit v2 and verify four-eyes blocks self-approval by dual_tok, while distinct approver_tok
    //    succeeds and auto-resolves the addressed schema changes.
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/submit", policy.id),
        Some(&dual_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/approve", policy.id),
        Some(&dual_tok),
        Some(json!({ "comment": "Self-approval attempt" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "enforce_four_eyes must reject self-approval of staged drift draft"
    );

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/approve", policy.id),
        Some(&approver_tok),
        Some(json!({ "comment": "Peer-approved staged drift draft" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, post_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap2.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let post_changes: Vec<SchemaChange> = serde_json::from_value(post_val).expect("post_changes");
    for cid in [
        removed_fax.id,
        added_loyalty.id,
        added_email.id,
        added_table.id,
    ] {
        let ch = post_changes.iter().find(|c| c.id == cid).expect("change");
        assert_eq!(
            ch.status,
            SchemaChangeStatus::Resolved,
            "expected schema change {:?} ({:?}) to auto-resolve after peer approval",
            ch.column_name.as_deref().unwrap_or(&ch.table_name),
            ch.change_kind
        );
    }
}

#[tokio::test]
async fn apply_schema_changes_preserves_order_hash_row_overrides_and_remove_readd() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let app = build_router(state);

    let admin_pw = format!("pw-{}", Uuid::new_v4());
    let admin_tok =
        create_and_login(&app, &store, "admin.order", &admin_pw, vec![Role::Admin]).await;
    let steward_pw = format!("pw-{}", Uuid::new_v4());
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.order",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;
    let approver_pw = format!("pw-{}", Uuid::new_v4());
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.order",
        &approver_pw,
        vec![Role::Approver],
    )
    .await;
    let operator_pw = format!("pw-{}", Uuid::new_v4());
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.order",
        &operator_pw,
        vec![Role::Operator],
    )
    .await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "order-conn",
            "kind": "mssql_bak",
            "config": { "path": "/backups/order.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn_id");

    let (status, sink_val) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "order-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://127.0.0.1:8123", "database": "order_deid" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink_id");

    let make_col = |ordinal: u32,
                    name: &str,
                    logical: &str,
                    native: &str,
                    nullable: bool,
                    pk: bool,
                    cls: Option<&str>|
     -> CatalogColumnDto {
        CatalogColumnDto {
            id: Uuid::new_v4(),
            ordinal,
            name: name.to_owned(),
            native_type: native.to_owned(),
            logical_type: logical.to_owned(),
            nullable,
            is_primary_key: pk,
            unsupported_reason: None,
            classification_label: cls.map(str::to_owned),
            description: None,
        }
    };

    // Snapshot 1: Alpha (with ghost_col in catalog), Beta (1 col), Gamma (1 col).
    let snap1_tables = vec![
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Alpha".to_owned(),
            primary_key: vec!["alpha_id".to_owned()],
            estimated_rows: Some(100),
            estimated_bytes: Some(8_192),
            description: None,
            columns: vec![
                make_col(
                    1,
                    "alpha_id",
                    "int64",
                    "bigint",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    2,
                    "mid_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
                make_col(
                    3,
                    "tail_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
                make_col(4, "type_col", "int32", "int", false, false, Some("public")),
                make_col(
                    5,
                    "null_col",
                    "utf8",
                    "varchar(32)",
                    false,
                    false,
                    Some("public"),
                ),
                make_col(
                    6,
                    "pk_col",
                    "utf8",
                    "varchar(32)",
                    false,
                    false,
                    Some("public"),
                ),
                make_col(
                    7,
                    "ghost_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Beta".to_owned(),
            primary_key: vec!["only_col".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1_024),
            description: None,
            columns: vec![make_col(
                1,
                "only_col",
                "int64",
                "bigint",
                false,
                true,
                Some("public"),
            )],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Gamma".to_owned(),
            primary_key: vec!["gamma_id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1_024),
            description: None,
            columns: vec![make_col(
                1,
                "gamma_id",
                "int64",
                "bigint",
                false,
                true,
                Some("public"),
            )],
            foreign_keys: Vec::new(),
        },
    ];
    run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-order-1",
        "order-snap-1",
        snap1_tables,
    )
    .await;

    // Create and approve base policy v1: Alpha (without ghost_col in columns, but with ghost_col
    // in row.column_overrides), Beta, Gamma.
    let (status, policy_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "order-policy",
            "description": "Ordering and hash preservation regression test",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(policy_val).expect("policy");

    let (status, pv1_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "dbo",
                        "table_name": "Alpha",
                        "columns": [
                            { "column": "alpha_id", "action": "keep", "classification": "public" },
                            { "column": "mid_col", "action": "keep", "classification": "public" },
                            { "column": "tail_col", "action": "keep", "classification": "public" },
                            { "column": "type_col", "action": "keep", "classification": "public" },
                            { "column": "null_col", "action": "keep", "classification": "public" },
                            { "column": "pk_col", "action": "keep", "classification": "public" }
                        ],
                        "rows": [
                            {
                                "exclude_when": null,
                                "when": "alpha_id > 0",
                                "column_overrides": {
                                    "mid_col": "redact",
                                    "tail_col": "redact"
                                }
                            }
                        ]
                    },
                    {
                        "schema_name": "dbo",
                        "table_name": "Beta",
                        "columns": [
                            { "column": "only_col", "action": "keep", "classification": "public" }
                        ],
                        "rows": []
                    },
                    {
                        "schema_name": "dbo",
                        "table_name": "Gamma",
                        "columns": [
                            { "column": "gamma_id", "action": "keep", "classification": "public" }
                        ],
                        "rows": []
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pv1: {pv1_val}");
    let pv1: PolicyVersion = serde_json::from_value(pv1_val).expect("pv1");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/submit",
            policy.id, pv1.version
        ),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/policies/{}/versions/{}/approve",
            policy.id, pv1.version
        ),
        Some(&approver_tok),
        Some(json!({ "comment": "Approve base v1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Snapshot 2:
    // - Alpha: remove mid_col & ghost_col, add new_col, TypeChanged on type_col,
    //          NullabilityChanged on null_col, PrimaryKeyChanged on pk_col.
    // - Beta: remove only_col (keep placeholder_col in catalog so table itself isn't TableRemoved).
    // - Gamma: removed (TableRemoved).
    // - Delta: added (TableAdded with delta_id, delta_note).
    let snap2_tables = vec![
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Alpha".to_owned(),
            primary_key: vec!["alpha_id".to_owned(), "pk_col".to_owned()],
            estimated_rows: Some(100),
            estimated_bytes: Some(8_192),
            description: None,
            columns: vec![
                make_col(
                    1,
                    "alpha_id",
                    "int64",
                    "bigint",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    2,
                    "tail_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
                make_col(
                    3,
                    "type_col",
                    "utf8",
                    "varchar(64)",
                    false,
                    false,
                    Some("public"),
                ),
                make_col(
                    4,
                    "null_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
                make_col(
                    5,
                    "pk_col",
                    "utf8",
                    "varchar(32)",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    6,
                    "new_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Beta".to_owned(),
            primary_key: vec!["beta_stub".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1_024),
            description: None,
            columns: vec![make_col(
                1,
                "beta_stub",
                "int64",
                "bigint",
                false,
                true,
                Some("public"),
            )],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Delta".to_owned(),
            primary_key: vec!["delta_id".to_owned()],
            estimated_rows: Some(25),
            estimated_bytes: Some(2_048),
            description: None,
            columns: vec![
                make_col(
                    1,
                    "delta_id",
                    "int64",
                    "bigint",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    2,
                    "delta_note",
                    "utf8",
                    "varchar(64)",
                    true,
                    false,
                    Some("public"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
    ];
    let (_, _, snap2) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-order-1",
        "order-snap-2",
        snap2_tables,
    )
    .await;

    // Snapshot 3:
    // - Alpha: re-add mid_col (ColumnAdded) -> should append at END of Alpha.columns after remove.
    // - Beta: re-add only_col (ColumnAdded) -> Beta was tombstoned when only_col was removed, so
    //         re-adding only_col appends Beta at END of definition.tables.
    // - Gamma: re-add Gamma (TableAdded with gamma_id, gamma_extra) -> appends Gamma at END.
    let snap3_tables = vec![
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Alpha".to_owned(),
            primary_key: vec!["alpha_id".to_owned(), "pk_col".to_owned()],
            estimated_rows: Some(100),
            estimated_bytes: Some(8_192),
            description: None,
            columns: vec![
                make_col(
                    1,
                    "alpha_id",
                    "int64",
                    "bigint",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    2,
                    "tail_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
                make_col(
                    3,
                    "type_col",
                    "utf8",
                    "varchar(64)",
                    false,
                    false,
                    Some("public"),
                ),
                make_col(
                    4,
                    "null_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
                make_col(
                    5,
                    "pk_col",
                    "utf8",
                    "varchar(32)",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    6,
                    "new_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
                make_col(
                    7,
                    "mid_col",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Beta".to_owned(),
            primary_key: vec!["beta_stub".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1_024),
            description: None,
            columns: vec![
                make_col(
                    1,
                    "beta_stub",
                    "int64",
                    "bigint",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    2,
                    "only_col",
                    "int64",
                    "bigint",
                    false,
                    false,
                    Some("public"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Delta".to_owned(),
            primary_key: vec!["delta_id".to_owned()],
            estimated_rows: Some(25),
            estimated_bytes: Some(2_048),
            description: None,
            columns: vec![
                make_col(
                    1,
                    "delta_id",
                    "int64",
                    "bigint",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    2,
                    "delta_note",
                    "utf8",
                    "varchar(64)",
                    true,
                    false,
                    Some("public"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Gamma".to_owned(),
            primary_key: vec!["gamma_id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1_024),
            description: None,
            columns: vec![
                make_col(
                    1,
                    "gamma_id",
                    "int64",
                    "bigint",
                    false,
                    true,
                    Some("public"),
                ),
                make_col(
                    2,
                    "gamma_extra",
                    "utf8",
                    "varchar(32)",
                    true,
                    false,
                    Some("public"),
                ),
            ],
            foreign_keys: Vec::new(),
        },
    ];
    let (_, _, snap3) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-order-1",
        "order-snap-3",
        snap3_tables,
    )
    .await;

    let (status, s2_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap2.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let s2_changes: Vec<SchemaChange> = serde_json::from_value(s2_val).expect("s2_changes");

    let (status, s3_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap3.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let s3_changes: Vec<SchemaChange> = serde_json::from_value(s3_val).expect("s3_changes");

    let find_change = |list: &[SchemaChange],
                       table: &str,
                       kind: SchemaChangeKind,
                       col_name: Option<&str>|
     -> Uuid {
        list.iter()
            .find(|c| {
                c.table_name == table
                    && c.change_kind == kind
                    && c.column_name.as_deref() == col_name
            })
            .unwrap_or_else(|| panic!("missing change {table} {kind:?} {col_name:?}"))
            .id
    };

    let remove_mid = find_change(
        &s2_changes,
        "Alpha",
        SchemaChangeKind::ColumnRemoved,
        Some("mid_col"),
    );
    let remove_ghost = find_change(
        &s2_changes,
        "Alpha",
        SchemaChangeKind::ColumnRemoved,
        Some("ghost_col"),
    );
    let add_new_col = find_change(
        &s2_changes,
        "Alpha",
        SchemaChangeKind::ColumnAdded,
        Some("new_col"),
    );
    let type_changed = find_change(
        &s2_changes,
        "Alpha",
        SchemaChangeKind::TypeChanged,
        Some("type_col"),
    );
    let null_changed = find_change(
        &s2_changes,
        "Alpha",
        SchemaChangeKind::NullabilityChanged,
        Some("null_col"),
    );
    let pk_changed = find_change(
        &s2_changes,
        "Alpha",
        SchemaChangeKind::PrimaryKeyChanged,
        Some("pk_col"),
    );
    let remove_beta_only = find_change(
        &s2_changes,
        "Beta",
        SchemaChangeKind::ColumnRemoved,
        Some("only_col"),
    );
    let remove_gamma = find_change(&s2_changes, "Gamma", SchemaChangeKind::TableRemoved, None);
    let add_delta = find_change(&s2_changes, "Delta", SchemaChangeKind::TableAdded, None);

    let readd_mid = find_change(
        &s3_changes,
        "Alpha",
        SchemaChangeKind::ColumnAdded,
        Some("mid_col"),
    );
    let readd_beta_only = find_change(
        &s3_changes,
        "Beta",
        SchemaChangeKind::ColumnAdded,
        Some("only_col"),
    );
    let readd_gamma = find_change(&s3_changes, "Gamma", SchemaChangeKind::TableAdded, None);

    let (status, resp_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [
                remove_mid,
                remove_ghost,
                add_new_col,
                type_changed,
                null_changed,
                pk_changed,
                remove_beta_only,
                remove_gamma,
                add_delta,
                readd_mid,
                readd_beta_only,
                readd_gamma
            ],
            "column_overrides": [
                {
                    "schema_name": "dbo",
                    "table_name": "Alpha",
                    "column_name": "type_col",
                    "action": "redact"
                },
                {
                    "schema_name": "dbo",
                    "table_name": "Alpha",
                    "column_name": "null_col",
                    "action": "null"
                },
                {
                    "schema_name": "dbo",
                    "table_name": "Alpha",
                    "column_name": "pk_col",
                    "action": "tokenize",
                    "key_name": "pk-tok-key"
                }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "apply response: {resp_val}");
    let staged: ApplySchemaChangesToDraftResponse =
        serde_json::from_value(resp_val).expect("staged response");

    // 1. Exact table order: Alpha stayed at 0; Beta & Gamma were tombstoned; Delta, Beta, Gamma appended in order.
    let table_names: Vec<&str> = staged
        .draft_version
        .definition
        .tables
        .iter()
        .map(|t| t.table_name.as_str())
        .collect();
    assert_eq!(table_names, vec!["Alpha", "Delta", "Beta", "Gamma"]);

    // 2. Exact column order on Alpha: mid_col removed from slot 1 and re-added at the end;
    //    type_col, null_col, pk_col updated in place without shifting slots.
    let alpha = &staged.draft_version.definition.tables[0];
    let alpha_cols: Vec<&str> = alpha.columns.iter().map(|c| c.column.as_str()).collect();
    assert_eq!(
        alpha_cols,
        vec![
            "alpha_id", "tail_col", "type_col", "null_col", "pk_col", "new_col", "mid_col"
        ]
    );
    assert_eq!(alpha.columns[2].action, ColumnAction::Redact);
    assert_eq!(alpha.columns[3].action, ColumnAction::Null);
    assert_eq!(alpha.columns[4].action, ColumnAction::Tokenize);
    assert_eq!(alpha.columns[4].key_name.as_deref(), Some("pk-tok-key"));

    // 3. Row column_overrides cleaned up for both mid_col (present) and ghost_col (absent from columns),
    //    while tail_col remains intact.
    assert_eq!(alpha.rows.len(), 1);
    let row_overrides = &alpha.rows[0].column_overrides;
    assert!(!row_overrides.contains_key("mid_col"));
    assert!(!row_overrides.contains_key("ghost_col"));
    assert!(row_overrides.contains_key("tail_col"));

    // 4. Exact column orders on Delta, Beta, Gamma.
    let delta_cols: Vec<&str> = staged.draft_version.definition.tables[1]
        .columns
        .iter()
        .map(|c| c.column.as_str())
        .collect();
    assert_eq!(delta_cols, vec!["delta_id", "delta_note"]);

    let beta_cols: Vec<&str> = staged.draft_version.definition.tables[2]
        .columns
        .iter()
        .map(|c| c.column.as_str())
        .collect();
    assert_eq!(beta_cols, vec!["only_col"]);

    let gamma_cols: Vec<&str> = staged.draft_version.definition.tables[3]
        .columns
        .iter()
        .map(|c| c.column.as_str())
        .collect();
    assert_eq!(gamma_cols, vec!["gamma_id", "gamma_extra"]);

    // 5. Verify definition_hash matches hash_policy_definition on the exact compacted definition.
    let expected_hash =
        unbak_server::hash_policy_definition(&staged.draft_version.definition).expect("hash");
    assert_eq!(staged.draft_version.definition_hash, expected_hash);

    // 6. Verify TableAdded merging into an ALREADY-EXISTING table (Gamma) preserves existing
    //    non-overridden column in place, overwrites overridden column in place, and appends new columns.
    //    Re-apply readd_gamma against v1 (where Gamma already has `gamma_id` with action `keep`),
    //    overriding `gamma_id` -> `redact` while `gamma_extra` is appended at the end.
    let (status, merge_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [readd_gamma],
            "column_overrides": [
                {
                    "schema_name": "dbo",
                    "table_name": "Gamma",
                    "column_name": "gamma_id",
                    "action": "redact"
                }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "merge response: {merge_val}");
    let merged: ApplySchemaChangesToDraftResponse =
        serde_json::from_value(merge_val).expect("merged response");
    let merged_table_names: Vec<&str> = merged
        .draft_version
        .definition
        .tables
        .iter()
        .map(|t| t.table_name.as_str())
        .collect();
    assert_eq!(merged_table_names, vec!["Alpha", "Beta", "Gamma"]);
    let merged_gamma = &merged.draft_version.definition.tables[2];
    let merged_gamma_cols: Vec<&str> = merged_gamma
        .columns
        .iter()
        .map(|c| c.column.as_str())
        .collect();
    assert_eq!(merged_gamma_cols, vec!["gamma_id", "gamma_extra"]);
    assert_eq!(merged_gamma.columns[0].action, ColumnAction::Redact);
}
