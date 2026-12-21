//! Integration tests for synchronous connection/sink CRUD, bounded test probes,
//! ADR 0008 enforcement, 409 Conflict reference guards, audit entries, and realtime events.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;
use std::time::Instant;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    Connection, ConnectionTestResponse, DeleteConnectionResponse, DeleteSinkResponse,
    LoginResponse, PolicyEnvironment, ProbeStepStatus, Role, SecretRef, SinkRecord, TargetMode,
};
use unbak_server::probes::validate_probe_ip;
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, ProbePolicy, RealtimeEventKind,
    build_router, hash_password_async, secret_string,
};
use uuid::Uuid;

struct Harness {
    store: Arc<InMemoryStore>,
    events: EventHub,
    state: AppState,
    app: Router,
    admin_token: String,
    operator_token: String,
    viewer_token: String,
}

async fn setup() -> Harness {
    setup_with(|state| state).await
}

async fn setup_with(configure: impl FnOnce(AppState) -> AppState) -> Harness {
    setup_with_store(InMemoryStore::new(), configure).await
}

async fn setup_with_store(
    store: InMemoryStore,
    configure: impl FnOnce(AppState) -> AppState,
) -> Harness {
    let store = Arc::new(store);
    let users = [
        ("crud-admin", "Synthetic Admin", vec![Role::Admin]),
        ("crud-operator", "Synthetic Operator", vec![Role::Operator]),
        ("crud-viewer", "Synthetic Viewer", vec![Role::Viewer]),
    ];
    for (username, display_name, roles) in users {
        let password_hash = hash_password_async(secret_string("synthetic-test-pass-123!"))
            .await
            .expect("hash password");
        store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: display_name.to_owned(),
                password_hash,
                roles,
            })
            .await
            .expect("create user");
    }

    let state = configure(AppState::new(store.clone()));
    let events = state.events.clone();
    let app = build_router(state.clone());

    let admin_token = login(&app, "crud-admin").await;
    let operator_token = login(&app, "crud-operator").await;
    let viewer_token = login(&app, "crud-viewer").await;

    Harness {
        store,
        events,
        state,
        app,
        admin_token,
        operator_token,
        viewer_token,
    }
}

async fn login(app: &Router, username: &str) -> String {
    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": username,
            "password": "synthetic-test-pass-123!"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    let parsed: LoginResponse = serde_json::from_value(body).expect("parse login");
    parsed.access_token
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
    let req = if let Some(json_body) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json_body.to_string()))
            .expect("build request")
    } else {
        builder.body(Body::empty()).expect("build request")
    };
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .expect("read body");
    let val: Value = serde_json::from_slice(&bytes).expect("json response");
    (status, val)
}

