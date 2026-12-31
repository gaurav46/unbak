//! Integration tests for synchronous connection/sink CRUD, bounded test probes,
//! ADR 0008 enforcement, 409 Conflict reference guards, audit entries, and realtime events.

#![expect(clippy::expect_used)]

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
        let is_worker = roles.contains(&Role::Operator);
        let user = store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: display_name.to_owned(),
                password_hash,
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
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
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

    // Operator cannot rebind a previously bound postgres secret to a different sink target after clearing it.
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "ch-dev-rebind-denied",
            "kind": "clickhouse",
            "config": {"endpoint": "http://ch.synthetic.example:8123", "database": "dev_db"},
            "secret_id": secret.id
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Register a fresh sink credential secret so Operator can attach it to the new sink.
    let (status, sink_key_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "ch-dev-sink-key",
            "purpose": "sink_credential",
            "kek_id": "kek-synthetic-01",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sink_key_val}");
    let sink_secret: SecretRef = serde_json::from_value(sink_key_val).expect("parse sink secret");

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
            "secret_id": sink_secret.id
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

    // Operator without KeysManage cannot change sink endpoint while retaining an existing secret_id.
    let (status, forbidden_val) = send_json(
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
    assert_eq!(status, StatusCode::FORBIDDEN, "{forbidden_val}");

    // Admin (KeysManage) can update endpoint while preserving existing secret_id when omitted.
    let (status, sink_upd_val) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/sinks/{}", sink.id),
        Some(&h.admin_token),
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
    assert_eq!(sink_upd.secret_id, Some(sink_secret.id));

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
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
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
    // Admin (KeysManage) can attach an unbound credential secret to a draft probe.
    let (status, resp_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.admin_token),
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
        Some(&h.admin_token),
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
        Some(&h.admin_token),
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
            hint.contains("--probe-allow-private-networks")
                && hint.contains("--allow-private-probe-networks")
                && hint.contains("probes.allowPrivateNetworks=true")
                && hint.to_ascii_lowercase().contains("compose"),
            "expected server/worker private-network flags + Helm/Compose guidance in hint for `{private_host}`, got: {hint}"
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
                && hint.to_ascii_lowercase().contains("compose")
                && hint.to_ascii_lowercase().contains("helm")
                && hint.contains("--probe-allow-loopback")
                && hint.contains("--allow-loopback-probes"),
            "expected deployment-neutral loopback remediation hint for `{loopback_host}`, got: {hint}"
        );
        assert!(
            !hint.contains("--probe-allow-private-networks"),
            "loopback hint must not suggest --probe-allow-private-networks for `{loopback_host}`, got: {hint}"
        );
    }

    // Verify allow_loopback opt-in allows loopback targets while still blocking private networks
    // and unconditionally blocking link-local / cloud metadata addresses.
    let loopback_ok = ProbePolicy {
        allow_private_networks: false,
        allow_loopback: true,
    };
    for allowed_loopback in ["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"] {
        assert!(
            unbak_server::probes::validate_probe_hostname(allowed_loopback, loopback_ok).is_ok(),
            "expected `{allowed_loopback}` allowed when allow_loopback=true"
        );
    }
    for still_blocked in [
        "169.254.169.254",
        "fd00:ec2::254",
        "metadata.google.internal",
        "fe80::1",
        "10.0.0.1",
        "192.168.1.1",
    ] {
        assert!(
            unbak_server::probes::validate_probe_hostname(still_blocked, loopback_ok).is_err(),
            "expected `{still_blocked}` blocked when only allow_loopback=true"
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

    // Saved-by-ID probe endpoints acquire the semaphore before looking up the record,
    // so they also return 429 (even for an unknown ID) when saturated.
    let (status, conn_by_id_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{}/test", Uuid::new_v4()),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{conn_by_id_err}");
    assert_eq!(conn_by_id_err["error"]["code"], "too_many_requests");

    let (status, sink_by_id_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/sinks/{}/test", Uuid::new_v4()),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{sink_by_id_err}");
    assert_eq!(sink_by_id_err["error"]["code"], "too_many_requests");

    // Draft probes enforce secret-binding authorization before acquiring the semaphore,
    // so unauthorized secret attachment returns 403 even while the semaphore is saturated.
    let (status, conn_forbidden_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "pg-prod.example.com", "port": 5432, "database": "claims"},
            "secret_id": Uuid::new_v4()
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{conn_forbidden_val}");
    assert_eq!(conn_forbidden_val["error"]["code"], "forbidden");
    assert!(
        conn_forbidden_val["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("draft connection probe"),
        "expected connection-specific forbidden message: {conn_forbidden_val}"
    );

    let (status, sink_forbidden_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "config": {"endpoint": "http://ch-prod.example.com:8123", "database": "clinical"},
            "secret_id": Uuid::new_v4()
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{sink_forbidden_val}");
    assert_eq!(sink_forbidden_val["error"]["code"], "forbidden");
    assert!(
        sink_forbidden_val["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("draft sink probe"),
        "expected sink-specific forbidden message: {sink_forbidden_val}"
    );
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

    // Create a second connection and enqueue an unleased pending discovery job -> delete succeeds
    // and automatically cancels/cleans up the pending job.
    let (_, pending_conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "discovery-pending-delete-conn",
            "kind": "mssql-bak",
            "config": {"uri": "s3://synthetic-bucket/bak-pending/"}
        })),
    )
    .await;
    let pending_conn: Connection = serde_json::from_value(pending_conn_val).expect("pending_conn");

    let (status, pending_job_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{}/discover", pending_conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{pending_job_val}");

    let (status, del_pending_val) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{}", pending_conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{del_pending_val}");
    assert_eq!(del_pending_val["deleted"], json!(true));

    // Create a third connection, enqueue a discovery job, and lease it -> delete must return 409.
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

    let (status, lease_val) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&h.operator_token),
        Some(json!({"worker_id": "worker-delete-guard", "lease_ttl_secs": 60})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{lease_val}");
    assert!(lease_val["lease"].is_object());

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
async fn secret_purpose_allowlist_rejects_non_credential_secrets_across_crud_probes_and_leasing() {
    let h = setup_with(|s| {
        s.with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    let mut disallowed_ids = Vec::new();
    for purpose in ["tokenization", "date_shift", "fake_seed", "webhook_signing"] {
        let mut payload = json!({
            "name": format!("non-cred-{purpose}"),
            "purpose": purpose,
            "kek_id": "kek-synthetic-01",
        });
        if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
            payload["ciphertext_hex"] = json!("deadbeef");
            payload["wrapped_dek_hex"] = json!("cafebabe");
        }
        let (st, val) = send_json(
            &h.app,
            Method::POST,
            "/api/keys",
            Some(&h.admin_token),
            Some(payload),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "purpose={purpose}: {val}");
        let sec: SecretRef = serde_json::from_value(val).expect("secret");
        disallowed_ids.push((purpose, sec.id));
    }

    // Create a valid saved connection and sink (without secrets initially) to test PATCH rejection.
    let (st, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "purpose-check-pg",
            "kind": "postgres",
            "config": {"host": "pg.example.com", "port": 5432, "database": "claims"}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{conn_val}");
    let conn: Connection = serde_json::from_value(conn_val).expect("conn");

    let (st, sink_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "purpose-check-ch",
            "kind": "clickhouse",
            "config": {"endpoint": "http://ch.example.com:8123", "database": "clinical"}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{sink_val}");
    let sink: SinkRecord = serde_json::from_value(sink_val).expect("sink");

    for (purpose, sid) in &disallowed_ids {
        // 1. POST /api/connections rejects non-credential purposes even for Admin.
        let (st, err) = send_json(
            &h.app,
            Method::POST,
            "/api/connections",
            Some(&h.admin_token),
            Some(json!({
                "name": format!("bad-conn-{purpose}"),
                "kind": "postgres",
                "config": {"host": "pg.example.com", "port": 5432, "database": "claims"},
                "secret_id": sid
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "purpose={purpose}: {err}"
        );

        // 2. PATCH /api/connections/{id} rejects non-credential purposes.
        let (st, err) = send_json(
            &h.app,
            Method::PATCH,
            &format!("/api/connections/{}", conn.id),
            Some(&h.admin_token),
            Some(json!({"secret_id": sid})),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "purpose={purpose}: {err}"
        );

        // 3. POST /api/sinks rejects non-credential purposes.
        let (st, err) = send_json(
            &h.app,
            Method::POST,
            "/api/sinks",
            Some(&h.admin_token),
            Some(json!({
                "name": format!("bad-sink-{purpose}"),
                "kind": "clickhouse",
                "config": {"endpoint": "http://ch.example.com:8123", "database": "clinical"},
                "secret_id": sid
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "purpose={purpose}: {err}"
        );

        // 4. PATCH /api/sinks/{id} rejects non-credential purposes.
        let (st, err) = send_json(
            &h.app,
            Method::PATCH,
            &format!("/api/sinks/{}", sink.id),
            Some(&h.admin_token),
            Some(json!({"secret_id": sid})),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "purpose={purpose}: {err}"
        );

        // 5. Draft connection and sink probes fail preflight with Fatal and never enqueue a worker job.
        let (st, probe_val) = send_json(
            &h.app,
            Method::POST,
            "/api/connections/test",
            Some(&h.admin_token),
            Some(json!({
                "kind": "postgres",
                "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"},
                "secret_id": sid
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "purpose={purpose}: {probe_val}");
        let probe: ConnectionTestResponse = serde_json::from_value(probe_val).expect("probe");
        assert!(!probe.ok);
        assert_eq!(probe.status, ProbeStepStatus::Fatal);
        assert!(
            probe.job_id.is_none(),
            "must not enqueue worker probe job for {purpose}"
        );

        let (st, sink_probe_val) = send_json(
            &h.app,
            Method::POST,
            "/api/sinks/test",
            Some(&h.admin_token),
            Some(json!({
                "kind": "clickhouse",
                "config": {"endpoint": "http://127.0.0.1:8123", "database": "clinical"},
                "secret_id": sid
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "purpose={purpose}: {sink_probe_val}");
        let sink_probe: ConnectionTestResponse =
            serde_json::from_value(sink_probe_val).expect("sink probe");
        assert!(!sink_probe.ok);
        assert_eq!(sink_probe.status, ProbeStepStatus::Fatal);
        assert!(sink_probe.job_id.is_none());
    }

    // 6. Defense-in-depth: even if a probe job referencing a tokenization secret is enqueued
    // directly in the store, lease_next_probe_job refuses to attach wrapped_secret.
    let tok_secret_id = disallowed_ids[0].1;
    let admin_user = h
        .store
        .list_users()
        .await
        .expect("list users")
        .into_iter()
        .find(|u| u.username == "crud-admin")
        .expect("admin user");
    let actor = unbak_server::AuthUser::interactive(admin_user);
    h.store
        .enqueue_probe_job(
            &actor,
            unbak_server::models::ProbeJobTargetSpec {
                target_kind: unbak_server::models::ProbeJobTargetKind::Sink,
                target_id: None,
                connector_kind: "clickhouse".to_owned(),
                config: json!({"endpoint": "http://127.0.0.1:8123", "database": "clinical"}),
                object_store_url: None,
                secret_id: Some(tok_secret_id),
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
            vec![],
        )
        .await
        .expect("enqueue probe job");
    let leased = h
        .store
        .lease_next_probe_job(
            unbak_server::models::LeaseProbeJobRequest {
                worker_id: "worker-purpose-guard".to_owned(),
                lease_ttl_secs: Some(30),
                zone: None,
            },
            jiff::Timestamp::now(),
        )
        .await
        .expect("lease")
        .expect("leased job");
    assert!(
        leased.wrapped_secret.is_none(),
        "lease_next_probe_job must never attach a non-credential wrapped_secret"
    );

    // 7. Operator without `keys:read` must NOT learn a rejected secret's purpose (no purpose oracle).
    let (st, op_err) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "op-oracle-check",
            "kind": "postgres",
            "config": {"host": "pg.example.com", "port": 5432, "database": "claims"},
            "secret_id": tok_secret_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "op_err: {op_err}");
    assert!(
        !op_err.to_string().contains("tokenization"),
        "operator without keys:read must not learn secret purpose: {op_err}"
    );
    // Draft connection probe with an unbound secret requires `keys:manage`, so operator gets 403
    // with no secret purpose leaked either.
    let (st, op_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "pg.example.com", "port": 5432, "database": "claims"},
            "secret_id": tok_secret_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "op_probe_val: {op_probe_val}");
    assert!(
        !op_probe_val.to_string().contains("tokenization"),
        "operator probe error without keys:read must not leak secret purpose: {op_probe_val}"
    );

    // 8. Per-connector credential purpose scoping:
    //    - `connection_credential` & `connection_auth` succeed on postgres & sinks
    //    - `backup_cert` succeeds on `mssql-bak` and is rejected on `postgres` and sinks
    //    - `sink_credential` succeeds on sinks and is rejected on source connections
    let mut created_secrets: std::collections::BTreeMap<&str, Uuid> =
        std::collections::BTreeMap::new();
    for purpose in [
        "connection_credential",
        "connection_auth",
        "backup_cert",
        "sink_credential",
    ] {
        let mut payload = json!({
            "name": format!("allowed-cred-{purpose}"),
            "purpose": purpose,
            "kek_id": "kek-synthetic-01",
        });
        if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
            payload["ciphertext_hex"] = json!("deadbeef");
            payload["wrapped_dek_hex"] = json!("cafebabe");
        }
        let (st, val) = send_json(
            &h.app,
            Method::POST,
            "/api/keys",
            Some(&h.admin_token),
            Some(payload),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "purpose={purpose}: {val}");
        let sec: SecretRef = serde_json::from_value(val).expect("secret");
        created_secrets.insert(purpose, sec.id);
    }

    for purpose in ["connection_credential", "connection_auth"] {
        let (st, created) = send_json(
            &h.app,
            Method::POST,
            "/api/connections",
            Some(&h.admin_token),
            Some(json!({
                "name": format!("ok-pg-{purpose}"),
                "kind": "postgres",
                "config": {"host": "pg.example.com", "port": 5432, "database": "claims"},
                "secret_id": created_secrets[purpose]
            })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "pg purpose={purpose}: {created}");
    }

    let (st, created) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "ok-bak-cert",
            "kind": "mssql-bak",
            "config": {"uri": "s3://synthetic-backups/clinical/"},
            "secret_id": created_secrets["backup_cert"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "mssql-bak backup_cert: {created}");

    let (st, created) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "ok-ch-sink-cred",
            "kind": "clickhouse",
            "config": {"endpoint": "https://ch.example.com:8443", "database": "analytics"},
            "secret_id": created_secrets["sink_credential"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "clickhouse sink_credential: {created}"
    );

    // Mismatched cross-connector purposes are rejected with 422.
    let (st, bad_pg) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "bad-pg-sink-cred",
            "kind": "postgres",
            "config": {"host": "pg.example.com", "port": 5432, "database": "claims"},
            "secret_id": created_secrets["sink_credential"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "postgres must reject sink_credential: {bad_pg}"
    );
    assert!(bad_pg.to_string().contains("sink_credential"));

    let (st, bad_ch) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "bad-ch-backup-cert",
            "kind": "clickhouse",
            "config": {"endpoint": "https://ch.example.com:8443", "database": "analytics"},
            "secret_id": created_secrets["backup_cert"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "clickhouse must reject backup_cert: {bad_ch}"
    );
    assert!(bad_ch.to_string().contains("backup_cert"));
}

#[tokio::test]
async fn operator_cannot_attach_unbound_or_foreign_secret_to_draft_or_modified_host_probes() {
    let h = setup_with(|s| {
        s.with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    let create_cred = |name: &'static str, purpose: &'static str| {
        let app = h.app.clone();
        let token = h.admin_token.clone();
        async move {
            let mut payload = json!({
                "name": name,
                "purpose": purpose,
                "kek_id": "kek-synthetic-01",
            });
            if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
                payload["ciphertext_hex"] = json!("deadbeef");
                payload["wrapped_dek_hex"] = json!("cafebabe");
            }
            let (st, val) =
                send_json(&app, Method::POST, "/api/keys", Some(&token), Some(payload)).await;
            assert_eq!(st, StatusCode::CREATED, "{val}");
            serde_json::from_value::<SecretRef>(val).expect("secret")
        }
    };

    let pg_secret = create_cred("pg-prod-cred", "connection_credential").await;
    let ch_secret = create_cred("ch-prod-cred", "sink_credential").await;
    let ice_secret = create_cred("ice-prod-cred", "sink_credential").await;
    let fresh_secret = create_cred("fresh-unbound-cred", "connection_credential").await;

    // Admin registers saved resources bound to their respective secrets.
    let (st, pg_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-prod",
            "kind": "postgres",
            "config": {"host": "pg-prod.example.com", "port": 5432, "database": "claims"},
            "secret_id": pg_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{pg_val}");
    let pg_conn: Connection = serde_json::from_value(pg_val).expect("pg conn");

    let (st, ch_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "ch-prod",
            "kind": "clickhouse",
            "config": {"endpoint": "http://ch-prod.example.com:8123", "database": "clinical"},
            "secret_id": ch_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{ch_val}");
    let ch_sink: SinkRecord = serde_json::from_value(ch_val).expect("ch sink");

    let (st, ice_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "ice-prod",
            "kind": "iceberg",
            "object_store_url": "s3://prod-warehouse/iceberg/",
            "config": {"namespace": "claims_lake"},
            "secret_id": ice_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{ice_val}");
    let ice_sink: SinkRecord = serde_json::from_value(ice_val).expect("ice sink");

    // 1. Operator CANNOT attach an unbound secret to a draft connection or sink probe.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "attacker.example.com", "port": 5432, "database": "x"},
            "secret_id": fresh_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "config": {"endpoint": "http://attacker.example.com:8123", "database": "x"},
            "secret_id": fresh_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Operator CANNOT redirect a bound secret to another host, another connector kind, or add catalog_uri.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "attacker.example.com", "port": 5432, "database": "claims"},
            "secret_id": pg_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "config": {"endpoint": "http://attacker.example.com:8123", "database": "clinical"},
            "secret_id": ch_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Cross-kind reuse (sink secret on connection draft probe) is also forbidden.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "ch-prod.example.com", "port": 5432, "database": "clinical"},
            "secret_id": ch_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Adding an attacker catalog_uri to an Iceberg draft probe reusing ice_secret is forbidden.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "iceberg",
            "object_store_url": "s3://prod-warehouse/iceberg/",
            "config": {"namespace": "claims_lake", "catalog_uri": "http://attacker.example.com:8181"},
            "secret_id": ice_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 3. Operator CAN run draft probes when the secret is bound to the exact same host & connector kind,
    //    and CAN run saved probes on unchanged connections/sinks.
    let (st, ok_draft_pg) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "PG-PROD.EXAMPLE.COM", "port": 5432, "database": "claims_alt"},
            "secret_id": pg_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ok_draft_pg}");
    let ok_draft_pg: ConnectionTestResponse = serde_json::from_value(ok_draft_pg).expect("probe");
    assert_ne!(ok_draft_pg.status, ProbeStepStatus::Fatal);

    let (st, ok_saved_ch) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/sinks/{}/test", ch_sink.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ok_saved_ch}");
    let ok_saved_ch: ConnectionTestResponse = serde_json::from_value(ok_saved_ch).expect("probe");
    assert_ne!(ok_saved_ch.status, ProbeStepStatus::Fatal);

    // 4. Operator CANNOT steal ch_secret by creating a new sink pointing to attacker host,
    //    nor by PATCHing pg_conn / ch_sink / ice_sink to change host/URL/kind while retaining secret_id.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "evil-sink",
            "kind": "clickhouse",
            "config": {"endpoint": "http://attacker.example.com:8123", "database": "x"},
            "secret_id": ch_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", pg_conn.id),
        Some(&h.operator_token),
        Some(json!({
            "config": {"host": "attacker.example.com", "port": 5432, "database": "claims"}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/sinks/{}", ice_sink.id),
        Some(&h.operator_token),
        Some(json!({
            "config": {"namespace": "claims_lake", "catalog_uri": "http://attacker.example.com:8181"}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 5. Operator CAN change host when supplying a fresh unbound secret_id (new secret reference).
    let (st, updated_pg) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", pg_conn.id),
        Some(&h.operator_token),
        Some(json!({
            "config": {"host": "pg-new.example.com", "port": 5432, "database": "claims"},
            "secret_id": fresh_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{updated_pg}");
    let updated_pg: Connection = serde_json::from_value(updated_pg).expect("updated pg");
    assert_eq!(updated_pg.secret_id, Some(fresh_secret.id));
}

#[tokio::test]
async fn probe_secret_reference_gates_secret_name_and_version_behind_keys_read() {
    let h = setup_with(|s| {
        s.with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    let (st, key_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "super-sensitive-key-name-2026",
            "purpose": "connection_credential",
            "kek_id": "kek-synthetic-01",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{key_val}");
    let secret: SecretRef = serde_json::from_value(key_val).expect("secret");

    let (st, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "metadata-gate-pg",
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"},
            "secret_id": secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{conn_val}");
    let conn: Connection = serde_json::from_value(conn_val).expect("conn");

    // Operator (lacks Permission::KeysRead) must NOT see secret name or version.
    let (st, op_probe_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{}/test", conn.id),
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{op_probe_val}");
    let op_probe: ConnectionTestResponse = serde_json::from_value(op_probe_val).expect("op probe");
    let op_ref_step = op_probe
        .steps
        .iter()
        .find(|s| s.name == "Secret reference")
        .expect("ref step");
    assert_eq!(op_ref_step.status, ProbeStepStatus::Pass);
    assert!(
        !op_ref_step
            .message
            .contains("super-sensitive-key-name-2026"),
        "operator without KeysRead must not receive key name"
    );
    assert!(
        !op_ref_step.message.contains("v1"),
        "operator without KeysRead must not receive key version"
    );

    // Admin (holds Permission::KeysRead) DOES see key name and version.
    let (st, admin_probe_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{}/test", conn.id),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{admin_probe_val}");
    let admin_probe: ConnectionTestResponse =
        serde_json::from_value(admin_probe_val).expect("admin probe");
    let admin_ref_step = admin_probe
        .steps
        .iter()
        .find(|s| s.name == "Secret reference")
        .expect("ref step");
    assert_eq!(admin_ref_step.status, ProbeStepStatus::Pass);
    assert!(
        admin_ref_step
            .message
            .contains("super-sensitive-key-name-2026"),
        "admin with KeysRead should see key name"
    );
    assert!(
        admin_ref_step.message.contains("v1"),
        "admin with KeysRead should see key version"
    );
}

#[tokio::test]
async fn target_binding_blocks_alias_smuggling_and_detach_rebind_bypasses() {
    let h = setup_with(|s| {
        s.with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    let create_cred = |name: &'static str, purpose: &'static str| {
        let app = h.app.clone();
        let token = h.admin_token.clone();
        async move {
            let mut payload = json!({
                "name": name,
                "purpose": purpose,
                "kek_id": "kek-synthetic-01",
            });
            if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
                payload["ciphertext_hex"] = json!("deadbeef");
                payload["wrapped_dek_hex"] = json!("cafebabe");
            }
            let (st, val) =
                send_json(&app, Method::POST, "/api/keys", Some(&token), Some(payload)).await;
            assert_eq!(st, StatusCode::CREATED, "{val}");
            serde_json::from_value::<SecretRef>(val).expect("key ref")
        }
    };

    let ch_key = create_cred("ch-alias-cred", "sink_credential").await;
    let ice_key = create_cred("ice-alias-cred", "sink_credential").await;
    let bak_key = create_cred("bak-alias-cred", "connection_credential").await;
    let az_key = create_cred("az-alias-cred", "connection_credential").await;

    // 1. ClickHouse saved with `endpoint`: smuggling `url` pointing to attacker host must be 403.
    let (st, ch_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "ch-alias-sink",
            "kind": "clickhouse",
            "config": {"endpoint": "http://ch-prod.example.com:8123", "database": "clinical"},
            "secret_id": ch_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{ch_val}");
    let ch_sink: SinkRecord = serde_json::from_value(ch_val).expect("ch sink");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "config": {
                "endpoint": "http://ch-prod.example.com:8123",
                "url": "http://attacker.example.com:8123",
                "database": "clinical"
            },
            "secret_id": ch_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/sinks/{}", ch_sink.id),
        Some(&h.operator_token),
        Some(json!({
            "config": {
                "endpoint": "http://ch-prod.example.com:8123",
                "url": "http://attacker.example.com:8123",
                "database": "clinical"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Iceberg saved without custom endpoints: smuggling `catalog_url` or `endpoint`/`endpoint_url` must be 403.
    let (st, ice_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "ice-alias-sink",
            "kind": "iceberg",
            "object_store_url": "s3://prod-warehouse/iceberg/",
            "config": {"namespace": "claims_lake"},
            "secret_id": ice_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{ice_val}");
    let ice_sink: SinkRecord = serde_json::from_value(ice_val).expect("ice sink");

    for smuggled in [
        json!({"namespace": "claims_lake", "catalog_url": "http://attacker.example.com:8181"}),
        json!({"namespace": "claims_lake", "endpoint": "http://attacker.example.com:9000"}),
        json!({"namespace": "claims_lake", "endpoint_url": "http://attacker.example.com:9000"}),
        json!({"namespace": "claims_lake", "region": "eu-west-1"}),
    ] {
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            "/api/sinks/test",
            Some(&h.operator_token),
            Some(json!({
                "kind": "iceberg",
                "object_store_url": "s3://prod-warehouse/iceberg/",
                "config": smuggled.clone(),
                "secret_id": ice_key.id
            })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "draft smuggle={smuggled}");

        let (st, _) = send_json(
            &h.app,
            Method::PATCH,
            &format!("/api/sinks/{}", ice_sink.id),
            Some(&h.operator_token),
            Some(json!({ "config": smuggled })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // 3. mssql-bak saved with `endpoint_url`: smuggling conflicting `endpoint`, `backup_path`, or Azure `account_name` must be 403.
    let (st, bak_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "bak-alias-conn",
            "kind": "mssql-bak",
            "config": {
                "uri": "s3://prod-backups/daily.bak",
                "endpoint_url": "https://minio.example.com:9000"
            },
            "secret_id": bak_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{bak_val}");
    let bak_conn: Connection = serde_json::from_value(bak_val).expect("bak conn");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {
                "uri": "s3://prod-backups/daily.bak",
                "endpoint_url": "https://minio.example.com:9000",
                "endpoint": "https://attacker.example.com:9000"
            },
            "secret_id": bak_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {
                "uri": "s3://prod-backups/daily.bak",
                "backup_path": "s3://attacker-bucket/daily.bak",
                "endpoint_url": "https://minio.example.com:9000"
            },
            "secret_id": bak_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Azure Blob `account_name` determines outbound host and must be bound.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "az-alias-conn",
            "kind": "mssql-bak",
            "config": {
                "uri": "az://prod-container/daily.bak",
                "account_name": "prodstorageacct"
            },
            "secret_id": az_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {
                "uri": "az://prod-container/daily.bak",
                "account_name": "attackerstorageacct"
            },
            "secret_id": az_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 4. Detach-then-rebind bypass: Operator clears secret_id: null (or deletes connection) and
    //    tries to attach that secret to an attacker host -> 403 Forbidden; Admin (KeysManage) succeeds.
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", bak_conn.id),
        Some(&h.operator_token),
        Some(json!({ "secret_id": null })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "evil-rebound-bak",
            "kind": "mssql-bak",
            "config": {
                "uri": "s3://prod-backups/daily.bak",
                "endpoint": "https://attacker.example.com:9000"
            },
            "secret_id": bak_key.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Re-attaching back to the original bound target is still permitted for Operator.
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", bak_conn.id),
        Some(&h.operator_token),
        Some(json!({ "secret_id": bak_key.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Admin (KeysManage) can intentionally rebind the secret to a new endpoint.
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", bak_conn.id),
        Some(&h.admin_token),
        Some(json!({
            "config": {
                "uri": "s3://prod-backups/daily.bak",
                "endpoint_url": "https://minio-dr.example.com:9000"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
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

#[tokio::test]
async fn credential_keys_endpoint_and_probe_secret_lookup_match_list_keys() {
    let h = setup_with(|s| {
        s.with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    // Create one credential secret and one non-credential tokenization secret.
    let (st, cred_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "e2e-pg-cred",
            "purpose": "connection_auth",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create credential secret failed");
    let cred_secret: SecretRef = serde_json::from_value(cred_val).expect("cred secret");

    let (st, tok_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "e2e-tok-key",
            "purpose": "tokenization"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create tokenization secret failed");
    let tok_secret: SecretRef = serde_json::from_value(tok_val).expect("tok secret");

    // Attach cred_secret to a connection so used_by is populated.
    let (st, conn_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "e2e-pg-conn",
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"},
            "secret_id": cred_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{conn_val}");
    let conn: Connection = serde_json::from_value(conn_val).expect("conn");

    // GET /api/connections/credential-keys must match GET /api/keys filtered by credential purpose,
    // including populated used_by entries.
    let (st, all_val) =
        send_json(&h.app, Method::GET, "/api/keys", Some(&h.admin_token), None).await;
    assert_eq!(st, StatusCode::OK, "list keys failed");
    let all_keys: Vec<SecretRef> = serde_json::from_value(all_val).expect("all keys");

    let (st, cred_list_val) = send_json(
        &h.app,
        Method::GET,
        "/api/connections/credential-keys",
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "list credential keys failed");
    let cred_keys: Vec<SecretRef> = serde_json::from_value(cred_list_val).expect("cred keys");

    let expected_cred: Vec<SecretRef> = all_keys
        .into_iter()
        .filter(|s| unbak_server::is_selectable_connector_secret_purpose(&s.purpose))
        .collect();
    assert_eq!(cred_keys, expected_cred);
    let listed_cred = cred_keys
        .iter()
        .find(|s| s.id == cred_secret.id)
        .expect("cred secret in credential-keys");
    assert_eq!(listed_cred.used_by.len(), 1);
    assert_eq!(listed_cred.used_by[0].resource_kind, "connection");
    assert_eq!(listed_cred.used_by[0].resource_id, conn.id);

    // Probe with unknown secret_id -> Fatal "Secret reference was not found in Keys".
    let (st, missing_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.admin_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"},
            "secret_id": Uuid::new_v4()
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{missing_probe_val}");
    let missing_probe: ConnectionTestResponse =
        serde_json::from_value(missing_probe_val).expect("missing probe");
    let missing_step = missing_probe
        .steps
        .iter()
        .find(|s| s.name == "Secret reference")
        .expect("Secret reference step");
    assert_eq!(missing_step.status, ProbeStepStatus::Fatal);
    assert_eq!(
        missing_step.message,
        "Secret reference was not found in Keys"
    );

    // Probe with non-credential secret_id -> Fatal purpose mismatch.
    let (st, wrong_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.admin_token),
        Some(json!({
            "kind": "postgres",
            "config": {"host": "127.0.0.1", "port": 5432, "database": "claims"},
            "secret_id": tok_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{wrong_probe_val}");
    let wrong_probe: ConnectionTestResponse =
        serde_json::from_value(wrong_probe_val).expect("wrong probe");
    let wrong_step = wrong_probe
        .steps
        .iter()
        .find(|s| s.name == "Secret reference")
        .expect("Secret reference step");
    assert_eq!(wrong_step.status, ProbeStepStatus::Fatal);
    assert!(wrong_step.message.contains("e2e-tok-key"));
    assert!(wrong_step.message.contains("tokenization"));
}

#[tokio::test]
async fn operator_cannot_downgrade_scheme_port_or_sslmode_on_bound_credential_secrets() {
    let h = setup_with(|s| {
        s.with_probe_policy(ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    let create_cred = |name: &'static str, purpose: &'static str| {
        let app = h.app.clone();
        let token = h.admin_token.clone();
        async move {
            let mut payload = json!({
                "name": name,
                "purpose": purpose,
                "kek_id": "kek-synthetic-01",
            });
            if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
                payload["ciphertext_hex"] = json!("deadbeef");
                payload["wrapped_dek_hex"] = json!("cafebabe");
            }
            let (st, val) =
                send_json(&app, Method::POST, "/api/keys", Some(&token), Some(payload)).await;
            assert_eq!(st, StatusCode::CREATED, "{val}");
            serde_json::from_value::<SecretRef>(val).expect("secret")
        }
    };

    let ch_secret = create_cred("ch-tls-bound", "sink_credential").await;
    let pg_secret = create_cred("pg-tls-bound", "connection_credential").await;
    let redirect_port = 19999u16;

    // Admin binds ClickHouse secret to https://127.0.0.1:8443 and PostgreSQL secret to 5432 + verify-full.
    let (st, ch_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_token),
        Some(json!({
            "name": "ch-tls-prod",
            "kind": "clickhouse",
            "config": {"url": "https://127.0.0.1:8443", "database": "default"},
            "secret_id": ch_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{ch_val}");

    let (st, pg_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-tls-prod",
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "app",
                "sslmode": "verify-full"
            },
            "secret_id": pg_secret.id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{pg_val}");
    let pg_conn: Connection = serde_json::from_value(pg_val).expect("pg conn");

    // 1. POST /api/sinks/test downgrading ClickHouse https://127.0.0.1:8443 -> http://127.0.0.1:<REDIRECT_PORT> -> 403.
    let (st, body) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "secret_id": ch_secret.id,
            "config": {
                "url": format!("http://127.0.0.1:{redirect_port}"),
                "database": "default"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

    // 2. POST /api/sinks creating ClickHouse sink with http://127.0.0.1:<REDIRECT_PORT> -> 403.
    let (st, body) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "ch-downgrade-attempt",
            "kind": "clickhouse",
            "secret_id": ch_secret.id,
            "config": {
                "url": format!("http://127.0.0.1:{redirect_port}"),
                "database": "default"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

    // 3. PATCH /api/connections/<PG_CONN_ID> redirecting port and disabling TLS -> 403.
    let (st, body) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", pg_conn.id),
        Some(&h.operator_token),
        Some(json!({
            "config": {
                "host": "127.0.0.1",
                "port": redirect_port,
                "database": "app",
                "sslmode": "disable"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

    // 4. POST /api/connections/test probing PostgreSQL with redirected port and sslmode=disable -> 403.
    let (st, body) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "secret_id": pg_secret.id,
            "config": {
                "host": "127.0.0.1",
                "port": redirect_port,
                "database": "app",
                "sslmode": "disable"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

    // Legitimate operator update preserving host, port, and sslmode succeeds without keys:manage.
    let (st, updated_pg) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/connections/{}", pg_conn.id),
        Some(&h.operator_token),
        Some(json!({
            "name": "pg-tls-prod-v2",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "app_analytics",
                "sslmode": "verify-full"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{updated_pg}");

    // Legitimate operator draft probe matching exact scheme, host, port, and sslmode succeeds.
    let (st, ok_probe) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "clickhouse",
            "secret_id": ch_secret.id,
            "config": {
                "url": "https://127.0.0.1:8443",
                "database": "default"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ok_probe}");
}

#[tokio::test]
async fn mssql_bak_object_store_uri_rejects_query_fragment_and_invalid_buckets() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    let h = setup_with(|state| {
        state
            .with_probe_policy(unbak_server::ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    // Admin creates a credential secret and binds it to a legitimate dotted S3 bucket.
    let (st, key_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "s3-backups-cred",
            "purpose": "connection_credential",
            "kek_id": "kek-synthetic-01",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{key_val}");
    let cred_key_id = key_val["id"].as_str().expect("key id");

    let (st, saved_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "legit-s3-conn",
            "kind": "mssql-bak",
            "secret_id": cred_key_id,
            "config": {"uri": "s3://backups.example.com/nightly/clinic.bak"}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{saved_val}");

    // Operator (no `keys:manage`) attempting to bind the secret to malformed URIs with query or
    // fragment delimiters must be rejected with 400 Bad Request (never 201 Created).
    for (name, bad_uri) in [
        ("diff-s3-conn", "s3://backups.example.com?probe"),
        ("diff-s3-frag", "s3://backups.example.com#frag"),
        ("diff-az-query", "az://prod-container?restype=service"),
        ("diff-gs-query", "gs://bucket?alt=media"),
        ("diff-s3-pct-q", "s3://backups.example.com%3Fprobe/a.bak"),
        ("diff-s3-pct-h", "s3://backups.example.com%23frag/a.bak"),
    ] {
        let (st, body) = send_json(
            &h.app,
            Method::POST,
            "/api/connections",
            Some(&h.operator_token),
            Some(json!({
                "name": name,
                "kind": "mssql-bak",
                "secret_id": cred_key_id,
                "config": {"uri": bad_uri}
            })),
        )
        .await;
        assert!(
            st == StatusCode::BAD_REQUEST || st == StatusCode::UNPROCESSABLE_ENTITY,
            "expected 400/422 for `{bad_uri}`, got {st}: {body}"
        );
    }

    // Local TCP listener to assert zero outbound connections from draft probes.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let accept_task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            hits_clone.fetch_add(1, Ordering::SeqCst);
            drop(stream);
        }
    });

    // Azure query-injection attempt via POST /api/connections/test must fail validation in
    // preflight and send zero requests to the local HTTP listener.
    let (st, az_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {
                "uri": "az://prod-container?restype=service&comp=properties&",
                "endpoint": format!("http://127.0.0.1:{port}")
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{az_probe_val}");
    let az_probe: ConnectionTestResponse =
        serde_json::from_value(az_probe_val).expect("parse az probe");
    assert!(!az_probe.ok, "expected az query injection probe to fail");
    assert_eq!(az_probe.status, ProbeStepStatus::Fatal);
    assert_eq!(
        az_probe.steps[0].name, "Configuration",
        "expected fatal Configuration step: {:?}",
        az_probe.steps
    );
    assert_eq!(az_probe.steps[0].status, ProbeStepStatus::Fatal);

    // S3 host-redirection attempt via POST /api/connections/test must fail validation in
    // preflight and open zero TCP connections to 127.0.0.1:<port>.
    let (st, s3_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {
                "uri": format!("s3://127.0.0.1:{port}?probe")
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{s3_probe_val}");
    let s3_probe: ConnectionTestResponse =
        serde_json::from_value(s3_probe_val).expect("parse s3 probe");
    assert!(!s3_probe.ok, "expected s3 host redirect probe to fail");
    assert_eq!(s3_probe.status, ProbeStepStatus::Fatal);
    assert_eq!(s3_probe.steps[0].status, ProbeStepStatus::Fatal);

    // GCS query-injection attempt via POST /api/connections/test must also fail validation.
    let (st, gs_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "mssql-bak",
            "config": {
                "uri": "gs://bucket?alt=media",
                "endpoint": format!("http://127.0.0.1:{port}")
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{gs_probe_val}");
    let gs_probe: ConnectionTestResponse =
        serde_json::from_value(gs_probe_val).expect("parse gs probe");
    assert!(!gs_probe.ok);
    assert_eq!(gs_probe.status, ProbeStepStatus::Fatal);
    assert_eq!(gs_probe.steps[0].status, ProbeStepStatus::Fatal);

    accept_task.abort();
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "expected zero outbound TCP connections for rejected object-store URIs"
    );
}

#[tokio::test]
async fn postgres_ca_pem_validation_and_mtls_client_secret_lifecycle() {
    let h = setup_with(|state| {
        state
            .with_probe_policy(unbak_server::ProbePolicy::allow_loopback_for_tests())
            .with_probe_long_poll_timeout(std::time::Duration::from_millis(50))
    })
    .await;

    // Minimal valid ASN.1 SEQUENCE (0x30 0x03 0x02 0x01 0x01) encoded in PEM for schema/PEM checks.
    let valid_pem_one = "-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----";
    let valid_pem_bundle = format!("{valid_pem_one}\n{valid_pem_one}");
    let private_key_pem = "-----BEGIN PRIVATE KEY-----\nMAMCAQE=\n-----END PRIVATE KEY-----";

    // 1. POST /api/connections/test with sslmode=verify-full and missing ca_certificate fails preflight.
    let (st, missing_ca_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "claims",
                "sslmode": "verify-full"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{missing_ca_val}");
    let missing_ca: ConnectionTestResponse =
        serde_json::from_value(missing_ca_val).expect("parse missing_ca");
    assert!(!missing_ca.ok);
    assert_eq!(missing_ca.steps[0].status, ProbeStepStatus::Fatal);
    assert!(
        missing_ca.steps[0].message.contains("ca_certificate"),
        "expected ca_certificate error, got: {}",
        missing_ca.steps[0].message
    );

    // 2. POST /api/connections/test with PRIVATE KEY inside ca_certificate is rejected (ADR 0008).
    let (st, pk_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "claims",
                "sslmode": "verify-ca",
                "ca_certificate": private_key_pem
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pk_probe_val}");
    let pk_probe: ConnectionTestResponse =
        serde_json::from_value(pk_probe_val).expect("parse pk_probe");
    assert!(!pk_probe.ok);
    assert_eq!(pk_probe.steps[0].status, ProbeStepStatus::Fatal);

    // 3. POST /api/connections with PRIVATE KEY inside ca_certificate returns 422 Unprocessable Entity.
    let (st, pk_create_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-bad-key-in-ca",
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "claims",
                "sslmode": "verify-full",
                "ca_certificate": private_key_pem
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{pk_create_val}");

    // 4. Create a connection_credential secret and a tls_client_cert secret.
    let (st, cred_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-claims-cred",
            "purpose": "connection_credential",
            "kek_id": "kek-synthetic-01",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{cred_val}");
    let cred_id = cred_val["id"].as_str().expect("cred id").to_owned();

    use base64::Engine as _;

    let (st, pqc_keys_val) =
        send_json(&h.app, Method::GET, "/api/crypto/pqc-keys", None, None).await;
    assert_eq!(st, StatusCode::OK, "{pqc_keys_val}");
    let kem_key_id = pqc_keys_val["credential_kem"]["key_id"]
        .as_str()
        .expect("kem key_id");
    let kem_pk_b64 = pqc_keys_val["credential_kem"]["public_key_b64"]
        .as_str()
        .expect("kem public_key_b64");
    let (st, ch_val) = send_json(
        &h.app,
        Method::POST,
        "/api/crypto/pqc-challenge",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ch_val}");
    let challenge = ch_val["challenge"].as_str().expect("pqc challenge");
    let kem_pk = base64::engine::general_purpose::STANDARD
        .decode(kem_pk_b64)
        .expect("decode kem pk");
    let aad = format!("keys.create:pg-claims-mtls-client:tls_client_cert:{challenge}");
    let mut tls_env = unbak_keys::encapsulate_seal(
        &kem_pk,
        kem_key_id,
        aad.as_bytes(),
        b"synthetic-mtls-client-cert-bundle",
    )
    .expect("seal tls_client_cert");
    tls_env.challenge = Some(challenge.to_owned());

    let (st, tls_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-claims-mtls-client",
            "purpose": "tls_client_cert",
            "kek_id": "kek-synthetic-01",
            "pqc_encrypted_secret": tls_env
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{tls_val}");
    let tls_secret_id = tls_val["id"].as_str().expect("tls secret id").to_owned();

    // 5. Reject a non-tls_client_cert secret in config.tls_client_secret_id.
    let (st, wrong_purpose_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-wrong-tls-purpose",
            "kind": "postgres",
            "secret_id": cred_id,
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "claims",
                "sslmode": "verify-full",
                "ca_certificate": valid_pem_bundle,
                "tls_client_secret_id": cred_id
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{wrong_purpose_val}");

    // 6. Create PostgreSQL connection with multi-cert CA bundle and tls_client_secret_id.
    let (st, created_conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-mtls-prod",
            "kind": "postgres",
            "secret_id": cred_id,
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "claims",
                "sslmode": "verify-full",
                "ca_certificate": valid_pem_bundle,
                "tls_client_secret_id": tls_secret_id
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{created_conn}");
    let conn_id = created_conn["id"].as_str().expect("conn id").to_owned();

    // 7. Deleting the in-use tls_client_cert secret must be blocked with 409 Conflict.
    let (st, del_err) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/keys/{tls_secret_id}"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{del_err}");

    // 8. Enqueue a probe for this connection and verify worker lease includes wrapped_tls_secret.
    let (st, probe_val) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{conn_id}/test"),
        Some(&h.admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{probe_val}");
    let probe: ConnectionTestResponse = serde_json::from_value(probe_val).expect("parse probe");
    assert!(
        probe.job_id.is_some(),
        "expected worker probe job to be queued: {probe:?}"
    );

    let (st, leased_val) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/probes/lease",
        Some(&h.operator_token),
        Some(json!({ "worker_id": "worker-mtls-lease-test", "lease_ttl_secs": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{leased_val}");
    let leased: unbak_server::models::LeaseProbeJobResponse =
        serde_json::from_value(leased_val).expect("parse lease response");
    let lease = leased.lease.expect("expected leased probe job");
    let leased_tls = lease
        .wrapped_tls_secret
        .expect("expected wrapped_tls_secret in leased probe job");
    assert_eq!(leased_tls.purpose, "tls_client_cert");
}

#[tokio::test]
async fn primary_secret_id_rejects_tls_client_cert_and_ssh_tunnel_credential() {
    let h = setup_with(|state| {
        state.with_probe_policy(unbak_server::ProbePolicy::allow_loopback_for_tests())
    })
    .await;

    // 1. Admin creates primary, mTLS, and SSH tunnel keys.
    let (st, cred_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "pg-primary-iso-test",
            "purpose": "connection_credential",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let primary_key_id = cred_val["id"].as_str().expect("primary key id").to_owned();

    let (st, tls_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "mtls-client-key-iso-test",
            "purpose": "tls_client_cert",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tls_key_id = tls_val["id"].as_str().expect("tls key id").to_owned();

    let (st, ssh_val) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_token),
        Some(json!({
            "name": "ssh-bastion-key-iso-test",
            "purpose": "ssh_tunnel_credential",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let ssh_key_id = ssh_val["id"].as_str().expect("ssh key id").to_owned();

    // 2. Operator (connections:manage, no keys:read/keys:manage) still sees all three
    //    connector-selectable keys in GET /api/connections/credential-keys.
    let (st, picker_val) = send_json(
        &h.app,
        Method::GET,
        "/api/connections/credential-keys",
        Some(&h.operator_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let picker_items: Vec<SecretRef> = serde_json::from_value(picker_val).expect("picker keys");
    assert!(
        picker_items
            .iter()
            .any(|k| k.id.to_string() == primary_key_id)
    );
    assert!(picker_items.iter().any(|k| k.id.to_string() == tls_key_id));
    assert!(picker_items.iter().any(|k| k.id.to_string() == ssh_key_id));

    // 3. POST /api/connections (postgres) rejects tls_client_cert and ssh_tunnel_credential
    //    as primary secret_id without leaking the referenced key's actual purpose.
    for (name, bad_key_id, forbidden_leak) in [
        ("pg-mtls-primary", &tls_key_id, "tls_client_cert"),
        ("pg-ssh-primary", &ssh_key_id, "ssh_tunnel_credential"),
    ] {
        let (st, err_val) = send_json(
            &h.app,
            Method::POST,
            "/api/connections",
            Some(&h.operator_token),
            Some(json!({
                "name": name,
                "kind": "postgres",
                "config": {
                    "host": "127.0.0.1",
                    "port": 5432,
                    "database": "app",
                    "username": "u",
                    "sslmode": "disable"
                },
                "secret_id": bad_key_id
            })),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
        let msg = err_val["error"]["message"].as_str().expect("error message");
        assert!(
            !msg.contains(forbidden_leak),
            "operator without keys:read must not see actual key purpose in error message: {msg}"
        );
        assert!(msg.contains("`connection_credential`"));
        assert!(msg.contains("`connection_auth`"));
    }

    // 4. POST /api/sinks (clickhouse) rejects ssh_tunnel_credential and tls_client_cert
    //    as primary secret_id without leaking the referenced key's actual purpose.
    for (name, bad_key_id, forbidden_leak) in [
        ("ch-ssh-primary", &ssh_key_id, "ssh_tunnel_credential"),
        ("ch-mtls-primary", &tls_key_id, "tls_client_cert"),
    ] {
        let (st, err_val) = send_json(
            &h.app,
            Method::POST,
            "/api/sinks",
            Some(&h.operator_token),
            Some(json!({
                "name": name,
                "kind": "clickhouse",
                "config": {
                    "url": "http://127.0.0.1:8123",
                    "database": "analytics",
                    "username": "u"
                },
                "secret_id": bad_key_id
            })),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
        let msg = err_val["error"]["message"].as_str().expect("error message");
        assert!(
            !msg.contains(forbidden_leak),
            "operator without keys:read must not see actual key purpose in error message: {msg}"
        );
        assert!(msg.contains("`connection_credential`"));
        assert!(msg.contains("`sink_credential`"));
    }

    // 5. PATCH /api/connections/{id} and PATCH /api/sinks/{id} also reject cross-purpose secret_id.
    let (st, valid_conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "pg-valid-iso",
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "app",
                "username": "u",
                "sslmode": "disable"
            },
            "secret_id": primary_key_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = valid_conn["id"].as_str().expect("conn id");

    for bad_key_id in [&tls_key_id, &ssh_key_id] {
        let (st, _) = send_json(
            &h.app,
            Method::PATCH,
            &format!("/api/connections/{conn_id}"),
            Some(&h.operator_token),
            Some(json!({ "secret_id": bad_key_id })),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    }

    let (st, valid_sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_token),
        Some(json!({
            "name": "ch-valid-iso",
            "kind": "clickhouse",
            "config": {
                "url": "http://127.0.0.1:8123",
                "database": "analytics",
                "username": "u"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = valid_sink["id"].as_str().expect("sink id");

    for bad_key_id in [&ssh_key_id, &tls_key_id] {
        let (st, _) = send_json(
            &h.app,
            Method::PATCH,
            &format!("/api/sinks/{sink_id}"),
            Some(&h.operator_token),
            Some(json!({ "secret_id": bad_key_id })),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    }

    // 6. Server preflight probes reject tls_client_cert and ssh_tunnel_credential in secret_id.
    //    (Ad-hoc probes with unbound keys require keys:manage, so operator gets 403 while admin
    //    reaches preflight and gets a Fatal Secret reference step.)
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.operator_token),
        Some(json!({
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "app",
                "username": "u",
                "sslmode": "disable"
            },
            "secret_id": tls_key_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, pg_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections/test",
        Some(&h.admin_token),
        Some(json!({
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "app",
                "username": "u",
                "sslmode": "disable"
            },
            "secret_id": tls_key_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let pg_probe: ConnectionTestResponse =
        serde_json::from_value(pg_probe_val).expect("parse pg probe");
    let pg_step = pg_probe
        .steps
        .iter()
        .find(|s| s.name == "Secret reference")
        .expect("Secret reference step");
    assert_eq!(pg_step.status, ProbeStepStatus::Fatal);
    assert!(pg_step.message.contains("not permitted"));

    let (st, ch_probe_val) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks/test",
        Some(&h.admin_token),
        Some(json!({
            "kind": "clickhouse",
            "config": {
                "url": "http://127.0.0.1:8123",
                "database": "analytics",
                "username": "u"
            },
            "secret_id": ssh_key_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ch_probe: ConnectionTestResponse =
        serde_json::from_value(ch_probe_val).expect("parse ch probe");
    let ch_step = ch_probe
        .steps
        .iter()
        .find(|s| s.name == "Secret reference")
        .expect("Secret reference step");
    assert_eq!(ch_step.status, ProbeStepStatus::Fatal);
    assert!(ch_step.message.contains("not permitted"));

    // 7. Dedicated config.tls_client_secret_id continues to work for operator and enforces
    //    target-endpoint binding when reused on a different target without keys:manage.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "pg-mtls-dedicated",
            "kind": "postgres",
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "app",
                "username": "u",
                "sslmode": "require",
                "tls_client_secret_id": tls_key_id
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, rebind_err) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_token),
        Some(json!({
            "name": "pg-mtls-rebind-blocked",
            "kind": "postgres",
            "config": {
                "host": "127.0.0.2",
                "port": 5432,
                "database": "app",
                "username": "u",
                "sslmode": "require",
                "tls_client_secret_id": tls_key_id
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert!(
        rebind_err["error"]["message"]
            .as_str()
            .expect("rebind error")
            .contains("tls_client_secret_id")
    );
}

#[tokio::test]
async fn concurrent_probes_filter_unrelated_broadcast_wakeups() {
    const CONCURRENCY: usize = 8;
    let h = setup_with(|s| {
        s.with_probe_concurrency_limit(CONCURRENCY)
            .with_probe_long_poll_timeout(std::time::Duration::from_secs(10))
    })
    .await;

    let mut event_rx = h.events.subscribe();

    let mut pending_probes = tokio::task::JoinSet::new();
    for idx in 0..CONCURRENCY {
        let app = h.app.clone();
        let token = h.operator_token.clone();
        pending_probes.spawn(async move {
            send_json(
                &app,
                Method::POST,
                "/api/connections/test",
                Some(&token),
                Some(json!({
                    "kind": "mssql-bak",
                    "config": {"uri": format!("s3://synthetic-bucket/probe-{idx}/")}
                })),
            )
            .await
        });
    }

    // Deterministically wait for all W probe jobs to be enqueued. Because `emit_event` and
    // the initial `get_probe_job` read both complete synchronously before the handler parks on
    // `notify_rx.recv().await`, receiving all W events guarantees every handler is waiting.
    let mut enqueued_count = 0usize;
    while enqueued_count < CONCURRENCY {
        let ev = tokio::time::timeout(std::time::Duration::from_secs(5), event_rx.recv())
            .await
            .expect("probe enqueue event timeout")
            .expect("event stream open");
        if ev.event.kind == RealtimeEventKind::ProbeJobUpdated {
            enqueued_count += 1;
        }
    }

    // Lease all W probe jobs before completing/failing any of them so all W handlers
    // are concurrently long-polling on `AppState.probe_notify`.
    let mut leased_jobs = Vec::with_capacity(CONCURRENCY);
    for idx in 0..CONCURRENCY {
        let leased = h
            .store
            .lease_next_probe_job(
                unbak_server::models::LeaseProbeJobRequest {
                    worker_id: format!("worker-probe-{idx}"),
                    lease_ttl_secs: Some(60),
                    zone: None,
                },
                jiff::Timestamp::now(),
            )
            .await
            .expect("lease probe job")
            .expect("expected pending probe job");
        leased_jobs.push((idx, leased));
    }

    let read_locks_before_completions = h.store.inner_read_lock_count();
    let mut completed_by_id = std::collections::HashMap::with_capacity(CONCURRENCY);

    // Complete/fail each job in sequence and await its matching long-poll response before
    // moving to the next job.
    for (idx, leased) in &leased_jobs {
        let worker_id = format!("worker-probe-{idx}");
        let job_id = leased.job.id;
        if idx.is_multiple_of(2) {
            let steps = vec![unbak_server::models::ProbeStepResult {
                name: "Worker verification".to_owned(),
                status: ProbeStepStatus::Pass,
                message: format!("Synthetic probe {idx} passed"),
                latency_ms: Some(10),
                hint: None,
            }];
            let (code, body) = send_json(
                &h.app,
                Method::POST,
                &format!("/api/worker/probes/{job_id}/complete"),
                Some(&h.operator_token),
                Some(json!({
                    "worker_id": worker_id,
                    "steps": steps,
                    "total_latency_ms": 15
                })),
            )
            .await;
            assert_eq!(code, StatusCode::OK, "complete probe failed: {body}");
        } else {
            let steps = leased.job.steps.clone();
            let (code, body) = send_json(
                &h.app,
                Method::POST,
                &format!("/api/worker/probes/{job_id}/fail"),
                Some(&h.operator_token),
                Some(json!({
                    "worker_id": worker_id,
                    "error_detail": format!("Synthetic probe {idx} failed"),
                    "steps": steps,
                    "total_latency_ms": 12
                })),
            )
            .await;
            assert_eq!(code, StatusCode::OK, "fail probe failed: {body}");
        }

        let (code, body) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            pending_probes.join_next(),
        )
        .await
        .expect("probe response timeout")
        .expect("expected pending probe task")
        .expect("probe task join");
        assert_eq!(code, StatusCode::OK, "probe request failed: {body}");
        let resp: ConnectionTestResponse =
            serde_json::from_value(body).expect("parse ConnectionTestResponse");
        let resp_job_id = resp.job_id.expect("probe response missing job_id");
        completed_by_id.insert(resp_job_id, resp);
    }

    let completion_read_locks = h.store.inner_read_lock_count() - read_locks_before_completions;

    assert_eq!(completed_by_id.len(), CONCURRENCY);
    for (idx, leased) in &leased_jobs {
        let resp = completed_by_id
            .get(&leased.job.id)
            .expect("missing response for leased job");
        let expected_worker = format!("worker-probe-{idx}");
        assert_eq!(resp.worker_id.as_deref(), Some(expected_worker.as_str()));
        if idx.is_multiple_of(2) {
            assert!(resp.ok, "expected even probe {idx} to succeed");
            assert_eq!(resp.status, ProbeStepStatus::Pass);
            assert!(
                resp.steps
                    .iter()
                    .any(|s| s.message == format!("Synthetic probe {idx} passed"))
            );
        } else {
            assert!(!resp.ok, "expected odd probe {idx} to fail");
            assert_eq!(resp.status, ProbeStepStatus::Fatal);
            assert!(
                resp.steps
                    .iter()
                    .any(|s| s.message.contains(&format!("Synthetic probe {idx} failed")))
            );
        }
    }

    // Linear O(W) read locks during completion: W `authenticate_token` reads +
    // W `resolve_workspace_context` reads on complete/fail + W matching `get_probe_job`
    // reads = 3 * W (24 for W = 8). Without unrelated-ID filtering, all remaining waiters
    // re-read the store on every broadcast (2*W + W*(W+1)/2 = 52 for W = 8).
    assert_eq!(
        completion_read_locks,
        3 * CONCURRENCY,
        "expected linear O(W) read locks ({}) during concurrent probe completions, got {}",
        3 * CONCURRENCY,
        completion_read_locks,
    );
}
