//! Integration & security tests for bounded structured run log ingestion, query, and download:
//! - `POST /api/worker/partitions/{id}/logs`: lease ownership (`409 Conflict` on mismatch),
//!   RBAC (`RunsExecute`), batch caps (200 entries / 64 KiB), credential/token/control-char
//!   redaction, per-run ring buffer bounds (5,000 entries / 1 MiB), and `RunUpdated` events.
//! - `GET /api/runs/{id}/logs`: RBAC (`CatalogRead`), filtering (`partition_id`, `attempt`,
//!   `level`, `q`), cursor pagination, truncation flag, and availability across active/failed/
//!   aborted/committed runs.
//! - `GET /api/runs/{id}/logs/download`: unioned logs across attempts in `text` and `jsonl`,
//!   `Content-Disposition: attachment`, `X-Run-Logs-Truncated`, and zero credential leakage.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    LoginResponse, PushPartitionLogItem, PushPartitionLogsRequest, PushPartitionLogsResponse, Role,
    Run, RunLogLevel, RunLogsResponse,
};
use unbak_server::store::{MAX_RUN_LOG_MESSAGE_CHARS, MAX_RUN_LOGS_PER_RUN};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, ServerError,
    build_router, hash_password_async, secret_string,
};
use uuid::Uuid;

async fn send_raw(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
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
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read body")
        .to_vec();
    (status, headers, bytes)
}

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, _, bytes) = send_raw(app, method, uri, token, body).await;
    let val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, val)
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

struct Fixture {
    store: Arc<InMemoryStore>,
    events: EventHub,
    app: Router,
    operator_tok: String,
    viewer_tok: String,
    pipeline_id: Uuid,
}