#[tokio::test]
async fn connections_and_sinks_crud_rbac_adr0008_audit_and_events() {
    let h = setup().await;
    let mut rx = h.events.subscribe();

    // Register a synthetic key in Keys so secret_id validation can succeed.
    let (status, key_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-claims-ro-key",
            "purpose": "connection_credential",
            "kek_id": "kek-synthetic-01",
            "algorithm": "AES-256-GCM",
            "ciphertext": "c3ludGhldGljLWNpcGhlcnRleHQ=",
            "wrapped_dek": "c3ludGhldGljLXdyYXBwZWQtZGVr"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{key_val}");
    let secret: SecretRef = serde_json::from_value(key_val).expect("parse secret");

    // Creating a connection with a nonexistent secret_id fails with a clear 422 message.
    let missing_secret = Uuid::new_v4();
    let (status, err_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "bad-secret-conn",
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"},
            "secret_id": missing_secret
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err_val}");
    assert!(
        err_val["error"]["message"]
            .as_str()
            .unwrap()
            .contains("secret_id"),
        "expected field-level secret_id validation error, got {err_val}"
    );

    // Operator creates a connection with the valid secret_id.
    let (status, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "claims-pg",
            "kind": "postgres",
            "config": {"host": "pg.synthetic.example", "port": 5432, "database": "claims"},
            "secret_id": secret.id
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{conn_val}");
    let conn: Connection = serde_json::from_value(conn_val).expect("parse connection");
    assert_eq!(conn.secret_id, Some(secret.id));

    // Viewer cannot PATCH, DELETE, or test connections/sinks.
    for (method, path, payload) in [
        (
            Method::PATCH,
            format!("/api/connections/{}", conn.id),
            Some(json!({"name": "nope"})),
        ),
        (
            Method::DELETE,
            format!("/api/connections/{}", conn.id),
            None,
        ),
        (
            Method::POST,
            "/api/connections/test".to_owned(),
            Some(json!({"kind": "postgres", "config": {}})),
        ),
        (
            Method::POST,
            format!("/api/connections/{}/test", conn.id),
            None,
        ),
        (
            Method::POST,
            "/api/sinks/test".to_owned(),
            Some(json!({"kind": "clickhouse", "config": {}})),
        ),
    ] {
        let (st, _) = send_json(&h.app, method, &path, Some(&h.viewer_token), payload).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "viewer must be forbidden on {path}"
        );
    }

    // ADR 0008: PATCH rejects inline credential keys in config.
    let (status, err_val) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", conn.id),
        Some(&h.operator_token),
        Some(json!({
            "config": {"host": "pg.synthetic.example", "password": "secret"}
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err_val}");
    assert!(
        err_val["error"]["message"]
            .as_str()
            .unwrap()
            .contains("ADR 0008")
    );

    // Operator updates connection name, config, and clears secret_id with explicit null.
    let (status, updated_val) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", conn.id),
        Some(&h.operator_token),
        Some(json!({
            "name": "claims-pg-v2",
            "config": {"host": "pg2.synthetic.example", "port": 5433, "database": "claims_v2"},
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated_val}");
    let updated: Connection = serde_json::from_value(updated_val).expect("parse updated conn");
    assert_eq!(updated.name, "claims-pg-v2");
    assert_eq!(updated.config["port"], 5433);
    assert_eq!(updated.secret_id, None);

    // Create, update, and delete a sink.
    let (status, sink_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "ch-dev",
            "kind": "clickhouse",
            "config": {"endpoint": "http://ch.synthetic.example:8123", "database": "dev_db"},
            "secret_id": secret.id
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sink_val}");
    let sink: SinkRecord = serde_json::from_value(sink_val).expect("parse sink");

    // ADR 0008 on sink PATCH: reject embedded URL credentials.
    let (status, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/sinks/{}", sink.id),
        Some(&h.operator_token),
        Some(json!({
            "object_store_url": "s3://user:pass@bucket/prefix/"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, sink_upd_val) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/sinks/{}", sink.id),
        Some(&h.operator_token),
        Some(json!({
            "name": "ch-staging",
            "config": {"endpoint": "http://ch-stg.synthetic.example:8123", "database": "stg_db"}
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{sink_upd_val}");
    let sink_upd: SinkRecord = serde_json::from_value(sink_upd_val).expect("parse updated sink");
    assert_eq!(sink_upd.name, "ch-staging");
    // Omitted secret_id preserves existing value.
    assert_eq!(sink_upd.secret_id, Some(secret.id));

    // Delete unused sink and connection.
    let (status, del_sink_val) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/sinks/{}", sink.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{del_sink_val}");
    let del_sink: DeleteSinkResponse =
        serde_json::from_value(del_sink_val).expect("parse del sink");
    assert!(del_sink.deleted);
    assert_eq!(del_sink.sink_id, sink.id);

    let (status, del_conn_val) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{}", conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{del_conn_val}");
    let del_conn: DeleteConnectionResponse =
        serde_json::from_value(del_conn_val).expect("parse del conn");
    assert!(del_conn.deleted);
    assert_eq!(del_conn.connection_id, conn.id);

    // Collect realtime events and verify all 4 new kinds were broadcast.
    let mut kinds = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        kinds.push(ev.event.kind);
    }
    assert!(kinds.contains(&RealtimeEventKind::ConnectionUpdated));
    assert!(kinds.contains(&RealtimeEventKind::ConnectionDeleted));
    assert!(kinds.contains(&RealtimeEventKind::SinkUpdated));
    assert!(kinds.contains(&RealtimeEventKind::SinkDeleted));

    // Verify hash-chained & PQC-signed audit log integrity and action entries.
    let (status, verify_val) = send_json(
        &h.app,
        Method::GET,
        "/api/audit/verify",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{verify_val}");
    assert_eq!(verify_val["chain_valid"], true);
    assert_eq!(verify_val["pqc_signatures_valid"], true);

    let (status, audit_val) = send_json(
        &h.app,
        Method::GET,
        "/api/audit?limit=50",
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{audit_val}");
    let actions: Vec<&str> = audit_val["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["action"].as_str())
        .collect();
    for expected in [
        "connection.create",
        "connection.update",
        "connection.delete",
        "sink.create",
        "sink.update",
        "sink.delete",
    ] {
        assert!(
            actions.contains(&expected),
            "missing audit action `{expected}` in {actions:?}"
        );
    }
}

#[tokio::test]
async fn delete_blocks_with_409_when_referenced_by_snapshots_or_pipelines() {
    let h = setup().await;

    // Create connection + sink.
    let (_, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "ref-conn",
            "kind": "mssql-bak",
            "config": {"uri": "s3://synthetic-bucket/bak/"}
        })),
    )
    .await;
    let conn: Connection = serde_json::from_value(conn_val).expect("conn");

    let (_, sink_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "ref-sink",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-warehouse/iceberg/",
            "config": {"namespace": "claims_lake"}
        })),
    )
    .await;
    let sink: SinkRecord = serde_json::from_value(sink_val).expect("sink");

    // Register a snapshot referencing `conn`.
    let _snap = h
        .store
        .register_snapshot(
            conn.id,
            "RefDB_full.bak".to_owned(),
            Some("RefDB".to_owned()),
            None,
            vec![],
        )
        .await
        .expect("register snapshot");

    // Deleting `conn` must fail with 409 Conflict due to snapshot reference.
    let (status, err_val) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{}", conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err_val}");
    assert!(
        err_val["error"]["message"]
            .as_str()
            .unwrap()
            .contains("snapshot"),
        "expected snapshot reference message, got {err_val}"
    );

    // Create a second connection without snapshots and bind a pipeline to it + `sink`.
    let (_, conn2_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "pipe-conn",
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"}
        })),
    )
    .await;
    let conn2: Connection = serde_json::from_value(conn2_val).expect("conn2");

    // Create an approver for four-eyes approval of the policy version.
    let approver_hash = hash_password_async(secret_string("synthetic-test-pass-123!"))
        .await
        .expect("hash");
    h.store
        .create_user(NewUser {
            username: "crud-approver".to_owned(),
            display_name: "Synthetic Approver".to_owned(),
            password_hash: approver_hash,
            roles: vec![Role::Approver],
        })
        .await
        .expect("create approver");
    let approver_token = login(&h.app, "crud-approver").await;

    let (status, pol_val) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.admin_token),
        Some(json!({
            "name": "ref-policy",
            "connection_id": conn2.id,
            "sink_id": sink.id,
            "environment": PolicyEnvironment::ProdAnalytics,
            "target_mode": TargetMode::Lake
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{pol_val}");
    let pol_id = pol_val["id"].as_str().unwrap().to_owned();

    let (status, ver_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions"),
        Some(&h.admin_token),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "items",
                    "columns": [{
                        "column": "id",
                        "action": "keep"
                    }],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ver_val}");

    let (status, sub_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/submit"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{sub_val}");

    let (status, app_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/approve"),
        Some(&approver_token),
        Some(json!({"comment": "approved for ref test"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{app_val}");

    let (status, pipe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_token),
        Some(json!({
            "name": "ref-pipeline",
            "connection_id": conn2.id,
            "sink_id": sink.id,
            "policy_id": pol_id,
            "policy_version": 1,
            "target_mode": TargetMode::Lake
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{pipe_val}");

    // Both `conn2` and `sink` are blocked from deletion with 409 Conflict.
    let (status, err_conn2) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{}", conn2.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err_conn2}");
    assert!(
        err_conn2["error"]["message"]
            .as_str()
            .unwrap()
            .contains("pipeline")
    );

    let (status, err_sink) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/sinks/{}", sink.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err_sink}");
    assert!(
        err_sink["error"]["message"]
            .as_str()
            .unwrap()
            .contains("pipeline")
    );
}

#[tokio::test]
async fn synchronous_test_probes_validate_config_secrets_and_reachability_within_timeout() {
    // Explicitly opt into loopback probing with a short long-poll window for fast timeout assertions.
    let h = setup_with(|s| {
        s.with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(250))
    })
    .await;

    // Register a synthetic secret so secret_id check passes.
    let (_, key_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "probe-key",
            "purpose": "connection_credential",
            "kek_id": "kek-synthetic-01",
            "algorithm": "AES-256-GCM",
            "ciphertext": "c3ludGhldGlj",
            "wrapped_dek": "c3ludGhldGlj"
        })),
    )
    .await;
    let secret: SecretRef = serde_json::from_value(key_val).expect("secret");

    // 1. Draft Postgres probe with a worker leasing and completing -> ok=true, Pass, worker_id set!
    let worker_app = h.app.clone();
    let worker_tok = h.operator_token.clone();
    let worker_task = tokio::spawn(async move {
        for _ in 0..40 {
            let (st, lease_val) = send_json(
                &worker_app,
                Method::POST,
                "/api/worker/probes/lease",
                Some(&worker_tok),
                Some(json!({"worker_id": "worker-test-1", "lease_ttl_secs": 30})),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{lease_val}");
            if let Some(lease) = lease_val.get("lease").and_then(|v| v.as_object()) {
                let job_id = lease["job"]["id"].as_str().expect("job id");
                let mut steps: Vec<serde_json::Value> =
                    serde_json::from_value(lease["job"]["steps"].clone()).expect("steps");
                steps.push(json!({
                    "name": "TLS & Credentials",
                    "status": "pass",
                    "message": "TLS negotiated; authenticated as `postgres` via SCRAM-SHA-256",
                    "latency_ms": 12
                }));
                let (pst, _) = send_json(
                    &worker_app,
                    Method::POST,
                    &format!("/api/worker/probes/{job_id}/progress"),
                    Some(&worker_tok),
                    Some(json!({"worker_id": "worker-test-1", "steps": steps})),
                )
                .await;
                assert_eq!(pst, StatusCode::OK);

                steps.push(json!({
                    "name": "Read Access",
                    "status": "pass",
                    "message": "Verified `SELECT 1` and schema visibility on PostgreSQL",
                    "latency_ms": 8
                }));
                let (cst, _) = send_json(
                    &worker_app,
                    Method::POST,
                    &format!("/api/worker/probes/{job_id}/complete"),
                    Some(&worker_tok),
                    Some(json!({
                        "worker_id": "worker-test-1",
                        "steps": steps,
                        "total_latency_ms": 20
                    })),
                )
                .await;
                assert_eq!(cst, StatusCode::OK);
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    });

    let started = Instant::now();
    let (status, resp_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"},
            "secret_id": secret.id
        })),
    )
    .await;
    worker_task.await.expect("worker join");
    assert_eq!(status, StatusCode::OK, "{resp_val}");
    assert!(started.elapsed().as_secs() < 5);
    let resp: ConnectionTestResponse = serde_json::from_value(resp_val).expect("parse probe");
    // PostgreSQL live probes preserve the advisory `Worker discovery` warning step (local .bak only),
    // so overall status is `Warning` (`ok == false`) while all four verification steps pass.
    assert!(
        !resp.ok,
        "expected postgres probe with Worker discovery warning to report ok=false: {resp:?}"
    );
    assert_eq!(resp.status, ProbeStepStatus::Warning);
    assert_eq!(resp.worker_id.as_deref(), Some("worker-test-1"));
    let job_id = resp.job_id.expect("job_id present");
    assert_eq!(resp.steps.len(), 5);
    assert!(
        resp.steps
            .iter()
            .any(|s| s.name == "Worker discovery" && s.status == ProbeStepStatus::Warning)
    );
    assert!(
        resp.steps
            .iter()
            .filter(|s| s.name != "Worker discovery")
            .all(|s| s.status == ProbeStepStatus::Pass)
    );

    // Polling GET /api/probe-jobs/{job_id} returns the completed job.
    let (get_st, job_val) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/probe-jobs/{job_id}"),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(get_st, StatusCode::OK, "{job_val}");
    assert_eq!(job_val["status"], "completed");

    // 2. Saved connection probe (`POST /api/connections/{id}/test`) with no worker -> Partial check (warning, ok=false).
    let (_, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "live-pg",
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"}
        })),
    )
    .await;
    let conn: Connection = serde_json::from_value(conn_val).expect("conn");

    let (status, by_id_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{}/test", conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{by_id_val}");
    let by_id: ConnectionTestResponse = serde_json::from_value(by_id_val).expect("probe by id");
    assert!(
        !by_id.ok,
        "partial check with warning/skipped steps must never report ok=true"
    );
    assert_eq!(by_id.status, ProbeStepStatus::Warning);
    assert!(by_id.job_id.is_some());
    assert!(
        by_id
            .steps
            .iter()
            .any(|s| s.status == ProbeStepStatus::Skipped)
    );
    assert!(
        by_id
            .steps
            .iter()
            .any(|s| s.status == ProbeStepStatus::Warning && s.hint.is_some())
    );

    // 3. Misconfigured Postgres probe (missing host + nonexistent secret) -> fatal immediately (no worker job).
    let (status, bad_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"database": "claims"},
            "secret_id": Uuid::new_v4()
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{bad_val}");
    let bad: ConnectionTestResponse = serde_json::from_value(bad_val).expect("bad probe");
    assert!(!bad.ok);
    assert_eq!(bad.status, ProbeStepStatus::Fatal);
    assert!(bad.job_id.is_none());
    for step in bad
        .steps
        .iter()
        .filter(|s| s.status == ProbeStepStatus::Fatal)
    {
        assert!(
            step.hint.is_some(),
            "every fatal step must include a hint: {step:?}"
        );
    }

    // 4. Draft ClickHouse sink probe without a worker -> Partial check (warning, ok=false, job_id set).
    let (status, ch_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "config": {"endpoint": "http://127.0.0.1:8123", "database": "clinical"},
            "secret_id": secret.id
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{ch_val}");
    let ch: ConnectionTestResponse = serde_json::from_value(ch_val).expect("ch probe");
    assert!(!ch.ok);
    assert_eq!(ch.status, ProbeStepStatus::Warning);
    assert!(ch.job_id.is_some());

    // 5. Saved Iceberg sink probe (`POST /api/sinks/{id}/test`) without a worker -> Partial check (warning, ok=false).
    let (_, ice_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "iceberg-probe",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-warehouse/iceberg/",
            "config": {"namespace": "claims_lake"},
            "secret_id": secret.id
        })),
    )
    .await;
    let ice: SinkRecord = serde_json::from_value(ice_val).expect("ice sink");

    let (status, ice_probe_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/sinks/{}/test", ice.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{ice_probe_val}");
    let ice_probe: ConnectionTestResponse =
        serde_json::from_value(ice_probe_val).expect("ice probe");
    assert!(!ice_probe.ok);
    assert_eq!(ice_probe.status, ProbeStepStatus::Warning);
    assert!(ice_probe.job_id.is_some());
}

