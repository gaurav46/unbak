//! Integration tests for notification channel REST APIs, RBAC enforcement, PQC-signed audit
//! trails, SSRF test-endpoint protection, and `RealtimeEventKind::RunFailed` emission on
//! terminal partition failure.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tokio::time::timeout;
use tower::ServiceExt as _;
use unbak_server::models::Role;
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, build_router,
    hash_password, secret_string,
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
    let req = if let Some(payload) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(payload.to_string()))
            .expect("build request")
    } else {
        builder.body(Body::empty()).expect("build request")
    };
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read body");
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes) }))
    };
    (status, json)
}

async fn login(app: &Router, username: &str, password: &str) -> String {
    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "login failed for {username}: {body}"
    );
    body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned()
}

async fn setup_app() -> (Router, Arc<InMemoryStore>, EventHub, String) {
    let store = Arc::new(InMemoryStore::new());
    let test_pass = format!("notif-{}", Uuid::new_v4());
    for (username, role) in [
        ("admin.notif", Role::Admin),
        ("operator.notif", Role::Operator),
        ("viewer.notif", Role::Viewer),
        ("steward.notif", Role::DataSteward),
        ("approver.notif", Role::Approver),
    ] {
        store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: username.to_owned(),
                password_hash: hash_password(&secret_string(&test_pass)).expect("hash"),
                roles: vec![role],
            })
            .await
            .expect("create user");
    }
    let events = EventHub::new();
    let state =
        AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>).with_events(events.clone());
    (build_router(state), store, events, test_pass)
}

