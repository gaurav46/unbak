//! Integration tests for single-resource `GET` endpoints (`/api/connections/{id}`,
//! `/api/sinks/{id}`, `/api/policies/{id}`, `/api/pipelines/{id}`, `/api/keys/{id}`,
//! and `/api/notifications/channels/{id}`).

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    Connection, LoginResponse, NotificationChannel, Pipeline, Policy, Role, SecretRef, SinkRecord,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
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
    roles: Vec<Role>,
) -> String {
    let secret_pw = format!("pw-{username}-{}", Uuid::new_v4());
    let hash = hash_password_async(secret_string(&secret_pw))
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
        Some(json!({ "username": username, "password": secret_pw })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

#[tokio::test]
async fn single_resource_get_endpoints_return_200_404_and_enforce_rbac() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let admin_tok = create_and_login(&app, &store, "admin_get", vec![Role::Admin]).await;
    let approver_tok = create_and_login(&app, &store, "approver_get", vec![Role::Approver]).await;
    let viewer_tok = create_and_login(&app, &store, "viewer_get", vec![Role::Viewer]).await;

    // 1. Key / secret ref
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({
            "name": "tok-key-get-test",
            "purpose": "tokenization"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create key: {body}");
    let created_key: SecretRef = serde_json::from_value(body).expect("secret ref");

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/keys/{}", created_key.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get key: {body}");
    let fetched_key: SecretRef = serde_json::from_value(body).expect("fetched key");
    assert_eq!(fetched_key.id, created_key.id);
    assert_eq!(fetched_key.name, "tok-key-get-test");

    // Viewer lacks keys:read -> 403
    let (status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/keys/{}", created_key.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 2. Connection
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "conn-get-test",
            "kind": "postgres",
            "config": { "host": "db.internal.test", "port": 5432, "database": "clinic" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create connection: {body}");
    let created_conn: Connection = serde_json::from_value(body).expect("connection");

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/connections/{}", created_conn.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get connection: {body}");
    let fetched_conn: Connection = serde_json::from_value(body).expect("fetched conn");
    assert_eq!(fetched_conn.id, created_conn.id);
    assert_eq!(fetched_conn.name, "conn-get-test");

    // 3. Sink
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "sink-get-test",
            "kind": "iceberg",
            "object_store_url": "s3://unbak-test-lake/warehouse",
            "config": {}
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink: {body}");
    let created_sink: SinkRecord = serde_json::from_value(body).expect("sink");

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/sinks/{}", created_sink.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get sink: {body}");
    let fetched_sink: SinkRecord = serde_json::from_value(body).expect("fetched sink");
    assert_eq!(fetched_sink.id, created_sink.id);
    assert_eq!(fetched_sink.name, "sink-get-test");

    // 4. Policy + approved version
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "pol-get-test",
            "description": "single get test",
            "connection_id": created_conn.id,
            "sink_id": created_sink.id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy: {body}");
    let created_pol: Policy = serde_json::from_value(body).expect("policy");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", created_pol.id),
        Some(&admin_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [
                        { "column": "patient_id", "action": "keep", "classification": "public" },
                        { "column": "status", "action": "keep", "classification": "public" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy version: {body}");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", created_pol.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", created_pol.id),
        Some(&approver_tok),
        Some(json!({ "comment": "four-eyes approved" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/policies/{}", created_pol.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get policy: {body}");
    let fetched_pol: Policy = serde_json::from_value(body).expect("fetched policy");
    assert_eq!(fetched_pol.id, created_pol.id);
    assert_eq!(fetched_pol.latest_approved_version, Some(1));

    // 5. Pipeline
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&admin_tok),
        Some(json!({
            "name": "pipe-get-test",
            "connection_id": created_conn.id,
            "sink_id": created_sink.id,
            "policy_id": created_pol.id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create pipeline: {body}");
    let created_pipe: Pipeline = serde_json::from_value(body).expect("pipeline");

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{}", created_pipe.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get pipeline: {body}");
    let fetched_pipe: Pipeline = serde_json::from_value(body).expect("fetched pipeline");
    assert_eq!(fetched_pipe.id, created_pipe.id);
    assert_eq!(fetched_pipe.name, "pipe-get-test");

    // 6. Notification channel
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&admin_tok),
        Some(json!({
            "name": "alerts-get-test",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/unbak-alerts",
            "events": ["run_failed"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create channel: {body}");
    let created_chan: NotificationChannel = serde_json::from_value(body).expect("channel");

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/notifications/channels/{}", created_chan.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get channel: {body}");
    let fetched_chan: NotificationChannel = serde_json::from_value(body).expect("fetched channel");
    assert_eq!(fetched_chan.id, created_chan.id);
    assert_eq!(fetched_chan.name, "alerts-get-test");

    // Viewer lacks notifications:manage -> 403
    let (status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/notifications/channels/{}", created_chan.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 404 Not Found for unknown IDs on all 6 endpoints
    let missing_id = Uuid::new_v4();
    for path in [
        format!("/api/connections/{missing_id}"),
        format!("/api/sinks/{missing_id}"),
        format!("/api/policies/{missing_id}"),
        format!("/api/pipelines/{missing_id}"),
        format!("/api/keys/{missing_id}"),
        format!("/api/notifications/channels/{missing_id}"),
    ] {
        let (status, _) = send_json(&app, Method::GET, &path, Some(&admin_tok), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "expected 404 for {path}");

        let (unauth_status, _) = send_json(&app, Method::GET, &path, None, None).await;
        assert_eq!(
            unauth_status,
            StatusCode::UNAUTHORIZED,
            "expected 401 for {path}"
        );
    }
}