#[tokio::test]
async fn probes_reject_ssrf_targets_and_do_not_leak_local_filesystem_existence() {
    // Default strict policy: blocks loopback, metadata, link-local, RFC 1918, CGNAT, ULA, etc.
    let h =
        setup_with(|s| s.with_probe_long_poll_timeout(std::time::Duration::from_millis(50))).await;

    let blocked_hosts = [
        "169.254.169.254",
        "169.254.1.1",
        "127.0.0.1",
        "localhost",
        "::1",
        "fd00:ec2::254",
        "metadata.google.internal",
        "::ffff:169.254.169.254",
        "::ffff:127.0.0.1",
        "fe80::1",
        "0.0.0.0",
        "::",
        "224.0.0.1",
        "255.255.255.255",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "100.64.0.1",
        "192.0.0.1",
        "198.18.0.1",
        "192.0.2.1",
        "fc00::1",
        "64:ff9b::169.254.169.254",
        "::ffff:0:169.254.169.254",
        "2002:a9fe:a9fe::1",
        "2001:db8::1",
        "[::1]",
        "fe80::1%eth0",
    ];

    for host in blocked_hosts {
        let (status, resp_val) = send_json(
            &h.app,
            Method::POST,
            "/api/connections/test",
            Some(&h.operator_token),
            Some(json!({
                "kind": "postgres",
                "config": {"host": host, "port": 5432, "database": "claims"}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "host={host}: {resp_val}");
        let resp: ConnectionTestResponse = serde_json::from_value(resp_val).expect("parse probe");
        assert!(!resp.ok, "SSRF host `{host}` must be blocked");
        assert_eq!(resp.status, ProbeStepStatus::Fatal, "host={host}");
        let net_step = resp.steps.last().expect("reachability step");
        assert!(
            net_step.message.contains("blocked by SSRF policy")
                || net_step.message.contains("blocked address"),
            "expected SSRF policy message for `{host}`, got: {:?}",
            net_step.message
        );
    }

    // Also verify sink probes block SSRF targets (e.g., ClickHouse pointing to IMDS).
    let (status, sink_ssrf_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "config": {"endpoint": "http://169.254.169.254:80", "database": "claims"}
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{sink_ssrf_val}");
    let sink_ssrf: ConnectionTestResponse =
        serde_json::from_value(sink_ssrf_val).expect("parse sink probe");
    assert!(!sink_ssrf.ok);
    assert_eq!(sink_ssrf.status, ProbeStepStatus::Fatal);

    // Verify allow_private_networks opt-in allows RFC1918/CGNAT/ULA while keeping metadata/loopback/link-local blocked.
    let private_ok = ProbePolicy {
        allow_private_networks: true,
        allow_loopback: false,
    };
    for ip_str in [
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "100.64.0.1",
        "fc00::1",
    ] {
        let ip: std::net::IpAddr = ip_str.parse().unwrap();
        assert!(
            validate_probe_ip(ip, private_ok).is_ok(),
            "expected {ip_str} allowed when allow_private_networks=true"
        );
    }
    for always_blocked in [
        "169.254.169.254",
        "fd00:ec2::254",
        "127.0.0.1",
        "::1",
        "::ffff:169.254.169.254",
        "::ffff:127.0.0.1",
        "64:ff9b::169.254.169.254",
        "::ffff:0:169.254.169.254",
        "2002:a9fe:a9fe::1",
        "fe80::1",
        "0.0.0.0",
        "255.255.255.255",
    ] {
        let ip: std::net::IpAddr = always_blocked.parse().unwrap();
        assert!(
            validate_probe_ip(ip, private_ok).is_err(),
            "expected {always_blocked} to remain unconditionally blocked"
        );
    }

    // Verify distinct SSRF rejection hints for private networks, loopback, and always-blocked targets.
    for private_host in [
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "100.64.0.1",
        "fc00::1",
        "::ffff:10.0.0.1",
    ] {
        let (status, resp_val) = send_json(
            &h.app,
            Method::POST,
            "/api/connections/test",
            Some(&h.operator_token),
            Some(json!({
                "kind": "postgres",
                "config": {"host": private_host, "port": 5432, "database": "claims"}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "host={private_host}: {resp_val}");
        let resp: ConnectionTestResponse = serde_json::from_value(resp_val).expect("parse probe");
        assert!(!resp.ok);
        assert_eq!(resp.status, ProbeStepStatus::Fatal);
        let hint = resp
            .steps
            .last()
            .and_then(|s| s.hint.as_deref())
            .expect("private network rejection must include a hint");
        assert!(
            hint.contains("--probe-allow-private-networks"),
            "expected --probe-allow-private-networks in hint for `{private_host}`, got: {hint}"
        );
    }

    for loopback_host in ["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"] {
        let (status, resp_val) = send_json(
            &h.app,
            Method::POST,
            "/api/connections/test",
            Some(&h.operator_token),
            Some(json!({
                "kind": "postgres",
                "config": {"host": loopback_host, "port": 5432, "database": "claims"}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "host={loopback_host}: {resp_val}");
        let resp: ConnectionTestResponse = serde_json::from_value(resp_val).expect("parse probe");
        assert!(!resp.ok);
        assert_eq!(resp.status, ProbeStepStatus::Fatal);
        let hint = resp
            .steps
            .last()
            .and_then(|s| s.hint.as_deref())
            .expect("loopback rejection must include a hint");
        assert!(
            hint.to_ascii_lowercase().contains("loopback")
                && hint.to_ascii_lowercase().contains("compose"),
            "expected loopback + Compose service hostname hint for `{loopback_host}`, got: {hint}"
        );
        assert!(
            !hint.contains("--probe-allow-private-networks"),
            "loopback hint must not suggest --probe-allow-private-networks for `{loopback_host}`, got: {hint}"
        );
    }

    // Even when allow_private_networks is enabled, cloud metadata and link-local addresses remain
    // unconditionally blocked and their hints never suggest enabling any CLI flag.
    let h_private = setup_with(|s| {
        s.with_probe_policy(ProbePolicy {
            allow_private_networks: true,
            allow_loopback: false,
        })
    })
    .await;
    for metadata_host in [
        "169.254.169.254",
        "fd00:ec2::254",
        "metadata.google.internal",
        "fe80::1",
    ] {
        let (status, resp_val) = send_json(
            &h_private.app,
            Method::POST,
            "/api/connections/test",
            Some(&h_private.operator_token),
            Some(json!({
                "kind": "postgres",
                "config": {"host": metadata_host, "port": 5432, "database": "claims"}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "host={metadata_host}: {resp_val}");
        let resp: ConnectionTestResponse = serde_json::from_value(resp_val).expect("parse probe");
        assert!(
            !resp.ok,
            "`{metadata_host}` must remain blocked even with allow_private_networks=true"
        );
        assert_eq!(resp.status, ProbeStepStatus::Fatal);
        let hint = resp
            .steps
            .last()
            .and_then(|s| s.hint.as_deref())
            .expect("always-blocked rejection must include a hint");
        assert!(
            !hint.contains("--"),
            "always-blocked hint for `{metadata_host}` must not suggest enabling any CLI flag, got: {hint}"
        );
    }

    // Verify file:// URIs without --allowed-backup-dir fail with the exact same validation
    // message as POST /api/connections (no pass-then-fail contradiction and no existence oracle).
    let (_, existing_file_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {"uri": "file:///etc/hosts"}
        })),
    )
    .await;
    let (_, missing_file_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {"uri": "file:///nonexistent-unbak-control-plane-path-12345"}
        })),
    )
    .await;
    let (create_status, create_err_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "unconfined-abs-bak",
            "kind": "mssql-bak",
            "config": {"uri": "file:///etc/hosts"}
        })),
    )
    .await;
    assert_eq!(create_status, StatusCode::UNPROCESSABLE_ENTITY);
    let create_err_msg = create_err_val["error"]["message"]
        .as_str()
        .expect("422 error message");

    let existing_probe: ConnectionTestResponse =
        serde_json::from_value(existing_file_val).expect("existing file probe");
    let missing_probe: ConnectionTestResponse =
        serde_json::from_value(missing_file_val).expect("missing file probe");
    assert!(!existing_probe.ok);
    assert!(!missing_probe.ok);
    assert_eq!(existing_probe.status, ProbeStepStatus::Fatal);
    assert_eq!(missing_probe.status, ProbeStepStatus::Fatal);
    assert_eq!(existing_probe.steps[0].name, "Configuration");
    assert_eq!(existing_probe.steps[0].status, ProbeStepStatus::Fatal);
    assert_eq!(existing_probe.steps[0].message, create_err_msg);
    assert!(existing_probe.job_id.is_none());
    assert_eq!(
        existing_probe.steps[0].message, missing_probe.steps[0].message,
        "unconfined file:// probe must not expose an existence oracle"
    );

    // With --allowed-backup-dir configured (or for relative paths), existing vs missing files
    // return identical Partial-check probe results because the control plane never calls std::fs.
    let h_confined = setup_with_store(
        InMemoryStore::new().with_allowed_backup_dir(std::path::PathBuf::from("/etc")),
        |state| state.with_probe_long_poll_timeout(std::time::Duration::from_millis(50)),
    )
    .await;
    let (_, confined_existing_val) = send_json(
        &h_confined.app,
        Method::POST,
        "/api/connections/test",
        Some(&h_confined.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {"uri": "file:///etc/hosts"}
        })),
    )
    .await;
    let (_, confined_missing_val) = send_json(
        &h_confined.app,
        Method::POST,
        "/api/connections/test",
        Some(&h_confined.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {"uri": "file:///etc/nonexistent-unbak-control-plane-path-12345"}
        })),
    )
    .await;
    let confined_existing: ConnectionTestResponse =
        serde_json::from_value(confined_existing_val).expect("confined existing probe");
    let confined_missing: ConnectionTestResponse =
        serde_json::from_value(confined_missing_val).expect("confined missing probe");
    assert!(!confined_existing.ok);
    assert!(!confined_missing.ok);
    assert_eq!(confined_existing.status, ProbeStepStatus::Warning);
    assert_eq!(confined_missing.status, ProbeStepStatus::Warning);
    assert_eq!(confined_existing.steps[0].status, ProbeStepStatus::Pass);
    assert_eq!(
        confined_existing.steps.last().unwrap().status,
        ProbeStepStatus::Skipped
    );
    assert!(confined_existing.job_id.is_some());
    assert_eq!(
        confined_existing.steps.last().unwrap().message,
        confined_missing.steps.last().unwrap().message,
        "confined file:// probe must not expose an existence oracle"
    );

    // Relative local .bak paths pass pre-flight configuration validation and save even without
    // --allowed-backup-dir (without a worker, probe returns Partial check with job_id).
    let (_, rel_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {"uri": "sample.bak"}
        })),
    )
    .await;
    let rel_probe: ConnectionTestResponse =
        serde_json::from_value(rel_probe_val).expect("relative probe");
    assert_eq!(rel_probe.status, ProbeStepStatus::Warning);
    assert_eq!(rel_probe.steps[0].status, ProbeStepStatus::Pass);
    assert!(rel_probe.job_id.is_some());
    let (rel_create_status, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "relative-local-bak",
            "kind": "mssql-bak",
            "config": {"uri": "sample.bak"}
        })),
    )
    .await;
    assert_eq!(rel_create_status, StatusCode::CREATED);
}

