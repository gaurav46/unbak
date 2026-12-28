//! Integration tests for live runtime environment settings (`/api/system/settings`),
//! RBAC (`system:settings_manage`), input validation, live reload semantics, and ML-DSA-65
//! audit logging.

#![expect(clippy::expect_used)]

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, LoginResponse, Role, RuntimeEnvironmentSettingEntry,
    RuntimeEnvironmentSettingReloadMode, RuntimeEnvironmentSettingSource,
    RuntimeEnvironmentSettingsResponse,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, ProbePolicy, build_router,
    hash_password_async, secret_string,
};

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
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    let login: LoginResponse = serde_json::from_value(body).expect("parse login response");
    login.access_token
}

fn find_setting<'a>(
    resp: &'a RuntimeEnvironmentSettingsResponse,
    key: &str,
) -> &'a RuntimeEnvironmentSettingEntry {
    resp.settings
        .iter()
        .find(|entry| entry.key == key)
        .expect("expected setting in catalog")
}

#[tokio::test]
async fn list_override_reset_and_audit_live_runtime_settings() {
    let store = Arc::new(InMemoryStore::new());
    let store_dyn: Arc<dyn MetadataStore> = store.clone();
    let state = AppState::new(store_dyn)
        .with_startup_bind("0.0.0.0:8080")
        .with_allowed_origins(vec!["https://console.example.org".to_owned()])
        .with_allowed_backup_dir(Some(PathBuf::from("/var/backups/unbak")))
        .with_public_url("https://startup.example.org")
        .with_probe_policy(ProbePolicy {
            allow_private_networks: true,
            allow_loopback: false,
        });
    let app = build_router(state.clone());

    let admin_tok = create_and_login(
        &app,
        &store,
        "sys.admin",
        "AdminPass!2026",
        vec![Role::Admin],
    )
    .await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "sys.viewer",
        "ViewerPass!2026",
        vec![Role::Viewer],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "sys.operator",
        "OperatorPass!2026",
        vec![Role::Operator],
    )
    .await;

    // 1. GET /api/system/settings lists all 11 settings with accurate provenance & reload modes.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/system/settings",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "list settings failed: {body}");
    let listed: RuntimeEnvironmentSettingsResponse =
        serde_json::from_value(body).expect("parse settings response");
    assert_eq!(listed.settings.len(), 11);

    let public_url = find_setting(&listed, "public_url");
    assert_eq!(
        public_url.effective_value,
        json!("https://startup.example.org")
    );
    assert_eq!(public_url.source, RuntimeEnvironmentSettingSource::Startup);
    assert_eq!(
        public_url.reload_mode,
        RuntimeEnvironmentSettingReloadMode::Live
    );

    let private_nets = find_setting(&listed, "probe_allow_private_networks");
    assert_eq!(private_nets.effective_value, json!(true));
    assert_eq!(
        private_nets.source,
        RuntimeEnvironmentSettingSource::Startup
    );

    let loopback = find_setting(&listed, "probe_allow_loopback");
    assert_eq!(loopback.effective_value, json!(false));
    assert_eq!(loopback.source, RuntimeEnvironmentSettingSource::Default);
    assert!(loopback.dev_only);

    let cors = find_setting(&listed, "cors_origins");
    assert_eq!(cors.effective_value, json!(["https://console.example.org"]));
    assert_eq!(cors.source, RuntimeEnvironmentSettingSource::Startup);
    assert_eq!(
        cors.reload_mode,
        RuntimeEnvironmentSettingReloadMode::RestartOnly
    );

    let bind = find_setting(&listed, "bind");
    assert_eq!(bind.effective_value, json!("0.0.0.0:8080"));
    assert_eq!(bind.source, RuntimeEnvironmentSettingSource::Startup);
    assert_eq!(
        bind.reload_mode,
        RuntimeEnvironmentSettingReloadMode::RestartOnly
    );

    let backup_dir = find_setting(&listed, "allowed_backup_dir");
    assert_eq!(backup_dir.effective_value, json!("/var/backups/unbak"));
    assert_eq!(
        backup_dir.reload_mode,
        RuntimeEnvironmentSettingReloadMode::RestartOnly
    );

    // 2. Non-admin callers without `system:settings_manage` receive HTTP 403 on GET, PUT, and DELETE.
    for token in [&viewer_tok, &operator_tok] {
        let (get_status, _) =
            send_json(&app, Method::GET, "/api/system/settings", Some(token), None).await;
        assert_eq!(get_status, StatusCode::FORBIDDEN);

        let (put_status, _) = send_json(
            &app,
            Method::PUT,
            "/api/system/settings/public_url",
            Some(token),
            Some(json!({ "value": "https://override.example.org" })),
        )
        .await;
        assert_eq!(put_status, StatusCode::FORBIDDEN);

        let (del_status, _) = send_json(
            &app,
            Method::DELETE,
            "/api/system/settings/public_url",
            Some(token),
            None,
        )
        .await;
        assert_eq!(del_status, StatusCode::FORBIDDEN);
    }

    // 3. Updating `public_url` takes effect immediately on subsequent invitation link generation.
    let (put_status, put_body) = send_json(
        &app,
        Method::PUT,
        "/api/system/settings/public_url",
        Some(&admin_tok),
        Some(json!({ "value": "https://LIVE.Example.ORG:443" })),
    )
    .await;
    assert_eq!(
        put_status,
        StatusCode::OK,
        "PUT public_url failed: {put_body}"
    );
    let updated_public_url: RuntimeEnvironmentSettingEntry =
        serde_json::from_value(put_body).expect("parse entry");
    assert_eq!(
        updated_public_url.effective_value,
        json!("https://live.example.org")
    );
    assert_eq!(
        updated_public_url.source,
        RuntimeEnvironmentSettingSource::Override
    );
    assert!(updated_public_url.updated_at.is_some());

    let (inv_status, inv_body) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_tok),
        Some(json!({
            "username": "invited.user",
            "display_name": "Invited User",
            "email": "invited.user@example.org",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(inv_status, StatusCode::CREATED, "invite failed: {inv_body}");
    let invite_url = inv_body["invite_url"].as_str().expect("invite_url present");
    assert!(
        invite_url.starts_with("https://live.example.org/invite/"),
        "expected live public_url override in invite_url, got: {invite_url}"
    );

    // 4. Deleting the `public_url` override restores the startup value immediately.
    let (del_status, del_body) = send_json(
        &app,
        Method::DELETE,
        "/api/system/settings/public_url",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(
        del_status,
        StatusCode::OK,
        "DELETE public_url failed: {del_body}"
    );
    let reset_public_url: RuntimeEnvironmentSettingEntry =
        serde_json::from_value(del_body).expect("parse reset entry");
    assert_eq!(
        reset_public_url.effective_value,
        json!("https://startup.example.org")
    );
    assert_eq!(
        reset_public_url.source,
        RuntimeEnvironmentSettingSource::Startup
    );

    let (inv2_status, inv2_body) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_tok),
        Some(json!({
            "username": "invited.user2",
            "display_name": "Invited User 2",
            "email": "invited.user2@example.org",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(
        inv2_status,
        StatusCode::CREATED,
        "invite 2 failed: {inv2_body}"
    );
    let invite_url_2 = inv2_body["invite_url"]
        .as_str()
        .expect("invite_url present");
    assert!(
        invite_url_2.starts_with("https://startup.example.org/invite/"),
        "expected startup public_url restored in invite_url, got: {invite_url_2}"
    );

    // 5. Override and reset remaining live settings and verify live AppState snapshot updates.
    let (st, _) = send_json(
        &app,
        Method::PUT,
        "/api/system/settings/probe_allow_private_networks",
        Some(&admin_tok),
        Some(json!({ "value": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!state.effective_probe_policy().allow_private_networks);

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        "/api/system/settings/probe_allow_private_networks",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(state.effective_probe_policy().allow_private_networks);

    let (st, _) = send_json(
        &app,
        Method::PUT,
        "/api/system/settings/audit_export_max_bytes",
        Some(&admin_tok),
        Some(json!({ "value": 4_194_304 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        state.runtime_settings_snapshot().audit_export_max_bytes,
        4_194_304
    );

    let (st, _) = send_json(
        &app,
        Method::PUT,
        "/api/system/settings/probe_long_poll_timeout_secs",
        Some(&admin_tok),
        Some(json!({ "value": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        state
            .runtime_settings_snapshot()
            .probe_long_poll_timeout
            .as_secs(),
        30
    );

    // 6. Invalid values return HTTP 400 and leave active state unchanged; unknown keys return 404.
    let invalid_cases = [
        ("public_url", json!("https://bad.example.org/with/path")),
        ("public_url", json!("not-a-url")),
        ("public_url", json!(123)),
        ("public_url", json!(null)),
        ("audit_export_max_bytes", json!(0)),
        ("audit_export_max_bytes", json!(-5)),
        ("audit_export_max_bytes", json!(16 * 1024 * 1024 + 1)),
        ("usage_export_max_bytes", json!(0)),
        ("usage_export_max_bytes", json!(16 * 1024 * 1024 + 1)),
        ("probe_long_poll_timeout_secs", json!(0)),
        ("probe_long_poll_timeout_secs", json!(9999)),
        ("probe_allow_loopback", json!("true")),
        // Startup guard: cannot enable dev-only loopback probes live unless enabled at startup.
        ("probe_allow_loopback", json!(true)),
        ("bind", json!("0.0.0.0:9090")),
        ("cors_origins", json!(["https://evil.example.org"])),
    ];
    for (key, bad_val) in invalid_cases {
        let (bad_status, bad_body) = send_json(
            &app,
            Method::PUT,
            &format!("/api/system/settings/{key}"),
            Some(&admin_tok),
            Some(json!({ "value": bad_val })),
        )
        .await;
        assert_eq!(
            bad_status,
            StatusCode::BAD_REQUEST,
            "expected 400 for {key}={bad_val}, got {bad_status}: {bad_body}"
        );
    }
    // Active state unchanged after invalid updates.
    assert_eq!(
        state.runtime_settings_snapshot().audit_export_max_bytes,
        4_194_304
    );
    assert_eq!(
        state.runtime_settings_snapshot().public_url.as_deref(),
        Some("https://startup.example.org")
    );

    let (not_found_status, _) = send_json(
        &app,
        Method::PUT,
        "/api/system/settings/nonexistent_key",
        Some(&admin_tok),
        Some(json!({ "value": true })),
    )
    .await;
    assert_eq!(not_found_status, StatusCode::NOT_FOUND);

    // 7. Verify ML-DSA-65-signed audit log records overrides and resets and verifies cleanly.
    let (audit_status, audit_body) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=50",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(audit_status, StatusCode::OK);
    let audit_list: AuditListResponse =
        serde_json::from_value(audit_body).expect("parse audit list");
    let override_entries: Vec<_> = audit_list
        .entries
        .iter()
        .filter(|e| e.action == "system.settings.override")
        .collect();
    let reset_entries: Vec<_> = audit_list
        .entries
        .iter()
        .filter(|e| e.action == "system.settings.reset")
        .collect();
    assert!(
        override_entries.len() >= 4,
        "expected >= 4 override audit entries, got {}",
        override_entries.len()
    );
    assert!(
        reset_entries.len() >= 2,
        "expected >= 2 reset audit entries, got {}",
        reset_entries.len()
    );
    for entry in override_entries.iter().chain(reset_entries.iter()) {
        assert!(
            entry.pqc_signature_b64.is_some(),
            "expected ML-DSA-65 signature on audit entry {}",
            entry.seq
        );
    }

    let (verify_status, verify_body) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(verify_status, StatusCode::OK);
    let verified: AuditVerifyResponse =
        serde_json::from_value(verify_body).expect("parse audit verify");
    assert!(
        verified.chain_valid && verified.pqc_signatures_valid,
        "audit chain + ML-DSA-65 signatures must verify"
    );
    assert!(verified.signed_entries >= (override_entries.len() + reset_entries.len()) as u64);
}

#[tokio::test]
async fn probe_allow_loopback_allows_live_toggle_when_enabled_at_startup() {
    let store = Arc::new(InMemoryStore::new());
    let store_dyn: Arc<dyn MetadataStore> = store.clone();
    let state = AppState::new(store_dyn).with_probe_policy(ProbePolicy {
        allow_private_networks: false,
        allow_loopback: true,
    });
    let app = build_router(state.clone());

    let admin_tok = create_and_login(
        &app,
        &store,
        "dev.admin",
        "DevAdmin!2026",
        vec![Role::Admin],
    )
    .await;

    // Disable loopback probes live.
    let (st, _) = send_json(
        &app,
        Method::PUT,
        "/api/system/settings/probe_allow_loopback",
        Some(&admin_tok),
        Some(json!({ "value": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!state.effective_probe_policy().allow_loopback);

    // Re-enable loopback probes live (permitted because startup enabled --probe-allow-loopback).
    let (st, _) = send_json(
        &app,
        Method::PUT,
        "/api/system/settings/probe_allow_loopback",
        Some(&admin_tok),
        Some(json!({ "value": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(state.effective_probe_policy().allow_loopback);

    // Reset restores startup value (true).
    let (st, body) = send_json(
        &app,
        Method::DELETE,
        "/api/system/settings/probe_allow_loopback",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "DELETE failed: {body}");
    assert!(state.effective_probe_policy().allow_loopback);
}

#[tokio::test]
async fn concurrent_runtime_setting_mutations_stay_consistent_between_store_and_live_snapshot() {
    let store = Arc::new(InMemoryStore::new());
    let store_dyn: Arc<dyn MetadataStore> = store.clone();
    let state = AppState::new(store_dyn);
    let app = build_router(state.clone());

    let admin_tok = create_and_login(
        &app,
        &store,
        "conc.admin",
        "ConcAdmin!2026",
        vec![Role::Admin],
    )
    .await;

    let mut handles = Vec::new();
    for i in 0..20usize {
        let app_clone = app.clone();
        let tok = admin_tok.clone();
        handles.push(tokio::spawn(async move {
            if i % 4 == 3 {
                let (st, _) = send_json(
                    &app_clone,
                    Method::DELETE,
                    "/api/system/settings/audit_export_max_bytes",
                    Some(&tok),
                    None,
                )
                .await;
                assert_eq!(st, StatusCode::OK);
            } else {
                let val = 1_048_576 + i * 4096;
                let (st, _) = send_json(
                    &app_clone,
                    Method::PUT,
                    "/api/system/settings/audit_export_max_bytes",
                    Some(&tok),
                    Some(json!({ "value": val })),
                )
                .await;
                assert_eq!(st, StatusCode::OK);
            }
        }));
    }

    for handle in handles {
        handle.await.expect("task completed");
    }

    let overrides = store
        .list_runtime_setting_overrides()
        .await
        .expect("list overrides");
    let live_val = state.runtime_settings_snapshot().audit_export_max_bytes;
    let expected_val = overrides
        .get("audit_export_max_bytes")
        .and_then(|o| o.value.as_u64())
        .map(|n| n as usize)
        .unwrap_or(state.startup_settings.audit_export_max_bytes);
    assert_eq!(
        live_val, expected_val,
        "live snapshot must match persisted store override after concurrent PUT/DELETE mutations"
    );
}