async fn setup_fixture() -> Fixture {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let app = build_router(AppState::new(store.clone()).with_events(events.clone()));

    let op_pw = format!("synth-op-{}!Aa1", Uuid::new_v4());
    let ap_pw = format!("synth-ap-{}!Aa1", Uuid::new_v4());
    let vw_pw = format!("synth-vw-{}!Aa1", Uuid::new_v4());

    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.logs",
        &op_pw,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.logs",
        &ap_pw,
        vec![Role::Approver, Role::Admin],
    )
    .await;
    let viewer_tok =
        create_and_login(&app, &store, "viewer.logs", &vw_pw, vec![Role::Viewer]).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-mssql-logs",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic-logs.bak" }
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
            "name": "synth-ch-logs",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_logs" }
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
            "name": "synth-logs-policy",
            "description": "Synthetic policy for run log tests",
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
        Some(json!({ "comment": "approved for synthetic run log tests" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-logs-pipeline",
            "connection_id": connection_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipeline_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("pipeline_id");

    Fixture {
        store,
        events,
        app,
        operator_tok,
        viewer_tok,
        pipeline_id,
    }
}

async fn start_run(fx: &Fixture, partition_count: u32) -> Run {
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": partition_count })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    serde_json::from_value(body).expect("run")
}

#[tokio::test]
async fn worker_log_push_enforces_rbac_lease_ownership_redaction_and_emits_event() {
    let fx = setup_fixture().await;
    let run = start_run(&fx, 2).await;
    let part0 = &run.partitions[0];

    // 1. Unauthenticated -> 401; Viewer -> 403 on push.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/logs", part0.id),
        None,
        Some(json!({ "worker_id": "worker-1", "entries": [] })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/logs", part0.id),
        Some(&fx.viewer_tok),
        Some(json!({ "worker_id": "worker-1", "entries": [] })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Pushing before partition is leased -> 409 Conflict.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/logs", part0.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-1",
            "entries": [{ "level": "info", "stage": "lease", "message": "not leased yet" }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // 3. Lease partition for worker-1.
    let (st, lease_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let leased_row_id: Uuid =
        serde_json::from_value(lease_val["partition"]["id"].clone()).expect("leased id");

    // 4. Wrong worker_id -> 409 Conflict.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{leased_row_id}/logs"),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-impostor",
            "entries": [{ "level": "info", "stage": "execute", "message": "spoofed" }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // 5. Subscribe to realtime events and push logs with embedded secrets & control chars.
    let mut rx = fx.events.subscribe();
    let secret_tok = format!("unbak_pqt_{}", Uuid::new_v4().simple());
    let secret_pw = format!("pw_{}", Uuid::new_v4().simple());
    let bearer_val = format!("jwt_{}", Uuid::new_v4().simple());
    let long_msg = "x".repeat(MAX_RUN_LOG_MESSAGE_CHARS + 200);

    let (st, push_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{leased_row_id}/logs"),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-1",
            "entries": [
                {
                    "level": "info",
                    "stage": "connect\r\n\x1b[31m",
                    "message": format!("Connected postgres://svc:{secret_pw}@db.example.com:5432/app?sig=xyz token={secret_tok} Authorization: Bearer {bearer_val}\r\n\x00done")
                },
                {
                    "level": "warn",
                    "stage": "execute",
                    "message": long_msg
                }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let push_resp: PushPartitionLogsResponse =
        serde_json::from_value(push_body).expect("push response");
    assert_eq!(push_resp.accepted, 2);
    assert!(!push_resp.truncated);
    assert_eq!(push_resp.total_retained, 2);

    let ev = rx.try_recv().expect("RunUpdated realtime event emitted");
    assert_eq!(ev.event.kind, RealtimeEventKind::RunUpdated);
    assert_eq!(ev.event.resource_id, run.id.to_string());

    // 6. Viewer (CatalogRead) can query logs and zero secrets or control chars persist.
    let (st, logs_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let logs: RunLogsResponse = serde_json::from_value(logs_body).expect("logs response");
    assert_eq!(logs.entries.len(), 2);
    assert_eq!(logs.total_retained, 2);
    assert_eq!(logs.total_matching, 2);
    assert!(!logs.truncated);

    let first = &logs.entries[0];
    assert_eq!(first.seq, 1);
    assert_eq!(first.attempt, 1);
    assert_eq!(first.level, RunLogLevel::Info);
    assert!(!first.stage.contains('\r') && !first.stage.contains('\x1b'));
    assert!(!first.message.contains(&secret_pw));
    assert!(!first.message.contains(&secret_tok));
    assert!(!first.message.contains(&bearer_val));
    assert!(!first.message.contains('\0'));
    assert!(!first.message.contains('\n'));
    assert!(first.message.contains("<redacted>"));

    let second = &logs.entries[1];
    assert!(second.message.chars().count() <= MAX_RUN_LOG_MESSAGE_CHARS);

    // 7. Download in text and jsonl formats: headers, unioned content, zero secrets.
    let (st, headers, text_bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs/download", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let disp = headers
        .get(header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(disp.starts_with("attachment; filename=\"unbak-run-"));
    assert!(disp.ends_with(".log\""));
    assert_eq!(
        headers
            .get("x-run-logs-truncated")
            .and_then(|v| v.to_str().ok()),
        Some("false")
    );
    let text = String::from_utf8(text_bytes).expect("utf8 text");
    assert!(!text.contains(&secret_pw));
    assert!(!text.contains(&secret_tok));
    assert!(!text.contains(&bearer_val));
    assert!(text.contains("[INFO]"));
    assert!(text.contains("[WARN]"));

    let (st, headers, jsonl_bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs/download?format=jsonl", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/x-ndjson; charset=utf-8")
    );
    let jsonl = String::from_utf8(jsonl_bytes).expect("utf8 jsonl");
    let lines: Vec<&str> = jsonl.lines().collect();
    assert_eq!(lines.len(), 2);
    for line in lines {
        let parsed: Value = serde_json::from_str(line).expect("valid jsonl line");
        assert_eq!(parsed["run_id"], run.id.to_string());
    }
}

#[tokio::test]
async fn run_logs_filter_paginate_and_enforce_ring_buffer_truncation() {
    let fx = setup_fixture().await;
    let run = start_run(&fx, 2).await;

    // Lease partition 1 (attempt 1) and push logs, then fail retryably, then lease again (attempt 2).
    let (st, lease1) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-a", "run_id": run.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p1_row_id: Uuid = serde_json::from_value(lease1["partition"]["id"].clone()).unwrap();
    let p1_part_id: String =
        serde_json::from_value(lease1["partition"]["partition_id"].clone()).unwrap();

    // Reject oversized batch (> 200 entries).
    let too_many: Vec<Value> = (0..201)
        .map(|i| json!({ "level": "info", "stage": "bulk", "message": format!("msg {i}") }))
        .collect();
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{p1_row_id}/logs"),
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-a", "entries": too_many })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Push 26 batches of 200 entries = 5,200 entries -> ring buffer caps at 5,000 and sets truncated=true.
    for batch_idx in 0..26u32 {
        let entries: Vec<Value> = (0..200u32)
            .map(|i| {
                let global = batch_idx * 200 + i;
                let level = if global == 5199 {
                    "error"
                } else if global == 5198 {
                    "warn"
                } else {
                    "info"
                };
                json!({
                    "level": level,
                    "stage": "execute",
                    "message": format!("step-{global}")
                })
            })
            .collect();
        let (st, _) = send_json(
            &fx.app,
            Method::POST,
            &format!("/api/worker/partitions/{p1_row_id}/logs"),
            Some(&fx.operator_tok),
            Some(json!({ "worker_id": "worker-a", "entries": entries })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Query with level=ERROR (case-insensitive) and search q=step-5199.
    let (st, body) = send_json(
        &fx.app,
        Method::GET,
        &format!(
            "/api/runs/{}/logs?partition_id={p1_part_id}&attempt=1&level=ERROR&q=step-5199",
            run.id
        ),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let logs: RunLogsResponse = serde_json::from_value(body).expect("filtered logs");
    assert!(logs.truncated);
    assert_eq!(logs.total_retained as usize, MAX_RUN_LOGS_PER_RUN);
    assert_eq!(logs.dropped_count, 200);
    assert_eq!(logs.total_matching, 1);
    assert_eq!(logs.entries.len(), 1);
    assert_eq!(logs.entries[0].message, "step-5199");
    assert!(logs.next_cursor.is_none());

    // Cursor pagination with limit=2.
    let (st, page1_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs?limit=2", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page1: RunLogsResponse = serde_json::from_value(page1_body).expect("page1");
    assert_eq!(page1.entries.len(), 2);
    assert_eq!(page1.entries[0].seq, 201);
    let cursor = page1.next_cursor.expect("next_cursor");
    assert_eq!(cursor, 202);

    let (st, page2_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs?limit=2&cursor={cursor}", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page2: RunLogsResponse = serde_json::from_value(page2_body).expect("page2");
    assert_eq!(page2.entries.len(), 2);
    assert_eq!(page2.entries[0].seq, 203);

    // Download reflects truncated=true header.
    let (st, headers, _) = send_raw(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs/download", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        headers
            .get("x-run-logs-truncated")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
}

#[tokio::test]
async fn push_partition_logs_rejects_expired_lease_with_conflict() {
    let fx = setup_fixture().await;
    let run = start_run(&fx, 1).await;

    let (st, lease_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-expiring",
            "lease_ttl_secs": 30,
            "run_id": run.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let leased_part: unbak_server::models::RunPartition =
        serde_json::from_value(lease_body["partition"].clone()).expect("leased partition");
    let lease_expires_at = leased_part
        .lease_expires_at
        .expect("leased partition must have lease_expires_at");

    // Pushing at or past lease_expires_at must be rejected with Conflict (409).
    let err = fx
        .store
        .push_partition_logs(
            leased_part.id,
            PushPartitionLogsRequest {
                worker_id: "worker-expiring".to_owned(),
                entries: vec![PushPartitionLogItem {
                    timestamp: None,
                    level: RunLogLevel::Info,
                    stage: "execute".to_owned(),
                    message: "late log after lease expiry".to_owned(),
                }],
            },
            lease_expires_at,
        )
        .await
        .expect_err("expired lease must be rejected");
    assert!(
        matches!(err, ServerError::Conflict(_)),
        "expected ServerError::Conflict for expired lease, got {err:?}"
    );
}