#[tokio::test]
async fn probe_endpoints_return_429_when_concurrency_semaphore_is_saturated() {
    let h = setup_with(|s| s.with_probe_concurrency_limit(1)).await;

    // Hold the sole probe permit so incoming probe requests hit backpressure.
    let sem = h.state.probe_semaphore();
    let _held = sem.acquire_owned().await.expect("acquire permit");

    let (status, err_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {"uri": "s3://synthetic-bucket/bak/"}
        })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{err_val}");
    assert_eq!(err_val["error"]["code"], "too_many_requests");

    let (status, sink_err_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-warehouse/iceberg/",
            "config": {"namespace": "claims_lake"}
        })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{sink_err_val}");
    assert_eq!(sink_err_val["error"]["code"], "too_many_requests");
}

#[tokio::test]
async fn delete_blocks_with_409_when_referenced_by_policies_or_active_discovery_jobs() {
    let h = setup().await;

    // Create a connection + sink and bind a policy (without creating any pipeline or snapshot).
    let (_, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "policy-ref-conn",
            "kind": "mssql-bak",
            "config": {"uri": "s3://synthetic-bucket/bak/"}
        })),
    )
    .await;
    let conn: Connection = serde_json::from_value(conn_val).expect("conn");

    let (_, sink_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "policy-ref-sink",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-warehouse/iceberg/",
            "config": {"namespace": "claims_lake"}
        })),
    )
    .await;
    let sink: SinkRecord = serde_json::from_value(sink_val).expect("sink");

    let (status, pol_val) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.admin_token),
        Some(json!({
            "name": "fk-policy",
            "connection_id": conn.id,
            "sink_id": sink.id,
            "environment": PolicyEnvironment::ProdAnalytics,
            "target_mode": TargetMode::Lake
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{pol_val}");

    // Both connection and sink must be blocked from deletion due to policy FK references.
    let (status, err_conn) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{}", conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err_conn}");
    assert!(
        err_conn["error"]["message"]
            .as_str()
            .unwrap()
            .contains("policy")
    );

    let (status, err_sink) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/sinks/{}", sink.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err_sink}");
    assert!(
        err_sink["error"]["message"]
            .as_str()
            .unwrap()
            .contains("policy")
    );

    // Create a second connection and enqueue an active discovery job -> delete must return 409.
    let (_, disc_conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "discovery-ref-conn",
            "kind": "mssql-bak",
            "config": {"uri": "s3://synthetic-bucket/bak2/"}
        })),
    )
    .await;
    let disc_conn: Connection = serde_json::from_value(disc_conn_val).expect("disc_conn");

    let (status, job_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{}/discover", disc_conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{job_val}");

    let (status, err_disc) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{}", disc_conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err_disc}");
    assert!(
        err_disc["error"]["message"]
            .as_str()
            .unwrap()
            .contains("discovery job")
    );
}

