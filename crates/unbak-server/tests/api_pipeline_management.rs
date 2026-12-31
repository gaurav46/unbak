//! Integration tests for pipeline cloning, filtering, and bulk schedule updates:
//! - `POST /api/pipelines/{id}/clone`: 201 Created, `schedule_enabled` defaults to `false`,
//!   optional overrides, 409 duplicate name, 409 archived policy, 422 unapproved policy version,
//!   400 invalid cron or enabling without cron, 403 RBAC, audit entry, and `PipelineCreated` event.
//! - `POST /api/pipelines/bulk-schedule`: bulk pause & resume, partial results (`updated`,
//!   `skipped` for manual-only/already-in-state, `errors` for missing IDs), audit entry,
//!   `PipelineUpdated` events, and 403 RBAC.
//! - `GET /api/pipelines?q=...&schedule_status=...`: unfiltered default, case-insensitive `q`,
//!   `active`/`paused`/`manual`, and combined filters.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_core::DestinationNamespaceMode;
use unbak_server::models::{
    AuditListResponse, BulkPipelineScheduleResponse, DriftPolicy, LoginResponse, Pipeline,
    PipelineExport, Role, Run,
};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, build_router,
    hash_password_async, secret_string,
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

struct TestFixture {
    events: EventHub,
    app: Router,
    operator_tok: String,
    approver_tok: String,
    viewer_tok: String,
    connection_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let app = build_router(AppState::new(store.clone()).with_events(events.clone()));

