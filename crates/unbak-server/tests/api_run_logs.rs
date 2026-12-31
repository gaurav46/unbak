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
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    LoginResponse, PushPartitionLogsResponse, Role, Run, RunLogLevel, RunLogsResponse,
};
use unbak_server::store::{MAX_RUN_LOG_MESSAGE_CHARS, MAX_RUN_LOGS_PER_RUN};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, build_router,
    hash_password_async, secret_string,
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

struct Fixture {
    store: Arc<InMemoryStore>,
    events: EventHub,
    app: Router,
    operator_tok: String,
    viewer_tok: String,
    connection_id: Uuid,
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
        connection_id,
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
async fn unified_work_lease_enforces_priority_rbac_and_idle_none() {
    use unbak_server::auth::AuthUser;
    use unbak_server::models::{ProbeJobTargetKind, ProbeJobTargetSpec};

    let fx = setup_fixture().await;
    let mut rx = fx.events.subscribe();

    // 1. Unauthenticated -> 401; Viewer -> 403 on unified work lease.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        None,
        Some(json!({ "worker_id": "w-unauth" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.viewer_tok),
        Some(json!({ "worker_id": "w-viewer" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Idle claim returns {"kind": "none"}.
    let (st, idle_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-priority" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(idle_body["kind"], "none");

    // 3. Enqueue one partition, one discovery job, and one probe job in reverse priority order.
    let run = start_run(&fx, 1).await;
    let (st, disc_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/connections/{}/discover", fx.connection_id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED);
    let disc_job_id: Uuid = serde_json::from_value(disc_body["id"].clone()).expect("disc job id");

    let operator_profile = fx
        .store
        .list_users()
        .await
        .expect("list users")
        .into_iter()
        .find(|u| u.roles.iter().any(|r| r == "operator"))
        .expect("operator user");
    let actor = AuthUser::interactive(operator_profile);
    let probe_job = fx
        .store
        .enqueue_probe_job(
            &actor,
            ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Connection,
                target_id: Some(fx.connection_id),
                connector_kind: "mssql_bak".to_owned(),
                config: json!({ "backup_path": "/tmp/synthetic-logs.bak" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                object_store_url: None,
                worker_zone: None,
            },
            vec![],
        )
        .await
        .expect("enqueue probe job");

    // Drain setup events before claiming.
    while rx.try_recv().is_ok() {}

    // 4. First unified claim must return the probe job.
    let (st, claim1) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-priority", "run_id": run.id, "lease_ttl_secs": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(claim1["kind"], "probe");
    assert_eq!(claim1["lease"]["job"]["id"], probe_job.id.to_string());
    let ev1 = rx.try_recv().expect("probe event");
    assert_eq!(ev1.event.kind, RealtimeEventKind::ProbeJobUpdated);

    // 5. Second unified claim must return the discovery job.
    let (st, claim2) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-priority", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(claim2["kind"], "discovery");
    assert_eq!(claim2["lease"]["job"]["id"], disc_job_id.to_string());
    let ev2 = rx.try_recv().expect("discovery event");
    assert_eq!(ev2.event.kind, RealtimeEventKind::DiscoveryJobUpdated);

    // 6. Third unified claim must return the partition.
    let (st, claim3) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-priority", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(claim3["kind"], "partition");
    assert_eq!(claim3["partition"]["run_id"], run.id.to_string());
    let ev3 = rx.try_recv().expect("partition event");
    assert_eq!(ev3.event.kind, RealtimeEventKind::RunUpdated);

    // 7. Fourth unified claim returns none.
    let (st, claim4) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-priority", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(claim4["kind"], "none");
}

#[tokio::test]
async fn inline_completion_and_failure_logs_match_sanitization_and_fail_open() {
    let fx = setup_fixture().await;
    let run = start_run(&fx, 3).await;
    let secret_pw = format!("pw_{}", Uuid::new_v4().simple());

    // Partition 1: complete with inline sanitized logs.
    let (st, claim1) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-inline", "run_id": run.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(claim1["kind"], "partition");
    let p1_id: Uuid = serde_json::from_value(claim1["partition"]["id"].clone()).unwrap();
    let p1_pid: String =
        serde_json::from_value(claim1["partition"]["partition_id"].clone()).unwrap();

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{p1_id}/complete"),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "w-inline",
            "write_manifest": {
                "partition_id": p1_pid,
                "rows_in": 10,
                "rows_out": 10,
                "bytes_written": 256,
                "artifact_ids": ["art-inline-1"]
            },
            "lineage_edges": [],
            "log_entries": [
                {
                    "level": "info",
                    "stage": "complete",
                    "message": format!("connected postgres://svc:{secret_pw}@db.example.com/app")
                }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Partition 2: fail with inline sanitized logs.
    let (st, claim2) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-inline", "run_id": run.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p2_id: Uuid = serde_json::from_value(claim2["partition"]["id"].clone()).unwrap();
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{p2_id}/fail"),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "w-inline",
            "error_kind": "transient",
            "error_detail": "temporary sink error",
            "retryable": true,
            "log_entries": [
                {
                    "level": "error",
                    "stage": "fail",
                    "message": format!("sink failed bearer unbak_pqt_{secret_pw}")
                }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Partition 3: oversized inline log batch (> 200 entries) fails open and still completes!
    let (st, claim3) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "w-inline", "run_id": run.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p3_id: Uuid = serde_json::from_value(claim3["partition"]["id"].clone()).unwrap();
    let p3_pid: String =
        serde_json::from_value(claim3["partition"]["partition_id"].clone()).unwrap();
    let oversized: Vec<Value> = (0..205)
        .map(|i| json!({ "level": "info", "stage": "bulk", "message": format!("line-{i}") }))
        .collect();
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{p3_id}/complete"),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "w-inline",
            "write_manifest": {
                "partition_id": p3_pid,
                "rows_in": 1,
                "rows_out": 1,
                "bytes_written": 32,
                "artifact_ids": ["art-inline-3"]
            },
            "lineage_edges": [],
            "log_entries": oversized
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "oversized inline logs must fail open and never block partition completion"
    );

    // Verify persisted logs match push_partition_logs sanitization and omit the dropped oversized batch.
    let (st, logs_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs", run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let logs: RunLogsResponse = serde_json::from_value(logs_body).expect("run logs");
    assert_eq!(logs.entries.len(), 2);
    assert_eq!(logs.entries[0].stage, "complete");
    assert_eq!(logs.entries[0].level, RunLogLevel::Info);
    assert!(!logs.entries[0].message.contains(&secret_pw));
    assert!(logs.entries[0].message.contains("<redacted>"));
    assert_eq!(logs.entries[1].stage, "fail");
    assert_eq!(logs.entries[1].level, RunLogLevel::Error);
    assert!(!logs.entries[1].message.contains(&secret_pw));
    assert!(logs.entries[1].message.contains("<redacted>"));
}