#[tokio::test]
async fn patch_trims_name_and_kind_before_uniqueness_check_and_persistence() {
    let h = setup().await;

    let (_, c1_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "alpha-conn",
            "kind": "postgres",
            "config": {"host": "pg1.example.com", "port": 5432, "database": "db1"}
        })),
    )
    .await;
    let c1: Connection = serde_json::from_value(c1_val).expect("c1");

    let (_, c2_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "beta-conn",
            "kind": "postgres",
            "config": {"host": "pg2.example.com", "port": 5432, "database": "db2"}
        })),
    )
    .await;
    let c2: Connection = serde_json::from_value(c2_val).expect("c2");

    // Renaming c2 to "  alpha-conn  " must collide with c1 after trimming.
    let (status, dup_val) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", c2.id),
        Some(&h.operator_token),
        Some(json!({"name": "  alpha-conn  "})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{dup_val}");

    // Renaming c1 with surrounding whitespace trims both name and kind.
    let (status, trimmed_val) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", c1.id),
        Some(&h.operator_token),
        Some(json!({"name": "  alpha-trimmed  ", "kind": "  postgres  "})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{trimmed_val}");
    let trimmed: Connection = serde_json::from_value(trimmed_val).expect("trimmed");
    assert_eq!(trimmed.name, "alpha-trimmed");
    assert_eq!(trimmed.kind, "postgres");

    // Same trimming behavior for sinks.
    let (_, s1_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "sink-one",
            "kind": "clickhouse",
            "config": {"endpoint": "http://ch1.example.com:8123", "database": "db1"}
        })),
    )
    .await;
    let s1: SinkRecord = serde_json::from_value(s1_val).expect("s1");

    let (status, s_trimmed_val) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/sinks/{}", s1.id),
        Some(&h.operator_token),
        Some(json!({"name": "  sink-one-trimmed  ", "kind": "  clickhouse  "})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{s_trimmed_val}");
    let s_trimmed: SinkRecord = serde_json::from_value(s_trimmed_val).expect("s_trimmed");
    assert_eq!(s_trimmed.name, "sink-one-trimmed");
    assert_eq!(s_trimmed.kind, "clickhouse");
}