    let op_cred = format!("synth-op-{}!Aa1", Uuid::new_v4());
    let approver_cred = format!("synth-ap-{}!Aa1", Uuid::new_v4());
    let viewer_cred = format!("synth-vw-{}!Aa1", Uuid::new_v4());

    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.mgmt",
        &op_cred,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.mgmt",
        &approver_cred,
        vec![Role::Approver, Role::Admin],
    )
    .await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.mgmt",
        &viewer_cred,
        vec![Role::Viewer],
    )
    .await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-mssql-mgmt",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic.bak" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let connection_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("connection_id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-ch-mgmt",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_db" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink_id");

    let (st, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-mgmt-policy",
            "description": "Synthetic policy for pipeline management tests",
            "connection_id": connection_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy_id");

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        { "column": "PatientId", "action": "keep", "classification": "public" },
                        { "column": "Mrn", "action": "drop", "classification": "phi.direct" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "Approved for synthetic tests" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    TestFixture {
        events,
        app,
        operator_tok,
        approver_tok,
        viewer_tok,
        connection_id,
        sink_id,
        policy_id,
    }
}

async fn create_test_pipeline(
    fx: &TestFixture,
    name: &str,
    schedule_cron: Option<&str>,
) -> Pipeline {
    let table_prefix = format!("{}_", name.to_ascii_lowercase().replace('-', "_"));
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": name,
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "schedule_cron": schedule_cron,
            "destination_table_prefix": table_prefix
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipeline failed: {body}");
    serde_json::from_value(body).expect("pipeline")
}

#[tokio::test]
async fn clone_pipeline_defaults_schedule_paused_validates_and_emits_event() {
    let fx = setup_fixture().await;
    let source = create_test_pipeline(&fx, "prod-clinical", Some("0 2 * * *")).await;
    assert!(source.schedule_enabled);

    let mut rx = fx.events.subscribe();

    // Clone without schedule_enabled -> defaults to paused (false) even though source is active.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "staging-clinical",
            "destination_table_prefix": "staging_"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "clone failed: {body}");
    let cloned: Pipeline = serde_json::from_value(body).expect("cloned pipeline");
    assert_ne!(cloned.id, source.id);
    assert_eq!(cloned.name, "staging-clinical");
    assert_eq!(cloned.connection_id, source.connection_id);
    assert_eq!(cloned.sink_id, source.sink_id);
    assert_eq!(cloned.policy_id, source.policy_id);
    assert_eq!(cloned.policy_version, source.policy_version);
    assert_eq!(cloned.target_mode, source.target_mode);
    assert_eq!(cloned.drift_policy, source.drift_policy);
    assert_eq!(cloned.schedule_cron.as_deref(), Some("0 2 * * *"));
    assert!(!cloned.schedule_enabled);
    assert!(cloned.next_run_at.is_none());

    // Realtime event emitted.
    let ev = rx.try_recv().expect("pipeline_created event");
    assert_eq!(ev.event.kind, RealtimeEventKind::PipelineCreated);
    assert_eq!(ev.event.resource_id, cloned.id.to_string());

    // Clone with explicit schedule_enabled: true and cron override.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "qa-clinical",
            "drift_policy": "block_all",
            "schedule_cron": "30 4 * * *",
            "schedule_enabled": true,
            "destination_table_prefix": "qa_"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "clone with overrides failed: {body}"
    );
    let qa: Pipeline = serde_json::from_value(body).expect("qa pipeline");
    assert_eq!(qa.schedule_cron.as_deref(), Some("30 4 * * *"));
    assert!(qa.schedule_enabled);
    assert!(qa.next_run_at.is_some());

    // Duplicate name rejected with 409 Conflict.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", source.id),
        Some(&fx.operator_tok),
        Some(json!({ "name": "staging-clinical" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Enabling schedule when clearing cron to null -> 400 Bad Request.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "invalid-manual-enabled",
            "schedule_cron": null,
            "schedule_enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Draft (unapproved) policy version rejected with 422.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{}/versions", fx.policy_id),
        Some(&fx.operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [{ "column": "PatientId", "action": "keep", "classification": "public" }],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "unapproved-version-clone",
            "policy_version": 2
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Archived policy rejected with 409 Conflict.
    let (st, archived_pol) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "archived-target-policy",
            "description": "Will be archived",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let archived_policy_id: Uuid =
        serde_json::from_value(archived_pol["id"].clone()).expect("archived_policy_id");
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{archived_policy_id}/archive"),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "archived-policy-clone",
            "policy_id": archived_policy_id,
            "policy_version": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Viewer lacks pipelines:manage -> 403 Forbidden.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", source.id),
        Some(&fx.viewer_tok),
        Some(json!({ "name": "viewer-clone" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Audit entry recorded for pipeline.clone.
    let (st, audit_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?action=pipeline.clone",
        Some(&fx.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_val).expect("audit list");
    assert!(audit.entries.len() >= 2);
}

#[tokio::test]
async fn bulk_schedule_updates_valid_pipelines_reports_partial_results_and_enforces_rbac() {
    let fx = setup_fixture().await;
    let active_a = create_test_pipeline(&fx, "sched-active-a", Some("0 1 * * *")).await;
    let active_b = create_test_pipeline(&fx, "sched-active-b", Some("0 2 * * *")).await;
    let manual = create_test_pipeline(&fx, "manual-only-c", None).await;
    let missing_id = Uuid::new_v4();

    // Viewer cannot call bulk-schedule -> 403 Forbidden.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/bulk-schedule",
        Some(&fx.viewer_tok),
        Some(json!({
            "pipeline_ids": [active_a.id],
            "schedule_enabled": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let mut rx = fx.events.subscribe();

    // Bulk pause active_a, active_b, manual, and missing_id in one request.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/bulk-schedule",
        Some(&fx.operator_tok),
        Some(json!({
            "pipeline_ids": [active_a.id, active_b.id, manual.id, missing_id],
            "schedule_enabled": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bulk pause failed: {body}");
    let resp: BulkPipelineScheduleResponse = serde_json::from_value(body).expect("bulk response");
    assert_eq!(resp.updated.len(), 2);
    assert!(
        resp.updated
            .iter()
            .all(|p| !p.schedule_enabled && p.next_run_at.is_none())
    );
    assert_eq!(resp.skipped.len(), 1);
    assert_eq!(resp.skipped[0].pipeline_id, manual.id);
    assert_eq!(resp.errors.len(), 1);
    assert_eq!(resp.errors[0].pipeline_id, missing_id);
    assert_eq!(resp.errors[0].code, "not_found");

    // Two realtime PipelineUpdated events emitted.
    let ev1 = rx.try_recv().expect("first updated event");
    let ev2 = rx.try_recv().expect("second updated event");
    assert_eq!(ev1.event.kind, RealtimeEventKind::PipelineUpdated);
    assert_eq!(ev2.event.kind, RealtimeEventKind::PipelineUpdated);

    // Bulk resume active_a + manual -> active_a resumed, manual skipped.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/bulk-schedule",
        Some(&fx.operator_tok),
        Some(json!({
            "pipeline_ids": [active_a.id, manual.id],
            "schedule_enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bulk resume failed: {body}");
    let resume_resp: BulkPipelineScheduleResponse =
        serde_json::from_value(body).expect("bulk resume response");
    assert_eq!(resume_resp.updated.len(), 1);
    assert_eq!(resume_resp.updated[0].id, active_a.id);
    assert!(resume_resp.updated[0].schedule_enabled);
    assert!(resume_resp.updated[0].next_run_at.is_some());
    assert_eq!(resume_resp.skipped.len(), 1);
    assert_eq!(resume_resp.skipped[0].pipeline_id, manual.id);
    assert!(resume_resp.errors.is_empty());

    // Audit entries recorded for pipeline.schedule.bulk_update.
    let (st, audit_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?action=pipeline.schedule.bulk_update",
        Some(&fx.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_val).expect("audit list");
    assert_eq!(audit.entries.len(), 2);
}

#[tokio::test]
async fn list_pipelines_filters_by_name_and_schedule_status() {
    let fx = setup_fixture().await;
    let active = create_test_pipeline(&fx, "Clinical-Nightly", Some("0 2 * * *")).await;
    let paused = create_test_pipeline(&fx, "Clinical-Staging", Some("0 3 * * *")).await;
    let manual = create_test_pipeline(&fx, "Claims-Adhoc", None).await;

    // Pause the staging pipeline.
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", paused.id),
        Some(&fx.operator_tok),
        Some(json!({ "schedule_enabled": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Unfiltered returns all 3.
    let (st, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let all: Vec<Pipeline> = serde_json::from_value(body).expect("all pipelines");
    assert_eq!(all.len(), 3);

    // Case-insensitive q=clinical returns 2.
    let (st, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines?q=clinical",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let q_res: Vec<Pipeline> = serde_json::from_value(body).expect("q pipelines");
    assert_eq!(q_res.len(), 2);

    // schedule_status=active returns only active.
    let (st, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines?schedule_status=active",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let active_res: Vec<Pipeline> = serde_json::from_value(body).expect("active pipelines");
    assert_eq!(active_res.len(), 1);
    assert_eq!(active_res[0].id, active.id);

    // schedule_status=paused returns only paused.
    let (st, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines?schedule_status=paused",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let paused_res: Vec<Pipeline> = serde_json::from_value(body).expect("paused pipelines");
    assert_eq!(paused_res.len(), 1);
    assert_eq!(paused_res[0].id, paused.id);

    // schedule_status=manual returns only manual.
    let (st, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines?schedule_status=manual",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let manual_res: Vec<Pipeline> = serde_json::from_value(body).expect("manual pipelines");
    assert_eq!(manual_res.len(), 1);
    assert_eq!(manual_res[0].id, manual.id);

    // Combined q=clinical&schedule_status=paused returns only paused.
    let (st, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines?q=CLINICAL&schedule_status=paused",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let combined: Vec<Pipeline> = serde_json::from_value(body).expect("combined pipelines");
    assert_eq!(combined.len(), 1);
    assert_eq!(combined[0].id, paused.id);
}

async fn setup_binding_validation_extras(fx: &TestFixture) -> (Uuid, Uuid, Uuid) {
    // Draft (unapproved) v2 on the active policy.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{}/versions", fx.policy_id),
        Some(&fx.operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [{ "column": "PatientId", "action": "keep", "classification": "public" }],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Archived policy.
    let (st, archived_pol) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "archived-binding-policy",
            "description": "Synthetic archived policy for binding validation tests",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let archived_policy_id: Uuid =
        serde_json::from_value(archived_pol["id"].clone()).expect("archived_policy_id");
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{archived_policy_id}/archive"),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Secondary connection and sink to test binding mismatch errors.
    let (st, other_conn) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "synth-mssql-other",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic-other.bak" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let other_connection_id: Uuid =
        serde_json::from_value(other_conn["id"].clone()).expect("other_connection_id");

    let (st, other_sink) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "synth-ch-other",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_other_db" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let other_sink_id: Uuid =
        serde_json::from_value(other_sink["id"].clone()).expect("other_sink_id");

    (archived_policy_id, other_connection_id, other_sink_id)
}

#[tokio::test]
async fn create_pipeline_enforces_binding_validation_order_and_errors() {
    let fx = setup_fixture().await;
    let (archived_policy_id, other_connection_id, other_sink_id) =
        setup_binding_validation_extras(&fx).await;
    let missing_id = Uuid::new_v4();

    let cases: Vec<(Value, StatusCode, &str)> = vec![
        // Missing connection is checked before missing sink/policy.
        (
            json!({
                "name": "missing-conn",
                "connection_id": missing_id,
                "sink_id": missing_id,
                "policy_id": missing_id,
                "policy_version": 1,
                "target_mode": "raw"
            }),
            StatusCode::NOT_FOUND,
            "connection",
        ),
        // Missing sink is checked before missing policy.
        (
            json!({
                "name": "missing-sink",
                "connection_id": fx.connection_id,
                "sink_id": missing_id,
                "policy_id": missing_id,
                "policy_version": 1,
                "target_mode": "raw"
            }),
            StatusCode::NOT_FOUND,
            "sink",
        ),
        // Missing policy.
        (
            json!({
                "name": "missing-policy",
                "connection_id": fx.connection_id,
                "sink_id": fx.sink_id,
                "policy_id": missing_id,
                "policy_version": 1,
                "target_mode": "raw"
            }),
            StatusCode::NOT_FOUND,
            "policy",
        ),
        // Archived policy is checked before missing policy version.
        (
            json!({
                "name": "archived-policy",
                "connection_id": fx.connection_id,
                "sink_id": fx.sink_id,
                "policy_id": archived_policy_id,
                "policy_version": 99,
                "target_mode": "raw"
            }),
            StatusCode::CONFLICT,
            "archived policy",
        ),
        // Missing policy version.
        (
            json!({
                "name": "missing-version",
                "connection_id": fx.connection_id,
                "sink_id": fx.sink_id,
                "policy_id": fx.policy_id,
                "policy_version": 99,
                "target_mode": "raw"
            }),
            StatusCode::NOT_FOUND,
            "policy_version",
        ),
        // Unapproved (draft) policy version.
        (
            json!({
                "name": "unapproved-version",
                "connection_id": fx.connection_id,
                "sink_id": fx.sink_id,
                "policy_id": fx.policy_id,
                "policy_version": 2,
                "target_mode": "raw"
            }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "approved policy version",
        ),
        // Binding mismatch: connection_id, sink_id, and target_mode.
        (
            json!({
                "name": "mismatch-conn",
                "connection_id": other_connection_id,
                "sink_id": fx.sink_id,
                "policy_id": fx.policy_id,
                "policy_version": 1,
                "target_mode": "raw"
            }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "does not match policy",
        ),
        (
            json!({
                "name": "mismatch-sink",
                "connection_id": fx.connection_id,
                "sink_id": other_sink_id,
                "policy_id": fx.policy_id,
                "policy_version": 1,
                "target_mode": "raw"
            }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "does not match policy",
        ),
        (
            json!({
                "name": "mismatch-mode",
                "connection_id": fx.connection_id,
                "sink_id": fx.sink_id,
                "policy_id": fx.policy_id,
                "policy_version": 1,
                "target_mode": "lake"
            }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "does not match policy",
        ),
    ];

    for (payload, expected_status, expected_msg) in cases {
        let (st, body) = send_json(
            &fx.app,
            Method::POST,
            "/api/pipelines",
            Some(&fx.operator_tok),
            Some(payload),
        )
        .await;
        assert_eq!(st, expected_status, "unexpected response: {body}");
        let msg = body["error"]["message"].as_str().unwrap_or_default();
        assert!(
            msg.contains(expected_msg),
            "expected message containing `{expected_msg}`, got `{msg}`"
        );
    }
}

#[tokio::test]
async fn update_pipeline_enforces_binding_validation_order_and_errors() {
    let fx = setup_fixture().await;
    let pipeline = create_test_pipeline(&fx, "update-binding-target", None).await;
    let (archived_policy_id, other_connection_id, other_sink_id) =
        setup_binding_validation_extras(&fx).await;
    let missing_id = Uuid::new_v4();
    let url = format!("/api/pipelines/{}", pipeline.id);

    let cases: Vec<(Value, StatusCode, &str)> = vec![
        // Missing connection is checked before missing sink/policy.
        (
            json!({
                "connection_id": missing_id,
                "sink_id": missing_id,
                "policy_id": missing_id
            }),
            StatusCode::NOT_FOUND,
            "connection",
        ),
        // Missing sink is checked before missing policy.
        (
            json!({
                "sink_id": missing_id,
                "policy_id": missing_id
            }),
            StatusCode::NOT_FOUND,
            "sink",
        ),
        // Missing policy.
        (
            json!({ "policy_id": missing_id }),
            StatusCode::NOT_FOUND,
            "policy",
        ),
        // Archived policy is checked before missing policy version.
        (
            json!({
                "policy_id": archived_policy_id,
                "policy_version": 99
            }),
            StatusCode::CONFLICT,
            "archived policy",
        ),
        // Missing policy version.
        (
            json!({ "policy_version": 99 }),
            StatusCode::NOT_FOUND,
            "policy_version",
        ),
        // Unapproved (draft) policy version.
        (
            json!({ "policy_version": 2 }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "approved policy version",
        ),
        // Binding mismatches.
        (
            json!({ "connection_id": other_connection_id }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "does not match policy",
        ),
        (
            json!({ "sink_id": other_sink_id }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "does not match policy",
        ),
        (
            json!({ "target_mode": "lake" }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "does not match policy",
        ),
    ];

    for (payload, expected_status, expected_msg) in cases {
        let (st, body) = send_json(
            &fx.app,
            Method::PATCH,
            &url,
            Some(&fx.operator_tok),
            Some(payload),
        )
        .await;
        assert_eq!(st, expected_status, "unexpected response: {body}");
        let msg = body["error"]["message"].as_str().unwrap_or_default();
        assert!(
            msg.contains(expected_msg),
            "expected message containing `{expected_msg}`, got `{msg}`"
        );
    }
}

#[tokio::test]
async fn update_pipeline_supports_optional_drift_policy_and_audits_it() {
    let fx = setup_fixture().await;
    let pipe = create_test_pipeline(&fx, "drift-edit-pipe", None).await;
    // Lower-env policy defaults to block_breaking.
    assert_eq!(pipe.drift_policy, DriftPolicy::BlockBreaking);

    // 1. Omitting drift_policy preserves the existing drift_policy.
    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "name": "drift-edit-pipe-renamed" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "omitted drift_policy patch: {body}");
    let preserved: Pipeline = serde_json::from_value(body).expect("preserved pipeline");
    assert_eq!(preserved.name, "drift-edit-pipe-renamed");
    assert_eq!(preserved.drift_policy, DriftPolicy::BlockBreaking);

    // 2. Providing drift_policy updates it in place and records it in audit metadata.
    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "drift_policy": "block_all" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "drift_policy update patch: {body}");
    let updated: Pipeline = serde_json::from_value(body).expect("updated pipeline");
    assert_eq!(updated.drift_policy, DriftPolicy::BlockAll);

    let (st, audit_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/audit?action=pipeline.update&resource_id={}", pipe.id),
        Some(&fx.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "audit query: {audit_body}");
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit list");
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.metadata.get("drift_policy").and_then(Value::as_str) == Some("block_all")),
        "expected pipeline.update audit entry with drift_policy=block_all, got: {:?}",
        audit.entries
    );

    // 3. Updating drift_policy back to warn also succeeds.
    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "drift_policy": "warn" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "drift_policy warn patch: {body}");
    let warned: Pipeline = serde_json::from_value(body).expect("warned pipeline");
    assert_eq!(warned.drift_policy, DriftPolicy::Warn);

    // 4. Mismatched target_mode still fails with 422 Unprocessable Entity.
    let (st, err_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "target_mode": "lake" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "mismatched target_mode should fail with 422: {err_body}"
    );
}

#[tokio::test]
async fn create_and_update_pipeline_reject_unsafe_post_job_scripts() {
    let fx = setup_fixture().await;

    // Create a dedicated Iceberg sink + approved policy so DuckDB/general post-commit SQL
    // validation is exercised independently of ClickHouse's stricter maintenance-only allowlist.
    let (st, ice_sink) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "synth-iceberg-post-job",
            "kind": "iceberg",
            "object_store_url": "file:///tmp/synthetic-iceberg-warehouse",
            "config": {}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create iceberg sink: {ice_sink}");
    let iceberg_sink_id: Uuid =
        serde_json::from_value(ice_sink["id"].clone()).expect("iceberg sink_id");

    let (st, ice_pol) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "synth-iceberg-post-job-policy",
            "description": "Synthetic policy for Iceberg post-job SQL validation",
            "connection_id": fx.connection_id,
            "sink_id": iceberg_sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create iceberg policy: {ice_pol}");
    let iceberg_policy_id: Uuid =
        serde_json::from_value(ice_pol["id"].clone()).expect("iceberg policy_id");

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{iceberg_policy_id}/versions"),
        Some(&fx.operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        { "column": "PatientId", "action": "keep", "classification": "public" },
                        { "column": "Mrn", "action": "drop", "classification": "phi.direct" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{iceberg_policy_id}/versions/1/submit"),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{iceberg_policy_id}/versions/1/approve"),
        Some(&fx.approver_tok),
        Some(json!({ "comment": "Approved for synthetic tests" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let unsafe_scripts = [
        ".shell touch /tmp/marker\nSELECT 1;",
        "  .system id",
        ".read /etc/passwd",
        "COPY (SELECT 1) TO '/tmp/out.csv';",
        "INSTALL httpfs;",
        "LOAD httpfs;",
        "SET enable_external_access = true;",
        "PRAGMA database_list;",
        "ATTACH '/tmp/evil.db' AS evil;",
        "EXPORT DATABASE '/tmp/dump';",
    ];

    for (idx, sql) in unsafe_scripts.iter().enumerate() {
        let (st, body) = send_json(
            &fx.app,
            Method::POST,
            "/api/pipelines",
            Some(&fx.operator_tok),
            Some(json!({
                "name": format!("unsafe-create-pipe-{idx}"),
                "connection_id": fx.connection_id,
                "sink_id": iceberg_sink_id,
                "policy_id": iceberg_policy_id,
                "policy_version": 1,
                "target_mode": "raw",
                "post_job_scripts": [{
                    "name": "bad-script",
                    "sql": sql,
                    "enabled": true,
                    "timeout_secs": 30,
                    "on_failure": "fail_run"
                }]
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "POST /api/pipelines must reject unsafe SQL `{sql}`: {body}"
        );
        assert_eq!(body["error"]["code"], "validation_error");
    }

    // Legitimate read-only validation queries succeed on POST /api/pipelines for Iceberg/DuckDB.
    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "safe-post-job-pipe",
            "connection_id": fx.connection_id,
            "sink_id": iceberg_sink_id,
            "policy_id": iceberg_policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "post_job_scripts": [
                {
                    "name": "check-count",
                    "sql": "SELECT count(*) FROM dbo_orders;",
                    "enabled": true,
                    "timeout_secs": 30,
                    "on_failure": "fail_run"
                },
                {
                    "name": "inspect-schema",
                    "sql": "WITH s AS (SELECT 1 AS ok) SELECT * FROM s;",
                    "enabled": true,
                    "timeout_secs": 30,
                    "on_failure": "warn_continue"
                }
            ]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "valid read-only post-job scripts should succeed: {created_body}"
    );
    let pipeline: Pipeline = serde_json::from_value(created_body).expect("created pipeline");

    // PATCH /api/pipelines/{id} must also reject unsafe SQL scripts.
    for sql in unsafe_scripts {
        let (st, body) = send_json(
            &fx.app,
            Method::PATCH,
            &format!("/api/pipelines/{}", pipeline.id),
            Some(&fx.operator_tok),
            Some(json!({
                "post_job_scripts": [{
                    "name": "bad-patch-script",
                    "sql": sql,
                    "enabled": true,
                    "timeout_secs": 30,
                    "on_failure": "fail_run"
                }]
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "PATCH /api/pipelines/{{id}} must reject unsafe SQL `{sql}`: {body}"
        );
        assert_eq!(body["error"]["code"], "validation_error");
    }
}

#[tokio::test]
async fn clickhouse_post_job_scripts_http_rejects_dangerous_sql_and_allows_maintenance() {
    let fx = setup_fixture().await;

    // 1. POST /api/pipelines as operator (pipelines:manage) with destructive DDL + url() must be
    //    rejected with HTTP 422 instead of HTTP 201.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ch-sqli-http-reject",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "post_job_scripts": [{
                "name": "Exploit attempt",
                "sql": "SELECT 'unbak_clickhouse_marker'; DROP TABLE IF EXISTS unbak_nonexistent_marker_tbl; SELECT * FROM url('http://127.0.0.1:1/unbak-marker', 'RawBLOB');",
                "enabled": true,
                "timeout_secs": 60,
                "on_failure": "fail_run"
            }]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "dangerous ClickHouse post-job SQL must be rejected with 422: {body}"
    );

    // 2. Cross-database maintenance statement must also be rejected with HTTP 422.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ch-cross-db-http-reject",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "post_job_scripts": [{
                "name": "Cross-db refresh",
                "sql": "SYSTEM REFRESH VIEW other_db.mv_orders;",
                "enabled": true,
                "timeout_secs": 60,
                "on_failure": "fail_run"
            }]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "cross-database ClickHouse post-job SQL must be rejected with 422: {body}"
    );

    // 3. Valid allowlisted ClickHouse maintenance SQL scoped to synth_db succeeds with HTTP 201.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ch-valid-http-post-job",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "post_job_scripts": [{
                "name": "Refresh views",
                "sql": "SYSTEM REFRESH VIEW synth_db.mv_orders;",
                "enabled": true,
                "timeout_secs": 60,
                "on_failure": "fail_run"
            }]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "allowlisted ClickHouse post-job SQL should succeed: {body}"
    );
    let created: Pipeline = serde_json::from_value(body).expect("created pipeline");

    // 4. PATCH /api/pipelines/{id} with dangerous SQL must be rejected with HTTP 422.
    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", created.id),
        Some(&fx.operator_tok),
        Some(json!({
            "post_job_scripts": [{
                "name": "Exfil attempt",
                "sql": "SELECT * FROM s3('https://example.invalid/data.parquet');",
                "enabled": true,
                "timeout_secs": 60,
                "on_failure": "fail_run"
            }]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "PATCH with external table function must be rejected with 422: {body}"
    );
}

#[tokio::test]
async fn destination_naming_persists_defaults_validates_and_clones() {
    let fx = setup_fixture().await;

    // 1. ClickHouse sink defaults to destination_defined when omitted.
    let (st, ch_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ch-default-naming",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ch default: {ch_body}");
    let ch_pipe: Pipeline = serde_json::from_value(ch_body).expect("ch default pipeline");
    assert_eq!(
        ch_pipe.destination_namespace_mode,
        DestinationNamespaceMode::DestinationDefined
    );
    assert_eq!(ch_pipe.destination_namespace_format, None);
    assert_eq!(ch_pipe.destination_table_prefix, None);

    // 2. Iceberg sink defaults to source_defined when omitted.
    let (st, iceberg_sink_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "iceberg-naming-sink",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-bucket/warehouse",
            "config": { "namespace": "lake_default" }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create iceberg sink: {iceberg_sink_body}"
    );
    let iceberg_sink_id: Uuid =
        serde_json::from_value(iceberg_sink_body["id"].clone()).expect("iceberg sink id");

    let (st, ice_policy_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "iceberg-naming-policy",
            "description": "Synthetic policy for Iceberg destination naming default test",
            "environment": "lower-env",
            "connection_id": fx.connection_id,
            "sink_id": iceberg_sink_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create iceberg policy: {ice_policy_body}"
    );
    let ice_policy_id: Uuid =
        serde_json::from_value(ice_policy_body["id"].clone()).expect("ice policy id");

    let (st, pv_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{ice_policy_id}/versions"),
        Some(&fx.operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "sales",
                    "table_name": "orders",
                    "columns": [{ "column": "id", "action": "keep", "classification": "public" }],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create ice policy version: {pv_body}"
    );
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{ice_policy_id}/versions/1/submit"),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{ice_policy_id}/versions/1/approve"),
        Some(&fx.approver_tok),
        Some(json!({ "decision": "approve", "comment": "approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, ice_pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "iceberg-default-naming",
            "connection_id": fx.connection_id,
            "sink_id": iceberg_sink_id,
            "policy_id": ice_policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create iceberg pipeline: {ice_pipe_body}"
    );
    let ice_pipe: Pipeline = serde_json::from_value(ice_pipe_body).expect("iceberg pipeline");
    assert_eq!(
        ice_pipe.destination_namespace_mode,
        DestinationNamespaceMode::SourceDefined
    );

    // 3. Create pipeline with custom namespace template + table prefix.
    let (st, custom_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ch-custom-naming",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_namespace_mode": "custom",
            "destination_namespace_format": "analytics_${SOURCE_NAMESPACE}",
            "destination_table_prefix": "stg_"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create custom pipeline: {custom_body}"
    );
    let custom_pipe: Pipeline = serde_json::from_value(custom_body).expect("custom pipeline");
    assert_eq!(
        custom_pipe.destination_namespace_mode,
        DestinationNamespaceMode::Custom
    );
    assert_eq!(
        custom_pipe.destination_namespace_format.as_deref(),
        Some("analytics_${SOURCE_NAMESPACE}")
    );
    assert_eq!(
        custom_pipe.destination_table_prefix.as_deref(),
        Some("stg_")
    );

    // 4. Clone inherits namespace mode/format by default, and accepts prefix override to avoid sink target collision.
    let (st, cloned_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", custom_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "ch-custom-naming-clone",
            "destination_table_prefix": "stg_clone_"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "clone pipeline: {cloned_body}");
    let cloned: Pipeline = serde_json::from_value(cloned_body).expect("cloned pipeline");
    assert_eq!(
        cloned.destination_namespace_mode,
        DestinationNamespaceMode::Custom
    );
    assert_eq!(
        cloned.destination_namespace_format.as_deref(),
        Some("analytics_${SOURCE_NAMESPACE}")
    );
    assert_eq!(
        cloned.destination_table_prefix.as_deref(),
        Some("stg_clone_")
    );

    // 5. Invalid SQL/path characters and oversized resolved names fail with HTTP 400.
    let oversized_prefix = "p".repeat(250);
    let invalid_payloads = vec![
        json!({
            "name": "bad-traversal",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_namespace_mode": "custom",
            "destination_namespace_format": "../etc"
        }),
        json!({
            "name": "bad-sql-chars",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_namespace_mode": "custom",
            "destination_namespace_format": "analytics; DROP TABLE x"
        }),
        json!({
            "name": "bad-missing-format",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_namespace_mode": "custom"
        }),
        json!({
            "name": "bad-oversized-table",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_table_prefix": oversized_prefix
        }),
    ];

    for payload in invalid_payloads {
        let (st, err_body) = send_json(
            &fx.app,
            Method::POST,
            "/api/pipelines",
            Some(&fx.operator_tok),
            Some(payload),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::BAD_REQUEST,
            "expected HTTP 400 for invalid destination naming: {err_body}"
        );
    }
}

#[tokio::test]
async fn destination_naming_blocks_active_run_edits_and_snapshots_run_targets() {
    let fx = setup_fixture().await;

    let (st, pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "snapshot-naming-pipe",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_namespace_mode": "custom",
            "destination_namespace_format": "audit_${SOURCE_NAMESPACE}",
            "destination_table_prefix": "v1_"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipeline: {pipe_body}");
    let pipe: Pipeline = serde_json::from_value(pipe_body).expect("pipeline");

    // Start a run and verify destination_targets are snapshotted at run start.
    let (st, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "start run: {run_body}");
    let run: Run = serde_json::from_value(run_body).expect("run");
    assert_eq!(
        run.destination_namespace_mode,
        Some(DestinationNamespaceMode::Custom)
    );
    assert_eq!(
        run.destination_namespace_format.as_deref(),
        Some("audit_${SOURCE_NAMESPACE}")
    );
    assert_eq!(run.destination_table_prefix.as_deref(), Some("v1_"));
    assert!(
        !run.destination_targets.is_empty(),
        "expected non-empty destination_targets snapshot"
    );
    let initial_targets = run.destination_targets.clone();
    assert!(
        initial_targets
            .iter()
            .all(|t| t.destination_namespace.starts_with("audit_")
                && t.destination_table.starts_with("v1_")),
        "unexpected snapshotted targets: {initial_targets:?}"
    );

    // Editing pipeline destination naming while run is active fails with HTTP 409 Conflict.
    let (st, conflict_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "destination_namespace_format": "v2_${SOURCE_NAMESPACE}",
            "destination_table_prefix": "v2_"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "active run must block naming edits: {conflict_body}"
    );

    // Abort the run so the pipeline becomes idle, then edit naming.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/runs/{}/abort", run.id),
        Some(&fx.operator_tok),
        Some(json!({ "reason": "test cleanup" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, updated_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "destination_namespace_format": "v2_${SOURCE_NAMESPACE}",
            "destination_table_prefix": "v2_"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "idle pipeline naming edit: {updated_body}"
    );
    let updated: Pipeline = serde_json::from_value(updated_body).expect("updated pipeline");
    assert_eq!(
        updated.destination_namespace_format.as_deref(),
        Some("v2_${SOURCE_NAMESPACE}")
    );
    assert_eq!(updated.destination_table_prefix.as_deref(), Some("v2_"));

    // Historical run still reports the original snapshotted destination_targets.
    let (st, hist_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "fetch historical run: {hist_body}");
    let hist_run: Run = serde_json::from_value(hist_body).expect("historical run");
    assert_eq!(hist_run.destination_targets, initial_targets);
    assert_eq!(hist_run.destination_table_prefix.as_deref(), Some("v1_"));
}

#[tokio::test]
async fn start_run_selected_tables_filters_planning_targets_keys_and_validates() {
    let fx = setup_fixture().await;

    // Create a two-table policy where each table references a distinct encryption key.
    let (st, policy_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "selective-run-policy",
            "description": "Synthetic two-table policy for selective run tests",
            "environment": "lower-env",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {policy_body}");
    let policy_id = policy_body["id"].as_str().expect("policy id");

    let (st, ver_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&fx.operator_tok),
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "public",
                        "table_name": "orders",
                        "columns": [
                            { "column": "id", "action": "keep", "classification": "public" },
                            { "column": "customer_email", "action": "tokenize", "classification": "phi.direct", "key_name": "orders-key" }
                        ],
                        "row_rules": []
                    },
                    {
                        "schema_name": "public",
                        "table_name": "payments",
                        "columns": [
                            { "column": "id", "action": "keep", "classification": "public" },
                            { "column": "card_token", "action": "tokenize", "classification": "phi.direct", "key_name": "payments-key" }
                        ],
                        "row_rules": []
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create version: {ver_body}");

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&fx.approver_tok),
        Some(json!({ "comment": "approve for selective run test" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "selective-run-pipeline",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipeline: {pipe_body}");
    let pipe: Pipeline = serde_json::from_value(pipe_body).expect("pipeline");

    // 1. Reject empty selected_tables with HTTP 400.
    let (st, empty_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "selected_tables": [] })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "empty selected_tables should return 400: {empty_body}"
    );

    // 2. Reject duplicate entries with HTTP 400.
    let (st, dup_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "selected_tables": ["public.orders", "public.orders"] })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "duplicate selected_tables should return 400: {dup_body}"
    );

    // 3. Reject unknown table names with HTTP 400.
    let (st, unknown_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "selected_tables": ["public.does_not_exist"] })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "unknown table in selected_tables should return 400: {unknown_body}"
    );

    // 4. Selective run plans partitions, destination targets, and key_versions only for public.orders.
    let (st, selective_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "partition_count": 3,
            "selected_tables": ["public.orders"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "selective run should succeed: {selective_body}"
    );
    let selective_run: Run = serde_json::from_value(selective_body).expect("selective run");
    assert_eq!(
        selective_run.selected_tables,
        Some(vec!["public.orders".to_owned()])
    );
    assert_eq!(selective_run.policy_tables_total, Some(2));
    assert_eq!(selective_run.partitions.len(), 3);
    assert!(
        selective_run
            .partitions
            .iter()
            .all(|p| p.table_schema == "public" && p.table_name == "orders"),
        "expected only public.orders partitions: {:?}",
        selective_run.partitions
    );
    assert_eq!(selective_run.destination_targets.len(), 1);
    assert_eq!(selective_run.destination_targets[0].source_table, "orders");
    assert!(selective_run.key_versions.contains_key("orders-key"));
    assert!(!selective_run.key_versions.contains_key("payments-key"));

    // Verify run.start audit metadata records selected_tables and policy_tables_total.
    let (st, audit_body) = send_json(
        &fx.app,
        Method::GET,
        &format!(
            "/api/audit?action=run.start&resource_id={}",
            selective_run.id
        ),
        Some(&fx.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "audit lookup: {audit_body}");
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit response");
    let start_entry = audit
        .entries
        .iter()
        .find(|e| e.resource_id == selective_run.id.to_string())
        .expect("run.start audit entry");
    assert_eq!(
        start_entry.metadata["selected_tables"],
        json!(["public.orders"])
    );
    assert_eq!(start_entry.metadata["policy_tables_total"], json!(2));

    // 5. Omitting selected_tables preserves full-pipeline execution across all tables.
    let (st, full_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "full run should succeed: {full_body}"
    );
    let full_run: Run = serde_json::from_value(full_body).expect("full run");
    assert_eq!(full_run.selected_tables, None);
    assert_eq!(full_run.policy_tables_total, Some(2));
    assert_eq!(full_run.partitions.len(), 4);
    assert_eq!(full_run.destination_targets.len(), 2);
    assert!(full_run.key_versions.contains_key("orders-key"));
    assert!(full_run.key_versions.contains_key("payments-key"));
}

#[tokio::test]
async fn pipeline_export_and_import_round_trip_create_update_and_rbac() {
    let fx = setup_fixture().await;
    let mut rx = fx.events.subscribe();

    // 1. Create a workspace tag and a pipeline with schedule, naming, and retry settings.
    let (st, tag_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.operator_tok),
        Some(json!({ "name": "prod-backup", "color": "emerald" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create tag: {tag_body}");
    let tag_id = Uuid::parse_str(tag_body["id"].as_str().expect("tag id")).expect("uuid");

    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "orders-export-source",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "drift_policy": "block_breaking",
            "pre_run_freshness_check_enabled": true,
            "pre_run_freshness_limit_secs": 1200,
            "schedule_cron": "0 2 * * *",
            "schedule_timezone": "UTC",
            "retry_max_attempts": 7,
            "retry_initial_delay_secs": 15,
            "retry_max_delay_secs": 450,
            "retry_backoff_multiplier": 2.5,
            "destination_namespace_mode": "custom",
            "destination_namespace_format": "analytics_${SOURCE_NAMESPACE}",
            "destination_table_prefix": "stg_",
            "tag_ids": [tag_id]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipeline: {created_body}");
    let source: Pipeline = serde_json::from_value(created_body).expect("source pipeline");

    // Enable schedule and customize failure thresholds on the source pipeline.
    let (st, sched_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "schedule_enabled": true,
            "failure_warning_count": 3,
            "failure_warning_window_hours": 48,
            "failure_auto_disable_count": 6,
            "failure_auto_disable_window_hours": 120
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "enable schedule: {sched_body}");

    // 2. Viewer (catalog:read without pipelines:manage) can export.
    let (st, export_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", source.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "viewer export: {export_body}");
    assert_eq!(export_body["export_version"], json!("1"));
    assert_eq!(
        export_body["pipeline"]["name"],
        json!("orders-export-source")
    );
    assert_eq!(export_body["pipeline"]["schedule_enabled"], json!(true));
    assert_eq!(export_body["pipeline"]["failure_warning_count"], json!(3));
    assert_eq!(
        export_body["pipeline"]["failure_auto_disable_count"],
        json!(6)
    );
    assert_eq!(export_body["pipeline"]["retry_max_attempts"], json!(7));
    assert_eq!(
        export_body["pipeline"]["destination_table_prefix"],
        json!("stg_")
    );
    assert!(
        export_body["references"]["connection_name"]
            .as_str()
            .is_some()
    );
    assert!(export_body["references"]["sink_name"].as_str().is_some());
    assert!(export_body["references"]["policy_name"].as_str().is_some());
    assert_eq!(
        export_body["references"]["tags"].as_array().map(Vec::len),
        Some(1)
    );
    // Ephemeral runtime fields must be omitted.
    let pipe_obj = export_body["pipeline"]
        .as_object()
        .expect("pipeline object");
    for ephemeral in [
        "id",
        "created_by",
        "created_at",
        "next_run_at",
        "last_scheduled_at",
        "consecutive_failures",
        "first_failure_at",
        "auto_disabled_at",
    ] {
        assert!(
            !pipe_obj.contains_key(ephemeral),
            "exported pipeline must omit ephemeral field `{ephemeral}`"
        );
    }
    let exported: PipelineExport =
        serde_json::from_value(export_body.clone()).expect("deserialize PipelineExport");
    assert_eq!(exported.export_version, "1");

    // Unauthenticated export returns 401; unknown pipeline returns 404.
    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", source.id),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", Uuid::new_v4()),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 3. Viewer cannot import (403 Forbidden).
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.viewer_tok),
        Some(json!({
            "mode": "create",
            "export": export_body,
            "overrides": { "name": "viewer-should-fail" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Drain earlier events before asserting import events.
    while rx.try_recv().is_ok() {}

    // 4. Operator imports in create mode (distinct custom namespace so targets do not collide)
    //    — schedule must default to paused despite export having schedule_enabled: true.
    let mut paused_export = export_body.clone();
    paused_export["pipeline"]["destination_namespace_format"] =
        json!("analytics_paused_${SOURCE_NAMESPACE}");

    let (st, imported_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": paused_export,
            "overrides": { "name": "orders-imported-paused" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "import create: {imported_body}");
    let imported: Pipeline = serde_json::from_value(imported_body).expect("imported pipeline");
    assert_ne!(imported.id, source.id);
    assert_eq!(imported.name, "orders-imported-paused");
    assert_eq!(imported.schedule_cron.as_deref(), Some("0 2 * * *"));
    assert!(
        !imported.schedule_enabled,
        "imported schedule must stay paused by default"
    );
    assert!(imported.next_run_at.is_none());
    assert_eq!(imported.failure_warning_count, Some(3));
    assert_eq!(imported.failure_auto_disable_count, Some(6));
    assert_eq!(imported.retry_max_attempts, 7);
    assert_eq!(imported.destination_table_prefix.as_deref(), Some("stg_"));
    assert_eq!(imported.tags.len(), 1);
    assert_eq!(imported.tags[0].id, tag_id);

    let ev = rx.try_recv().expect("PipelineCreated event");
    assert_eq!(ev.event.kind, RealtimeEventKind::PipelineCreated);
    assert_eq!(ev.event.resource_id, imported.id.to_string());

    // 5. Operator imports with activate_schedule: true opt-in.
    let mut active_export = export_body.clone();
    active_export["pipeline"]["destination_namespace_format"] =
        json!("analytics_active_${SOURCE_NAMESPACE}");
    let (st, active_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": active_export,
            "overrides": { "name": "orders-imported-active", "tag_ids": [] },
            "activate_schedule": true
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "import create active: {active_body}"
    );
    let active_pipe: Pipeline = serde_json::from_value(active_body).expect("active pipeline");
    assert!(active_pipe.schedule_enabled);
    assert!(active_pipe.next_run_at.is_some());
    assert!(active_pipe.tags.is_empty());

    // 6. Modify source pipeline, then restore via import mode: "update".
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "drift_policy": "warn",
            "retry_max_attempts": 2,
            "destination_table_prefix": "edited_"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    while rx.try_recv().is_ok() {}

    let (st, restored_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "update",
            "target_pipeline_id": source.id,
            "export": export_body
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "import update: {restored_body}");
    let restored: Pipeline = serde_json::from_value(restored_body).expect("restored pipeline");
    assert_eq!(restored.id, source.id);
    assert_eq!(restored.drift_policy, DriftPolicy::BlockBreaking);
    assert_eq!(restored.retry_max_attempts, 7);
    assert_eq!(restored.destination_table_prefix.as_deref(), Some("stg_"));
    assert!(
        !restored.schedule_enabled,
        "update import must pause schedule unless activate_schedule is true"
    );

    let ev = rx.try_recv().expect("PipelineUpdated event");
    assert_eq!(ev.event.kind, RealtimeEventKind::PipelineUpdated);
    assert_eq!(ev.event.resource_id, source.id.to_string());

    // 7. Verify pipeline.export and pipeline.import audit events were recorded.
    let (st, export_audit_body) = send_json(
        &fx.app,
        Method::GET,
        &format!(
            "/api/audit?action=pipeline.export&resource_id={}",
            source.id
        ),
        Some(&fx.approver_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "export audit query: {export_audit_body}"
    );
    let export_audit: AuditListResponse =
        serde_json::from_value(export_audit_body).expect("export audit list");
    assert_eq!(
        export_audit.entries.len(),
        1,
        "expected 1 pipeline.export audit entry, got {}",
        export_audit.entries.len()
    );
    assert_eq!(
        export_audit.entries[0]
            .metadata
            .get("export_version")
            .and_then(Value::as_str),
        Some("1")
    );
    assert_eq!(
        export_audit.entries[0]
            .metadata
            .get("name")
            .and_then(Value::as_str),
        Some("orders-export-source")
    );

    let (st, audit_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?action=pipeline.import",
        Some(&fx.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "audit query: {audit_body}");
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit list");
    assert!(
        audit.entries.len() >= 3,
        "expected >= 3 pipeline.import audit entries, got {}",
        audit.entries.len()
    );
}

#[tokio::test]
async fn pipeline_import_validation_errors_and_atomic_rejection() {
    let fx = setup_fixture().await;

    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "valid-baseline",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let baseline: Pipeline = serde_json::from_value(created_body).expect("baseline");

    let (st, export_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", baseline.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 1. Unsupported export_version -> 400.
    let mut bad_ver = export_body.clone();
    bad_ver["export_version"] = json!("99");
    let (st, err) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({ "mode": "create", "export": bad_ver })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "bad export_version: {err}");
    assert_eq!(err["error"]["code"], json!("bad_request"));

    // 2. Unknown field in schema -> 400.
    let mut unknown_field = export_body.clone();
    unknown_field["pipeline"]["unexpected_secret"] = json!("nope");
    let (st, err) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({ "mode": "create", "export": unknown_field })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "unknown field: {err}");
    assert_eq!(err["error"]["code"], json!("bad_request"));

    // 3. Update mode without target_pipeline_id -> 400; create mode with target_pipeline_id -> 400.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({ "mode": "update", "export": export_body })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "target_pipeline_id": baseline.id,
            "export": export_body
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 4. Unapproved draft policy version -> 422.
    let (st, draft_ver_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{}/versions", fx.policy_id),
        Some(&fx.operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        { "column": "PatientId", "action": "keep", "classification": "public" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create draft version: {draft_ver_body}"
    );
    let draft_ver = draft_ver_body["version"].as_u64().expect("version");

    let (st, err) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": export_body,
            "overrides": {
                "name": "should-fail-unapproved",
                "policy_version": draft_ver
            }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "unapproved version: {err}"
    );

    // 5. Missing connection_id -> 404.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": export_body,
            "overrides": {
                "name": "should-fail-missing-conn",
                "connection_id": Uuid::new_v4()
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 6. Oversized payload (> 1 MiB) -> 413 Payload Too Large.
    let mut oversized = export_body.clone();
    oversized["pipeline"]["name"] = json!("a".repeat(1024 * 1024 + 64));
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({ "mode": "create", "export": oversized })),
    )
    .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);

    // 7. Verify no partial pipelines were created.
    let (st, list_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines",
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let pipelines: Vec<Pipeline> = serde_json::from_value(list_body).expect("pipelines");
    assert_eq!(pipelines.len(), 1);
    assert_eq!(pipelines[0].id, baseline.id);
}

#[tokio::test]
async fn pipeline_export_import_preserves_multi_schedules_and_enforces_paused_update() {
    let fx = setup_fixture().await;

    // 1. Create source pipeline and configure 3 labeled schedules.
    let (st, created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "multi-schedule-source",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create source: {created_body}");
    let source: Pipeline = serde_json::from_value(created_body).expect("source pipeline");

    let (st, sched_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}/schedule", source.id),
        Some(&fx.operator_tok),
        Some(json!({
            "schedules": [
                {
                    "label": "Weekday hourly",
                    "cron": "0 * * * 1-5",
                    "timezone": "America/New_York",
                    "enabled": true
                },
                {
                    "label": "Weekend full refresh",
                    "cron": "0 3 * * 6,0",
                    "timezone": "UTC",
                    "enabled": true
                },
                {
                    "label": "Month-end audit",
                    "cron": "30 23 28 * *",
                    "timezone": "Europe/London",
                    "enabled": false
                }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "set multi-schedules: {sched_body}");

    // 2. Export v1 JSON and verify all 3 labeled schedules are present.
    let (st, export_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", source.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "export multi-schedule: {export_body}");
    assert_eq!(export_body["export_version"], json!("1"));
    let exported_schedules = export_body["pipeline"]["schedules"]
        .as_array()
        .expect("pipeline.schedules array");
    assert_eq!(exported_schedules.len(), 3);
    assert_eq!(exported_schedules[0]["label"], json!("Weekday hourly"));
    assert_eq!(exported_schedules[0]["cron"], json!("0 * * * 1-5"));
    assert_eq!(exported_schedules[0]["timezone"], json!("America/New_York"));
    assert_eq!(exported_schedules[0]["enabled"], json!(true));
    assert_eq!(
        exported_schedules[1]["label"],
        json!("Weekend full refresh")
    );
    assert_eq!(exported_schedules[1]["cron"], json!("0 3 * * 6,0"));
    assert_eq!(exported_schedules[1]["timezone"], json!("UTC"));
    assert_eq!(exported_schedules[1]["enabled"], json!(true));
    assert_eq!(exported_schedules[2]["label"], json!("Month-end audit"));
    assert_eq!(exported_schedules[2]["cron"], json!("30 23 28 * *"));
    assert_eq!(exported_schedules[2]["timezone"], json!("Europe/London"));
    assert_eq!(exported_schedules[2]["enabled"], json!(false));

    // 3. Re-import in create mode with activate_schedule: true preserves all 3 schedules, labels, and enabled flags.
    let mut create_export_body = export_body.clone();
    create_export_body["pipeline"]["destination_table_prefix"] = json!("reimp_active_");
    let (st, active_created_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": create_export_body,
            "overrides": { "name": "multi-schedule-reimported-active" },
            "activate_schedule": true
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "import create active: {active_created_body}"
    );
    let active_created: Pipeline =
        serde_json::from_value(active_created_body).expect("active created pipeline");
    assert!(active_created.schedule_enabled);
    assert_eq!(active_created.schedules.len(), 3);
    assert_eq!(
        active_created.schedules[0].label.as_deref(),
        Some("Weekday hourly")
    );
    assert!(active_created.schedules[0].enabled);
    assert!(active_created.schedules[0].next_run_at.is_some());
    assert_eq!(
        active_created.schedules[1].label.as_deref(),
        Some("Weekend full refresh")
    );
    assert!(active_created.schedules[1].enabled);
    assert!(active_created.schedules[1].next_run_at.is_some());
    assert_eq!(
        active_created.schedules[2].label.as_deref(),
        Some("Month-end audit")
    );
    assert!(!active_created.schedules[2].enabled);
    assert!(active_created.schedules[2].next_run_at.is_none());

    // 4. Import in update mode with activate_schedule: false against an active multi-schedule pipeline
    //    must disable EVERY schedule entry and return no duplicate-schedule error.
    let (st, paused_update_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "update",
            "target_pipeline_id": source.id,
            "export": export_body,
            "activate_schedule": false
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "import update paused: {paused_update_body}"
    );
    let paused_updated: Pipeline =
        serde_json::from_value(paused_update_body).expect("paused updated pipeline");
    assert!(!paused_updated.schedule_enabled);
    assert!(paused_updated.next_run_at.is_none());
    assert_eq!(paused_updated.schedules.len(), 3);
    for entry in &paused_updated.schedules {
        assert!(
            !entry.enabled,
            "every schedule entry must be disabled when activate_schedule is false"
        );
        assert!(entry.next_run_at.is_none());
    }

    // 5. Legacy v1 bundle (omitting `schedules`) succeeds in both create and update modes
    //    and clears orphan secondary schedules on update.
    let mut legacy_export = export_body.clone();
    legacy_export["pipeline"]
        .as_object_mut()
        .expect("pipeline obj")
        .remove("schedules");
    legacy_export["pipeline"]["schedule_cron"] = json!("0 4 * * *");
    legacy_export["pipeline"]["schedule_timezone"] = json!("UTC");
    legacy_export["pipeline"]["schedule_enabled"] = json!(true);

    let mut legacy_create_export = legacy_export.clone();
    legacy_create_export["pipeline"]["destination_table_prefix"] = json!("legacy_v1_");
    let (st, legacy_create_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": legacy_create_export,
            "overrides": { "name": "legacy-v1-created" },
            "activate_schedule": false
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "legacy create: {legacy_create_body}"
    );
    let legacy_created: Pipeline =
        serde_json::from_value(legacy_create_body).expect("legacy created");
    assert_eq!(legacy_created.schedules.len(), 1);
    assert_eq!(legacy_created.schedules[0].cron, "0 4 * * *");
    assert!(!legacy_created.schedule_enabled);
    assert!(!legacy_created.schedules[0].enabled);

    let mut legacy_update_export = legacy_export.clone();
    legacy_update_export["pipeline"]["destination_table_prefix"] = json!("reimp_active_");
    let (st, legacy_update_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "update",
            "target_pipeline_id": active_created.id,
            "export": legacy_update_export,
            "overrides": { "name": "multi-schedule-reimported-active" },
            "activate_schedule": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "legacy update: {legacy_update_body}");
    let legacy_updated: Pipeline =
        serde_json::from_value(legacy_update_body).expect("legacy updated");
    assert_eq!(
        legacy_updated.schedules.len(),
        1,
        "legacy v1 update must replace multi-schedule list without leaving orphan secondary schedules"
    );
    assert_eq!(legacy_updated.schedules[0].cron, "0 4 * * *");
    assert!(!legacy_updated.schedule_enabled);
    assert!(!legacy_updated.schedules[0].enabled);
    assert!(legacy_updated.next_run_at.is_none());
}

#[tokio::test]
async fn pipeline_destination_metadata_columns_lifecycle_and_run_snapshot() {
    let fx = setup_fixture().await;

    // 1. Default-off when omitted on POST /api/pipelines.
    let (st, default_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "meta-default-off",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "default create: {default_body}");
    let default_pipe: Pipeline = serde_json::from_value(default_body).expect("default pipeline");
    assert!(!default_pipe.include_destination_metadata_columns);

    // 2. Opt-in creation with include_destination_metadata_columns = true.
    let (st, opt_in_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "meta-opt-in",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_table_prefix": "opt_in_",
            "include_destination_metadata_columns": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "opt-in create: {opt_in_body}");
    let opt_in_pipe: Pipeline = serde_json::from_value(opt_in_body).expect("opt-in pipeline");
    assert!(opt_in_pipe.include_destination_metadata_columns);

    // 3. PATCH omitting the field preserves true; PATCH false disables it; PATCH true re-enables.
    let (st, patched_preserve) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", opt_in_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "destination_table_prefix": "stg_" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "patch preserve: {patched_preserve}");
    let patched_preserve: Pipeline =
        serde_json::from_value(patched_preserve).expect("patched preserve");
    assert!(patched_preserve.include_destination_metadata_columns);

    let (st, patched_off) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", opt_in_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "include_destination_metadata_columns": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "patch off: {patched_off}");
    let patched_off: Pipeline = serde_json::from_value(patched_off).expect("patched off");
    assert!(!patched_off.include_destination_metadata_columns);

    let (st, patched_on) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", opt_in_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "include_destination_metadata_columns": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "patch on: {patched_on}");
    let patched_on: Pipeline = serde_json::from_value(patched_on).expect("patched on");
    assert!(patched_on.include_destination_metadata_columns);

    // 4. Clone inherits true when omitted, and overrides to false when explicitly passed.
    let (st, cloned_inherit_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", opt_in_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "meta-cloned-inherit",
            "destination_table_prefix": "meta_clone_inh_"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "clone inherit: {cloned_inherit_body}"
    );
    let cloned_inherit: Pipeline =
        serde_json::from_value(cloned_inherit_body).expect("cloned inherit");
    assert!(cloned_inherit.include_destination_metadata_columns);

    let (st, cloned_override_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", opt_in_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "meta-cloned-override",
            "destination_table_prefix": "meta_clone_ovr_",
            "include_destination_metadata_columns": false
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "clone override: {cloned_override_body}"
    );
    let cloned_override: Pipeline =
        serde_json::from_value(cloned_override_body).expect("cloned override");
    assert!(!cloned_override.include_destination_metadata_columns);

    // 5. Export / import round-trip preserves include_destination_metadata_columns = true.
    let (st, export_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", opt_in_pipe.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "export: {export_body}");
    assert_eq!(
        export_body["pipeline"]["include_destination_metadata_columns"],
        json!(true)
    );

    let mut meta_import_export = export_body.clone();
    meta_import_export["pipeline"]["destination_table_prefix"] = json!("meta_imp_");
    let (st, imported_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": meta_import_export,
            "overrides": { "name": "meta-imported" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "import: {imported_body}");
    let imported: Pipeline = serde_json::from_value(imported_body).expect("imported");
    assert!(imported.include_destination_metadata_columns);

    // 6. Triggering a run snapshots include_destination_metadata_columns = true,
    // and remains true on the run even after the pipeline is toggled off.
    let (st, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", opt_in_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "start run: {run_body}");
    let run_id = run_body["id"].as_str().expect("run id");
    assert_eq!(
        run_body["include_destination_metadata_columns"],
        json!(true)
    );

    // Abort the active run so the pipeline can be edited, then verify the run snapshot stays true.
    let (st, abort_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/runs/{run_id}/abort"),
        Some(&fx.operator_tok),
        Some(json!({ "reason": "test snapshot persistence" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "abort run: {abort_body}");

    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", opt_in_pipe.id),
        Some(&fx.operator_tok),
        Some(json!({ "include_destination_metadata_columns": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, fetched_run) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{run_id}"),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "get run: {fetched_run}");
    assert_eq!(
        fetched_run["include_destination_metadata_columns"],
        json!(true),
        "historical run must preserve snapshotted include_destination_metadata_columns"
    );
}

fn assert_api_collision_409(status: StatusCode, body: &Value, colliding: &Pipeline) {
    assert_eq!(status, StatusCode::CONFLICT, "expected 409, got: {body}");
    assert_eq!(body["error"]["code"], json!("conflict"));
    let msg = body["error"]["message"].as_str().expect("error message");
    assert!(
        msg.contains(&colliding.id.to_string()),
        "409 message missing colliding pipeline id: {msg}"
    );
    assert!(
        msg.contains(&colliding.name),
        "409 message missing colliding pipeline name: {msg}"
    );
    assert!(
        msg.contains("synth_db.dbo_Patients"),
        "409 message missing overlapping target: {msg}"
    );
}

#[tokio::test]
async fn pipeline_write_endpoints_return_409_on_sink_destination_target_collision() {
    let fx = setup_fixture().await;

    // Create base pipeline targeting synth_db.dbo_Patients.
    let (st, base_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "collision-base",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create base: {base_body}");
    let base: Pipeline = serde_json::from_value(base_body).expect("base pipeline");

    // 1. POST /api/pipelines collides -> 409 Conflict.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "collision-create",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_api_collision_409(st, &body, &base);

    // 2. POST /api/pipelines/:id/clone without prefix/namespace override collides -> 409 Conflict.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", base.id),
        Some(&fx.operator_tok),
        Some(json!({ "name": "collision-clone" })),
    )
    .await;
    assert_api_collision_409(st, &body, &base);

    // Create a non-colliding sibling with a distinct prefix.
    let (st, sib_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", base.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "collision-sibling",
            "destination_table_prefix": "sib_"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sibling: {sib_body}");
    let sibling: Pipeline = serde_json::from_value(sib_body).expect("sibling pipeline");

    // 3. PATCH /api/pipelines/:id clearing prefix collides -> 409 Conflict.
    let (st, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", sibling.id),
        Some(&fx.operator_tok),
        Some(json!({ "destination_table_prefix": null })),
    )
    .await;
    assert_api_collision_409(st, &body, &base);

    // 4. POST /api/pipelines/import in create and update modes collides -> 409 Conflict.
    let (st, export_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines/{}/export", base.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "export base: {export_body}");

    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "create",
            "export": export_body,
            "overrides": { "name": "collision-import-create" }
        })),
    )
    .await;
    assert_api_collision_409(st, &body, &base);

    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines/import",
        Some(&fx.operator_tok),
        Some(json!({
            "mode": "update",
            "target_pipeline_id": sibling.id,
            "export": export_body,
            "overrides": { "name": "collision-sibling" }
        })),
    )
    .await;
    assert_api_collision_409(st, &body, &base);
}
