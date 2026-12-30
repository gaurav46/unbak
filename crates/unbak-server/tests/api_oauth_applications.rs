//! Integration tests for workspace-owned OAuth2 applications (`GET/POST /api/auth/applications`,
//! `PATCH/DELETE /api/auth/applications/{id}`, `POST /api/auth/applications/{id}/rotate-secret`,
//! and `POST /api/auth/oauth/token`):
//! - `users:manage` RBAC gating on all admin management endpoints
//! - Validation of name, description, scopes (deny-by-default; rejects `users:manage`,
//!   `roles:manage`, empty scopes, and scopes outside caller permissions), TTL bounds (`5..=60`),
//!   and overlap bounds (`0..=60`)
//! - OAuth2 `client_credentials` token exchange in both `application/x-www-form-urlencoded` and
//!   `application/json` with `Cache-Control: no-store` and `Pragma: no-cache`
//! - Short-lived `ML-DSA-65` signed `unbak_pqt_` tokens: scope enforcement, interactive-session
//!   denial (`/api/auth/tokens`, `/api/auth/sessions`), and four-eyes non-human principal identity
//! - Secret rotation (immediate and with overlap window), scope reduction invalidation, revocation,
//!   and survival after creating-admin deactivation
//! - Per-client rate limiting (HTTP 429) and `Argon2Limiter` concurrency load shedding (HTTP 429)
//! - Tamper-evident audit log verification (`GET /api/audit/verify`) with zero secret leakage

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt as _;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, CreateOAuthApplicationRequest,
    CreateOAuthApplicationResponse, OAuthApplicationStatus, OAuthApplicationSummary,
    OAuthTokenResponse, Permission, RevokeOAuthApplicationResponse, Role,
    RotateOAuthApplicationSecretRequest, RotateOAuthApplicationSecretResponse,
    UpdateOAuthApplicationRequest,
};
use unbak_server::{
    AppState, Argon2Limiter, AuthUser, InMemoryStore, MetadataStore, NewUser, PQC_TOKEN_PREFIX,
    build_router, hash_password, secret_string,
};
use uuid::Uuid;

fn runtime_test_password() -> String {
    format!("OAuth!{}", Uuid::new_v4())
}

async fn send_request_with_peer(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    content_type: Option<&str>,
    body: Option<String>,
    peer_ip: Option<Ipv4Addr>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(ct) = content_type {
        builder = builder.header(header::CONTENT_TYPE, ct);
    }
    let mut req = match body {
        Some(text) => builder.body(Body::from(text)).expect("request"),
        None => builder.body(Body::empty()).expect("request"),
    };
    if let Some(ip) = peer_ip {
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::new(IpAddr::V4(ip), 44321)));
    }
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read body");
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, headers, json_val)
}

async fn send_request(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    content_type: Option<&str>,
    body: Option<String>,
) -> (StatusCode, HeaderMap, Value) {
    send_request_with_peer(app, method, uri, token, content_type, body, None).await
}

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, _, val) = send_request(
        app,
        method,
        uri,
        token,
        body.as_ref().map(|_| "application/json"),
        body.map(|v| v.to_string()),
    )
    .await;
    (status, val)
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
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned()
}

struct TestFixture {
    app: Router,
    admin_id: Uuid,
    admin_password: String,
    second_admin_password: String,
    operator_password: String,
    viewer_password: String,
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let admin_password = runtime_test_password();
    let second_admin_password = runtime_test_password();
    let operator_password = runtime_test_password();
    let viewer_password = runtime_test_password();