#[tokio::test]
async fn live_connection_probes_preserve_worker_discovery_step_for_postgres_and_mssql_bak() {
    use unbak_server::models::{LeaseProbeJobResponse, ProbeJob, ProbeStepResult};

    let h = setup_with(|state| {
        state.with_probe_long_poll_timeout(std::time::Duration::from_millis(60))
    })
    .await;

    let cases = [
        (
            "postgres",
            json!({
                "host": "pg.synthetic.example",
                "port": 5432,
                "database": "claims"
            }),
            ProbeStepStatus::Warning,
            "live PostgreSQL snapshot discovery is not yet enabled",
        ),
        (
            "mssql-bak",
            json!({ "uri": "s3://synthetic-backups/sample.bak" }),
            ProbeStepStatus::Warning,
            "cloud object-store URI discovery is not yet enabled",
        ),
        (
            "mssql-bak",
            json!({ "uri": "sample.bak" }),
            ProbeStepStatus::Pass,
            "Ready for local .bak snapshot discovery.",
        ),
    ];

    for (kind, config, expected_status, expected_msg) in cases {
        // 1) Partial timeout response (no worker leased) must preserve Worker discovery.
        let (status, partial_val) = send_json(
            &h.app,
            Method::POST,
            "/api/connections/test",
            Some(&h.operator_token),
            Some(json!({ "kind": kind, "config": config })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "kind={kind}: {partial_val}");
        let partial: ConnectionTestResponse =
            serde_json::from_value(partial_val).expect("parse partial probe");
        let partial_disc = partial
            .steps
            .iter()
            .find(|s| s.name == "Worker discovery")
            .unwrap_or_else(|| {
                panic!(
                    "partial probe for kind={kind} missing Worker discovery step: {:?}",
                    partial.steps
                )
            });
        assert_eq!(partial_disc.status, expected_status);
        assert!(
            partial_disc.message.contains(expected_msg),
            "unexpected Worker discovery message for kind={kind}: {}",
            partial_disc.message
        );

        // 2) Simulate a worker leasing the job, cloning lease.job.steps, appending stage 1 & 2,
        //    and completing the probe -> completed response must also preserve Worker discovery.
        let (lease_status, lease_val) = send_json(
            &h.app,
            Method::POST,
            "/api/worker/probes/lease",
            Some(&h.operator_token),
            Some(json!({ "worker_id": "worker-local-1", "lease_ttl_secs": 30 })),
        )
        .await;
        assert_eq!(lease_status, StatusCode::OK, "{lease_val}");
        let leased: LeaseProbeJobResponse =
            serde_json::from_value(lease_val).expect("parse lease response");
        let lease = leased.lease.expect("expected leased probe job");
        assert!(
            lease.job.steps.iter().any(|s| s.name == "Worker discovery"),
            "enqueued job steps for kind={kind} must include Worker discovery"
        );

        let mut completed_steps = lease.job.steps.clone();
        completed_steps.push(ProbeStepResult {
            name: "TLS & Credentials".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "Verified on worker".to_owned(),
            hint: None,
            latency_ms: Some(15),
        });
        completed_steps.push(ProbeStepResult {
            name: "Read Access".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "Read access verified".to_owned(),
            hint: None,
            latency_ms: Some(10),
        });
        let (comp_status, comp_val) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/worker/probes/{}/complete", lease.job.id),
            Some(&h.operator_token),
            Some(json!({
                "worker_id": "worker-local-1",
                "steps": completed_steps,
                "total_latency_ms": 25
            })),
        )
        .await;
        assert_eq!(comp_status, StatusCode::OK, "{comp_val}");
        let completed_job: ProbeJob =
            serde_json::from_value(comp_val).expect("parse completed probe job");
        let completed_res = completed_job
            .result
            .expect("completed job must carry ConnectionTestResponse");
        let comp_disc = completed_res
            .steps
            .iter()
            .find(|s| s.name == "Worker discovery")
            .expect("completed probe must include Worker discovery step");
        assert_eq!(comp_disc.status, expected_status);
        assert!(comp_disc.message.contains(expected_msg));
    }
}

