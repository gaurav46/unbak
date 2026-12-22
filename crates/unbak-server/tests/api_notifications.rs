//! Integration tests for notification channel REST APIs, RBAC enforcement, PQC-signed audit
//! trails, SSRF test-endpoint protection, and `RealtimeEventKind::RunFailed` emission on
//! terminal partition failure.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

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

async fn setup_app() -> (Router, Arc<InMemoryStore>, EventHub) {
    let store = Arc::new(InMemoryStore::new());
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
                password_hash: hash_password(&secret_string("test-pass-123")).expect("hash"),
                roles: vec![role],
            })
            .await
            .expect("create user");
    }
    let events = EventHub::new();
    let state =
        AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>).with_events(events.clone());
    (build_router(state), store, events)
}

#[tokio::test]
async fn notification_channels_rbac_crud_validation_and_pqc_audit() {
    let (app, _store, _events) = setup_app().await;
    let admin_tok = login(&app, "admin.notif", "test-pass-123").await;
    let op_tok = login(&app, "operator.notif", "test-pass-123").await;
    let viewer_tok = login(&app, "viewer.notif", "test-pass-123").await;
    let steward_tok = login(&app, "steward.notif", "test-pass-123").await;
    let approver_tok = login(&app, "approver.notif", "test-pass-123").await;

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
            "kek_id": "default-kek"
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

    // Operator can create a signed notification channel
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/notifications/channels",
        Some(&op_tok),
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
    let (app, _store, events) = setup_app().await;
    let mut notif_rx = events
        .take_notification_receiver()
        .expect("notification queue receiver");

    let admin_tok = login(&app, "admin.notif", "test-pass-123").await;
    let op_tok = login(&app, "operator.notif", "test-pass-123").await;
    let approver_tok = login(&app, "approver.notif", "test-pass-123").await;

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
    let store = Arc::new(InMemoryStore::new());
    let ephemeral_pw = format!("ephemeral-{}", Uuid::new_v4());
    for (username, role) in [
        ("admin.notif.purpose", Role::Admin),
        ("operator.notif.purpose", Role::Operator),
    ] {
        store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: username.to_owned(),
                password_hash: hash_password(&secret_string(&ephemeral_pw)).expect("hash"),
                roles: vec![role],
            })
            .await
            .expect("create user");
    }
    let state = AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>);
    let app = build_router(state);
    let admin_tok = login(&app, "admin.notif.purpose", &ephemeral_pw).await;
    let op_tok = login(&app, "operator.notif.purpose", &ephemeral_pw).await;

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
    // Callers without keys:read must not have the secret's actual purpose echoed back;
    // callers with keys:read receive the full diagnostic message.
    for purpose in [
        "tokenization",
        "date_shift",
        "fake_seed",
        "connection_credential",
        "backup_cert",
    ] {
        let (st, key_ref) = send_json(
            &app,
            Method::POST,
            "/api/keys",
            Some(&admin_tok),
            Some(json!({
                "name": format!("non-signing-{purpose}"),
                "purpose": purpose,
                "kek_id": "default-kek"
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::CREATED,
            "create {purpose} key ref returned unexpected status"
        );
        let bad_key_id: Uuid = serde_json::from_value(key_ref["id"].clone()).expect("key id");

        let (st, create_err) = send_json(
            &app,
            Method::POST,
            "/api/notifications/channels",
            Some(&op_tok),
            Some(json!({
                "name": format!("Invalid Secret Hook {purpose}"),
                "kind": "generic_webhook",
                "url": "https://hooks.example.com/unbak-invalid",
                "events": ["run_failed"],
                "enabled": true,
                "secret_id": bad_key_id
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 on operator create with {purpose} key, got: {create_err}"
        );
        let create_err_text = create_err.to_string();
        assert!(
            create_err_text.contains("webhook_signing"),
            "expected error to mention webhook_signing: {create_err}"
        );
        assert!(
            !create_err_text.contains(purpose),
            "operator without keys:read must not see secret purpose `{purpose}` echoed: {create_err}"
        );

        let (st, update_err) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/notifications/channels/{channel_id}"),
            Some(&op_tok),
            Some(json!({
                "secret_id": bad_key_id
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 on operator update with {purpose} key, got: {update_err}"
        );
        let update_err_text = update_err.to_string();
        assert!(
            update_err_text.contains("webhook_signing"),
            "expected error to mention webhook_signing: {update_err}"
        );
        assert!(
            !update_err_text.contains(purpose),
            "operator without keys:read must not see secret purpose `{purpose}` echoed: {update_err}"
        );

        let (st, admin_err) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/notifications/channels/{channel_id}"),
            Some(&admin_tok),
            Some(json!({
                "secret_id": bad_key_id
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 on admin update with {purpose} key, got: {admin_err}"
        );
        let admin_err_text = admin_err.to_string();
        assert!(
            admin_err_text.contains("webhook_signing") && admin_err_text.contains(purpose),
            "admin with keys:read should see webhook_signing and purpose `{purpose}`: {admin_err}"
        );
    }

    // A dedicated webhook_signing secret succeeds on update and can subsequently be cleared.
    let (st, signing_key_ref) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({
            "name": "siem-webhook-signing",
            "purpose": "webhook_signing",
            "kek_id": "default-kek"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create webhook_signing key ref returned unexpected status"
    );
    let signing_key_id: Uuid =
        serde_json::from_value(signing_key_ref["id"].clone()).expect("signing key id");

    let (st, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/notifications/channels/{channel_id}"),
        Some(&op_tok),
        Some(json!({ "secret_id": signing_key_id })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "attach webhook_signing secret: {updated}"
    );
    assert_eq!(updated["secret_id"], json!(signing_key_id));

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
    let (app, _store, _events) = setup_app().await;
    let admin_tok = login(&app, "admin.notif", "test-pass-123").await;
    let op_tok = login(&app, "operator.notif", "test-pass-123").await;
    let viewer_tok = login(&app, "viewer.notif", "test-pass-123").await;
    let steward_tok = login(&app, "steward.notif", "test-pass-123").await;
    let approver_tok = login(&app, "approver.notif", "test-pass-123").await;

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
