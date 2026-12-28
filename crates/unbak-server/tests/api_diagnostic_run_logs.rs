//! Integration & security tests for dual-tier redacted and diagnostic run logs with RBAC gating:
//! - `Permission::RunsDiagnosticLogs` (`runs:diagnostic_logs`) enforcement on `POST /api/pipelines/{id}/runs`
//!   when `diagnostic_logging: true`, and on `GET /api/runs/{id}/logs?mode=diagnostic` and
//!   `GET /api/runs/{id}/logs/download?mode=diagnostic`.
//! - Default `diagnostic_logging: false` on manual runs.
//! - Value redaction (`<redacted>`) in standard redacted logs vs value retention in diagnostic logs,
//!   with credentials/tokens scrubbed in BOTH streams.
//! - Envelope encryption at rest for diagnostic run log messages (`unbak_keys::EnvelopeCipher`).
//! - `Cache-Control: no-store` response header and hash-chained, ML-DSA-65 signed audit trail entries
//!   on diagnostic log view and download.
//! - Bounded 24-hour TTL expiration and automatic purge of diagnostic logs while preserving redacted logs.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use jiff::Timestamp;
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditListResponse, LoginResponse, Role, Run, RunLogMode, RunLogsResponse,
};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    run_scheduler_tick, secret_string, verify_chain,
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
    app: Router,
    operator_tok: String,
    admin_tok: String,
    viewer_tok: String,
    steward_tok: String,
    pipeline_id: Uuid,
}

