//! Integration tests for the persisted schema drift ledger, pipeline drift gates,
//! `SchemaDriftDetected` realtime broadcast, RBAC/audit enforcement, and policy auto-resolution.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::time::Instant;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::events::{EventSeverity, RealtimeEventKind};
use unbak_server::models::{
    ApplySchemaChangesToDraftResponse, AuditListResponse, AuditVerifyResponse, CatalogColumnDto,
    CatalogTableDto, ClassificationLabel, ColumnAction, CompleteDiscoveryJobRequest,
    CompleteDiscoveryJobResponse, CreatePolicyVersionRequest, DiscoveryJob, DriftPolicy,
    DryRunResponse, LeaseDiscoveryJobResponse, LoginResponse, Pipeline, Policy, PolicyColumnRule,
    PolicyDefinition, PolicyEnvironment, PolicyTableRule, PolicyVersion, PolicyVersionState,
    PreviewSchemaChangesForDraftResponse, Role, Run, ScheduledTickOutcome, SchemaChange,
    SchemaChangeKind, SchemaChangeSeverity, SchemaChangeStatus, SchemaChangesSummary, TableMode,
};
use unbak_server::{
    AppState, AuthUser, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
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
        json_schemas: Vec::new(),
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

    // Drain broadcast events and ensure no schema drift event was emitted for snapshot 1.
    while let Ok(ev) = events_rx.try_recv() {
        assert_ne!(ev.event.kind, RealtimeEventKind::SchemaDriftDetected);
        assert_ne!(ev.event.kind, RealtimeEventKind::SchemaDriftBreaking);
        assert_ne!(ev.event.kind, RealtimeEventKind::SchemaDriftNonBreaking);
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

    // Verify a single SchemaDriftBreaking event (with Warning severity) was broadcast
    // even when both breaking and non-breaking changes occurred in the same snapshot.
    let mut drift_events = Vec::new();
    while let Ok(ev) = events_rx.try_recv() {
        if matches!(
            ev.event.kind,
            RealtimeEventKind::SchemaDriftDetected
                | RealtimeEventKind::SchemaDriftBreaking
                | RealtimeEventKind::SchemaDriftNonBreaking
        ) {
            drift_events.push(ev.event.clone());
        }
    }
    assert_eq!(drift_events.len(), 1);
    assert_eq!(drift_events[0].kind, RealtimeEventKind::SchemaDriftBreaking);
    assert_eq!(drift_events[0].severity, EventSeverity::Warning);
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
            "target_mode": "raw",
            "destination_table_prefix": "v2_"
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
async fn preview_schema_changes_for_draft_authoritative_rules_and_apply_parity() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.prev",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Viewer],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.prev",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.prev",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.prev",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Operator],
    )
    .await;
    let admin_tok = create_and_login(
        &app,
        &store,
        "admin.prev",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Admin],
    )
    .await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "drift-preview-src",
            "kind": "postgres",
            "config": { "host": "db.preview.local", "port": 5432, "database": "clinical" }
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
            "name": "drift-preview-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://127.0.0.1:8123", "database": "preview_deid" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink_id");

    let make_col = |name: &str, ordinal: u32, logical: &str, native: &str, cls: Option<&str>| {
        CatalogColumnDto {
            id: Uuid::new_v4(),
            name: name.to_owned(),
            ordinal,
            native_type: native.to_owned(),
            logical_type: logical.to_owned(),
            nullable: name != "patient_id",
            is_primary_key: name == "patient_id",
            unsupported_reason: None,
            description: None,
            classification_label: cls.map(str::to_owned),
        }
    };

    // Snapshot 1 baseline: patient_id (public) + legacy_notes (phi.direct)
    let baseline_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "public".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["patient_id".to_owned()],
        estimated_rows: Some(100),
        estimated_bytes: Some(16_384),
        description: None,
        columns: vec![
            make_col("patient_id", 0, "int64", "bigint", Some("public")),
            make_col("legacy_notes", 1, "utf8", "text", Some("phi.direct")),
        ],
        foreign_keys: Vec::new(),
    }];
    run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-prev-1",
        "prev-snap-1",
        baseline_tables,
    )
    .await;

    // Create both a lower-env policy and a prod-analytics policy on the same connection.
    let create_and_approve = |name: &'static str, env: &'static str| {
        let app = app.clone();
        let steward_tok = steward_tok.clone();
        let approver_tok = approver_tok.clone();
        async move {
            let (status, pol_val) = send_json(
                &app,
                Method::POST,
                "/api/policies",
                Some(&steward_tok),
                Some(json!({
                    "name": name,
                    "connection_id": conn_id,
                    "sink_id": sink_id,
                    "environment": env,
                    "target_mode": "raw",
                    "description": "Synthetic policy for preview parity test"
                })),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "policy create: {pol_val}");
            let pol: Policy = serde_json::from_value(pol_val).expect("policy");

            let (status, _) = send_json(
                &app,
                Method::POST,
                &format!("/api/policies/{}/versions", pol.id),
                Some(&steward_tok),
                Some(json!({
                    "definition": {
                        "tables": [{
                            "schema_name": "public",
                            "table_name": "patients",
                            "mode": "de_identify",
                            "columns": [
                                { "column": "patient_id", "classification": "public", "action": "keep" },
                                { "column": "legacy_notes", "classification": "phi.direct", "action": "tokenize" }
                            ],
                            "rows": []
                        }]
                    }
                })),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED);

            let (status, _) = send_json(
                &app,
                Method::POST,
                &format!("/api/policies/{}/versions/1/submit", pol.id),
                Some(&steward_tok),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK);

            let (status, _) = send_json(
                &app,
                Method::POST,
                &format!("/api/policies/{}/versions/1/approve", pol.id),
                Some(&approver_tok),
                Some(json!({ "comment": "Approved v1" })),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            pol
        }
    };

    let lower_policy = create_and_approve("clinical-lower-env", "lower-env").await;
    let prod_policy = create_and_approve("clinical-prod-analytics", "prod-analytics").await;

    // Snapshot 2 introduces:
    // - removed: legacy_notes (had existing Tokenize rule)
    // - added: ssn (phi.direct), clinical_notes (free_text_possible_phi), signing_secret (secret),
    //          username (pii), hostname (pii), first_name (pii)
    let evolved_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "public".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["patient_id".to_owned()],
        estimated_rows: Some(120),
        estimated_bytes: Some(24_576),
        description: None,
        columns: vec![
            make_col("patient_id", 0, "int64", "bigint", Some("public")),
            make_col("ssn", 1, "utf8", "varchar(11)", Some("phi.direct")),
            make_col(
                "clinical_notes",
                2,
                "utf8",
                "text",
                Some("free_text_possible_phi"),
            ),
            make_col("signing_secret", 3, "utf8", "text", Some("secret")),
            make_col("username", 4, "utf8", "varchar(64)", Some("pii")),
            make_col("hostname", 5, "utf8", "varchar(128)", Some("pii")),
            make_col("first_name", 6, "utf8", "varchar(64)", Some("pii")),
        ],
        foreign_keys: Vec::new(),
    }];
    let (_, _, snap2) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-prev-1",
        "prev-snap-2",
        evolved_tables,
    )
    .await;

    let (status, changes_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap2.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let changes: Vec<SchemaChange> = serde_json::from_value(changes_val).expect("changes");
    let find_change = |col: &str| {
        changes
            .iter()
            .find(|c| c.column_name.as_deref() == Some(col))
            .unwrap_or_else(|| panic!("missing change for {col}"))
            .clone()
    };

    let ch_removed = find_change("legacy_notes");
    let ch_ssn = find_change("ssn");
    let ch_notes = find_change("clinical_notes");
    let ch_secret = find_change("signing_secret");
    let ch_username = find_change("username");
    let ch_hostname = find_change("hostname");
    let ch_first_name = find_change("first_name");
    let all_ids = vec![
        ch_removed.id,
        ch_ssn.id,
        ch_notes.id,
        ch_secret.id,
        ch_username.id,
        ch_hostname.id,
        ch_first_name.id,
    ];

    // 1. Viewer lacks policies:author -> 403.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/preview-draft",
        Some(&viewer_tok),
        Some(json!({
            "policy_id": lower_policy.id,
            "schema_change_ids": [ch_ssn.id],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 2. Empty schema_change_ids -> 422.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/preview-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": lower_policy.id,
            "schema_change_ids": [],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Record audit log count before preview to prove read-only behavior.
    let (status, audit_before_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit_before: AuditListResponse =
        serde_json::from_value(audit_before_val).expect("audit_before");

    // 3. Preview against lower-env policy.
    let (status, preview_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/preview-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": lower_policy.id,
            "schema_change_ids": all_ids,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "unexpected preview: {preview_val}");
    let preview: PreviewSchemaChangesForDraftResponse =
        serde_json::from_value(preview_val).expect("preview");
    assert_eq!(preview.policy_id, lower_policy.id);
    assert_eq!(preview.environment, PolicyEnvironment::LowerEnv);
    assert_eq!(preview.base_version, Some(1));
    assert_eq!(preview.rows.len(), 7);

    let row_by_col = |col: &str| {
        preview
            .rows
            .iter()
            .find(|r| r.column_name.as_deref() == Some(col))
            .unwrap_or_else(|| panic!("missing preview row for {col}"))
    };

    // Direct PHI: default Tokenize, forbids Keep, Generalize, Cast, Noise, Categorical.
    let ssn_row = row_by_col("ssn");
    assert_eq!(ssn_row.classification, Some(ClassificationLabel::PhiDirect));
    assert_eq!(ssn_row.default_action, Some(ColumnAction::Tokenize));
    assert_eq!(
        ssn_row.forbidden_actions,
        vec![
            ColumnAction::Keep,
            ColumnAction::Generalize,
            ColumnAction::Cast,
            ColumnAction::FindAndReplace,
            ColumnAction::Noise,
            ColumnAction::EventTimestamps,
        ]
    );
    assert!(ssn_row.editable);

    // Possible PHI (Free Text): default Drop, forbids Keep, Generalize, Cast, Noise, Categorical.
    let notes_row = row_by_col("clinical_notes");
    assert_eq!(
        notes_row.classification,
        Some(ClassificationLabel::FreeTextPossiblePhi)
    );
    assert_eq!(notes_row.default_action, Some(ColumnAction::Drop));
    assert_eq!(
        notes_row.forbidden_actions,
        vec![
            ColumnAction::Keep,
            ColumnAction::Generalize,
            ColumnAction::Cast,
            ColumnAction::FindAndReplace,
            ColumnAction::Noise,
            ColumnAction::EventTimestamps,
        ]
    );

    // Secret: default Drop, forbids Keep, Redact, Generalize, Cast, FindAndReplace, Noise, Categorical, Continuous.
    let secret_row = row_by_col("signing_secret");
    assert_eq!(secret_row.classification, Some(ClassificationLabel::Secret));
    assert_eq!(secret_row.default_action, Some(ColumnAction::Drop));
    assert_eq!(
        secret_row.forbidden_actions,
        vec![
            ColumnAction::Keep,
            ColumnAction::Redact,
            ColumnAction::Generalize,
            ColumnAction::Cast,
            ColumnAction::FindAndReplace,
            ColumnAction::Noise,
            ColumnAction::Categorical,
            ColumnAction::Continuous,
            ColumnAction::EventTimestamps,
            ColumnAction::Geo,
        ]
    );

    // PII username & hostname: default Tokenize (NOT Fake), zero forbidden actions (Keep allowed).
    for col in ["username", "hostname"] {
        let r = row_by_col(col);
        assert_eq!(r.classification, Some(ClassificationLabel::Pii));
        assert_eq!(r.default_action, Some(ColumnAction::Tokenize));
        assert!(
            r.forbidden_actions.is_empty(),
            "PII column {col} should allow all transforms including Keep in lower-env"
        );
    }

    // PII first_name: default Fake in lower-env, zero forbidden actions.
    let first_name_row = row_by_col("first_name");
    assert_eq!(
        first_name_row.classification,
        Some(ClassificationLabel::Pii)
    );
    assert_eq!(first_name_row.default_action, Some(ColumnAction::Fake));
    assert!(first_name_row.forbidden_actions.is_empty());

    // Removed column legacy_notes carries existing_rule (Tokenize) and is non-editable.
    let removed_row = row_by_col("legacy_notes");
    assert_eq!(removed_row.change_kind, SchemaChangeKind::ColumnRemoved);
    assert!(!removed_row.editable);
    assert_eq!(removed_row.default_action, None);
    assert_eq!(
        removed_row.existing_rule.as_ref().map(|r| r.action),
        Some(ColumnAction::Tokenize)
    );

    // 4. Verify read-only guarantee: no new audit entries, no new policy versions, changes stay Open.
    let (status, audit_after_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit_after: AuditListResponse =
        serde_json::from_value(audit_after_val).expect("audit_after");
    assert_eq!(
        audit_before.total, audit_after.total,
        "preview-draft must never append audit entries"
    );

    let (status, versions_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/policies/{}/versions", lower_policy.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        versions_val.as_array().expect("versions array").len(),
        1,
        "preview-draft must never create policy versions"
    );

    // 5. Preview against prod-analytics policy: zero forbidden actions and first_name defaults to Tokenize.
    let (status, prod_preview_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/preview-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": prod_policy.id,
            "schema_change_ids": all_ids,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let prod_preview: PreviewSchemaChangesForDraftResponse =
        serde_json::from_value(prod_preview_val).expect("prod_preview");
    assert_eq!(prod_preview.environment, PolicyEnvironment::ProdAnalytics);
    for r in &prod_preview.rows {
        assert!(
            r.forbidden_actions.is_empty(),
            "prod-analytics should not report lower-env forbidden_actions"
        );
    }
    let prod_first_name = prod_preview
        .rows
        .iter()
        .find(|r| r.column_name.as_deref() == Some("first_name"))
        .expect("prod first_name");
    assert_eq!(prod_first_name.default_action, Some(ColumnAction::Tokenize));

    // 6. Parity check: staging via apply-to-draft without overrides produces the exact action
    //    previewed for every editable column, with zero 422 errors.
    let (status, staged_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/apply-to-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": lower_policy.id,
            "schema_change_ids": all_ids,
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "staging previewed defaults must succeed: {staged_val}"
    );
    let staged: ApplySchemaChangesToDraftResponse =
        serde_json::from_value(staged_val).expect("staged");
    let staged_tbl = staged
        .draft_version
        .definition
        .tables
        .iter()
        .find(|t| t.schema_name == "public" && t.table_name == "patients")
        .expect("staged patients table");

    for row in preview.rows.iter().filter(|r| r.editable) {
        let col_name = row.column_name.as_deref().expect("column_name");
        let staged_col = staged_tbl
            .columns
            .iter()
            .find(|c| c.column == col_name)
            .unwrap_or_else(|| panic!("missing staged column {col_name}"));
        assert_eq!(
            Some(staged_col.action),
            row.default_action,
            "staged action for {col_name} must match preview default_action"
        );
    }
    assert!(
        !staged_tbl
            .columns
            .iter()
            .any(|c| c.column == "legacy_notes"),
        "removed column legacy_notes must be pruned from staged draft"
    );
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

#[tokio::test]
async fn preview_schema_changes_for_draft_large_schema_indexed_lookups() {
    const POLICY_TABLES: usize = 500;
    const BASELINE_TABLES: usize = 490;
    const COLS_PER_TABLE: usize = 50;
    const NEW_UNPOLICY_TABLES: usize = 40;
    const EXPECTED_TABLE_ADDED: usize = (POLICY_TABLES - BASELINE_TABLES) + NEW_UNPOLICY_TABLES;

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let create_user_and_login = |username: &'static str, roles: Vec<Role>| {
        let app = app.clone();
        let store = store.clone();
        async move {
            let password = format!("pw-{}", Uuid::new_v4());
            let hash = hash_password_async(secret_string(&password))
                .await
                .expect("hash password");
            let is_worker = roles.contains(&Role::Operator);
            let profile = store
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
                    .mark_service_account(profile.id)
                    .await
                    .expect("mark worker service account");
            }
            let (status, body) = send_json(
                &app,
                Method::POST,
                "/api/auth/login",
                None,
                Some(json!({ "username": username, "password": password })),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let login: LoginResponse = serde_json::from_value(body).expect("login");
            (AuthUser::interactive(profile), login.access_token)
        }
    };

    let (_admin_actor, admin_tok) = create_user_and_login("admin.large", vec![Role::Admin]).await;
    let (steward_actor, steward_tok) =
        create_user_and_login("steward.large", vec![Role::DataSteward]).await;
    let (_approver_actor, approver_tok) =
        create_user_and_login("approver.large", vec![Role::Approver]).await;
    let (operator_actor, operator_tok) =
        create_user_and_login("operator.large", vec![Role::Operator]).await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "large-drift-preview-src",
            "kind": "postgres",
            "config": { "host": "db.large.local", "port": 5432, "database": "synthetic_large" }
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
            "name": "large-drift-preview-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://127.0.0.1:8123", "database": "synthetic_large_deid" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink_id");

    let make_catalog_table = |table_name: String| -> CatalogTableDto {
        let columns: Vec<CatalogColumnDto> = (0..COLS_PER_TABLE)
            .map(|c| {
                let col_name = format!("col_{c:02}");
                let (logical_type, native_type, cls) = if c == 0 {
                    ("int64", "bigint", Some("public"))
                } else if c % 10 == 1 {
                    ("utf8", "varchar(64)", Some("phi.direct"))
                } else {
                    ("utf8", "varchar(64)", Some("public"))
                };
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    ordinal: u32::try_from(c).expect("ordinal"),
                    name: col_name,
                    native_type: native_type.to_owned(),
                    logical_type: logical_type.to_owned(),
                    nullable: c != 0,
                    is_primary_key: c == 0,
                    unsupported_reason: None,
                    classification_label: cls.map(str::to_owned),
                    description: None,
                }
            })
            .collect();
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name,
            primary_key: vec!["col_00".to_owned()],
            estimated_rows: Some(100),
            estimated_bytes: Some(16_384),
            description: None,
            columns,
            foreign_keys: Vec::new(),
        }
    };

    let complete_discovery_direct = |label: &'static str, tables: Vec<CatalogTableDto>| {
        let app = app.clone();
        let store = store.clone();
        let admin_tok = admin_tok.clone();
        let operator_tok = operator_tok.clone();
        let operator_actor = operator_actor.clone();
        async move {
            let (status, job_val) = send_json(
                &app,
                Method::POST,
                &format!("/api/connections/{conn_id}/discover"),
                Some(&admin_tok),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::ACCEPTED, "discover: {job_val}");
            let job: DiscoveryJob = serde_json::from_value(job_val).expect("job");

            let (status, lease_val) = send_json(
                &app,
                Method::POST,
                "/api/worker/discovery/lease",
                Some(&operator_tok),
                Some(json!({ "worker_id": "worker-large-1", "lease_ttl_secs": 120 })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "lease: {lease_val}");
            let leased: LeaseDiscoveryJobResponse =
                serde_json::from_value(lease_val).expect("leased");
            assert_eq!(leased.lease.expect("leased job").job.id, job.id);

            store
                .complete_discovery_job(
                    &operator_actor,
                    job.id,
                    CompleteDiscoveryJobRequest {
                        worker_id: "worker-large-1".to_owned(),
                        snapshot_key: label.to_owned(),
                        database_name: Some("SyntheticLarge".to_owned()),
                        backup_lsn: Some("lsn-1".to_owned()),
                        tables,
                        suggestions: Vec::new(),
                        table_samples: Vec::new(),
                        json_schemas: Vec::new(),
                    },
                )
                .await
                .expect("complete discovery")
        }
    };

    // Snapshot 1: 490 baseline tables.
    let snap1_tables: Vec<CatalogTableDto> = (0..BASELINE_TABLES)
        .map(|t| make_catalog_table(format!("table_{t:03}")))
        .collect();
    complete_discovery_direct("large-snap-1", snap1_tables).await;

    // Create policy with 500 tables x 50 columns (tables 490..500 are pre-authored rules at the end
    // of the definition so TableAdded hits and misses both stress the full 25,000-column rule set).
    let (status, pol_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "large-schema-policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw",
            "description": "Synthetic 500-table policy for drift preview indexing test"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "policy create: {pol_val}");
    let policy: Policy = serde_json::from_value(pol_val).expect("policy");

    let policy_tables: Vec<PolicyTableRule> = (0..POLICY_TABLES)
        .map(|t| PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: format!("table_{t:03}"),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: (0..COLS_PER_TABLE)
                .map(|c| {
                    let is_phi = c % 10 == 1;
                    PolicyColumnRule {
                        column: format!("col_{c:02}"),
                        output_name: None,
                        classification: Some(if is_phi {
                            ClassificationLabel::PhiDirect
                        } else {
                            ClassificationLabel::Public
                        }),
                        action: if is_phi {
                            ColumnAction::Redact
                        } else {
                            ColumnAction::Keep
                        },
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }
                })
                .collect(),
            rows: Vec::new(),
            where_filter: None,
        })
        .collect();

    let pv1 = store
        .create_policy_version(
            &steward_actor,
            policy.id,
            CreatePolicyVersionRequest {
                definition: PolicyDefinition {
                    tables: policy_tables,
                    subsetting: None,
                    virtual_foreign_keys: Vec::new(),
                },
                override_patch: None,
            },
        )
        .await
        .expect("create policy v1");
    assert_eq!(pv1.version, 1);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", policy.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", policy.id),
        Some(&approver_tok),
        Some(json!({ "comment": "Approve 500-table v1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Snapshot 2: 490 baseline tables + 10 policy-matched tables (table_490..table_499) + 40 new tables.
    let mut snap2_tables: Vec<CatalogTableDto> = (0..POLICY_TABLES)
        .map(|t| make_catalog_table(format!("table_{t:03}")))
        .collect();
    for i in 0..NEW_UNPOLICY_TABLES {
        snap2_tables.push(make_catalog_table(format!("added_table_{i:02}")));
    }
    let snap2 = complete_discovery_direct("large-snap-2", snap2_tables).await;

    let (status, changes_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap2.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let changes: Vec<SchemaChange> = serde_json::from_value(changes_val).expect("changes");
    let table_added_changes: Vec<SchemaChange> = changes
        .into_iter()
        .filter(|c| c.change_kind == SchemaChangeKind::TableAdded)
        .collect();
    assert_eq!(table_added_changes.len(), EXPECTED_TABLE_ADDED);
    let change_ids: Vec<Uuid> = table_added_changes.iter().map(|c| c.id).collect();

    let started = Instant::now();
    let (status, preview_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/preview-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": change_ids,
        })),
    )
    .await;
    let http_elapsed = started.elapsed();

    let store_started = Instant::now();
    let direct_preview = store
        .preview_schema_changes_for_draft(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            unbak_server::models::PreviewSchemaChangesForDraftRequest {
                policy_id: policy.id,
                schema_change_ids: change_ids.clone(),
            },
        )
        .await
        .expect("direct preview");
    let store_elapsed = store_started.elapsed();
    eprintln!(
        "preview-draft large-schema latency ({POLICY_TABLES}x{COLS_PER_TABLE} rules, {EXPECTED_TABLE_ADDED} TableAdded): http={http_elapsed:?}, store={store_elapsed:?}"
    );
    assert_eq!(status, StatusCode::OK, "preview failed: {preview_val}");

    let preview: PreviewSchemaChangesForDraftResponse =
        serde_json::from_value(preview_val).expect("preview");
    assert_eq!(direct_preview.rows.len(), preview.rows.len());
    assert_eq!(preview.policy_id, policy.id);
    assert_eq!(preview.base_version, Some(1));
    assert_eq!(preview.rows.len(), EXPECTED_TABLE_ADDED * COLS_PER_TABLE);

    // Verify exact ordering and rule resolution across both existing-rule hits and new tables.
    for (table_idx, change) in table_added_changes.iter().enumerate() {
        let is_preauthored = change.table_name.starts_with("table_");
        for col_idx in 0..COLS_PER_TABLE {
            let row = &preview.rows[table_idx * COLS_PER_TABLE + col_idx];
            assert_eq!(row.schema_change_id, change.id);
            assert_eq!(row.schema_name, "dbo");
            assert_eq!(row.table_name, change.table_name);
            assert_eq!(
                row.column_name.as_deref(),
                Some(format!("col_{col_idx:02}").as_str())
            );
            assert_eq!(row.change_kind, SchemaChangeKind::TableAdded);
            assert!(row.editable);

            let is_phi = col_idx % 10 == 1;
            if is_preauthored {
                let existing = row
                    .existing_rule
                    .as_ref()
                    .expect("pre-authored table column must carry existing_rule");
                let expected_action = if is_phi {
                    ColumnAction::Redact
                } else {
                    ColumnAction::Keep
                };
                assert_eq!(existing.action, expected_action);
                assert_eq!(row.default_action, Some(expected_action));
            } else {
                assert!(row.existing_rule.is_none());
                let expected_action = if is_phi {
                    ColumnAction::Tokenize
                } else {
                    ColumnAction::Keep
                };
                assert_eq!(row.default_action, Some(expected_action));
            }
        }
    }
}

#[tokio::test]
async fn preview_schema_changes_for_draft_duplicate_first_match_and_no_base_version() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let admin_tok = create_and_login(
        &app,
        &store,
        "admin.edge",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Admin],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.edge",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::DataSteward],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.edge",
        &format!("pw-{}", Uuid::new_v4()),
        vec![Role::Operator],
    )
    .await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "edge-preview-src",
            "kind": "postgres",
            "config": { "host": "db.edge.local", "port": 5432, "database": "edge" }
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
            "name": "edge-preview-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://127.0.0.1:8123", "database": "edge_deid" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink_id");

    // Policy with NO versions yet (base_definition == None).
    let (status, pol_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "empty-policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(pol_val).expect("policy");

    // Snapshot 1: single baseline table.
    let snap1_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "base_tbl".to_owned(),
        primary_key: vec!["id".to_owned()],
        estimated_rows: Some(10),
        estimated_bytes: Some(1024),
        description: None,
        columns: vec![col(0, "id", "bigint", "int64", false, true)],
        foreign_keys: Vec::new(),
    }];
    run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-edge-1",
        "edge-snap-1",
        snap1_tables,
    )
    .await;

    // Snapshot 2: adds a column to base_tbl AND adds duplicate catalog entries for dbo.dup_tbl.
    let snap2_tables = vec![
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "base_tbl".to_owned(),
            primary_key: vec!["id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![
                col(0, "id", "bigint", "int64", false, true),
                col(1, "extra_col", "text", "utf8", true, false),
            ],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "dup_tbl".to_owned(),
            primary_key: vec!["first_col".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![col(0, "first_col", "bigint", "int64", false, true)],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "dup_tbl".to_owned(),
            primary_key: vec!["second_col".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![col(0, "second_col", "text", "utf8", true, false)],
            foreign_keys: Vec::new(),
        },
    ];
    let (_, _, snap2) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-edge-1",
        "edge-snap-2",
        snap2_tables,
    )
    .await;

    let (status, changes_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", snap2.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let changes: Vec<SchemaChange> = serde_json::from_value(changes_val).expect("changes");

    let col_added = changes
        .iter()
        .find(|c| c.change_kind == SchemaChangeKind::ColumnAdded)
        .expect("ColumnAdded change");
    let table_added = changes
        .iter()
        .find(|c| c.change_kind == SchemaChangeKind::TableAdded && c.table_name == "dup_tbl")
        .expect("TableAdded change for dup_tbl");

    // 1. Preview with NO TableAdded changes and NO base_definition.
    let (status, col_only_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/preview-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [col_added.id],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let col_only: PreviewSchemaChangesForDraftResponse =
        serde_json::from_value(col_only_val).expect("col_only");
    assert_eq!(col_only.base_version, None);
    assert_eq!(col_only.rows.len(), 1);
    assert_eq!(col_only.rows[0].column_name.as_deref(), Some("extra_col"));
    assert!(col_only.rows[0].existing_rule.is_none());

    // 2. Preview duplicate catalog table: must preserve first-match semantics (`first_col`).
    let (status, dup_val) = send_json(
        &app,
        Method::POST,
        "/api/schema-changes/preview-draft",
        Some(&steward_tok),
        Some(json!({
            "policy_id": policy.id,
            "schema_change_ids": [table_added.id],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let dup_preview: PreviewSchemaChangesForDraftResponse =
        serde_json::from_value(dup_val).expect("dup_preview");
    assert_eq!(dup_preview.rows.len(), 1);
    assert_eq!(
        dup_preview.rows[0].column_name.as_deref(),
        Some("first_col")
    );
}

#[tokio::test]
async fn schema_changes_summary_endpoint_enforces_rbac_filters_by_connection_and_minimizes_payload()
{
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let admin_pw = format!("SumAdmin-{}!", Uuid::new_v4().simple());
    let op_pw = format!("SumOper-{}!", Uuid::new_v4().simple());
    let steward_pw = format!("SumSteward-{}!", Uuid::new_v4().simple());
    let no_cat_pw = format!("NoCat-{}!", Uuid::new_v4().simple());

    let admin_tok = create_and_login(&app, &store, "sum_admin", &admin_pw, vec![Role::Admin]).await;
    let op_tok = create_and_login(&app, &store, "sum_operator", &op_pw, vec![Role::Operator]).await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "sum_steward",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;

    // Create an authenticated user with no roles (hence lacking `catalog:read`) to verify 403.
    let no_cat_tok = create_and_login(&app, &store, "no_cat_user", &no_cat_pw, vec![]).await;

    // 1. Unauthenticated request -> 401.
    let (status, _) = send_json(&app, Method::GET, "/api/schema-changes/summary", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 2. Authenticated user lacking `catalog:read` -> 403.
    let (status, _) = send_json(
        &app,
        Method::GET,
        "/api/schema-changes/summary",
        Some(&no_cat_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 3. Create two connections and produce drift on both.
    let (status, conn1_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "summary-conn-1",
            "kind": "mssql-bak",
            "config": { "object_store_url": "file:///tmp/summary-conn-1" },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn1_id: Uuid = serde_json::from_value(conn1_val["id"].clone()).expect("conn1 id");

    let (status, conn2_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "summary-conn-2",
            "kind": "mssql-bak",
            "config": { "object_store_url": "file:///tmp/summary-conn-2" },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn2_id: Uuid = serde_json::from_value(conn2_val["id"].clone()).expect("conn2 id");

    // Connection 1: baseline with 2 columns, then drop 1 (breaking) + add 1 (non-breaking).
    let conn1_base = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["id".to_owned()],
        estimated_rows: Some(10),
        estimated_bytes: Some(1024),
        columns: vec![
            col(1, "id", "int", "int32", false, true),
            col(2, "legacy_col", "varchar(32)", "string", true, false),
        ],
        foreign_keys: vec![],
        description: None,
    }];
    let conn1_next = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["id".to_owned()],
        estimated_rows: Some(10),
        estimated_bytes: Some(1024),
        columns: vec![
            col(1, "id", "int", "int32", false, true),
            col(2, "added_col", "varchar(64)", "string", true, false),
        ],
        foreign_keys: vec![],
        description: None,
    }];
    run_discovery(
        &app, &admin_tok, &op_tok, conn1_id, "w-sum-1", "c1-s1", conn1_base,
    )
    .await;
    let (_, _, c1_s2) = run_discovery(
        &app, &admin_tok, &op_tok, conn1_id, "w-sum-1", "c1-s2", conn1_next,
    )
    .await;

    // Connection 2: baseline with 1 column, then add 110 non-breaking columns so total > 100.
    let conn2_base = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "wide_events".to_owned(),
        primary_key: vec!["id".to_owned()],
        estimated_rows: Some(10),
        estimated_bytes: Some(1024),
        columns: vec![col(1, "id", "int", "int32", false, true)],
        foreign_keys: vec![],
        description: None,
    }];
    let mut conn2_cols = vec![col(1, "id", "int", "int32", false, true)];
    for idx in 0..110u32 {
        conn2_cols.push(col(
            idx + 2,
            &format!("extra_col_{idx:03}"),
            "varchar(64)",
            "string",
            true,
            false,
        ));
    }
    let conn2_next = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "wide_events".to_owned(),
        primary_key: vec!["id".to_owned()],
        estimated_rows: Some(10),
        estimated_bytes: Some(4096),
        columns: conn2_cols,
        foreign_keys: vec![],
        description: None,
    }];
    run_discovery(
        &app, &admin_tok, &op_tok, conn2_id, "w-sum-2", "c2-s1", conn2_base,
    )
    .await;
    run_discovery(
        &app, &admin_tok, &op_tok, conn2_id, "w-sum-2", "c2-s2", conn2_next,
    )
    .await;

    // Global summary: 2 from conn1 (1 breaking) + 110 from conn2 (0 breaking) = 112 unresolved, 1 breaking.
    let (status, global_val) = send_json(
        &app,
        Method::GET,
        "/api/schema-changes/summary",
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let global_summary: SchemaChangesSummary =
        serde_json::from_value(global_val.clone()).expect("global summary");
    assert_eq!(
        global_summary,
        SchemaChangesSummary {
            unresolved_count: 112,
            unresolved_breaking_count: 1,
        }
    );

    // Scoped summaries match each connection independently.
    let (status, c1_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes/summary?connection_id={conn1_id}"),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_value::<SchemaChangesSummary>(c1_val).expect("c1 summary"),
        SchemaChangesSummary {
            unresolved_count: 2,
            unresolved_breaking_count: 1,
        }
    );

    let (status, c2_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes/summary?connection_id={conn2_id}"),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_value::<SchemaChangesSummary>(c2_val).expect("c2 summary"),
        SchemaChangesSummary {
            unresolved_count: 110,
            unresolved_breaking_count: 0,
        }
    );

    // Compare wire byte size of summary vs list endpoint at >100 unresolved changes.
    let (status, list_val) = send_json(
        &app,
        Method::GET,
        "/api/schema-changes?status=unresolved",
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let summary_bytes = serde_json::to_vec(&global_val)
        .expect("summary bytes")
        .len();
    let list_bytes = serde_json::to_vec(&list_val).expect("list bytes").len();
    assert!(
        summary_bytes < 100 && list_bytes > summary_bytes * 100,
        "expected summary ({summary_bytes} B) to be tiny compared to list ({list_bytes} B)"
    );

    // Resolve conn1's breaking change and verify summary decrements immediately.
    let (status, c1_changes_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/schema-changes?snapshot_id={}", c1_s2.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let c1_changes: Vec<SchemaChange> = serde_json::from_value(c1_changes_val).expect("c1 changes");
    let breaking = c1_changes
        .iter()
        .find(|c| c.severity == SchemaChangeSeverity::Breaking)
        .expect("breaking change");
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/schema-changes/{}/resolve", breaking.id),
        Some(&steward_tok),
        Some(json!({ "status": "resolved", "note": "Reviewed" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, after_resolve_val) = send_json(
        &app,
        Method::GET,
        "/api/schema-changes/summary",
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_value::<SchemaChangesSummary>(after_resolve_val).expect("after resolve"),
        SchemaChangesSummary {
            unresolved_count: 111,
            unresolved_breaking_count: 0,
        }
    );
}

#[tokio::test]
async fn non_breaking_only_drift_emits_schema_drift_non_breaking_event() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let mut events_rx = state.events.subscribe();
    let app = build_router(state);

    let admin_pw = format!("pw-{}", Uuid::new_v4().simple());
    let operator_pw = format!("pw-{}", Uuid::new_v4().simple());
    let admin_tok =
        create_and_login(&app, &store, "admin.drift.nb", &admin_pw, vec![Role::Admin]).await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.drift.nb",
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
            "name": "Additive Drift Conn",
            "kind": "mssql_bak",
            "config": { "path": "/backups/additive.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn_id");

    let snap1_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "Orders".to_owned(),
        primary_key: vec!["order_id".to_owned()],
        estimated_rows: Some(50),
        estimated_bytes: Some(8_192),
        description: None,
        columns: vec![col(0, "order_id", "bigint", "int64", false, true)],
        foreign_keys: Vec::new(),
    }];
    let (_, _, snap1) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-drift-nb",
        "orders_v1.bak",
        snap1_tables,
    )
    .await;
    assert_eq!(snap1.schema_changes_detected, 0);
    while events_rx.try_recv().is_ok() {}

    // Discover snapshot 2 with only an additive nullable column (non-breaking).
    let snap2_tables = vec![CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "Orders".to_owned(),
        primary_key: vec!["order_id".to_owned()],
        estimated_rows: Some(55),
        estimated_bytes: Some(9_216),
        description: None,
        columns: vec![
            col(0, "order_id", "bigint", "int64", false, true),
            col(1, "notes", "nvarchar(200)", "utf8", true, false),
        ],
        foreign_keys: Vec::new(),
    }];
    let (_, _, snap2) = run_discovery(
        &app,
        &admin_tok,
        &operator_tok,
        conn_id,
        "worker-drift-nb",
        "orders_v2.bak",
        snap2_tables,
    )
    .await;
    assert_eq!(snap2.schema_changes_detected, 1);
    assert_eq!(snap2.breaking_changes_detected, 0);

    let mut drift_events = Vec::new();
    while let Ok(ev) = events_rx.try_recv() {
        if matches!(
            ev.event.kind,
            RealtimeEventKind::SchemaDriftDetected
                | RealtimeEventKind::SchemaDriftBreaking
                | RealtimeEventKind::SchemaDriftNonBreaking
        ) {
            drift_events.push(ev.event.clone());
        }
    }
    assert_eq!(drift_events.len(), 1);
    assert_eq!(
        drift_events[0].kind,
        RealtimeEventKind::SchemaDriftNonBreaking
    );
    assert_eq!(drift_events[0].severity, EventSeverity::Info);
    assert_eq!(drift_events[0].screen, "catalog");
    assert_eq!(drift_events[0].resource_id, snap2.snapshot.id.to_string());
}
