//! Integration tests for async worker-leased snapshot discovery jobs, RBAC, duplicate conflict
//! prevention, credential sanitization, and realtime `snapshot_discovered` events.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    CatalogColumnDto, CatalogTableDto, ConnectionDiscoveryStatus, DiscoveryJob, DiscoveryJobStatus,
    LeaseDiscoveryJobResponse, LoginResponse, Role,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, build_router,
    hash_password_async, secret_string,
};
use uuid::Uuid;

struct DiscoveryHarness {
    app: Router,
    state: AppState,
    viewer_tok: String,
    operator_tok: String,
}

async fn create_and_login(
    app: &Router,
    store: &InMemoryStore,
    username: &str,
    password: &str,
    roles: Vec<Role>,
) -> String {
    let pw = secret_string(password);
    let hash = hash_password_async(pw).await.expect("hash password");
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
    let parsed: LoginResponse = serde_json::from_value(body).expect("parse login response");
    parsed.access_token
}

async fn setup() -> DiscoveryHarness {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let app = build_router(state.clone());
    let viewer_tok = create_and_login(
        &app,
        &store,
        "disc-viewer",
        "pw-disc-viewer",
        vec![Role::Viewer],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "disc-operator",
        "pw-disc-operator",
        vec![Role::Operator],
    )
    .await;
    DiscoveryHarness {
        app,
        state,
        viewer_tok,
        operator_tok,
    }
}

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