async fn setup_fixture() -> Fixture {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let op_pw = format!("synth-op-{}!Aa1", Uuid::new_v4());
    let ad_pw = format!("synth-ad-{}!Aa1", Uuid::new_v4());
    let vw_pw = format!("synth-vw-{}!Aa1", Uuid::new_v4());
    let st_pw = format!("synth-st-{}!Aa1", Uuid::new_v4());

    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.diag",
        &op_pw,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let admin_tok = create_and_login(
        &app,
        &store,
        "admin.diag",
        &ad_pw,
        vec![Role::Approver, Role::Admin],
    )
    .await;
    let viewer_tok =
        create_and_login(&app, &store, "viewer.diag", &vw_pw, vec![Role::Viewer]).await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.diag",
        &st_pw,
        vec![Role::DataSteward],
    )
    .await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-mssql-diag",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic-diag.bak" }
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
            "name": "synth-ch-diag",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_diag" }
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
            "name": "synth-diag-policy",
            "description": "Synthetic policy for diagnostic run log tests",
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
                        { "column": "DateOfBirth", "action": "drop", "classification": "phi.direct" }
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
        Some(&admin_tok),
        Some(json!({ "comment": "approved for diagnostic log tests" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-diag-pipeline",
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
        app,
        operator_tok,
        admin_tok,
        viewer_tok,
        steward_tok,
        pipeline_id,
    }
}

#[tokio::test]
async fn diagnostic_run_logs_enforce_rbac_redaction_encryption_audit_and_ttl() {
    let fx = setup_fixture().await;

    // 1. Default run omits diagnostic_logging -> defaults to false.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let default_run: Run = serde_json::from_value(body).expect("default run");
    assert!(!default_run.diagnostic_logging);
    assert!(default_run.diagnostic_expires_at.is_none());
    assert!(default_run.diagnostic_reason.is_none());

    // 2. User without runs:diagnostic_logs (steward or viewer) cannot start a diagnostic run -> 403.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.steward_tok),
        Some(json!({
            "partition_count": 1,
            "diagnostic_logging": true,
            "diagnostic_reason": "unauthorized attempt"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.viewer_tok),
        Some(json!({
            "partition_count": 1,
            "diagnostic_logging": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // ADR 0012 SoD: default Admin does NOT hold runs:diagnostic_logs (prevents bypassing samples:unmask).
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.admin_tok),
        Some(json!({
            "partition_count": 1,
            "diagnostic_logging": true,
            "diagnostic_reason": "admin SoD boundary check"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 3. Operator with runs:diagnostic_logs starts a diagnostic run with a reason.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.operator_tok),
        Some(json!({
            "partition_count": 1,
            "diagnostic_logging": true,
            "diagnostic_reason": "Investigate INC-4821 DateOfBirth parse failure"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let diag_run: Run = serde_json::from_value(body).expect("diagnostic run");
    assert!(diag_run.diagnostic_logging);
    assert!(diag_run.diagnostic_expires_at.is_some());
    assert_eq!(
        diag_run.diagnostic_reason.as_deref(),
        Some("Investigate INC-4821 DateOfBirth parse failure")
    );

    // Lease the partition as worker (operator token has RunsExecute) and push logs with PII + credentials.
    let (st, lease_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-diag-1", "run_id": diag_run.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let diag_part_id: Uuid =
        serde_json::from_value(lease_body["partition"]["id"].clone()).expect("partition id");
    let diag_part_key = lease_body["partition"]["partition_id"]
        .as_str()
        .expect("partition key")
        .to_owned();

    let sample_line = "transform_error column=dbo.Patients.DateOfBirth value='1984-13-42' email=patient.zero@example.org ref=123-45-6789 auth=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig uri=postgres://svc:hunter2@db.example:5432/prod";
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{diag_part_id}/logs"),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-diag-1",
            "entries": [
                {
                    "level": "info",
                    "stage": "extract",
                    "message": "Partition 0 started for dbo.Patients"
                },
                {
                    "level": "error",
                    "stage": "transform",
                    "message": sample_line
                }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 4. Verify envelope encryption at rest: raw diagnostic values must NOT appear in ciphertext,
    //    and each entry binds a distinct per-run/per-entry AAD secret_id (ADR 0008).
    let ciphertext = fx
        .store
        .diagnostic_run_log_ciphertext_for_test(diag_run.id)
        .expect("ciphertext query")
        .expect("diagnostic ciphertext present");
    assert!(!ciphertext.is_empty());
    let lossy = String::from_utf8_lossy(&ciphertext);
    assert!(!lossy.contains("1984-13-42"));
    assert!(!lossy.contains("patient.zero@example.org"));
    assert!(!lossy.contains("123-45-6789"));

    let secret_ids = fx
        .store
        .diagnostic_run_log_secret_ids_for_test(diag_run.id)
        .expect("secret_ids query");
    assert_eq!(secret_ids.len(), 2);
    let expected_prefix = format!("{}:{}:1:", diag_run.id, diag_part_key);
    assert!(secret_ids[0].starts_with(&expected_prefix));
    assert!(secret_ids[1].starts_with(&expected_prefix));
    assert_ne!(
        secret_ids[0], secret_ids[1],
        "each diagnostic log entry must have a unique AAD secret_id"
    );

    // 5. Viewer (catalog:read only) can view & download redacted logs, but gets 403 on mode=diagnostic.
    let (st, headers, bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs", diag_run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(headers.get(header::CACHE_CONTROL).is_none());
    let redacted_resp: RunLogsResponse = serde_json::from_slice(&bytes).expect("redacted response");
    assert_eq!(redacted_resp.mode, RunLogMode::Redacted);
    assert!(redacted_resp.diagnostic_enabled);
    assert!(!redacted_resp.diagnostic_expired);
    assert_eq!(redacted_resp.entries.len(), 2);
    let redacted_err = &redacted_resp.entries[1].message;
    assert!(redacted_err.contains("dbo.Patients.DateOfBirth"));
    assert!(!redacted_err.contains("1984-13-42"));
    assert!(!redacted_err.contains("patient.zero@example.org"));
    assert!(!redacted_err.contains("123-45-6789"));
    assert!(!redacted_err.contains("eyJhbGciOiJIUzI1NiJ9"));
    assert!(!redacted_err.contains("hunter2"));
    assert!(redacted_err.contains("<redacted>"));

    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs?mode=diagnostic", diag_run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        &format!(
            "/api/runs/{}/logs/download?format=text&mode=diagnostic",
            diag_run.id
        ),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Default Admin also gets 403 on diagnostic view/download (ADR 0012 SoD).
    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs?mode=diagnostic", diag_run.id),
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        &format!(
            "/api/runs/{}/logs/download?format=text&mode=diagnostic",
            diag_run.id
        ),
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 6. Operator with runs:diagnostic_logs can view mode=diagnostic with Cache-Control: no-store.
    let (st, headers, bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs?mode=diagnostic", diag_run.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let diag_resp: RunLogsResponse = serde_json::from_slice(&bytes).expect("diagnostic response");
    assert_eq!(diag_resp.mode, RunLogMode::Diagnostic);
    assert!(diag_resp.diagnostic_enabled);
    assert!(!diag_resp.diagnostic_expired);
    assert_eq!(diag_resp.entries.len(), 2);
    let diag_err = &diag_resp.entries[1].message;
    // Data values retained for debugging:
    assert!(diag_err.contains("'1984-13-42'"));
    assert!(diag_err.contains("patient.zero@example.org"));
    assert!(diag_err.contains("123-45-6789"));
    // Credentials STILL scrubbed:
    assert!(!diag_err.contains("eyJhbGciOiJIUzI1NiJ9"));
    assert!(!diag_err.contains("hunter2"));

    // 7. Operator downloads mode=diagnostic in JSONL format with Cache-Control: no-store.
    let (st, headers, bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!(
            "/api/runs/{}/logs/download?format=jsonl&mode=diagnostic",
            diag_run.id
        ),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        headers.get("x-run-logs-mode").and_then(|v| v.to_str().ok()),
        Some("diagnostic")
    );
    assert_eq!(
        headers
            .get("x-run-logs-diagnostic-expired")
            .and_then(|v| v.to_str().ok()),
        Some("false")
    );
    let dl_body = String::from_utf8(bytes).expect("utf8 jsonl");
    assert!(dl_body.contains("1984-13-42"));
    assert!(!dl_body.contains("eyJhbGciOiJIUzI1NiJ9"));
    assert!(!dl_body.contains("hunter2"));

    // 8. Verify hash-chained & signed audit events for diagnostic view and download.
    let (st, audit_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_val).expect("audit list");
    assert!(audit.chain_valid);
    let run_id_str = diag_run.id.to_string();
    let view_event = audit
        .entries
        .iter()
        .find(|e| e.action == "run.diagnostic_logs.view" && e.resource_id == run_id_str)
        .expect("run.diagnostic_logs.view audit entry");
    assert!(view_event.actor_id.is_some());
    assert!(view_event.pqc_signature_b64.is_some());
    assert_eq!(view_event.metadata["mode"], "diagnostic");

    let dl_event = audit
        .entries
        .iter()
        .find(|e| e.action == "run.diagnostic_logs.download" && e.resource_id == run_id_str)
        .expect("run.diagnostic_logs.download audit entry");
    assert!(dl_event.actor_id.is_some());
    assert!(dl_event.pqc_signature_b64.is_some());
    assert_eq!(dl_event.metadata["mode"], "diagnostic");
    assert_eq!(dl_event.metadata["format"], "jsonl");

    verify_chain(&audit.entries).expect("hash chain verifies cleanly");

    // 9. Expire diagnostic TTL -> diagnostic logs return diagnostic_expired=true and empty entries,
    //    while redacted logs remain intact.
    let past = Timestamp::from_millisecond(1_000_000).expect("past timestamp");
    fx.store
        .set_run_diagnostic_expires_at_for_test(diag_run.id, past)
        .expect("set diagnostic expiration");

    let (st, headers, bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs?mode=diagnostic", diag_run.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let expired_resp: RunLogsResponse = serde_json::from_slice(&bytes).expect("expired response");
    assert!(expired_resp.diagnostic_enabled);
    assert!(expired_resp.diagnostic_expired);
    assert!(expired_resp.entries.is_empty());

    // Confirm ciphertext buffer was purged on expiration.
    assert!(
        fx.store
            .diagnostic_run_log_ciphertext_for_test(diag_run.id)
            .expect("ciphertext query after expiry")
            .is_none()
    );

    // Calling GET /runs/{id}/logs?mode=diagnostic on an expired run must NOT append a new
    // run.diagnostic_logs.view audit entry (count remains 1 from the pre-expiry read in step 6).
    let (st, audit_after_expired_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let audit_after_expired: AuditListResponse =
        serde_json::from_value(audit_after_expired_val).expect("audit list after expiry");
    let diag_view_count_after_expiry = audit_after_expired
        .entries
        .iter()
        .filter(|e| e.action == "run.diagnostic_logs.view" && e.resource_id == run_id_str)
        .count();
    assert_eq!(
        diag_view_count_after_expiry, 1,
        "expired diagnostic log read must not append a run.diagnostic_logs.view audit entry"
    );

    // Download after expiration sets X-Run-Logs-Diagnostic-Expired: true and returns empty body.
    let (st, headers, bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!(
            "/api/runs/{}/logs/download?format=text&mode=diagnostic",
            diag_run.id
        ),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        headers
            .get("x-run-logs-diagnostic-expired")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    assert!(bytes.is_empty());

    // Calling GET /runs/{id}/logs/download?mode=diagnostic on an expired run must NOT append a new
    // run.diagnostic_logs.download audit entry (count remains 1 from the pre-expiry download in step 7).
    let (st, audit_after_expired_dl_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let audit_after_expired_dl: AuditListResponse =
        serde_json::from_value(audit_after_expired_dl_val).expect("audit list after expiry dl");
    let diag_dl_count_after_expiry = audit_after_expired_dl
        .entries
        .iter()
        .filter(|e| e.action == "run.diagnostic_logs.download" && e.resource_id == run_id_str)
        .count();
    assert_eq!(
        diag_dl_count_after_expiry, 1,
        "expired diagnostic log download must not append a run.diagnostic_logs.download audit entry"
    );

    // Redacted logs are still intact after diagnostic expiration.
    let (st, _, bytes) = send_raw(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/logs?mode=redacted", diag_run.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let still_redacted: RunLogsResponse =
        serde_json::from_slice(&bytes).expect("still redacted response");
    assert_eq!(still_redacted.entries.len(), 2);
    assert!(still_redacted.diagnostic_expired);
}

#[tokio::test]
async fn background_scheduler_tick_purges_expired_unvisited_diagnostic_run_logs() {
    let fx = setup_fixture().await;

    // Start a diagnostic run and push an encrypted diagnostic entry.
    let (st, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.operator_tok),
        Some(json!({
            "partition_count": 1,
            "diagnostic_logging": true,
            "diagnostic_reason": "Verify background TTL purge"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let diag_run: Run = serde_json::from_value(body).expect("diagnostic run");

    let (st, lease_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-diag-ttl", "run_id": diag_run.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let part_id: Uuid =
        serde_json::from_value(lease_body["partition"]["id"].clone()).expect("partition id");

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{part_id}/logs"),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-diag-ttl",
            "entries": [{
                "level": "error",
                "stage": "transform",
                "message": "parse_error value='1984-13-42'"
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    assert!(
        fx.store
            .diagnostic_run_log_ciphertext_for_test(diag_run.id)
            .expect("ciphertext before expiry")
            .is_some()
    );

    // Expire the run's diagnostic TTL without ever reading its logs, then run a scheduler tick.
    let past = Timestamp::from_millisecond(1_000_000).expect("past timestamp");
    fx.store
        .set_run_diagnostic_expires_at_for_test(diag_run.id, past)
        .expect("set diagnostic expiration");

    let events = EventHub::new();
    let _ = run_scheduler_tick(fx.store.as_ref(), &events, Timestamp::now())
        .await
        .expect("scheduler tick");

    assert!(
        fx.store
            .diagnostic_run_log_ciphertext_for_test(diag_run.id)
            .expect("ciphertext after background sweep")
            .is_none(),
        "background scheduler tick must purge unvisited expired diagnostic run logs"
    );
}
