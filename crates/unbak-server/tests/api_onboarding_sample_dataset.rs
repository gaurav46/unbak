//! Integration tests for `POST /api/onboarding/sample-dataset` and
//! `DELETE /api/onboarding/sample-dataset`: idempotency, RBAC, masked sample suggestions,
//! realtime events, audit logging, probe/discovery guards, and user-resource isolation.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::events::RealtimeEventKind;
use unbak_server::models::{
    AuditEntry, CatalogTableDto, ClassificationSuggestion, Connection, ConnectionTestResponse,
    DeleteSampleDatasetResponse, LoginResponse, Role, SeedSampleDatasetResponse, SinkRecord,
    SourceSnapshot,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};

struct TestHarness {
    app: Router,
    state: AppState,
    admin_token: String,
    operator_token: String,
    steward_token: String,
    approver_token: String,
    viewer_token: String,
}

async fn login(app: &Router, username: &str, password: &str) -> String {
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "username": username, "password": password }).to_string(),
        ))
        .expect("build login request");
    let resp = app.clone().oneshot(req).await.expect("login oneshot");
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 64)
        .await
        .expect("read login body");
    let parsed: LoginResponse = serde_json::from_slice(&bytes).expect("parse login");
    parsed.access_token
}

async fn setup() -> TestHarness {
    let store = Arc::new(InMemoryStore::new());
    let test_password = format!("pw-{}", uuid::Uuid::new_v4());
    for (username, role) in [
        ("sample-admin", Role::Admin),
        ("sample-operator", Role::Operator),
        ("sample-steward", Role::DataSteward),
        ("sample-approver", Role::Approver),
        ("sample-viewer", Role::Viewer),
    ] {
        let password_hash = hash_password_async(secret_string(&test_password))
            .await
            .expect("hash password");
        store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: username.to_owned(),
                password_hash,
                roles: vec![role],
            })
            .await
            .expect("create user");
    }

    let state = AppState::new(store);
    let app = build_router(state.clone());
    let admin_token = login(&app, "sample-admin", &test_password).await;
    let operator_token = login(&app, "sample-operator", &test_password).await;
    let steward_token = login(&app, "sample-steward", &test_password).await;
    let approver_token = login(&app, "sample-approver", &test_password).await;
    let viewer_token = login(&app, "sample-viewer", &test_password).await;

    TestHarness {
        app,
        state,
        admin_token,
        operator_token,
        steward_token,
        approver_token,
        viewer_token,
    }
}

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"));
    let payload = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let req = builder.body(payload).expect("build request");
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read body");
    let val: Value = serde_json::from_slice(&bytes).expect("parse json body");
    (status, val)
}