#[tokio::test]
async fn create_connection_auto_queues_discovery_and_prevents_concurrent_duplicates() {
    let h = setup().await;
    let mut rx = h.state.events.subscribe();

    // 1. Register a connection -> automatically queues an initial discovery job.
    let (status, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "ehr-sql-prod",
            "kind": "mssql-bak",
            "config": { "uri": "file:///var/backups/ehr_prod.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");

    // Realtime ConnectionCreated should have been broadcast for the new connection.
    let ev_created = rx.try_recv().expect("connection created realtime event");
    assert_eq!(ev_created.kind, RealtimeEventKind::ConnectionCreated);
    assert_eq!(ev_created.resource_id, conn_id.to_string());

    // 2. Viewer (catalog:read) can inspect discovery status and sees queued job.
    let (status, disc_val) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/connections/{conn_id}/discovery"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let disc: ConnectionDiscoveryStatus =
        serde_json::from_value(disc_val).expect("parse discovery status");
    assert_eq!(disc.connection_id, conn_id);
    assert_eq!(disc.snapshot_count, 0);
    let latest = disc.latest_job.expect("auto-queued discovery job");
    assert_eq!(latest.status, DiscoveryJobStatus::Queued);

    // 3. Viewer cannot trigger discovery (403 Forbidden).
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 4. Operator triggering discovery while a job is already queued receives 409 Conflict.
    let (status, conflict_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict_val["error"]["code"], "conflict");

    // 5. Unknown connection returns 404.
    let missing = Uuid::new_v4();
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{missing}/discover"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn worker_lease_complete_and_retrigger_refresh_snapshots_idempotently() {
    let h = setup().await;
    let mut rx = h.state.events.subscribe();

    let (status, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "billing-bak",
            "kind": "mssql-bak",
            "config": { "uri": "file:///var/backups/billing.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");
    let _ = rx.try_recv(); // drain connection created event

    // Viewer cannot lease worker discovery jobs (requires runs:execute).
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&h.viewer_tok),
        Some(json!({ "worker_id": "worker-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Worker leases the queued discovery job.
    let (status, lease_val) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&h.operator_tok),
        Some(json!({ "worker_id": "worker-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let leased_resp: LeaseDiscoveryJobResponse =
        serde_json::from_value(lease_val).expect("lease response");
    let leased = leased_resp.job.expect("leased job");
    assert_eq!(leased.job.connection_id, conn_id);
    assert_eq!(leased.job.status, DiscoveryJobStatus::Running);
    assert_eq!(leased.job.lease_owner.as_deref(), Some("worker-1"));
    assert_eq!(leased.connection.name, "billing-bak");

    let ev_running = rx.try_recv().expect("running realtime event");
    assert_eq!(ev_running.kind, RealtimeEventKind::SnapshotDiscovered);

    // Complete discovery with a discovered snapshot + catalog table.
    let table = CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "claims".to_owned(),
        primary_key: vec!["claim_id".to_owned()],
        estimated_rows: Some(150),
        estimated_bytes: Some(16384),
        description: None,
        columns: vec![CatalogColumnDto {
            id: Uuid::new_v4(),
            ordinal: 0,
            name: "claim_id".to_owned(),
            native_type: "bigint".to_owned(),
            logical_type: "Int64".to_owned(),
            nullable: false,
            is_primary_key: true,
            unsupported_reason: None,
            classification_label: None,
            description: None,
        }],
        foreign_keys: vec![],
    };

    let (status, done_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", leased.job.id),
        Some(&h.operator_tok),
        Some(json!({
            "worker_id": "worker-1",
            "snapshots": [{
                "snapshot_key": "billing_2026_05.bak",
                "database_name": "BillingProd",
                "backup_lsn": "00000100:00000001:0001",
                "tables": [table]
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let done: DiscoveryJob = serde_json::from_value(done_val).expect("done job");
    assert_eq!(done.status, DiscoveryJobStatus::Completed);
    assert_eq!(done.snapshots_discovered, 1);

    let ev_done = rx.try_recv().expect("completed realtime event");
    assert_eq!(ev_done.kind, RealtimeEventKind::SnapshotDiscovered);

    // Discovery status now reflects 1 snapshot and completed timestamp.
    let (status, disc_val) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/connections/{conn_id}/discovery"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let disc: ConnectionDiscoveryStatus = serde_json::from_value(disc_val).expect("status");
    assert_eq!(disc.snapshot_count, 1);
    assert!(disc.last_completed_at.is_some());

    // Operator can now trigger a manual refresh -> 202 Accepted.
    let (status, refresh_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let refresh_job: DiscoveryJob = serde_json::from_value(refresh_val).expect("refresh job");
    assert_eq!(refresh_job.status, DiscoveryJobStatus::Queued);
}

#[tokio::test]
async fn worker_fail_scrubs_credentials_and_handles_retry_vs_terminal_failure() {
    let h = setup().await;

    let (status, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "pg-failing",
            "kind": "postgres",
            "config": { "host": "pg.internal", "database": "app" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");

    // Lease attempt 1.
    let (status, lease_val) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&h.operator_tok),
        Some(json!({ "worker_id": "worker-fail-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let leased: LeaseDiscoveryJobResponse = serde_json::from_value(lease_val).expect("lease");
    let job_id = leased.job.expect("job").job.id;

    // Report retryable failure with embedded credentials in error_detail -> requeued & scrubbed.
    let (status, fail1_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/discovery/{job_id}/fail"),
        Some(&h.operator_tok),
        Some(json!({
            "worker_id": "worker-fail-1",
            "error_detail": "connect failed for postgres://admin:SUPER_SECRET_PW@pg.internal/app password=LEAKED_PASS",
            "retryable": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let fail1: DiscoveryJob = serde_json::from_value(fail1_val).expect("fail1");
    assert_eq!(fail1.status, DiscoveryJobStatus::Queued);
    let detail1 = fail1.error_detail.unwrap_or_default();
    assert!(!detail1.contains("SUPER_SECRET_PW"));
    assert!(!detail1.contains("LEAKED_PASS"));

    // Lease attempt 2 and report non-retryable failure -> terminal Failed.
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&h.operator_tok),
        Some(json!({ "worker_id": "worker-fail-2", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, fail2_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/discovery/{job_id}/fail"),
        Some(&h.operator_tok),
        Some(json!({
            "worker_id": "worker-fail-2",
            "error_detail": "Authentication failed with Bearer SECRET_TOKEN_XYZ",
            "retryable": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let fail2: DiscoveryJob = serde_json::from_value(fail2_val).expect("fail2");
    assert_eq!(fail2.status, DiscoveryJobStatus::Failed);
    let detail2 = fail2.error_detail.unwrap_or_default();
    assert!(!detail2.contains("SECRET_TOKEN_XYZ"));

    // After terminal failure, operator can trigger a new retry discovery job (202 Accepted).
    let (status, retry_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let retry_job: DiscoveryJob = serde_json::from_value(retry_val).expect("retry job");
    assert_eq!(retry_job.status, DiscoveryJobStatus::Queued);
    assert_ne!(retry_job.id, job_id);
}
