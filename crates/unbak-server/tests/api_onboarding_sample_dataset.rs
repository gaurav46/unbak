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
use uuid::Uuid;

struct TestHarness {
    app: Router,
    state: AppState,
    admin_token: String,
    operator_token: String,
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
    let test_password = format!("sample-{}", Uuid::new_v4());
    for (username, role) in [
        ("sample-admin", Role::Admin),
        ("sample-operator", Role::Operator),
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
    let viewer_token = login(&app, "sample-viewer", &test_password).await;

    TestHarness {
        app,
        state,
        admin_token,
        operator_token,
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