#[tokio::test]
async fn seed_creates_synthetic_dataset_is_idempotent_and_emits_audit_and_realtime_events() {
    let harness = setup().await;
    let mut rx = harness.state.events.subscribe();

    // First POST creates the sample dataset.
    let (status, body) = send_json(
        &harness.app,
        Method::POST,
        "/api/onboarding/sample-dataset",
        &harness.operator_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "seed response: {body}");
    let seeded: SeedSampleDatasetResponse =
        serde_json::from_value(body).expect("parse seed response");
    assert!(seeded.created);
    assert!(seeded.connection.is_sample);
    assert_eq!(seeded.connection.name, "sample-clinical-bak");
    assert!(seeded.sink.is_sample);
    assert_eq!(seeded.sink.name, "sample-clickhouse-sandbox");
    assert!(seeded.snapshot.is_sample);
    assert_eq!(seeded.snapshot.snapshot_key, "ClinicalDW_full_20261201.bak");
    assert_eq!(seeded.tables_count, 4);
    assert_eq!(seeded.suggestions_count, 5);

    // Realtime events emitted for connection, sink, and snapshot.
    let mut seen_kinds = Vec::new();
    while let Ok(evt) = rx.try_recv() {
        seen_kinds.push(evt.event.kind);
    }
    assert!(seen_kinds.contains(&RealtimeEventKind::ConnectionCreated));
    assert!(seen_kinds.contains(&RealtimeEventKind::SinkCreated));
    assert!(seen_kinds.contains(&RealtimeEventKind::SnapshotDiscovered));

    // Verify catalog tables (4 clinical tables).
    let (tables_status, tables_body) = send_json(
        &harness.app,
        Method::GET,
        &format!("/api/snapshots/{}/catalog", seeded.snapshot.id),
        &harness.viewer_token,
        None,
    )
    .await;
    assert_eq!(tables_status, StatusCode::OK);
    let tables: Vec<CatalogTableDto> =
        serde_json::from_value(tables_body["tables"].clone()).expect("parse catalog tables");
    assert_eq!(tables.len(), 4);
    let table_names: Vec<String> = tables
        .iter()
        .map(|t| format!("{}.{}", t.schema_name, t.table_name))
        .collect();
    assert!(table_names.contains(&"dbo.patients".to_owned()));
    assert!(table_names.contains(&"dbo.encounters".to_owned()));
    assert!(table_names.contains(&"dbo.lab_results".to_owned()));
    assert!(table_names.contains(&"dbo.claims".to_owned()));

    // Verify classification suggestions (5 masked suggestions visible to admin).
    let (sug_status, sug_body) = send_json(
        &harness.app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", seeded.snapshot.id),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(sug_status, StatusCode::OK);
    let suggestions: Vec<ClassificationSuggestion> =
        serde_json::from_value(sug_body).expect("parse suggestions");
    assert_eq!(suggestions.len(), 5);
    for suggestion in &suggestions {
        assert!(
            !suggestion.masked_samples.is_empty(),
            "sample suggestion {} should have masked samples",
            suggestion.column_name
        );
    }

    // Second POST is idempotent: created == false, no duplicate resources.
    let (status2, body2) = send_json(
        &harness.app,
        Method::POST,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(status2, StatusCode::OK);
    let seeded2: SeedSampleDatasetResponse =
        serde_json::from_value(body2).expect("parse second seed response");
    assert!(!seeded2.created);
    assert_eq!(seeded2.connection.id, seeded.connection.id);
    assert_eq!(seeded2.sink.id, seeded.sink.id);
    assert_eq!(seeded2.snapshot.id, seeded.snapshot.id);

    let (conns_status, conns_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/connections",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(conns_status, StatusCode::OK);
    let conns: Vec<Connection> = serde_json::from_value(conns_body).expect("parse connections");
    assert_eq!(conns.len(), 1);

    // Tamper-evident audit entry recorded.
    let (audit_status, audit_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/audit?limit=50",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(audit_status, StatusCode::OK);
    let events: Vec<AuditEntry> =
        serde_json::from_value(audit_body["entries"].clone()).expect("parse audit");
    assert!(
        events
            .iter()
            .any(|e| e.action == "onboarding.sample_dataset.seed"),
        "expected onboarding.sample_dataset.seed audit event"
    );
}

#[tokio::test]
async fn viewer_cannot_seed_or_delete_sample_dataset() {
    let harness = setup().await;

    let (post_status, _) = send_json(
        &harness.app,
        Method::POST,
        "/api/onboarding/sample-dataset",
        &harness.viewer_token,
        None,
    )
    .await;
    assert_eq!(post_status, StatusCode::FORBIDDEN);

    let (del_status, _) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset",
        &harness.viewer_token,
        None,
    )
    .await;
    assert_eq!(del_status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn delete_removes_only_sample_records_and_preserves_user_resources() {
    let harness = setup().await;

    // Create a user-owned source connection and target sink first.
    let (conn_status, conn_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/connections",
        &harness.admin_token,
        Some(json!({
            "name": "user-prod-source",
            "kind": "mssql_bak",
            "config": { "bucket": "s3://user-backups/prod" }
        })),
    )
    .await;
    assert_eq!(conn_status, StatusCode::CREATED);
    let user_conn: Connection = serde_json::from_value(conn_body).expect("parse user conn");
    assert!(!user_conn.is_sample);

    let (sink_status, sink_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/sinks",
        &harness.admin_token,
        Some(json!({
            "name": "user-prod-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "https://ch.internal:8443", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(sink_status, StatusCode::CREATED);
    let user_sink: SinkRecord = serde_json::from_value(sink_body).expect("parse user sink");
    assert!(!user_sink.is_sample);

    // Seed sample dataset alongside user resources.
    let (seed_status, _) = send_json(
        &harness.app,
        Method::POST,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(seed_status, StatusCode::OK);

    // Subscribe to realtime events before deleting.
    let mut rx = harness.state.events.subscribe();

    // Delete sample dataset.
    let (del_status, del_body) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(del_status, StatusCode::OK);
    let deleted: DeleteSampleDatasetResponse =
        serde_json::from_value(del_body).expect("parse delete response");
    assert!(deleted.deleted);
    assert_eq!(deleted.connections_deleted, 1);
    assert_eq!(deleted.sinks_deleted, 1);
    assert_eq!(deleted.snapshots_deleted, 1);

    let mut seen_kinds = Vec::new();
    while let Ok(evt) = rx.try_recv() {
        seen_kinds.push(evt.event.kind);
    }
    assert!(seen_kinds.contains(&RealtimeEventKind::ConnectionDeleted));
    assert!(seen_kinds.contains(&RealtimeEventKind::SinkDeleted));

    // User-created connection and sink must remain untouched.
    let (_, conns_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/connections",
        &harness.admin_token,
        None,
    )
    .await;
    let conns: Vec<Connection> = serde_json::from_value(conns_body).expect("parse connections");
    assert_eq!(conns.len(), 1);
    assert_eq!(conns[0].id, user_conn.id);

    let (_, sinks_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/sinks",
        &harness.admin_token,
        None,
    )
    .await;
    let sinks: Vec<SinkRecord> = serde_json::from_value(sinks_body).expect("parse sinks");
    assert_eq!(sinks.len(), 1);
    assert_eq!(sinks[0].id, user_sink.id);

    // Second DELETE is idempotent and reports deleted: false.
    let (del2_status, del2_body) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(del2_status, StatusCode::OK);
    let deleted2: DeleteSampleDatasetResponse =
        serde_json::from_value(del2_body).expect("parse second delete response");
    assert!(!deleted2.deleted);
    assert_eq!(deleted2.connections_deleted, 0);

    // Audit entry recorded for deletion.
    let (_, audit_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/audit?limit=50",
        &harness.admin_token,
        None,
    )
    .await;
    let events: Vec<AuditEntry> =
        serde_json::from_value(audit_body["entries"].clone()).expect("parse audit");
    assert!(
        events
            .iter()
            .any(|e| e.action == "onboarding.sample_dataset.delete"),
        "expected onboarding.sample_dataset.delete audit event"
    );
}

#[tokio::test]
async fn sample_connections_never_trigger_network_probes_or_worker_discovery() {
    let harness = setup().await;
    let (seed_status, seed_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(seed_status, StatusCode::OK);
    let seeded: SeedSampleDatasetResponse =
        serde_json::from_value(seed_body).expect("parse seed response");

    // Probing sample source connection succeeds locally with 0 latency and no worker probe.
    let (probe_src_status, probe_src_body) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/connections/{}/test", seeded.connection.id),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(probe_src_status, StatusCode::OK);
    let src_probe: ConnectionTestResponse =
        serde_json::from_value(probe_src_body).expect("parse source probe");
    assert!(src_probe.ok);
    assert_eq!(src_probe.total_latency_ms, 0);

    // Probing sample sink succeeds locally with 0 latency and no worker probe.
    let (probe_sink_status, probe_sink_body) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/sinks/{}/test", seeded.sink.id),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(probe_sink_status, StatusCode::OK);
    let sink_probe: ConnectionTestResponse =
        serde_json::from_value(probe_sink_body).expect("parse sink probe");
    assert!(sink_probe.ok);
    assert_eq!(sink_probe.total_latency_ms, 0);

    // Triggering worker discovery on a sample source is rejected with 422 Validation.
    let (disc_status, _) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/connections/{}/discover", seeded.connection.id),
        &harness.admin_token,
        Some(json!({})),
    )
    .await;
    assert_eq!(disc_status, StatusCode::UNPROCESSABLE_ENTITY);

    // Snapshot listing still returns the seeded sample snapshot.
    let (snaps_status, snaps_body) = send_json(
        &harness.app,
        Method::GET,
        &format!("/api/connections/{}/snapshots", seeded.connection.id),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(snaps_status, StatusCode::OK);
    let snaps: Vec<SourceSnapshot> = serde_json::from_value(snaps_body).expect("parse snapshots");
    assert_eq!(snaps.len(), 1);
    assert!(snaps[0].is_sample);
}

async fn create_approved_policy_and_pipeline(
    harness: &TestHarness,
    connection_id: uuid::Uuid,
    sink_id: uuid::Uuid,
    policy_name: &str,
    pipeline_name: &str,
) -> (uuid::Uuid, uuid::Uuid) {
    let (pol_st, pol_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/policies",
        &harness.admin_token,
        Some(json!({
            "name": policy_name,
            "description": "synthetic onboarding policy",
            "connection_id": connection_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(pol_st, StatusCode::CREATED, "create policy: {pol_body}");
    let policy_id: uuid::Uuid =
        serde_json::from_value(pol_body["id"].clone()).expect("parse policy id");

    let (ver_st, ver_body) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        &harness.admin_token,
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "action": "keep", "classification": "public" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(ver_st, StatusCode::CREATED, "create version: {ver_body}");

    let (sub_st, sub_body) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(sub_st, StatusCode::OK, "submit version: {sub_body}");

    let (app_st, app_body) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        &harness.approver_token,
        Some(json!({ "comment": "approved for test" })),
    )
    .await;
    assert_eq!(app_st, StatusCode::OK, "approve version: {app_body}");

    let (pipe_st, pipe_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/pipelines",
        &harness.admin_token,
        Some(json!({
            "name": pipeline_name,
            "connection_id": connection_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(pipe_st, StatusCode::CREATED, "create pipeline: {pipe_body}");
    let pipeline_id: uuid::Uuid =
        serde_json::from_value(pipe_body["id"].clone()).expect("parse pipeline id");

    (policy_id, pipeline_id)
}

#[tokio::test]
async fn delete_sample_dataset_blocks_by_default_and_cascades_cleanly_while_preserving_user_resources()
 {
    let harness = setup().await;

    // Seed sample dataset.
    let (seed_st, seed_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(seed_st, StatusCode::OK);
    let seeded: SeedSampleDatasetResponse =
        serde_json::from_value(seed_body).expect("parse seed response");

    // Create a user-owned source, sink, policy, and pipeline to ensure they stay untouched.
    let (uconn_st, uconn_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/connections",
        &harness.admin_token,
        Some(json!({
            "name": "user-owned-source",
            "kind": "mssql_bak",
            "config": { "bucket": "s3://user-backups/prod" }
        })),
    )
    .await;
    assert_eq!(uconn_st, StatusCode::CREATED);
    let user_conn: Connection = serde_json::from_value(uconn_body).expect("parse user conn");

    let (usink_st, usink_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/sinks",
        &harness.admin_token,
        Some(json!({
            "name": "user-owned-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "https://ch.example.com:8443", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(usink_st, StatusCode::CREATED);
    let user_sink: SinkRecord = serde_json::from_value(usink_body).expect("parse user sink");

    let (user_policy_id, user_pipeline_id) = create_approved_policy_and_pipeline(
        &harness,
        user_conn.id,
        user_sink.id,
        "user-owned-policy",
        "user-owned-pipeline",
    )
    .await;

    // Create a sample-bound policy and pipeline.
    let (sample_policy_id, sample_pipeline_id) = create_approved_policy_and_pipeline(
        &harness,
        seeded.connection.id,
        seeded.sink.id,
        "clinical-pii-masking",
        "clinical-sandbox-sync",
    )
    .await;

    // 1. Default DELETE (without cascade=true) returns 409 Conflict with exact counts and deletes nothing.
    let (conflict_st, conflict_body) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(
        conflict_st,
        StatusCode::CONFLICT,
        "expected 409 Conflict: {conflict_body}"
    );
    let conflict_msg = conflict_body["error"]["message"]
        .as_str()
        .unwrap_or_default();
    assert!(
        conflict_msg.contains("1 policy(ies)") && conflict_msg.contains("1 pipeline(s)"),
        "conflict message should report policy and pipeline counts: {conflict_msg}"
    );

    // Explicit cascade=false also returns 409 Conflict.
    let (conflict_false_st, _) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset?cascade=false",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(conflict_false_st, StatusCode::CONFLICT);

    // All sample and dependent records remain intact.
    let (conns_st, conns_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/connections",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(conns_st, StatusCode::OK);
    let conns: Vec<Connection> = serde_json::from_value(conns_body).expect("parse conns");
    assert_eq!(conns.len(), 2);

    // 2. RBAC checks for ?cascade=true: Operator lacks policies:author, DataSteward lacks connections:manage & pipelines:manage.
    let (op_st, _) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset?cascade=true",
        &harness.operator_token,
        None,
    )
    .await;
    assert_eq!(op_st, StatusCode::FORBIDDEN);

    let (stew_st, _) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset?cascade=true",
        &harness.steward_token,
        None,
    )
    .await;
    assert_eq!(stew_st, StatusCode::FORBIDDEN);

    let (view_st, _) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset?cascade=true",
        &harness.viewer_token,
        None,
    )
    .await;
    assert_eq!(view_st, StatusCode::FORBIDDEN);

    // 3. Admin calls ?cascade=true -> atomically removes sample resources + sample-bound policy & pipeline.
    let (del_st, del_body) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset?cascade=true",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(del_st, StatusCode::OK, "cascade delete failed: {del_body}");
    let deleted: DeleteSampleDatasetResponse =
        serde_json::from_value(del_body).expect("parse delete response");
    assert!(deleted.deleted);
    assert_eq!(deleted.connections_deleted, 1);
    assert_eq!(deleted.sinks_deleted, 1);
    assert_eq!(deleted.snapshots_deleted, 1);
    assert_eq!(deleted.policies_deleted, 1);
    assert_eq!(deleted.pipelines_deleted, 1);

    // Subsequent queries return only user-owned resources with zero 404s.
    let (pol_list_st, pol_list_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/policies",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(pol_list_st, StatusCode::OK);
    let remaining_policies = pol_list_body.as_array().expect("policies array");
    assert_eq!(remaining_policies.len(), 1);
    assert_eq!(
        remaining_policies[0]["id"].as_str(),
        Some(user_policy_id.to_string().as_str())
    );

    let (pipe_list_st, pipe_list_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/pipelines",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(pipe_list_st, StatusCode::OK);
    let remaining_pipelines = pipe_list_body.as_array().expect("pipelines array");
    assert_eq!(remaining_pipelines.len(), 1);
    assert_eq!(
        remaining_pipelines[0]["id"].as_str(),
        Some(user_pipeline_id.to_string().as_str())
    );

    // Deleted sample policy and pipeline are gone.
    let (gone_pol_st, _) = send_json(
        &harness.app,
        Method::GET,
        &format!("/api/policies/{sample_policy_id}/versions"),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(gone_pol_st, StatusCode::NOT_FOUND);

    let (gone_pipe_st, _) = send_json(
        &harness.app,
        Method::DELETE,
        &format!("/api/pipelines/{sample_pipeline_id}"),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(gone_pipe_st, StatusCode::NOT_FOUND);

    // Audit entry records cascade, policies_deleted, and pipelines_deleted.
    let (audit_st, audit_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/audit?limit=50",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(audit_st, StatusCode::OK);
    let events: Vec<AuditEntry> =
        serde_json::from_value(audit_body["entries"].clone()).expect("parse audit");
    let del_audit = events
        .iter()
        .find(|e| e.action == "onboarding.sample_dataset.delete")
        .expect("expected onboarding.sample_dataset.delete audit entry");
    assert_eq!(del_audit.metadata["cascade"], json!(true));
    assert_eq!(del_audit.metadata["policies_deleted"], json!(1));
    assert_eq!(del_audit.metadata["pipelines_deleted"], json!(1));
}

#[tokio::test]
async fn cascade_delete_blocks_when_sample_pipeline_has_active_run_and_clears_historical_run_after_abort()
 {
    let harness = setup().await;

    let (seed_st, seed_body) = send_json(
        &harness.app,
        Method::POST,
        "/api/onboarding/sample-dataset",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(seed_st, StatusCode::OK);
    let seeded: SeedSampleDatasetResponse =
        serde_json::from_value(seed_body).expect("parse seed response");

    let (_, sample_pipeline_id) = create_approved_policy_and_pipeline(
        &harness,
        seeded.connection.id,
        seeded.sink.id,
        "clinical-active-policy",
        "clinical-active-pipeline",
    )
    .await;

    // Trigger a run (enters `planned` active state).
    let (run_st, run_body) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/pipelines/{sample_pipeline_id}/runs"),
        &harness.admin_token,
        Some(json!({})),
    )
    .await;
    assert_eq!(run_st, StatusCode::CREATED, "start run: {run_body}");
    let run_id: uuid::Uuid = serde_json::from_value(run_body["id"].clone()).expect("parse run id");

    // Cascade delete must fail with 409 Conflict naming the active run and deleting nothing.
    let (block_st, block_body) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset?cascade=true",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(
        block_st,
        StatusCode::CONFLICT,
        "expected 409 Conflict for active run: {block_body}"
    );
    let block_msg = block_body["error"]["message"].as_str().unwrap_or_default();
    assert!(
        block_msg.contains(&run_id.to_string()),
        "conflict message should name active run id {run_id}: {block_msg}"
    );

    // Nothing was deleted.
    let (conns_st, conns_body) = send_json(
        &harness.app,
        Method::GET,
        "/api/connections",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(conns_st, StatusCode::OK);
    assert_eq!(conns_body.as_array().expect("conns array").len(), 1);

    // Abort the active run.
    let (abort_st, abort_body) = send_json(
        &harness.app,
        Method::POST,
        &format!("/api/runs/{run_id}/abort"),
        &harness.admin_token,
        Some(json!({ "reason": "clearing sample run" })),
    )
    .await;
    assert_eq!(abort_st, StatusCode::OK, "abort run: {abort_body}");

    // Now cascade delete succeeds and clears pipeline_id on the historical run.
    let (del_st, del_body) = send_json(
        &harness.app,
        Method::DELETE,
        "/api/onboarding/sample-dataset?cascade=true",
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(
        del_st,
        StatusCode::OK,
        "cascade delete after abort: {del_body}"
    );
    let deleted: DeleteSampleDatasetResponse =
        serde_json::from_value(del_body).expect("parse delete response");
    assert_eq!(deleted.policies_deleted, 1);
    assert_eq!(deleted.pipelines_deleted, 1);

    let (hist_st, hist_body) = send_json(
        &harness.app,
        Method::GET,
        &format!("/api/runs/{run_id}"),
        &harness.admin_token,
        None,
    )
    .await;
    assert_eq!(
        hist_st,
        StatusCode::OK,
        "historical run preserved: {hist_body}"
    );
    assert!(hist_body["pipeline_id"].is_null());
    assert_eq!(
        hist_body["pipeline_name"].as_str(),
        Some("clinical-active-pipeline")
    );
}