#[tokio::test]
async fn leased_probe_timeout_returns_lease_owner_and_intermediate_progress() {
    use unbak_server::models::{LeaseProbeJobResponse, ProbeJob, ProbeJobStatus, ProbeStepResult};

    let h = setup_with(|state| {
        state.with_probe_long_poll_timeout(std::time::Duration::from_millis(200))
    })
    .await;

    // Background worker task: leases the probe job immediately, reports intermediate stage 1
    // progress, and holds the lease past the 200ms long-poll timeout.
    let worker_app = h.app.clone();
    let worker_token = h.operator_token.clone();
    let worker_handle = tokio::spawn(async move {
        // Poll briefly until the test endpoint enqueues the job.
        let lease = loop {
            let (st, val) = send_json(
                &worker_app,
                Method::POST,
                "/api/worker/probes/lease",
                Some(&worker_token),
                Some(json!({ "worker_id": "worker-local-1", "lease_ttl_secs": 30 })),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{val}");
            let parsed: LeaseProbeJobResponse =
                serde_json::from_value(val).expect("parse lease response");
            if let Some(l) = parsed.lease {
                break l;
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        };

        let mut progress_steps = lease.job.steps.clone();
        progress_steps.push(ProbeStepResult {
            name: "TLS & Credentials".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "TLS 1.3 handshake and SCRAM-SHA-256 verified".to_owned(),
            hint: None,
            latency_ms: Some(45),
        });
        let (prog_st, prog_val) = send_json(
            &worker_app,
            Method::POST,
            &format!("/api/worker/probes/{}/progress", lease.job.id),
            Some(&worker_token),
            Some(json!({
                "worker_id": "worker-local-1",
                "steps": progress_steps
            })),
        )
        .await;
        assert_eq!(prog_st, StatusCode::OK, "{prog_val}");
        (lease.job.id, progress_steps)
    });

    // Run POST /api/connections/test; it will wait 200ms while worker holds the lease.
    let (status, resp_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {
                "host": "pg.synthetic.example",
                "port": 5432,
                "database": "claims"
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp_val}");
    let (leased_job_id, mut final_steps) = worker_handle.await.expect("worker task");

    let resp: ConnectionTestResponse =
        serde_json::from_value(resp_val).expect("parse leased timeout response");
    assert!(!resp.ok);
    assert_eq!(resp.status, ProbeStepStatus::Warning);
    assert_eq!(resp.job_id, Some(leased_job_id));
    assert_eq!(
        resp.worker_id.as_deref(),
        Some("worker-local-1"),
        "leased timeout must identify active worker_id"
    );

    let verification = resp
        .steps
        .iter()
        .find(|s| s.name == "Worker verification")
        .expect("Worker verification step");
    assert!(
        verification.message.contains("worker-local-1"),
        "expected lease owner in message, got: {}",
        verification.message
    );
    assert!(
        !verification.message.contains("no active worker"),
        "leased timeout must not claim no active worker leased the job: {}",
        verification.message
    );
    // Intermediate TLS & Credentials step and Worker discovery step must both be preserved.
    assert!(
        resp.steps
            .iter()
            .any(|s| s.name == "TLS & Credentials" && s.status == ProbeStepStatus::Pass),
        "expected intermediate TLS & Credentials step in {:?}",
        resp.steps
    );
    assert!(
        resp.steps
            .iter()
            .any(|s| s.name == "Worker discovery" && s.status == ProbeStepStatus::Warning),
        "expected Worker discovery step in {:?}",
        resp.steps
    );

    // Worker completes the job after timeout -> GET /api/probe-jobs/{job_id} reflects completion.
    final_steps.push(ProbeStepResult {
        name: "Read Access".to_owned(),
        status: ProbeStepStatus::Pass,
        message: "Verified SELECT 1 on PostgreSQL".to_owned(),
        hint: None,
        latency_ms: Some(12),
    });
    let (comp_st, comp_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/probes/{leased_job_id}/complete"),
        Some(&h.operator_token),
        Some(json!({
            "worker_id": "worker-local-1",
            "steps": final_steps,
            "total_latency_ms": 260
        })),
    )
    .await;
    assert_eq!(comp_st, StatusCode::OK, "{comp_val}");

    let (get_st, get_val) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/probe-jobs/{leased_job_id}"),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(get_st, StatusCode::OK, "{get_val}");
    let job: ProbeJob = serde_json::from_value(get_val).expect("parse probe job");
    assert_eq!(job.status, ProbeJobStatus::Completed);
    let final_res = job.result.expect("final result");
    assert_eq!(final_res.worker_id.as_deref(), Some("worker-local-1"));
    assert!(
        final_res
            .steps
            .iter()
            .any(|s| s.name == "Read Access" && s.status == ProbeStepStatus::Pass)
    );
}
