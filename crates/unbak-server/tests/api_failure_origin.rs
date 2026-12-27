//! Integration tests for structured partition failure origin classification and run remediation
//! target resolution:
//! - `POST /api/worker/partitions/{id}/fail` stores `failure_origin` and `error_category` on
//!   `RunPartition` and returns them in `GET /api/runs/{id}`.
//! - Legacy worker payloads omitting `failure_origin` and `error_category` are accepted with both
//!   fields defaulting to `None`.
//! - `GET /api/runs/{id}` resolves `connection_id`, `sink_id`, and `policy_id` from the parent
//!   pipeline so the UI can link directly to the failing resource.
//! - Retrying failed partitions clears `failure_origin` and `error_category`.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{LoginResponse, Role, Run, RunPartition};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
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
        .expect("read body")
        .to_vec();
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
    app: Router,
    operator_tok: String,
    connection_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
    pipeline_id: Uuid,
}

async fn setup_fixture() -> Fixture {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let app = build_router(AppState::new(store.clone()).with_events(events));

    let op_pw = format!("synth-op-{}!Aa1", Uuid::new_v4());
    let ap_pw = format!("synth-ap-{}!Aa1", Uuid::new_v4());

    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.origin",
        &op_pw,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver.origin",
        &ap_pw,
        vec![Role::Approver, Role::Admin],
    )
    .await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-pg-origin",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic-origin.bak" }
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
            "name": "synth-ch-origin",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_origin" }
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
            "name": "synth-origin-policy",
            "description": "Synthetic policy for failure origin tests",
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
                    "table_name": "Encounters",
                    "columns": [
                        { "column": "EncounterId", "action": "keep", "classification": "public" }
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
        Some(json!({ "comment": "approved for synthetic origin tests" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-origin-pipeline",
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
        app,
        operator_tok,
        connection_id,
        sink_id,
        policy_id,
        pipeline_id,
    }
}

#[tokio::test]
async fn fail_partition_persists_origin_and_category_and_accepts_legacy_payloads() {
    let fx = setup_fixture().await;

    // Run 1: modern worker payload with failure_origin and error_category.
    let (st, run_val) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run: Run = serde_json::from_value(run_val).expect("run");
    assert_eq!(run.connection_id, Some(fx.connection_id));
    assert_eq!(run.sink_id, Some(fx.sink_id));
    assert_eq!(run.policy_id, Some(fx.policy_id));

    let (st, lease_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-origin-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let leased: RunPartition =
        serde_json::from_value(lease_val["partition"].clone()).expect("leased partition");

    let (st, failed_val) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", leased.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-origin-1",
            "error_kind": "auth",
            "error_detail": "source credential rejected (HTTP 401)",
            "retryable": false,
            "failure_origin": "source",
            "error_category": "auth"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let failed_part: RunPartition = serde_json::from_value(failed_val).expect("failed partition");
    assert_eq!(failed_part.failure_origin.as_deref(), Some("source"));
    assert_eq!(failed_part.error_category.as_deref(), Some("auth"));

    // GET /api/runs/{id} returns both the persisted origin/category and resolved remediation targets.
    let (st, detail_val) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}", run.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let detail: Run = serde_json::from_value(detail_val).expect("run detail");
    assert_eq!(detail.connection_id, Some(fx.connection_id));
    assert_eq!(detail.sink_id, Some(fx.sink_id));
    assert_eq!(detail.policy_id, Some(fx.policy_id));
    let detail_part = detail
        .partitions
        .iter()
        .find(|p| p.id == leased.id)
        .expect("leased partition present in run detail");
    assert_eq!(detail_part.failure_origin.as_deref(), Some("source"));
    assert_eq!(detail_part.error_category.as_deref(), Some("auth"));

    // Retrying failed partitions clears failure_origin and error_category.
    let (st, retry_val) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/runs/{}/retry-failed", run.id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let retried_run: Run = serde_json::from_value(retry_val).expect("retried run");
    let retried_part = retried_run
        .partitions
        .iter()
        .find(|p| p.id == leased.id)
        .expect("retried partition present");
    assert!(retried_part.failure_origin.is_none());
    assert!(retried_part.error_category.is_none());

    // Lease again and fail with a legacy payload omitting failure_origin & error_category.
    let (st, lease2_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-legacy-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let leased2: RunPartition =
        serde_json::from_value(lease2_val["partition"].clone()).expect("leased2 partition");

    let (st, legacy_failed_val) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", leased2.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-legacy-1",
            "error_kind": "transient",
            "error_detail": "legacy network timeout",
            "retryable": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let legacy_failed: RunPartition =
        serde_json::from_value(legacy_failed_val).expect("legacy failed partition");
    assert!(legacy_failed.failure_origin.is_none());
    assert!(legacy_failed.error_category.is_none());
    assert_eq!(legacy_failed.error_kind.as_deref(), Some("transient"));
}

#[tokio::test]
async fn fail_partition_rejects_non_allowlisted_origin_and_category() {
    let fx = setup_fixture().await;

    let (st, run_val) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", fx.pipeline_id),
        Some(&fx.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let _run: Run = serde_json::from_value(run_val).expect("run");

    let (st, lease_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.operator_tok),
        Some(json!({ "worker_id": "worker-validate-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let leased: RunPartition =
        serde_json::from_value(lease_val["partition"].clone()).expect("leased partition");

    // Arbitrary failure_origin is rejected with 422 and leaves the lease intact.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", leased.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-validate-1",
            "error_kind": "data",
            "error_detail": "unexpected failure",
            "retryable": false,
            "failure_origin": "arbitrary_origin",
            "error_category": "data"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Arbitrary error_category is rejected with 422 and leaves the lease intact.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", leased.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-validate-1",
            "error_kind": "data",
            "error_detail": "unexpected failure",
            "retryable": false,
            "failure_origin": "source",
            "error_category": "arbitrary_category"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // A valid canonical payload still succeeds on the intact lease.
    let (st, ok_val) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", leased.id),
        Some(&fx.operator_tok),
        Some(json!({
            "worker_id": "worker-validate-1",
            "error_kind": "rate_limit",
            "error_detail": "HTTP 429 too many requests",
            "retryable": true,
            "failure_origin": "sink",
            "error_category": "rate_limit"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ok_part: RunPartition = serde_json::from_value(ok_val).expect("valid failed partition");
    assert_eq!(ok_part.failure_origin.as_deref(), Some("sink"));
    assert_eq!(ok_part.error_category.as_deref(), Some("rate_limit"));
}