#[tokio::test]
async fn notification_channels_rbac_crud_validation_and_pqc_audit() {
    let (app, _store, _events, test_pass) = setup_app().await;
    let admin_tok = login(&app, "admin.notif", &test_pass).await;
    let op_tok = login(&app, "operator.notif", &test_pass).await;
    let viewer_tok = login(&app, "viewer.notif", &test_pass).await;
    let steward_tok = login(&app, "steward.notif", &test_pass).await;
    let approver_tok = login(&app, "approver.notif", &test_pass).await;

    // Roles without notifications:manage get 403 Forbidden
    for tok in [&viewer_tok, &steward_tok, &approver_tok] {
        let (st, _) = send_json(
            &app,
            Method::GET,
            "/api/notifications/channels",
            Some(tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        let (st, _) = send_json(
            &app,
            Method::GET,
            "/api/notifications/deliveries",
            Some(tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        let (st, _) = send_json(
            &app,
            Method::POST,
            "/api/notifications/channels",
            Some(tok),
            Some(json!({
                "name": "Unauthorized Hook",
                "kind": "generic_webhook",
                "url": "https://hooks.example.com/unbak",
                "events": ["run_failed"],
                "enabled": true
            })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // Create a signing secret as admin
    let (st, secret_body) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({
            "name": "pagerduty-hmac-secret",
            "purpose": "webhook_signing",
            "kek_id": "default-kek",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let secret_id: Uuid = serde_json::from_value(secret_body["id"].clone()).expect("secret id");

    // Validation rejects plain http:// URL
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Insecure Hook",
            "kind": "generic_webhook",
            "url": "http://hooks.example.com/unbak",
            "events": ["run_failed"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Validation rejects empty events
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Empty Events",
            "kind": "slack_webhook",
            "url": "https://hooks.slack.com/services/T000/B000/XXX",
            "events": [],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Admin (with keys:manage) can create a signed notification channel
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&admin_tok),
        Some(json!({
            "name": "PagerDuty Security Webhook",
            "kind": "generic_webhook",
            "url": "https://127.0.0.1/events/v2/enqueue",
            "events": ["run_failed", "schema_drift_detected"],
            "enabled": true,
            "secret_id": secret_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create channel failed: {created}");
    let channel_id: Uuid = serde_json::from_value(created["id"].clone()).expect("channel id");
    assert_eq!(created["secret_id"], json!(secret_id));

    // Sending a test notification to a loopback IP is blocked by strict ProbePolicy
    let (st, delivery) = send_json(
        &app,
        Method::POST,
        &format!("/api/notifications/channels/{channel_id}/test"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "test notification failed: {delivery}");
    assert_eq!(delivery["status"], "blocked");
    assert_eq!(delivery["is_test"], true);
    assert_eq!(delivery["attempts"], 1);

    // Recent deliveries endpoint returns the recorded delivery
    let (st, deliveries) = send_json(
        &app,
        Method::GET,
        &format!("/api/notifications/deliveries?channel_id={channel_id}&limit=10"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let deliveries_arr = deliveries.as_array().expect("deliveries array");
    assert_eq!(deliveries_arr.len(), 1);
    assert_eq!(deliveries_arr[0]["status"], "blocked");

    // Admin can update channel (disable + clear secret_id with explicit null)
    let (st, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&admin_tok),
        Some(json!({
            "enabled": false,
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "update channel failed: {updated}");
    assert_eq!(updated["enabled"], false);
    assert!(updated["secret_id"].is_null());

    // Admin can delete channel
    let (st, deleted) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(deleted["deleted"], true);

    // PQC-signed audit log contains create, update, and delete entries for notification_channel
    let (st, audit_list) = send_json(
        &app,
        Method::GET,
        "/api/audit?resource_kind=notification_channel",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let actions: Vec<&str> = audit_list["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|e| e["action"].as_str())
        .collect();
    assert!(actions.contains(&"notification.channel.create"));
    assert!(actions.contains(&"notification.channel.update"));
    assert!(actions.contains(&"notification.channel.delete"));

    let (st, verify) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(verify["chain_valid"], true);
    assert_eq!(verify["pqc_signatures_valid"], true);
}

#[tokio::test]
async fn terminal_partition_failure_emits_run_failed_event() {
    let (app, _store, events, test_pass) = setup_app().await;
    let mut notif_rx = events
        .take_notification_receiver()
        .expect("notification queue receiver");

    let admin_tok = login(&app, "admin.notif", &test_pass).await;
    let op_tok = login(&app, "operator.notif", &test_pass).await;
    let approver_tok = login(&app, "approver.notif", &test_pass).await;

    // Create minimal source connection, sink, approved policy, and pipeline
    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "test-bak-src",
            "kind": "mssql_bak",
            "endpoint": "/tmp/nonexistent.bak"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "conn: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "test-parquet-sink",
            "kind": "parquet_local",
            "config": { "path": "/tmp/out" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (st, policy) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "test-policy",
            "description": "test",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "policy: {policy}");
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    let (st, ver) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&admin_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{
                        "column": "id",
                        "classification": "public",
                        "action": "keep"
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "ver: {ver}");

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "approved for test" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&op_tok),
        Some(json!({
            "name": "nightly-patients",
            "connection_id": conn_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "sink_id": sink_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "pipe: {pipe}");
    let pipe_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("pipe id");

    // Start run, lease partition, and report terminal failure
    let (st, run) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&op_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "run: {run}");
    let run_id: Uuid = serde_json::from_value(run["id"].clone()).expect("run id");

    let (st, leased) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&op_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "lease: {leased}");
    let part_id: Uuid = serde_json::from_value(leased["partition"]["id"].clone()).expect("part id");

    let (st, failed_part) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/partitions/{part_id}/fail"),
        Some(&op_tok),
        Some(json!({
            "worker_id": "worker-1",
            "error_kind": "data",
            "error_detail": "corrupt page checksum",
            "retryable": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "fail: {failed_part}");
    assert_eq!(failed_part["status"], "failed");

    // Drain notification queue until we see RunFailed for this run_id
    let mut found_run_failed = false;
    while let Ok(Some(ev)) = timeout(Duration::from_millis(200), notif_rx.recv()).await {
        if ev.kind == RealtimeEventKind::RunFailed && ev.resource_id == run_id.to_string() {
            assert_eq!(ev.screen, "pipelines");
            found_run_failed = true;
            break;
        }
    }
    assert!(
        found_run_failed,
        "expected RealtimeEventKind::RunFailed for run {run_id}"
    );
}

#[tokio::test]
async fn notification_channels_reject_non_webhook_signing_secret_purposes() {
    let (app, _store, _events, test_pass) = setup_app().await;
    let admin_tok = login(&app, "admin.notif", &test_pass).await;
    let op_tok = login(&app, "operator.notif", &test_pass).await;

    // Create an unsigned generic webhook channel to exercise PATCH validation too.
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Unsigned SIEM Webhook",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/unbak-unsigned",
            "events": ["run_failed"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create unsigned channel: {created}"
    );
    let channel_id: Uuid = serde_json::from_value(created["id"].clone()).expect("channel id");

    // Every non-webhook_signing purpose must be rejected on both create and update.
    for purpose in [
        "tokenization",
        "date_shift",
        "fake_seed",
        "connection_credential",
        "backup_cert",
    ] {
        let mut payload = json!({
            "name": format!("non-signing-{purpose}"),
            "purpose": purpose,
            "kek_id": "default-kek"
        });
        if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
            payload["ciphertext_hex"] = json!("deadbeef");
            payload["wrapped_dek_hex"] = json!("cafebabe");
        }
        let (st, secret_body) = send_json(
            &app,
            Method::POST,
            "/api/keys",
            Some(&admin_tok),
            Some(payload),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::CREATED,
            "create {purpose} secret returned status {st}"
        );
        let bad_secret_id: Uuid =
            serde_json::from_value(secret_body["id"].clone()).expect("secret id");

        let (st, create_err) = send_json(
            &app,
            Method::POST,
            "/api/notifications/channels",
            Some(&admin_tok),
            Some(json!({
                "name": format!("Invalid Secret Hook {purpose}"),
                "kind": "generic_webhook",
                "url": "https://hooks.example.com/unbak-invalid",
                "events": ["run_failed"],
                "enabled": true,
                "secret_id": bad_secret_id
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 on create with {purpose} secret, got: {create_err}"
        );
        assert!(
            create_err.to_string().contains("webhook_signing"),
            "expected error to mention webhook_signing: {create_err}"
        );
        assert!(
            !create_err.to_string().contains(purpose),
            "validation error must not leak secret purpose `{purpose}`: {create_err}"
        );

        let (st, update_err) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/notifications/channels/{channel_id}"),
            Some(&admin_tok),
            Some(json!({
                "secret_id": bad_secret_id
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 on update with {purpose} secret, got: {update_err}"
        );
        assert!(
            update_err.to_string().contains("webhook_signing"),
            "expected error to mention webhook_signing: {update_err}"
        );
        assert!(
            !update_err.to_string().contains(purpose),
            "validation error must not leak secret purpose `{purpose}`: {update_err}"
        );
    }

    // A dedicated webhook_signing secret succeeds on update (with keys:manage) and can subsequently be cleared.
    let (st, signing_secret) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({
            "name": "siem-webhook-signing",
            "purpose": "webhook_signing",
            "kek_id": "default-kek",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create signing secret returned status {st}"
    );
    let signing_secret_id: Uuid =
        serde_json::from_value(signing_secret["id"].clone()).expect("signing secret id");

    let (st, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&admin_tok),
        Some(json!({ "secret_id": signing_secret_id })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "attach webhook_signing secret: {updated}"
    );
    assert_eq!(updated["secret_id"], json!(signing_secret_id));

    let (st, cleared) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        Some(json!({ "secret_id": null })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "clear signing secret: {cleared}");
    assert!(cleared["secret_id"].is_null());
}

#[tokio::test]
async fn notification_channel_scoping_diagnostics_and_manual_retry_api() {
    let (app, _store, _events, test_pass) = setup_app().await;
    let admin_tok = login(&app, "admin.notif", &test_pass).await;
    let op_tok = login(&app, "operator.notif", &test_pass).await;
    let viewer_tok = login(&app, "viewer.notif", &test_pass).await;
    let steward_tok = login(&app, "steward.notif", &test_pass).await;
    let approver_tok = login(&app, "approver.notif", &test_pass).await;

    // Create channel scoped to prod-analytics
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Prod PagerDuty Alerts",
            "kind": "generic_webhook",
            "url": "https://127.0.0.1/events/v2/enqueue",
            "events": ["run_failed"],
            "environments": ["prod-analytics"],
            "pipeline_ids": [],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create scoped channel: {created}");
    let channel_id: Uuid = serde_json::from_value(created["id"].clone()).expect("channel id");
    assert_eq!(created["environments"], json!(["prod-analytics"]));
    assert_eq!(created["pipeline_ids"], json!([]));

    // Reject unknown pipeline_id with 404
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        Some(json!({ "pipeline_ids": [Uuid::new_v4()] })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // GET /api/notifications/channels returns persisted scope filters
    let (st, listed) = send_json(
        &app,
        Method::GET,
        "/api/notifications/channels",
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let arr = listed.as_array().expect("channels array");
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["environments"], json!(["prod-analytics"]));

    // Send test notification (blocked by strict SSRF policy) and inspect preview
    let (st, test_delivery) = send_json(
        &app,
        Method::POST,
        &format!("/api/notifications/channels/{channel_id}/test"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "test delivery: {test_delivery}");
    let delivery_id: Uuid =
        serde_json::from_value(test_delivery["id"].clone()).expect("delivery id");
    assert_eq!(test_delivery["status"], "blocked");
    let preview = test_delivery["request_payload_preview"]
        .as_str()
        .expect("request_payload_preview");
    assert!(preview.contains("\"is_test\":true"));

    // RBAC: roles without notifications:manage get 403 on retry
    for tok in [&viewer_tok, &steward_tok, &approver_tok] {
        let (st, _) = send_json(
            &app,
            Method::POST,
            &format!("/api/notifications/deliveries/{delivery_id}/retry"),
            Some(tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // Unknown delivery ID returns 404
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/notifications/deliveries/{}/retry", Uuid::new_v4()),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Operator can manually retry; records a new linked delivery without mutating original
    let (st, replayed) = send_json(
        &app,
        Method::POST,
        &format!("/api/notifications/deliveries/{delivery_id}/retry"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "retry delivery: {replayed}");
    let replayed_id: Uuid = serde_json::from_value(replayed["id"].clone()).expect("replayed id");
    assert_ne!(replayed_id, delivery_id);
    assert_eq!(replayed["replayed_from_delivery_id"], json!(delivery_id));
    assert_eq!(replayed["status"], "blocked");
    assert!(replayed["request_payload_preview"].is_string());

    // Both deliveries exist in GET /api/notifications/deliveries
    let (st, deliveries) = send_json(
        &app,
        Method::GET,
        &format!("/api/notifications/deliveries?channel_id={channel_id}"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let deliveries_arr = deliveries.as_array().expect("deliveries array");
    assert_eq!(deliveries_arr.len(), 2);
    assert_eq!(deliveries_arr[0]["id"], json!(replayed_id));
    assert_eq!(
        deliveries_arr[0]["replayed_from_delivery_id"],
        json!(delivery_id)
    );
    assert_eq!(deliveries_arr[1]["id"], json!(delivery_id));
    assert!(deliveries_arr[1]["replayed_from_delivery_id"].is_null());

    // Audit log records notification.delivery.retry and verifies cleanly
    let (st, audit_list) = send_json(
        &app,
        Method::GET,
        "/api/audit?resource_kind=notification_delivery",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let actions: Vec<&str> = audit_list["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|e| e["action"].as_str())
        .collect();
    assert!(actions.contains(&"notification.delivery.retry"));

    let (st, verify) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(verify["chain_valid"], true);
    assert_eq!(verify["pqc_signatures_valid"], true);
}

#[tokio::test]
async fn notification_channel_secret_purpose_and_keys_manage_rbac() {
    let (app, _store, _events, test_pass) = setup_app().await;
    let admin_tok = login(&app, "admin.notif", &test_pass).await;
    let op_tok = login(&app, "operator.notif", &test_pass).await;

    // Create secrets with webhook_signing, connection_credential, and tokenization purposes
    let create_secret = |name: &'static str, purpose: &'static str| {
        let app = app.clone();
        let admin_tok = admin_tok.clone();
        async move {
            let mut payload = json!({
                "name": name,
                "purpose": purpose,
                "kek_id": "default-kek"
            });
            if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
                payload["ciphertext_hex"] = json!("deadbeef");
                payload["wrapped_dek_hex"] = json!("cafebabe");
            }
            let (st, body) = send_json(
                &app,
                Method::POST,
                "/api/keys",
                Some(&admin_tok),
                Some(payload),
            )
            .await;
            assert_eq!(st, StatusCode::CREATED);
            serde_json::from_value::<Uuid>(body["id"].clone()).expect("secret id")
        }
    };

    let webhook_secret_1 = create_secret("webhook-signing-1", "webhook_signing").await;
    let webhook_secret_2 = create_secret("webhook-signing-2", "webhook_signing").await;
    let conn_secret = create_secret("db-conn-secret", "connection_credential").await;
    let tok_secret = create_secret("tok-hmac-secret", "tokenization").await;

    // Creating a channel with non-webhook secret purposes fails with 422 Validation
    for (idx, bad_secret_id) in [conn_secret, tok_secret].into_iter().enumerate() {
        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/notifications/channels",
            Some(&admin_tok),
            Some(json!({
                "name": format!("Bad Purpose Hook {idx}"),
                "kind": "generic_webhook",
                "url": "https://hooks.example.com/bad-purpose",
                "events": ["run_failed"],
                "enabled": true,
                "secret_id": bad_secret_id
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected validation error for non-webhook purpose: {body}"
        );
    }

    // Binding a webhook_signing secret to a SlackWebhook channel fails with 422 Validation
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&admin_tok),
        Some(json!({
            "name": "Signed Slack Hook",
            "kind": "slack_webhook",
            "url": "https://hooks.slack.com/services/T000/B000/XXX",
            "events": ["run_failed"],
            "enabled": true,
            "secret_id": webhook_secret_1
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected validation error for SlackWebhook with secret_id: {body}"
    );

    // Operator (without keys:manage) receives 403 Forbidden when creating a signed channel
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Operator Signed Hook",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/op-signed",
            "events": ["run_failed"],
            "enabled": true,
            "secret_id": webhook_secret_1
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "expected 403 Forbidden for operator binding secret on create: {body}"
    );

    // Operator succeeds creating an unsigned channel
    let (st, unsigned_channel) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Operator Unsigned Hook",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/op-unsigned",
            "events": ["run_failed"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create unsigned: {unsigned_channel}"
    );
    let unsigned_id: Uuid =
        serde_json::from_value(unsigned_channel["id"].clone()).expect("unsigned channel id");

    // Operator receives 403 Forbidden when attaching a secret to an existing unsigned channel
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{unsigned_id}"),
        Some(&op_tok),
        Some(json!({ "secret_id": webhook_secret_1 })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "expected 403 Forbidden for operator attaching secret on update: {body}"
    );

    // Admin (with keys:manage) succeeds creating a signed generic_webhook channel
    let (st, signed_channel) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&admin_tok),
        Some(json!({
            "name": "Admin Signed Hook",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/signed",
            "events": ["run_failed"],
            "enabled": true,
            "secret_id": webhook_secret_1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create signed: {signed_channel}");
    let signed_id: Uuid =
        serde_json::from_value(signed_channel["id"].clone()).expect("signed channel id");
    assert_eq!(signed_channel["secret_id"], json!(webhook_secret_1));

    // Updating a channel with a non-webhook secret purpose fails with 422 Validation
    for bad_secret_id in [conn_secret, tok_secret] {
        let (st, body) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/notifications/channels/{signed_id}"),
            Some(&admin_tok),
            Some(json!({ "secret_id": bad_secret_id })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected validation error on update with non-webhook secret: {body}"
        );
    }

    // Switching a signed channel to slack_webhook without clearing secret_id fails with 422
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{signed_id}"),
        Some(&admin_tok),
        Some(json!({ "kind": "slack_webhook" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected validation error switching signed channel to slack_webhook: {body}"
    );

    // Operator receives 403 Forbidden when changing URL on a signed channel
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{signed_id}"),
        Some(&op_tok),
        Some(json!({ "url": "https://attacker.example.com/steal" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "expected 403 Forbidden for operator changing URL on signed channel: {body}"
    );

    // Operator receives 403 Forbidden when swapping secret_id on a signed channel
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{signed_id}"),
        Some(&op_tok),
        Some(json!({ "secret_id": webhook_secret_2 })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "expected 403 Forbidden for operator swapping secret_id: {body}"
    );

    // Operator CAN toggle enabled, rename, and edit events on a signed channel without changing URL or secret_id
    let (st, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{signed_id}"),
        Some(&op_tok),
        Some(json!({
            "name": "Admin Signed Hook (Muted)",
            "enabled": false,
            "events": ["run_failed", "schema_drift_detected"],
            "url": "https://hooks.example.com/signed"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "operator should be able to edit non-URL/non-secret fields on signed channel: {updated}"
    );
    assert_eq!(updated["name"], "Admin Signed Hook (Muted)");
    assert_eq!(updated["enabled"], false);
    assert_eq!(updated["secret_id"], json!(webhook_secret_1));

    // Admin CAN update URL and rotate signing secret to another webhook_signing secret
    let (st, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{signed_id}"),
        Some(&admin_tok),
        Some(json!({
            "url": "https://hooks.example.com/signed-v2",
            "secret_id": webhook_secret_2
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "admin update signed channel: {updated}");
    assert_eq!(updated["url"], "https://hooks.example.com/signed-v2");
    assert_eq!(updated["secret_id"], json!(webhook_secret_2));

    // Operator CAN clear secret_id (Some(None)) without keys:manage
    let (st, cleared) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{signed_id}"),
        Some(&op_tok),
        Some(json!({ "secret_id": null })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "operator should be able to clear secret_id: {cleared}"
    );
    assert!(cleared["secret_id"].is_null());

    // Once unsigned, Operator CAN update URL
    let (st, moved) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{signed_id}"),
        Some(&op_tok),
        Some(json!({ "url": "https://hooks.example.com/unsigned-v3" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "operator update unsigned URL: {moved}");
    assert_eq!(moved["url"], "https://hooks.example.com/unsigned-v3");
}

#[tokio::test]
async fn notification_channel_and_delivery_realtime_events_are_published_and_rbac_gated() {
    use tokio_util::sync::CancellationToken;
    use unbak_server::events::{EventSeverity, RealtimeEventDraft, can_receive_event};
    use unbak_server::notifications::{
        NotificationDispatcherConfig, spawn_notification_dispatcher,
    };
    use unbak_server::probes::ProbePolicy;

    let (app, store, events, test_pass) = setup_app().await;
    let op_tok = login(&app, "operator.notif", &test_pass).await;
    let viewer_tok = login(&app, "viewer.notif", &test_pass).await;
    let mut sub = events.subscribe();

    let webhook_url = "https://127.0.0.1/hooks/secret-token-should-never-leak";
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Realtime Ops Hook",
            "kind": "generic_webhook",
            "url": webhook_url,
            "events": ["run_failed"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let channel_id: Uuid = serde_json::from_value(created["id"].clone()).expect("channel id");

    let created_ev = timeout(Duration::from_secs(2), sub.recv())
        .await
        .expect("created event timeout")
        .expect("created event");
    assert_eq!(
        created_ev.event.kind,
        RealtimeEventKind::NotificationChannelCreated
    );
    assert_eq!(created_ev.event.screen, "security");
    assert_eq!(created_ev.event.resource_id, channel_id.to_string());
    assert!(
        !created_ev
            .event
            .summary
            .contains("secret-token-should-never-leak")
            && !created_ev.event.summary.contains("127.0.0.1"),
        "realtime event summary must not leak webhook URLs: {}",
        created_ev.event.summary
    );

    // RBAC check: operator/admin with notifications:manage can receive; viewer cannot.
    let op_user = unbak_server::auth::authenticate_bearer_token(store.as_ref(), &op_tok, 0)
        .await
        .expect("auth op");
    let viewer_user = unbak_server::auth::authenticate_bearer_token(store.as_ref(), &viewer_tok, 0)
        .await
        .expect("auth viewer");
    assert!(can_receive_event(&op_user, &created_ev.event));
    assert!(!can_receive_event(&viewer_user, &created_ev.event));

    // Update channel -> NotificationChannelUpdated
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        Some(json!({ "name": "Realtime Ops Hook Renamed" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let updated_ev = timeout(Duration::from_secs(2), sub.recv())
        .await
        .expect("updated event timeout")
        .expect("updated event");
    assert_eq!(
        updated_ev.event.kind,
        RealtimeEventKind::NotificationChannelUpdated
    );
    assert_eq!(updated_ev.event.resource_id, channel_id.to_string());
    assert!(can_receive_event(&op_user, &updated_ev.event));
    assert!(!can_receive_event(&viewer_user, &updated_ev.event));

    // Test delivery -> NotificationDeliveryRecorded
    let (st, delivery) = send_json(
        &app,
        Method::POST,
        &format!("/api/notifications/channels/{channel_id}/test"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let delivery_id: Uuid = serde_json::from_value(delivery["id"].clone()).expect("delivery id");
    let test_delivery_ev = timeout(Duration::from_secs(2), sub.recv())
        .await
        .expect("test delivery event timeout")
        .expect("test delivery event");
    assert_eq!(
        test_delivery_ev.event.kind,
        RealtimeEventKind::NotificationDeliveryRecorded
    );
    assert_eq!(test_delivery_ev.event.resource_id, delivery_id.to_string());
    assert_eq!(
        test_delivery_ev.event.parent_id.as_deref(),
        Some(channel_id.to_string().as_str())
    );
    assert!(!test_delivery_ev.event.summary.contains("127.0.0.1"));
    assert!(can_receive_event(&op_user, &test_delivery_ev.event));
    assert!(!can_receive_event(&viewer_user, &test_delivery_ev.event));

    // Background dispatcher also emits NotificationDeliveryRecorded without looping.
    let rx = events.take_notification_receiver().expect("rx");
    let shutdown = CancellationToken::new();
    let mut cfg = NotificationDispatcherConfig::production(ProbePolicy::strict());
    cfg.max_retries = 0;
    let dispatcher = spawn_notification_dispatcher(
        Arc::clone(&store) as Arc<dyn MetadataStore>,
        events.clone(),
        rx,
        shutdown.clone(),
        cfg,
    );

    events.publish_in_workspace(
        Some(op_user.workspace_id),
        RealtimeEventDraft {
            kind: RealtimeEventKind::RunFailed,
            actor_id: Some(op_user.id()),
            actor_username: op_user.profile.username.clone(),
            actor_role: op_user.primary_role_label(),
            resource_kind: "run".to_owned(),
            resource_id: Uuid::new_v4().to_string(),
            parent_id: None,
            route_context: None,
            summary: "Synthetic run failed".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        },
    );

    let mut saw_bg_delivery = false;
    for _ in 0..5 {
        let ev = timeout(Duration::from_secs(2), sub.recv())
            .await
            .expect("bg delivery event timeout")
            .expect("bg delivery event");
        if ev.event.kind == RealtimeEventKind::NotificationDeliveryRecorded
            && ev.event.parent_id.as_deref() == Some(channel_id.to_string().as_str())
        {
            saw_bg_delivery = true;
            break;
        }
    }
    assert!(
        saw_bg_delivery,
        "expected NotificationDeliveryRecorded from background dispatcher"
    );
    shutdown.cancel();
    let _ = dispatcher.await;

    // Delete channel -> NotificationChannelDeleted
    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let deleted_ev = timeout(Duration::from_secs(2), sub.recv())
        .await
        .expect("deleted event timeout")
        .expect("deleted event");
    assert_eq!(
        deleted_ev.event.kind,
        RealtimeEventKind::NotificationChannelDeleted
    );
    assert_eq!(deleted_ev.event.resource_id, channel_id.to_string());
    assert!(can_receive_event(&op_user, &deleted_ev.event));
    assert!(!can_receive_event(&viewer_user, &deleted_ev.event));
}

#[tokio::test]
async fn notification_channel_http_crud_immediately_updates_routing_snapshot_and_hub_filter() {
    use unbak_server::events::{EventSeverity, RealtimeEventDraft};

    let (setup_router, store, _, test_pass) = setup_app().await;
    let op_tok = login(&setup_router, "operator.notif", &test_pass).await;

    let routing = store.subscribe_notification_routing();
    assert!(!routing.is_subscribed(RealtimeEventKind::RunFailed));
    assert!(!routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));

    let state = AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>);
    let mut notification_rx = state
        .events
        .take_notification_receiver()
        .expect("notification rx");
    let app = build_router(state.clone());

    // 1. POST /api/notifications/channels -> immediately updates snapshot & atomic mask.
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "HTTP Routing Alert",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/http-routing",
            "events": ["run_failed"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let channel_id: Uuid = serde_json::from_value(created["id"].clone()).expect("channel id");

    assert!(routing.is_subscribed(RealtimeEventKind::RunFailed));
    assert!(!routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));
    assert_eq!(
        routing
            .current_snapshot()
            .channels_for(RealtimeEventKind::RunFailed)
            .len(),
        1
    );

    // Unsubscribed RunUpdated must be filtered out by AppState's wired EventHub.
    state.events.publish(RealtimeEventDraft {
        kind: RealtimeEventKind::RunUpdated,
        actor_id: None,
        actor_username: "operator.notif".to_owned(),
        actor_role: "operator".to_owned(),
        resource_kind: "run".to_owned(),
        resource_id: Uuid::new_v4().to_string(),
        parent_id: None,
        route_context: None,
        summary: "Unsubscribed update".to_owned(),
        affected_user_ids: None,
        severity: EventSeverity::Info,
    });
    assert!(
        notification_rx.try_recv().is_err(),
        "AppState EventHub must skip unsubscribed RunUpdated"
    );

    // Subscribed RunFailed must be enqueued.
    state.events.publish(RealtimeEventDraft {
        kind: RealtimeEventKind::RunFailed,
        actor_id: None,
        actor_username: "operator.notif".to_owned(),
        actor_role: "operator".to_owned(),
        resource_kind: "run".to_owned(),
        resource_id: Uuid::new_v4().to_string(),
        parent_id: None,
        route_context: None,
        summary: "Subscribed failure".to_owned(),
        affected_user_ids: None,
        severity: EventSeverity::Warning,
    });
    let queued = notification_rx
        .try_recv()
        .expect("AppState EventHub must enqueue subscribed RunFailed");
    assert_eq!(queued.kind, RealtimeEventKind::RunFailed);

    // 2. PATCH /api/notifications/channels/{id} -> change subscribed event & toggle enabled.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        Some(json!({
            "events": ["pipeline_auto_disabled"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!routing.is_subscribed(RealtimeEventKind::RunFailed));
    assert!(routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));

    // Disable via PATCH -> mask clears immediately.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        Some(json!({ "enabled": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));

    // Re-enable then DELETE -> mask restores and clears immediately.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        Some(json!({ "enabled": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));
    assert!(routing.current_snapshot().subscription_mask().is_empty());
}

#[tokio::test]
async fn split_schema_drift_channels_route_by_severity_and_preserve_legacy_fanout() {
    let (app, store, _, test_pass) = setup_app().await;
    let op_tok = login(&app, "operator.notif", &test_pass).await;
    let routing = store.subscribe_notification_routing();

    let (st, breaking_val) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "PagerDuty Breaking Drift",
            "kind": "generic_webhook",
            "url": "https://events.pagerduty.example.com/v2/breaking",
            "events": ["schema_drift_breaking"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "breaking channel: {breaking_val}");
    let breaking_id: Uuid =
        serde_json::from_value(breaking_val["id"].clone()).expect("breaking id");

    let (st, non_breaking_val) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Slack Additive Digest",
            "kind": "slack_webhook",
            "url": "https://hooks.slack.com/services/T000/B000/ADDITIVE",
            "events": ["schema_drift_non_breaking"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "non-breaking channel: {non_breaking_val}"
    );
    let non_breaking_id: Uuid =
        serde_json::from_value(non_breaking_val["id"].clone()).expect("non_breaking id");

    let (st, legacy_val) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
        Some(json!({
            "name": "Legacy Drift Webhook",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/legacy-drift",
            "events": ["schema_drift_detected"],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "legacy channel: {legacy_val}");
    let legacy_id: Uuid = serde_json::from_value(legacy_val["id"].clone()).expect("legacy id");

    let snap = routing.current_snapshot();
    let breaking_targets: Vec<Uuid> = snap
        .channels_for(RealtimeEventKind::SchemaDriftBreaking)
        .iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(breaking_targets, vec![breaking_id, legacy_id]);

    let non_breaking_targets: Vec<Uuid> = snap
        .channels_for(RealtimeEventKind::SchemaDriftNonBreaking)
        .iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(non_breaking_targets, vec![non_breaking_id, legacy_id]);
}

async fn send_json_ws(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    workspace: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(ws) = workspace {
        builder = builder.header(unbak_server::auth::WORKSPACE_HEADER, ws);
    }
    let req = if let Some(payload) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(payload.to_string()))
            .expect("build request")
    } else {
        builder.body(Body::empty()).expect("build request")
    };
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read body");
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes) }))
    };
    (status, json)
}

#[tokio::test]
async fn two_workspace_notification_isolation_enforces_404_and_blocks_cross_tenant_fanout() {
    use tokio_util::sync::CancellationToken;
    use unbak_server::notifications::{
        NotificationDispatcherConfig, spawn_notification_dispatcher,
    };
    use unbak_server::probes::ProbePolicy;

    let store = Arc::new(InMemoryStore::new());
    let pass = format!("ws-iso-{}", Uuid::new_v4());
    let mut user_ids = std::collections::HashMap::new();
    for (username, role) in [
        ("admin.ws", Role::Admin),
        ("op.alpha", Role::Operator),
        ("approver.alpha", Role::Approver),
        ("op.beta", Role::Operator),
    ] {
        let profile = store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: username.to_owned(),
                password_hash: hash_password(&secret_string(&pass)).expect("hash"),
                roles: vec![role],
            })
            .await
            .expect("create user");
        user_ids.insert(username, profile.id);
    }

    let events = EventHub::new();
    let mut sub = events.subscribe();
    let state =
        AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>).with_events(events.clone());
    let app = build_router(state);

    let admin_tok = login(&app, "admin.ws", &pass).await;
    let alpha_tok = login(&app, "op.alpha", &pass).await;
    let alpha_approver_tok = login(&app, "approver.alpha", &pass).await;
    let beta_tok = login(&app, "op.beta", &pass).await;

    // Create ws-alpha and ws-beta.
    let (st, ws_a) = send_json_ws(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_tok),
        None,
        Some(json!({ "display_name": "Workspace Alpha", "slug": "ws-alpha" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ws-alpha: {ws_a}");
    let ws_a_id: Uuid = serde_json::from_value(ws_a["id"].clone()).expect("ws_a id");
    let ws_a_str = ws_a_id.to_string();

    let (st, ws_b) = send_json_ws(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_tok),
        None,
        Some(json!({ "display_name": "Workspace Beta", "slug": "ws-beta" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ws-beta: {ws_b}");
    let ws_b_id: Uuid = serde_json::from_value(ws_b["id"].clone()).expect("ws_b id");
    let ws_b_str = ws_b_id.to_string();

    // Grant op.alpha Operator+DataSteward in ws-alpha only, approver.alpha Approver in ws-alpha,
    // and op.beta Operator in ws-beta only.
    let (st, bind_a) = send_json_ws(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_a_id}/members/{}", user_ids["op.alpha"]),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["operator", "data_steward"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bind op.alpha: {bind_a}");

    let (st, bind_a_app) = send_json_ws(
        &app,
        Method::PUT,
        &format!(
            "/api/workspaces/{ws_a_id}/members/{}",
            user_ids["approver.alpha"]
        ),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["approver"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bind approver.alpha: {bind_a_app}");

    let (st, bind_b) = send_json_ws(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_b_id}/members/{}", user_ids["op.beta"]),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bind op.beta: {bind_b}");

    // Confirm op.beta cannot access ws-alpha directly (403).
    let (st, _) = send_json_ws(
        &app,
        Method::GET,
        "/api/notifications/channels",
        Some(&beta_tok),
        Some(&ws_a_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Start background notification dispatcher (strict policy blocks loopback quickly without
    // external network calls while still recording NotificationDelivery entries).
    let rx = events.take_notification_receiver().expect("rx");
    let shutdown = CancellationToken::new();
    let mut cfg = NotificationDispatcherConfig::production(ProbePolicy::strict());
    cfg.max_retries = 0;
    let dispatcher = spawn_notification_dispatcher(
        Arc::clone(&store) as Arc<dyn MetadataStore>,
        events.clone(),
        rx,
        shutdown.clone(),
        cfg,
    );

    // Drain setup events before testing notification lifecycle workspace scoping.
    while sub.try_recv().is_ok() {}

    // op.beta creates an enabled wildcard channel for connection_created in ws-beta.
    let (st, ws_b_ch) = send_json_ws(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&beta_tok),
        Some(&ws_b_str),
        Some(json!({
            "name": "Beta Wildcard Hook",
            "kind": "generic_webhook",
            "url": "https://127.0.0.1:1/beta-hook",
            "events": ["connection_created", "run_failed"],
            "enabled": true,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ws-beta channel: {ws_b_ch}");
    let ws_b_channel_id: Uuid =
        serde_json::from_value(ws_b_ch["id"].clone()).expect("ws_b_channel_id");

    // Verify NotificationChannelCreated carries ws_b_id.
    let created_ev = timeout(Duration::from_secs(2), sub.recv())
        .await
        .expect("channel created event timeout")
        .expect("channel created event");
    assert_eq!(
        created_ev.event.kind,
        RealtimeEventKind::NotificationChannelCreated
    );
    assert_eq!(created_ev.event.workspace_id, Some(ws_b_id));

    // op.alpha creates an enabled channel in ws-alpha.
    let (st, ws_a_ch) = send_json_ws(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&alpha_tok),
        Some(&ws_a_str),
        Some(json!({
            "name": "Alpha Wildcard Hook",
            "kind": "generic_webhook",
            "url": "https://127.0.0.1:1/alpha-hook",
            "events": ["connection_created", "run_failed"],
            "enabled": true,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create ws-alpha channel: {ws_a_ch}"
    );
    let ws_a_channel_id: Uuid =
        serde_json::from_value(ws_a_ch["id"].clone()).expect("ws_a_channel_id");

    // op.alpha creates a connection in ws-alpha, emitting connection_created in ws-alpha.
    let (st, ws_a_conn) = send_json_ws(
        &app,
        Method::POST,
        "/api/connections",
        Some(&alpha_tok),
        Some(&ws_a_str),
        Some(json!({
            "name": "alpha-src",
            "kind": "postgres",
            "config": {
                "host": "db-alpha.example.internal",
                "port": 5432,
                "database": "alpha_db",
                "username": "reader",
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ws-alpha conn: {ws_a_conn}");
    let ws_a_conn_id: Uuid = serde_json::from_value(ws_a_conn["id"].clone()).expect("conn id");

    // Wait for ws-alpha channel delivery to be recorded by the background dispatcher.
    let mut alpha_deliveries = Vec::new();
    for _ in 0..50 {
        let (st, val) = send_json_ws(
            &app,
            Method::GET,
            &format!("/api/notifications/deliveries?channel_id={ws_a_channel_id}"),
            Some(&alpha_tok),
            Some(&ws_a_str),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        alpha_deliveries = val.as_array().cloned().unwrap_or_default();
        if !alpha_deliveries.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        !alpha_deliveries.is_empty(),
        "ws-alpha channel must receive ws-alpha connection_created delivery"
    );

    // Grace window to ensure no cross-workspace fanout lands on ws-beta.
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Assert 1: ws-beta wildcard channel received ZERO deliveries for ws-alpha's event.
    let (st, beta_ch_deliveries) = send_json_ws(
        &app,
        Method::GET,
        &format!("/api/notifications/deliveries?channel_id={ws_b_channel_id}"),
        Some(&beta_tok),
        Some(&ws_b_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        beta_ch_deliveries
            .as_array()
            .expect("array")
            .iter()
            .all(|d| !d["request_payload_preview"]
                .as_str()
                .unwrap_or("")
                .contains(&ws_a_conn_id.to_string())),
        "ws-beta channel must never receive ws-alpha connection_created event: {beta_ch_deliveries}"
    );
    assert!(
        beta_ch_deliveries.as_array().expect("array").is_empty(),
        "ws-beta channel must have zero deliveries: {beta_ch_deliveries}"
    );

    // op.alpha triggers a test delivery on ws-alpha's channel.
    let (st, ws_a_test_delivery) = send_json_ws(
        &app,
        Method::POST,
        &format!("/api/notifications/channels/{ws_a_channel_id}/test"),
        Some(&alpha_tok),
        Some(&ws_a_str),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "ws-alpha test delivery: {ws_a_test_delivery}"
    );
    let ws_a_test_delivery_id: Uuid =
        serde_json::from_value(ws_a_test_delivery["id"].clone()).expect("test delivery id");

    // Assert 2: GET /api/notifications/deliveries from ws-beta never returns ws-alpha deliveries
    // (both unfiltered and when querying with ws_a_channel_id).
    let (st, beta_all_deliveries) = send_json_ws(
        &app,
        Method::GET,
        "/api/notifications/deliveries",
        Some(&beta_tok),
        Some(&ws_b_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        beta_all_deliveries
            .as_array()
            .expect("array")
            .iter()
            .all(|d| d["id"].as_str() != Some(ws_a_test_delivery_id.to_string().as_str())),
        "ws-beta must never see ws-alpha deliveries: {beta_all_deliveries}"
    );
    assert!(beta_all_deliveries.as_array().expect("array").is_empty());

    let (st, beta_foreign_ch_deliveries) = send_json_ws(
        &app,
        Method::GET,
        &format!("/api/notifications/deliveries?channel_id={ws_a_channel_id}"),
        Some(&beta_tok),
        Some(&ws_b_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        beta_foreign_ch_deliveries
            .as_array()
            .expect("array")
            .is_empty(),
        "querying foreign channel_id must return empty"
    );

    // Assert 3: POST /api/notifications/channels/{ws_a_channel_id}/test from ws-beta -> 404.
    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        &format!("/api/notifications/channels/{ws_a_channel_id}/test"),
        Some(&beta_tok),
        Some(&ws_b_str),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::NOT_FOUND,
        "testing foreign workspace channel must return 404"
    );

    // Assert 4: POST /api/notifications/deliveries/{ws_a_test_delivery_id}/retry from ws-beta -> 404.
    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        &format!("/api/notifications/deliveries/{ws_a_test_delivery_id}/retry"),
        Some(&beta_tok),
        Some(&ws_b_str),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::NOT_FOUND,
        "retrying foreign workspace delivery must return 404"
    );

    // Assert 5: Create a pipeline in ws-alpha and verify ws-beta cannot bind it on POST or PATCH.
    let (st, ws_a_sink) = send_json_ws(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&alpha_tok),
        Some(&ws_a_str),
        Some(json!({
            "name": "alpha-sink",
            "kind": "parquet_local",
            "config": { "path": "/tmp/alpha-out" },
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ws-alpha sink: {ws_a_sink}");
    let ws_a_sink_id: Uuid = serde_json::from_value(ws_a_sink["id"].clone()).expect("sink id");

    let (st, ws_a_policy) = send_json_ws(
        &app,
        Method::POST,
        "/api/policies",
        Some(&alpha_tok),
        Some(&ws_a_str),
        Some(json!({
            "name": "alpha-policy",
            "description": "Alpha workspace policy",
            "connection_id": ws_a_conn_id,
            "sink_id": ws_a_sink_id,
            "environment": "lower-env",
            "target_mode": "lake",
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create ws-alpha policy: {ws_a_policy}"
    );
    let ws_a_policy_id: Uuid =
        serde_json::from_value(ws_a_policy["id"].clone()).expect("policy id");

    let (st, ver) = send_json_ws(
        &app,
        Method::POST,
        &format!("/api/policies/{ws_a_policy_id}/versions"),
        Some(&alpha_tok),
        Some(&ws_a_str),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{
                        "column": "id",
                        "classification": "public",
                        "action": "keep"
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy version: {ver}");

    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        &format!("/api/policies/{ws_a_policy_id}/versions/1/submit"),
        Some(&alpha_tok),
        Some(&ws_a_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        &format!("/api/policies/{ws_a_policy_id}/versions/1/approve"),
        Some(&alpha_approver_tok),
        Some(&ws_a_str),
        Some(json!({ "comment": "approved for ws-alpha test" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, ws_a_pipeline) = send_json_ws(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&alpha_tok),
        Some(&ws_a_str),
        Some(json!({
            "name": "alpha-pipeline",
            "connection_id": ws_a_conn_id,
            "sink_id": ws_a_sink_id,
            "policy_id": ws_a_policy_id,
            "policy_version": 1,
            "target_mode": "lake",
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create ws-alpha pipeline: {ws_a_pipeline}"
    );
    let ws_a_pipeline_id: Uuid =
        serde_json::from_value(ws_a_pipeline["id"].clone()).expect("pipeline id");

    // POST /api/notifications/channels in ws-beta with ws-alpha pipeline_id -> 404.
    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&beta_tok),
        Some(&ws_b_str),
        Some(json!({
            "name": "Beta Foreign Pipeline Bind",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/beta-bind",
            "events": ["run_failed"],
            "pipeline_ids": [ws_a_pipeline_id],
            "enabled": true,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::NOT_FOUND,
        "creating channel with foreign pipeline_id must return 404"
    );

    // PATCH /api/notifications/channels/{ws_b_channel_id} in ws-beta with ws-alpha pipeline_id -> 404.
    let (st, _) = send_json_ws(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{ws_b_channel_id}"),
        Some(&beta_tok),
        Some(&ws_b_str),
        Some(json!({
            "pipeline_ids": [ws_a_pipeline_id],
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::NOT_FOUND,
        "updating channel with foreign pipeline_id must return 404"
    );

    // Cross-workspace secret reference & draft-test secret binding isolation:
    // Create a webhook_signing secret in ws-alpha and bind it to ws-alpha's channel.
    let (st, ws_a_secret) = send_json_ws(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(&ws_a_str),
        Some(json!({
            "name": "alpha-webhook-signing-secret",
            "purpose": "webhook_signing",
            "kek_id": "default-kek",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create ws-alpha webhook secret: {ws_a_secret}"
    );
    let ws_a_secret_id: Uuid =
        serde_json::from_value(ws_a_secret["id"].clone()).expect("ws_a_secret_id");

    let (st, ws_a_bound) = send_json_ws(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{ws_a_channel_id}"),
        Some(&admin_tok),
        Some(&ws_a_str),
        Some(json!({
            "secret_id": ws_a_secret_id,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "bind ws-alpha secret to ws-alpha channel: {ws_a_bound}"
    );

    // POST /api/notifications/channels in ws-beta with ws-alpha secret_id -> 404.
    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&admin_tok),
        Some(&ws_b_str),
        Some(json!({
            "name": "Beta Foreign Secret Bind",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/beta-foreign-secret",
            "events": ["run_failed"],
            "secret_id": ws_a_secret_id,
            "enabled": true,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::NOT_FOUND,
        "creating channel with foreign secret_id must return 404"
    );

    // PATCH /api/notifications/channels/{ws_b_channel_id} in ws-beta with ws-alpha secret_id -> 404.
    let (st, _) = send_json_ws(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{ws_b_channel_id}"),
        Some(&admin_tok),
        Some(&ws_b_str),
        Some(json!({
            "secret_id": ws_a_secret_id,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::NOT_FOUND,
        "updating channel with foreign secret_id must return 404"
    );

    // POST /api/notifications/channels/test in ws-beta referencing ws-alpha's channel_id
    // and secret_id:
    // - For an operator without keys:manage, foreign channel_id must NOT match ws-alpha's
    //   existing secret binding (must fail with 403 Forbidden).
    // - For an admin with keys:manage in ws-beta, foreign secret_id must fail with 404 Not Found.
    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        "/api/notifications/channels/test",
        Some(&beta_tok),
        Some(&ws_b_str),
        Some(json!({
            "channel_id": ws_a_channel_id,
            "name": "Draft Reusing Foreign Channel",
            "kind": "generic_webhook",
            "url": ws_a_ch["url"],
            "events": ["run_failed"],
            "secret_id": ws_a_secret_id,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "draft test in ws-beta must ignore foreign channel_id when checking secret binding permissions"
    );

    let (st, _) = send_json_ws(
        &app,
        Method::POST,
        "/api/notifications/channels/test",
        Some(&admin_tok),
        Some(&ws_b_str),
        Some(json!({
            "channel_id": ws_a_channel_id,
            "name": "Draft Reusing Foreign Secret",
            "kind": "generic_webhook",
            "url": ws_a_ch["url"],
            "events": ["run_failed"],
            "secret_id": ws_a_secret_id,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::NOT_FOUND,
        "draft test in ws-beta with foreign secret_id must return 404"
    );

    // Verify historical deliveries remain isolated even after ws-alpha's channel is deleted.
    let (st, _) = send_json_ws(
        &app,
        Method::DELETE,
        &format!("/api/notifications/channels/{ws_a_channel_id}"),
        Some(&alpha_tok),
        Some(&ws_a_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, beta_after_delete) = send_json_ws(
        &app,
        Method::GET,
        "/api/notifications/deliveries",
        Some(&beta_tok),
        Some(&ws_b_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(beta_after_delete.as_array().expect("array").is_empty());

    let (st, alpha_after_delete) = send_json_ws(
        &app,
        Method::GET,
        "/api/notifications/deliveries",
        Some(&alpha_tok),
        Some(&ws_a_str),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        alpha_after_delete
            .as_array()
            .expect("array")
            .iter()
            .any(|d| d["id"].as_str() == Some(ws_a_test_delivery_id.to_string().as_str())),
        "ws-alpha must retain its historical deliveries after channel deletion"
    );

    shutdown.cancel();
    let _ = dispatcher.await;
}