    let admin = store
        .create_user(NewUser {
            username: "admin.oauth".to_owned(),
            display_name: "Admin OAuth".to_owned(),
            password_hash: hash_password(&secret_string(&admin_password)).expect("hash"),
            roles: vec![
                Role::Admin,
                Role::Approver,
                Role::Operator,
                Role::DataSteward,
            ],
        })
        .await
        .expect("create admin");
    store
        .create_user(NewUser {
            username: "admin.peer".to_owned(),
            display_name: "Peer Admin".to_owned(),
            password_hash: hash_password(&secret_string(&second_admin_password)).expect("hash"),
            roles: vec![Role::Admin, Role::Approver],
        })
        .await
        .expect("create peer admin");
    store
        .create_user(NewUser {
            username: "riley.operator".to_owned(),
            display_name: "Riley Operator".to_owned(),
            password_hash: hash_password(&secret_string(&operator_password)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("create operator");
    store
        .create_user(NewUser {
            username: "morgan.viewer".to_owned(),
            display_name: "Morgan Viewer".to_owned(),
            password_hash: hash_password(&secret_string(&viewer_password)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    let store_dyn: Arc<dyn MetadataStore> = store;
    let app = build_router(AppState::new(store_dyn));

    TestFixture {
        app,
        admin_id: admin.id,
        admin_password,
        second_admin_password,
        operator_password,
        viewer_password,
    }
}

async fn create_app(
    app: &Router,
    admin_tok: &str,
    name: &str,
    scopes: &[Permission],
    token_ttl_minutes: Option<u32>,
) -> CreateOAuthApplicationResponse {
    let mut payload = json!({
        "name": name,
        "description": "Automated CI/CD service principal",
        "scopes": scopes,
    });
    if let Some(ttl) = token_ttl_minutes {
        payload["token_ttl_minutes"] = json!(ttl);
    }
    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/applications",
        Some(admin_tok),
        Some(payload),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create app failed: {body}");
    serde_json::from_value(body).expect("CreateOAuthApplicationResponse")
}

#[tokio::test]
async fn rbac_gates_management_endpoints_and_validates_inputs() {
    let fx = setup_fixture().await;
    let admin_tok = login(&fx.app, "admin.oauth", &fx.admin_password).await;
    let operator_tok = login(&fx.app, "riley.operator", &fx.operator_password).await;
    let viewer_tok = login(&fx.app, "morgan.viewer", &fx.viewer_password).await;

    for tok in [&operator_tok, &viewer_tok] {
        let (st, _) = send_json(
            &fx.app,
            Method::GET,
            "/api/auth/applications",
            Some(tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        let (st, _) = send_json(
            &fx.app,
            Method::POST,
            "/api/auth/applications",
            Some(tok),
            Some(json!({ "name": "blocked", "scopes": ["catalog:read"] })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // Reject empty name, empty scopes, privileged/human-only scopes, and out-of-range TTL.
    for payload in [
        json!({ "name": "   ", "scopes": ["catalog:read"] }),
        json!({ "name": "no-scopes", "scopes": [] }),
        json!({ "name": "esc-users", "scopes": ["users:manage"] }),
        json!({ "name": "esc-roles", "scopes": ["roles:manage"] }),
        json!({ "name": "esc-unmask", "scopes": ["samples:unmask"] }),
        json!({ "name": "ttl-low", "scopes": ["catalog:read"], "token_ttl_minutes": 4 }),
        json!({ "name": "ttl-high", "scopes": ["catalog:read"], "token_ttl_minutes": 61 }),
    ] {
        let (st, _) = send_json(
            &fx.app,
            Method::POST,
            "/api/auth/applications",
            Some(&admin_tok),
            Some(payload),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    }

    // Create valid app, verify list never leaks client_secret, and verify non-admin cannot mutate.
    let created = create_app(
        &fx.app,
        &admin_tok,
        "github-actions-deploy",
        &[Permission::CatalogRead],
        None,
    )
    .await;
    assert!(created.application.client_id.starts_with("unbak_app_"));
    assert!(created.client_secret.starts_with("unbak_sec_"));
    assert_eq!(created.application.token_ttl_minutes, 15);
    assert_eq!(created.application.status, OAuthApplicationStatus::Active);

    let (st, list_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/applications",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let list_str = list_body.to_string();
    assert!(!list_str.contains(&created.client_secret));
    let apps: Vec<OAuthApplicationSummary> = serde_json::from_value(list_body).expect("list");
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0].id, created.application.id);

    let id = created.application.id;
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/auth/applications/{id}"),
        Some(&operator_tok),
        Some(json!({ "name": "hijack" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/auth/applications/{id}/rotate-secret"),
        Some(&operator_tok),
        Some(json!({ "overlap_minutes": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/applications/{id}"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn token_exchange_form_and_json_scope_enforcement_and_interactive_denial() {
    let fx = setup_fixture().await;
    let admin_tok = login(&fx.app, "admin.oauth", &fx.admin_password).await;

    let created = create_app(
        &fx.app,
        &admin_tok,
        "airflow-nightly-sync",
        &[Permission::CatalogRead, Permission::RunsExecute],
        Some(10),
    )
    .await;
    let client_id = created.application.client_id.clone();
    let client_secret = created.client_secret.clone();

    // 1. Form-encoded exchange (RFC 6749).
    let form_body = format!(
        "grant_type=client_credentials&client_id={client_id}&client_secret={client_secret}"
    );
    let (st, headers, body) = send_request(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some("application/x-www-form-urlencoded"),
        Some(form_body),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "form exchange failed: {body}");
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        headers.get(header::PRAGMA).and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );
    let token_resp: OAuthTokenResponse = serde_json::from_value(body).expect("token resp");
    assert!(token_resp.access_token.starts_with(PQC_TOKEN_PREFIX));
    assert_eq!(token_resp.token_type, "Bearer");
    assert_eq!(token_resp.expires_in, 600);
    assert!(token_resp.scope.contains("catalog:read"));
    assert!(token_resp.scope.contains("runs:execute"));

    // 2. JSON exchange also works.
    let (st, _, json_body) = send_request(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some("application/json"),
        Some(
            json!({
                "grant_type": "client_credentials",
                "client_id": client_id,
                "client_secret": client_secret,
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "json exchange failed: {json_body}");

    // 3. In-scope endpoint succeeds, out-of-scope endpoint returns 403, interactive-only returns 403.
    let app_tok = token_resp.access_token;
    let (st, _) = send_json(&fx.app, Method::GET, "/api/runs", Some(&app_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&app_tok),
        Some(json!({ "name": "blocked", "kind": "mssql_bak", "config": {} })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&app_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/sessions",
        Some(&app_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/applications",
        Some(&app_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 4. `last_used_at` is updated after using the minted token.
    let (st, list_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/applications",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let apps: Vec<OAuthApplicationSummary> = serde_json::from_value(list_body).expect("list");
    assert!(apps[0].last_used_at.is_some());

    // 5. Reducing scopes immediately invalidates previously minted tokens.
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/auth/applications/{}", created.application.id),
        Some(&admin_tok),
        Some(json!({ "scopes": ["catalog:read"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(&fx.app, Method::GET, "/api/runs", Some(&app_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn application_principal_enforces_four_eyes_and_survives_creator_deactivation() {
    let fx = setup_fixture().await;
    let admin_tok = login(&fx.app, "admin.oauth", &fx.admin_password).await;
    let peer_admin_tok = login(&fx.app, "admin.peer", &fx.second_admin_password).await;

    let created = create_app(
        &fx.app,
        &admin_tok,
        "policy-automation-app",
        &[
            Permission::CatalogRead,
            Permission::ConnectionsManage,
            Permission::PoliciesAuthor,
            Permission::PoliciesApprove,
        ],
        Some(15),
    )
    .await;

    let (st, token_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some(json!({
            "grant_type": "client_credentials",
            "client_id": created.application.client_id,
            "client_secret": created.client_secret,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let app_tok = token_body["access_token"].as_str().expect("tok").to_owned();

    // Create connection, sink, policy, version, and submit using the application token.
    let (st, conn) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&app_tok),
        Some(json!({
            "name": "src-conn",
            "kind": "mssql_bak",
            "config": { "path": "/data/synthetic.bak" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "conn: {conn}");
    let (st, sink) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&app_tok),
        Some(json!({
            "name": "dst-sink",
            "kind": "parquet",
            "config": { "output_dir": "/tmp/out" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "sink: {sink}");
    let (st, pol) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&app_tok),
        Some(json!({
            "name": "app-authored-policy",
            "connection_id": conn["id"],
            "sink_id": sink["id"],
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "pol: {pol}");
    let pol_id = pol["id"].as_str().expect("pol_id");
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions"),
        Some(&app_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "records",
                    "columns": [{ "column": "id", "classification": "public", "action": "keep" }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/submit"),
        Some(&app_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Self-approval by the same application principal must be rejected with four_eyes_violation.
    let (st, err_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/approve"),
        Some(&app_tok),
        Some(json!({ "comment": "self-approve" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err_body["error"]["code"], "four_eyes_violation");

    // A separate human admin can approve it.
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/approve"),
        Some(&peer_admin_tok),
        Some(json!({ "comment": "peer approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Deactivate the admin who created the OAuth2 application.
    let (st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/users/{}", fx.admin_id),
        Some(&peer_admin_tok),
        Some(json!({ "active": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Creator's personal session is revoked, but the workspace-owned OAuth2 app still works!
    let (st, _) = send_json(&fx.app, Method::GET, "/api/runs", Some(&admin_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = send_json(&fx.app, Method::GET, "/api/runs", Some(&app_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some(json!({
            "grant_type": "client_credentials",
            "client_id": created.application.client_id,
            "client_secret": created.client_secret,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn rotation_with_and_without_overlap_revocation_and_audit_trail() {
    let fx = setup_fixture().await;
    let admin_tok = login(&fx.app, "admin.oauth", &fx.admin_password).await;

    let created = create_app(
        &fx.app,
        &admin_tok,
        "ci-runner",
        &[Permission::CatalogRead],
        Some(15),
    )
    .await;
    let id = created.application.id;
    let client_id = created.application.client_id.clone();
    let secret_v1 = created.client_secret.clone();

    // Rotate WITH 15m overlap: both secret_v1 and secret_v2 work.
    let (st, rot1_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/auth/applications/{id}/rotate-secret"),
        Some(&admin_tok),
        Some(json!({ "overlap_minutes": 15 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "rot1: {rot1_body}");
    let rot1: RotateOAuthApplicationSecretResponse =
        serde_json::from_value(rot1_body).expect("rot1");
    assert!(rot1.previous_secret_expires_at.is_some());
    let secret_v2 = rot1.client_secret;

    for sec in [&secret_v1, &secret_v2] {
        let (st, _) = send_json(
            &fx.app,
            Method::POST,
            "/api/auth/oauth/token",
            None,
            Some(json!({
                "grant_type": "client_credentials",
                "client_id": client_id,
                "client_secret": sec,
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Rotate WITHOUT overlap (`overlap_minutes: 0`): secret_v2 fails immediately, secret_v3 succeeds.
    let (st, rot2_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/auth/applications/{id}/rotate-secret"),
        Some(&admin_tok),
        Some(json!({ "overlap_minutes": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let rot2: RotateOAuthApplicationSecretResponse =
        serde_json::from_value(rot2_body).expect("rot2");
    assert!(rot2.previous_secret_expires_at.is_none());
    let secret_v3 = rot2.client_secret;

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some(json!({
            "grant_type": "client_credentials",
            "client_id": client_id,
            "client_secret": secret_v2,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let (st, tok_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some(json!({
            "grant_type": "client_credentials",
            "client_id": client_id,
            "client_secret": secret_v3,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let active_token = tok_body["access_token"].as_str().expect("token").to_owned();

    // Revoke application: active token and future exchanges fail immediately.
    let (st, rev_body) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/applications/{id}"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let rev: RevokeOAuthApplicationResponse = serde_json::from_value(rev_body).expect("rev");
    assert_eq!(rev.status, OAuthApplicationStatus::Revoked);

    let (st, _) = send_json(&fx.app, Method::GET, "/api/runs", Some(&active_token), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some(json!({
            "grant_type": "client_credentials",
            "client_id": client_id,
            "client_secret": secret_v3,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Verify tamper-evident audit chain and absence of cleartext secrets.
    let (st, verify_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_body).expect("verify");
    assert!(
        verify.chain_valid,
        "audit chain verification failed: {verify:?}"
    );
    assert!(
        verify.pqc_signatures_valid,
        "audit PQC signature verification failed: {verify:?}"
    );

    let (st, audit_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let raw_audit = audit_body.to_string();
    for secret in [&secret_v1, &secret_v2, &secret_v3, &active_token] {
        assert!(!raw_audit.contains(secret), "audit leaked secret!");
    }
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit");
    let actions: Vec<&str> = audit.entries.iter().map(|e| e.action.as_str()).collect();
    for expected in [
        "auth.application.create",
        "auth.application.rotate_secret",
        "auth.application.revoke",
        "auth.oauth.token_issued",
        "auth.oauth.token_failed",
    ] {
        assert!(
            actions.contains(&expected),
            "missing audit action {expected} in {actions:?}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn token_exchange_enforces_per_client_rate_limit_and_argon2_load_shed() {
    let store = Arc::new(InMemoryStore::with_argon2_limiter(Argon2Limiter::new(1)));
    let limiter = store.argon2_limiter();
    let admin_password = runtime_test_password();
    store
        .create_user(NewUser {
            username: "admin.ratelimit".to_owned(),
            display_name: "Admin RL".to_owned(),
            password_hash: hash_password(&secret_string(&admin_password)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let store_dyn: Arc<dyn MetadataStore> = store;
    let app = build_router(
        AppState::new(store_dyn)
            .with_argon2_limiter(limiter)
            .with_oauth_token_rate_limit(2, Duration::from_secs(60)),
    );
    let admin_tok = login(&app, "admin.ratelimit", &admin_password).await;
    let created = create_app(&app, &admin_tok, "rl-app", &[Permission::CatalogRead], None).await;

    // 1. Per-client rate limit: 2 allowed, 3rd returns 429 Too Many Requests.
    for _ in 0..2 {
        let (st, _) = send_json(
            &app,
            Method::POST,
            "/api/auth/oauth/token",
            None,
            Some(json!({
                "grant_type": "client_credentials",
                "client_id": created.application.client_id,
                "client_secret": created.client_secret,
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, headers, _) = send_request(
        &app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some("application/json"),
        Some(
            json!({
                "grant_type": "client_credentials",
                "client_id": created.application.client_id,
                "client_secret": created.client_secret,
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    assert!(headers.contains_key(header::RETRY_AFTER));

    // 2. Argon2Limiter saturation sheds excess concurrent token exchanges with 429.
    let barrier = Arc::new(tokio::sync::Barrier::new(8));
    let mut handles = Vec::with_capacity(8);
    for idx in 0..8 {
        let app = app.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            send_request(
                &app,
                Method::POST,
                "/api/auth/oauth/token",
                None,
                Some("application/json"),
                Some(
                    json!({
                        "grant_type": "client_credentials",
                        "client_id": format!("unbak_app_burst_{idx}"),
                        "client_secret": "unbak_sec_burstsecret",
                    })
                    .to_string(),
                ),
            )
            .await
        }));
    }
    let mut shed_count = 0usize;
    for handle in handles {
        let (st, headers, _) = handle.await.expect("join");
        if st == StatusCode::TOO_MANY_REQUESTS {
            assert!(headers.contains_key(header::RETRY_AFTER));
            shed_count += 1;
        }
    }
    assert!(
        shed_count >= 1,
        "expected Argon2Limiter to shed at least one concurrent request"
    );
}

#[tokio::test]
async fn pat_rejected_on_application_endpoints_and_malformed_json_sanitized() {
    let fx = setup_fixture().await;
    let admin_tok = login(&fx.app, "admin.oauth", &fx.admin_password).await;
    let created = create_app(
        &fx.app,
        &admin_tok,
        "interactive-only-check",
        &[Permission::CatalogRead],
        None,
    )
    .await;

    // Mint a personal API token with `users:manage`.
    let (st, pat_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_tok),
        Some(json!({
            "name": "admin-pat",
            "expires_in_days": 30,
            "scopes": ["users:manage", "catalog:read"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create PAT failed: {pat_body}");
    let pat = pat_body["access_token"].as_str().expect("pat").to_owned();

    let id = created.application.id;
    for (method, path, payload) in [
        (Method::GET, "/api/auth/applications".to_owned(), None),
        (
            Method::POST,
            "/api/auth/applications".to_owned(),
            Some(json!({ "name": "pat-minted", "scopes": ["catalog:read"] })),
        ),
        (
            Method::PATCH,
            format!("/api/auth/applications/{id}"),
            Some(json!({ "name": "pat-updated" })),
        ),
        (
            Method::POST,
            format!("/api/auth/applications/{id}/rotate-secret"),
            Some(json!({ "overlap_minutes": 0 })),
        ),
        (Method::DELETE, format!("/api/auth/applications/{id}"), None),
    ] {
        let (st, _) = send_json(&fx.app, method, &path, Some(&pat), payload).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "PAT must be forbidden on {path}");
    }

    // Malformed JSON on /api/auth/oauth/token returns 422 without echoing raw serde internals.
    let (st, _, err_body) = send_request(
        &fx.app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some("application/json"),
        Some("{invalid_json".to_owned()),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let msg = err_body["error"]["message"].as_str().unwrap_or("");
    assert!(!msg.contains("line 1"), "raw serde error leaked: {msg}");
    assert!(!msg.contains("column"), "raw serde error leaked: {msg}");
}

#[tokio::test]
async fn rate_limiter_prevents_victim_dos_fake_client_rotation_and_audit_flooding() {
    let store = Arc::new(InMemoryStore::new());
    let admin_password = runtime_test_password();
    store
        .create_user(NewUser {
            username: "admin.hardening".to_owned(),
            display_name: "Admin Hardening".to_owned(),
            password_hash: hash_password(&secret_string(&admin_password)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let store_dyn: Arc<dyn MetadataStore> = store;
    let app = build_router(
        AppState::new(store_dyn).with_oauth_token_rate_limit(2, Duration::from_secs(60)),
    );
    let admin_tok = login(&app, "admin.hardening", &admin_password).await;
    let created = create_app(
        &app,
        &admin_tok,
        "victim-app",
        &[Permission::CatalogRead],
        None,
    )
    .await;

    let attacker_ip = Ipv4Addr::new(198, 51, 100, 10);
    let victim_ip = Ipv4Addr::new(203, 0, 113, 25);

    // 1. Attacker exhausts (attacker_ip, victim_client_id) limit with wrong secrets.
    for _ in 0..2 {
        let (st, _, _) = send_request_with_peer(
            &app,
            Method::POST,
            "/api/auth/oauth/token",
            None,
            Some("application/json"),
            Some(
                json!({
                    "grant_type": "client_credentials",
                    "client_id": created.application.client_id,
                    "client_secret": "unbak_sec_wrong",
                })
                .to_string(),
            ),
            Some(attacker_ip),
        )
        .await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);
    }
    let (st, _, _) = send_request_with_peer(
        &app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some("application/json"),
        Some(
            json!({
                "grant_type": "client_credentials",
                "client_id": created.application.client_id,
                "client_secret": "unbak_sec_wrong",
            })
            .to_string(),
        ),
        Some(attacker_ip),
    )
    .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);

    // 2. Victim from a different peer IP is NOT locked out!
    let (st, _, _) = send_request_with_peer(
        &app,
        Method::POST,
        "/api/auth/oauth/token",
        None,
        Some("application/json"),
        Some(
            json!({
                "grant_type": "client_credentials",
                "client_id": created.application.client_id,
                "client_secret": created.client_secret,
            })
            .to_string(),
        ),
        Some(victim_ip),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "legitimate peer must not be locked out");

    // 3. Attacker rotating fake client_ids hits per-peer ceiling (2 * 2 = 4 total; 2 already used).
    let mut hit_peer_limit = false;
    for idx in 0..6 {
        let (st, _, _) = send_request_with_peer(
            &app,
            Method::POST,
            "/api/auth/oauth/token",
            None,
            Some("application/json"),
            Some(
                json!({
                    "grant_type": "password",
                    "client_id": format!("fake_client_{idx}"),
                    "client_secret": "fake",
                })
                .to_string(),
            ),
            Some(attacker_ip),
        )
        .await;
        if st == StatusCode::TOO_MANY_REQUESTS {
            hit_peer_limit = true;
            break;
        }
    }
    assert!(
        hit_peer_limit,
        "rotating fake client_ids from one peer must hit per-peer 429 limit"
    );

    // 4. Unauthenticated error audits are capped even across distinct peers.
    for idx in 0..10u8 {
        let peer = Ipv4Addr::new(192, 0, 2, 10 + idx);
        for _ in 0..2 {
            let _ = send_request_with_peer(
                &app,
                Method::POST,
                "/api/auth/oauth/token",
                None,
                Some("application/json"),
                Some(
                    json!({
                        "grant_type": "password",
                        "client_id": format!("spam_{idx}"),
                        "client_secret": "x",
                    })
                    .to_string(),
                ),
                Some(peer),
            )
            .await;
        }
    }
    let (st, audit_body) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit");
    let failed_count = audit
        .entries
        .iter()
        .filter(|e| e.action == "auth.oauth.token_failed")
        .count();
    assert!(
        failed_count <= 22,
        "unauthenticated failure audits must be capped, got {failed_count}"
    );
}

#[tokio::test]
async fn store_oauth_mutations_recheck_live_actor_effective_state() {
    let store = Arc::new(InMemoryStore::new());
    let admin = store
        .create_user(NewUser {
            username: "admin.live".to_owned(),
            display_name: "Admin Live".to_owned(),
            password_hash: hash_password(&secret_string(runtime_test_password())).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let peer = store
        .create_user(NewUser {
            username: "admin.peer.live".to_owned(),
            display_name: "Peer Admin Live".to_owned(),
            password_hash: hash_password(&secret_string(runtime_test_password())).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create peer");

    let stale_actor = AuthUser::interactive(admin.clone());
    let peer_actor = AuthUser::interactive(peer);

    // Create an app while admin is still active.
    let created = store
        .create_oauth_application(
            &stale_actor,
            CreateOAuthApplicationRequest {
                name: "live-check-app".to_owned(),
                description: None,
                scopes: vec![Permission::CatalogRead],
                token_ttl_minutes: Some(15),
            },
        )
        .await
        .expect("initial create");

    // Peer admin deactivates `admin`. `stale_actor` still holds its old AuthUser snapshot.
    store
        .update_user(
            &peer_actor,
            admin.id,
            unbak_server::models::UpdateUserRequest {
                display_name: None,
                email: None,
                roles: None,
                permission_overrides: None,
                active: Some(false),
            },
        )
        .await
        .expect("deactivate admin");

    // All 4 OAuth2 mutations must fail closed against live store state.
    assert!(
        store
            .create_oauth_application(
                &stale_actor,
                CreateOAuthApplicationRequest {
                    name: "should-fail".to_owned(),
                    description: None,
                    scopes: vec![Permission::CatalogRead],
                    token_ttl_minutes: Some(15),
                },
            )
            .await
            .is_err()
    );
    assert!(
        store
            .update_oauth_application(
                &stale_actor,
                created.application.id,
                UpdateOAuthApplicationRequest {
                    name: Some("should-fail".to_owned()),
                    description: None,
                    scopes: None,
                    token_ttl_minutes: None,
                },
            )
            .await
            .is_err()
    );
    assert!(
        store
            .rotate_oauth_application_secret(
                &stale_actor,
                created.application.id,
                RotateOAuthApplicationSecretRequest { overlap_minutes: 0 },
            )
            .await
            .is_err()
    );
    assert!(
        store
            .revoke_oauth_application(&stale_actor, created.application.id)
            .await
            .is_err()
    );
}
