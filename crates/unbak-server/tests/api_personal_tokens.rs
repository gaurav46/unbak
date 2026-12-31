//! Integration tests for personal `ML-DSA-65` API tokens (`GET /api/auth/tokens`,
//! `POST /api/auth/tokens`, `DELETE /api/auth/tokens/{id}`):
//! - Non-admin (`viewer`, `operator`) self-service create, list (no secret/hash, newest first), and
//!   isolated single-token revocation
//! - Request validation (empty name, >80 chars, invalid TTL preset) and 25-active-token cap
//! - Worker `/api/worker/lease` authentication before and immediately after revocation
//! - Cross-user ownership enforcement (`404 Not Found` without revoking victim's token)
//! - Immediate revocation of all personal tokens on admin `revoke-sessions`, user deactivation,
//!   and permission reduction
//! - Immediate WebSocket disconnect (`4401`) for sockets authenticated with a revoked personal
//!   token while keeping the user's browser session WebSocket open
//! - Tamper-evident `ML-DSA-65` signed audit trail (`auth.token.create`, `auth.token.revoke`)
//!   with `GET /api/audit/verify` passing and zero secret leakage

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt as _;
use unbak_keys::PQC_SIG_ALGORITHM;
use unbak_server::models::{
    ApiTokenStatus, ApiTokenSummary, AuditListResponse, AuditVerifyResponse, CreateApiTokenRequest,
    CreateApiTokenResponse, Permission, PermissionEffect, PermissionOverride,
    RevokeApiTokenResponse, Role,
};
use unbak_server::{
    AppState, AuthUser, EventHub, InMemoryStore, MetadataStore, NewUser, PQC_TOKEN_PREFIX,
    ServerError, WS_CLOSE_UNAUTHORIZED, WsClientFrame, WsServerFrame, build_router,
    hash_bearer_token, hash_password, secret_string,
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
    events: EventHub,
    admin_id: Uuid,
    admin_password: String,
    operator_id: Uuid,
    operator_password: String,
    viewer_id: Uuid,
    viewer_password: String,
}

fn runtime_test_password() -> String {
    format!("Tok!{}", Uuid::new_v4())
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let admin_password = runtime_test_password();
    let operator_password = runtime_test_password();
    let viewer_password = runtime_test_password();
    let admin = store
        .create_user(NewUser {
            username: "admin.tokens".to_owned(),
            display_name: "Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_password)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let operator = store
        .create_user(NewUser {
            username: "riley.operator".to_owned(),
            display_name: "Riley Operator".to_owned(),
            password_hash: hash_password(&secret_string(&operator_password)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("create operator");
    let viewer = store
        .create_user(NewUser {
            username: "morgan.viewer".to_owned(),
            display_name: "Morgan Viewer".to_owned(),
            password_hash: hash_password(&secret_string(&viewer_password)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    let events = EventHub::new();
    let store_dyn: Arc<dyn MetadataStore> = store;
    let app = build_router(AppState::new(store_dyn).with_events(events.clone()));

    TestFixture {
        app,
        events,
        admin_id: admin.id,
        admin_password,
        operator_id: operator.id,
        operator_password,
        viewer_id: viewer.id,
        viewer_password,
    }
}

#[tokio::test]
async fn non_admin_create_list_worker_lease_and_isolated_revoke() {
    let fx = setup_fixture().await;
    let operator_session = login(&fx.app, "riley.operator", &fx.operator_password).await;
    let viewer_session = login(&fx.app, "morgan.viewer", &fx.viewer_password).await;
    let admin_session = login(&fx.app, "admin.tokens", &fx.admin_password).await;

    // Non-admin viewer can create and list personal tokens.
    let (status, viewer_created_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": "viewer-cli", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "viewer create failed: {viewer_created_val}"
    );
    let viewer_created: CreateApiTokenResponse =
        serde_json::from_value(viewer_created_val).expect("parse viewer token");
    assert!(viewer_created.access_token.starts_with(PQC_TOKEN_PREFIX));
    assert_eq!(viewer_created.token_type, "Bearer");
    assert_eq!(viewer_created.token_signature_algorithm, PQC_SIG_ALGORITHM);
    assert_eq!(viewer_created.token.name, "viewer-cli");
    assert_eq!(viewer_created.token.status, ApiTokenStatus::Active);
    assert!(viewer_created.token.pqc_key_id.is_some());

    // Operator creates two personal tokens.
    let (s1, t1_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&operator_session),
        Some(json!({ "name": "worker-local-1", "expires_in_days": 90 })),
    )
    .await;
    assert_eq!(s1, StatusCode::CREATED);
    let t1: CreateApiTokenResponse = serde_json::from_value(t1_val).expect("parse t1");

    let (s2, t2_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&operator_session),
        Some(json!({ "name": "nightly-iceberg-ci", "expires_in_days": 7 })),
    )
    .await;
    assert_eq!(s2, StatusCode::CREATED);
    let t2: CreateApiTokenResponse = serde_json::from_value(t2_val).expect("parse t2");

    // GET /api/auth/tokens returns newest first and never exposes cleartext or hash.
    let (list_status, list_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&operator_session),
        None,
    )
    .await;
    assert_eq!(list_status, StatusCode::OK);
    let list_json_str = list_val.to_string();
    assert!(!list_json_str.contains(&t1.access_token));
    assert!(!list_json_str.contains(&t2.access_token));
    assert!(!list_json_str.contains("token_hash"));
    let listed: Vec<ApiTokenSummary> = serde_json::from_value(list_val).expect("parse list");
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, t2.token.id);
    assert_eq!(listed[1].id, t1.token.id);

    // Plain non-service-account operator personal token is denied /api/worker/lease (403)
    // but works for control-plane routes like GET /api/runs (200).
    let (lease_forbidden, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&t1.access_token),
        Some(json!({ "worker_id": "worker-local-1", "lease_secs": 30 })),
    )
    .await;
    assert_eq!(lease_forbidden, StatusCode::FORBIDDEN);

    let (runs_ok, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/runs",
        Some(&t1.access_token),
        None,
    )
    .await;
    assert_eq!(runs_ok, StatusCode::OK);

    // Cross-user revocation returns 404 Not Found and leaves victim's token active.
    let (cross_status, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", t1.token.id),
        Some(&viewer_session),
        None,
    )
    .await;
    assert_eq!(cross_status, StatusCode::NOT_FOUND);

    let (still_ok, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&t1.access_token),
        None,
    )
    .await;
    assert_eq!(still_ok, StatusCode::OK);

    // Revoking t1 invalidates ONLY t1 immediately; session token and t2 remain active.
    let (rev_status, rev_val) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", t1.token.id),
        Some(&operator_session),
        None,
    )
    .await;
    assert_eq!(rev_status, StatusCode::OK);
    let rev: RevokeApiTokenResponse = serde_json::from_value(rev_val).expect("parse revoke");
    assert_eq!(rev.id, t1.token.id);
    assert_eq!(rev.status, ApiTokenStatus::Revoked);

    // Revoked personal token fails /api/worker/lease immediately with 401.
    let (lease_denied, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&t1.access_token),
        Some(json!({ "worker_id": "worker-local-1", "lease_secs": 30 })),
    )
    .await;
    assert_eq!(lease_denied, StatusCode::UNAUTHORIZED);

    // Interactive browser session and t2 are unaffected.
    let (me_session, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&operator_session),
        None,
    )
    .await;
    assert_eq!(me_session, StatusCode::OK);

    let (me_t2, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&t2.access_token),
        None,
    )
    .await;
    assert_eq!(me_t2, StatusCode::OK);

    // Audit log contains auth.token.create and auth.token.revoke without secret leakage,
    // and GET /api/audit/verify passes with ML-DSA-65 verification.
    let (audit_status, audit_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?action=auth.token.",
        Some(&admin_session),
        None,
    )
    .await;
    assert_eq!(audit_status, StatusCode::OK);
    let audit_str = audit_val.to_string();
    assert!(!audit_str.contains(&t1.access_token));
    assert!(!audit_str.contains(&t2.access_token));
    assert!(!audit_str.contains(&viewer_created.access_token));
    let audit_list: AuditListResponse = serde_json::from_value(audit_val).expect("parse audit");
    assert!(
        audit_list
            .entries
            .iter()
            .any(|e| e.action == "auth.token.create" && e.resource_id == t1.token.id.to_string())
    );
    assert!(
        audit_list
            .entries
            .iter()
            .any(|e| e.action == "auth.token.revoke" && e.resource_id == t1.token.id.to_string())
    );

    let (verify_status, verify_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_session),
        None,
    )
    .await;
    assert_eq!(verify_status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_val).expect("parse verify");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
    assert_eq!(fx.admin_id, fx.admin_id);
}

#[tokio::test]
async fn validation_and_25_active_token_cap_enforced() {
    let fx = setup_fixture().await;
    let viewer_session = login(&fx.app, "morgan.viewer", &fx.viewer_password).await;

    // Empty name -> 422
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": "   ", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // >80 chars -> 422
    let long_name = "a".repeat(81);
    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": long_name, "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Invalid TTL preset -> 422
    for invalid_days in [0u16, 15, 366, 999] {
        let (st, _) = send_json(
            &fx.app,
            Method::POST,
            "/api/auth/tokens",
            Some(&viewer_session),
            Some(json!({ "name": "bad-ttl", "expires_in_days": invalid_days })),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    }

    // Create 25 active personal tokens -> all succeed.
    let mut first_id = None;
    for idx in 0..25 {
        let (st, val) = send_json(
            &fx.app,
            Method::POST,
            "/api/auth/tokens",
            Some(&viewer_session),
            Some(json!({ "name": format!("tok-{idx}"), "expires_in_days": 7 })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "token {idx} failed: {val}");
        if first_id.is_none() {
            first_id = Some(val["token"]["id"].as_str().expect("id").to_owned());
        }
    }

    // 26th active personal token -> 409 Conflict.
    let (st26, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": "tok-overflow", "expires_in_days": 7 })),
    )
    .await;
    assert_eq!(st26, StatusCode::CONFLICT);

    // Revoking one frees a slot so creation succeeds again.
    let (rev_st, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", first_id.expect("first_id")),
        Some(&viewer_session),
        None,
    )
    .await;
    assert_eq!(rev_st, StatusCode::OK);

    let (st_retry, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": "tok-replacement", "expires_in_days": 365 })),
    )
    .await;
    assert_eq!(st_retry, StatusCode::CREATED);
    assert_ne!(fx.viewer_id, Uuid::nil());
}

#[tokio::test]
async fn admin_revoke_sessions_deactivation_and_permission_reduction_revoke_personal_tokens() {
    let fx = setup_fixture().await;
    let admin_session = login(&fx.app, "admin.tokens", &fx.admin_password).await;

    // 1. Admin revoke-sessions revokes personal tokens.
    let op_session = login(&fx.app, "riley.operator", &fx.operator_password).await;
    let (_, created_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&op_session),
        Some(json!({ "name": "worker-1", "expires_in_days": 90 })),
    )
    .await;
    let tok1: CreateApiTokenResponse = serde_json::from_value(created_val).expect("parse");

    let (rev_all, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", fx.operator_id),
        Some(&admin_session),
        None,
    )
    .await;
    assert_eq!(rev_all, StatusCode::OK);

    let (denied, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&tok1.access_token),
        None,
    )
    .await;
    assert_eq!(denied, StatusCode::UNAUTHORIZED);

    // 2. Permission reduction (deny override) revokes active personal tokens immediately.
    let op_session2 = login(&fx.app, "riley.operator", &fx.operator_password).await;
    let (_, created_val2) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&op_session2),
        Some(json!({ "name": "worker-2", "expires_in_days": 90 })),
    )
    .await;
    let tok2: CreateApiTokenResponse = serde_json::from_value(created_val2).expect("parse");

    let (patch_st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/users/{}", fx.operator_id),
        Some(&admin_session),
        Some(json!({
            "permission_overrides": [
                PermissionOverride {
                    permission: Permission::RunsExecute,
                    effect: PermissionEffect::Deny,
                    reason: "pause worker execution".to_owned(),
                }
            ]
        })),
    )
    .await;
    assert_eq!(patch_st, StatusCode::OK);

    let (denied2, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&tok2.access_token),
        None,
    )
    .await;
    assert_eq!(denied2, StatusCode::UNAUTHORIZED);

    // 3. User deactivation revokes active personal tokens immediately.
    let viewer_session = login(&fx.app, "morgan.viewer", &fx.viewer_password).await;
    let (_, viewer_tok_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": "viewer-bot", "expires_in_days": 30 })),
    )
    .await;
    let viewer_tok: CreateApiTokenResponse = serde_json::from_value(viewer_tok_val).expect("parse");

    let (deact_st, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/users/{}", fx.viewer_id),
        Some(&admin_session),
        Some(json!({ "active": false })),
    )
    .await;
    assert_eq!(deact_st, StatusCode::OK);

    let (denied3, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&viewer_tok.access_token),
        None,
    )
    .await;
    assert_eq!(denied3, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn revoking_personal_token_closes_its_websocket_with_4401_and_keeps_browser_session_open() {
    let fx = setup_fixture().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let ws_url = format!("ws://{addr}/api/events/ws");
    let serve_app = fx.app.clone();
    let shutdown = fx.events.shutdown_token();
    let serve_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app)
            .with_graceful_shutdown(async move {
                shutdown.cancelled().await;
            })
            .await;
    });

    let op_session = login(&fx.app, "riley.operator", &fx.operator_password).await;
    let (st, created_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&op_session),
        Some(json!({ "name": "ws-bot", "expires_in_days": 7 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let created: CreateApiTokenResponse = serde_json::from_value(created_val).expect("parse");

    // Open two WebSockets: one with browser session, one with personal API token.
    let (mut ws_session, _) = connect_async(&ws_url).await.expect("connect session ws");
    let (mut ws_personal, _) = connect_async(&ws_url).await.expect("connect personal ws");

    let auth_session = json!({ "type": "auth", "token": op_session }).to_string();
    ws_session
        .send(Message::Text(auth_session.into()))
        .await
        .expect("send auth");
    let ready1 = timeout(Duration::from_secs(3), ws_session.next())
        .await
        .expect("timeout")
        .expect("frame")
        .expect("ok");
    assert!(matches!(ready1, Message::Text(t) if t.contains("\"type\":\"authenticated\"")));

    let auth_personal = json!({ "type": "auth", "token": created.access_token }).to_string();
    ws_personal
        .send(Message::Text(auth_personal.into()))
        .await
        .expect("send auth");
    let ready2 = timeout(Duration::from_secs(3), ws_personal.next())
        .await
        .expect("timeout")
        .expect("frame")
        .expect("ok");
    assert!(matches!(ready2, Message::Text(t) if t.contains("\"type\":\"authenticated\"")));

    // Revoke only the personal API token via REST.
    let (rev_st, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", created.token.id),
        Some(&op_session),
        None,
    )
    .await;
    assert_eq!(rev_st, StatusCode::OK);

    // Personal-token WebSocket receives SessionRevoked and closes with code 4401.
    let mut saw_revoked = false;
    let mut close_code = None;
    for _ in 0..4 {
        let msg = timeout(Duration::from_secs(3), ws_personal.next())
            .await
            .expect("timeout waiting for ws close");
        match msg {
            Some(Ok(Message::Text(txt))) => {
                if let Ok(WsServerFrame::SessionRevoked { .. }) = serde_json::from_str(&txt) {
                    saw_revoked = true;
                }
            }
            Some(Ok(Message::Close(frame))) => {
                close_code = frame.map(|f| u16::from(f.code));
                break;
            }
            None => break,
            _ => {}
        }
    }
    assert!(
        saw_revoked,
        "expected SessionRevoked frame on revoked personal token WS"
    );
    assert_eq!(close_code, Some(WS_CLOSE_UNAUTHORIZED));

    // Browser-session WebSocket remains alive and responds to Ping with Pong.
    let ping = serde_json::to_string(&WsClientFrame::Ping).expect("ser ping");
    ws_session
        .send(Message::Text(ping.into()))
        .await
        .expect("send ping");
    let pong = timeout(Duration::from_secs(3), ws_session.next())
        .await
        .expect("timeout pong")
        .expect("frame")
        .expect("ok");
    assert!(matches!(pong, Message::Text(t) if t.contains("\"type\":\"pong\"")));

    fx.events.shutdown();
    let _ = serve_handle.await;
}

#[tokio::test]
async fn personal_token_enforces_privilege_subset_four_eyes_and_logout_sync() {
    let fx = setup_fixture().await;

    // Create a dual-role user holding DataSteward + Approver to verify personal tokens cannot
    // bypass four-eyes (author_id != approver_id) nor escalate beyond assigned permissions.
    let dual_password = runtime_test_password();
    let dual_session = login(&fx.app, "admin.tokens", &fx.admin_password).await;
    let (st_dual, dual_user) = send_json(
        &fx.app,
        Method::POST,
        "/api/users",
        Some(&dual_session),
        Some(json!({
            "username": "dual.governor",
            "display_name": "Dual Governor",
            "password": dual_password,
            "roles": ["data_steward", "approver", "operator"]
        })),
    )
    .await;
    assert_eq!(
        st_dual,
        StatusCode::CREATED,
        "create dual user: {dual_user}"
    );

    let gov_session = login(&fx.app, "dual.governor", &dual_password).await;
    let (st_tok, gov_tok_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&gov_session),
        Some(json!({ "name": "gov-automation", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(st_tok, StatusCode::CREATED);
    let gov_tok: CreateApiTokenResponse = serde_json::from_value(gov_tok_val).expect("parse");

    // 1. Privilege-subset: dual.governor lacks users:manage -> personal token rejected with 403.
    let (st_users, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/users",
        Some(&gov_tok.access_token),
        None,
    )
    .await;
    assert_eq!(st_users, StatusCode::FORBIDDEN);

    // 2. Four-eyes: draft authored with session cannot be approved with owner's personal token.
    let (st_c, conn) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&gov_session),
        Some(json!({ "name": "fe-conn", "kind": "postgres" })),
    )
    .await;
    assert_eq!(st_c, StatusCode::CREATED);
    let (st_s, sink) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&gov_session),
        Some(json!({ "name": "fe-sink", "kind": "clickhouse" })),
    )
    .await;
    assert_eq!(st_s, StatusCode::CREATED);
    let (st_p, pol) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&gov_session),
        Some(json!({
            "name": "fe-policy",
            "connection_id": conn["id"],
            "sink_id": sink["id"],
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st_p, StatusCode::CREATED);
    let pol_id = pol["id"].as_str().expect("pol id");
    let (st_v, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions"),
        Some(&gov_session),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "events",
                    "columns": [{ "column": "id", "classification": "public", "action": "keep" }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st_v, StatusCode::CREATED);
    let (st_sub, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/submit"),
        Some(&gov_session),
        None,
    )
    .await;
    assert_eq!(st_sub, StatusCode::OK);
    let (st_self_approve, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/approve"),
        Some(&gov_tok.access_token),
        Some(json!({ "comment": "self approval via personal token must fail" })),
    )
    .await;
    assert_eq!(st_self_approve, StatusCode::FORBIDDEN);

    // 3. Logging out with a personal API token revokes it AND updates GET /api/auth/tokens status.
    let (st_logout, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/logout",
        Some(&gov_tok.access_token),
        None,
    )
    .await;
    assert_eq!(st_logout, StatusCode::OK);

    let (st_list, list_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&gov_session),
        None,
    )
    .await;
    assert_eq!(st_list, StatusCode::OK);
    let summaries: Vec<ApiTokenSummary> = serde_json::from_value(list_val).expect("parse");
    let rec = summaries
        .iter()
        .find(|t| t.id == gov_tok.token.id)
        .expect("token metadata");
    assert_eq!(rec.status, ApiTokenStatus::Revoked);
    assert!(rec.revoked_at.is_some());
}

#[tokio::test]
async fn scoped_token_enforces_subset_records_audit_and_rejects_invalid_scopes() {
    let fx = setup_fixture().await;
    let admin_session = login(&fx.app, "admin.tokens", &fx.admin_password).await;
    let viewer_session = login(&fx.app, "morgan.viewer", &fx.viewer_password).await;

    // 1. Empty scope list is rejected with 422.
    let (st_empty, empty_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_session),
        Some(json!({ "name": "empty-scopes", "expires_in_days": 30, "scopes": [] })),
    )
    .await;
    assert_eq!(
        st_empty,
        StatusCode::UNPROCESSABLE_ENTITY,
        "body: {empty_body}"
    );

    // 2. Unknown permission name is rejected with 400 or 422.
    let (st_unknown, unknown_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_session),
        Some(json!({ "name": "bad-scope", "expires_in_days": 30, "scopes": ["unknown:perm"] })),
    )
    .await;
    assert!(
        st_unknown == StatusCode::BAD_REQUEST || st_unknown == StatusCode::UNPROCESSABLE_ENTITY,
        "unexpected status {st_unknown}: {unknown_body}"
    );

    // 3. Viewer cannot mint a token with permissions they do not hold (runs:execute / users:manage).
    let (st_unheld, unheld_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({
            "name": "viewer-escalate",
            "expires_in_days": 30,
            "scopes": ["catalog:read", "runs:execute"]
        })),
    )
    .await;
    assert_eq!(
        st_unheld,
        StatusCode::UNPROCESSABLE_ENTITY,
        "body: {unheld_body}"
    );
    assert!(
        unheld_body.to_string().contains("runs:execute"),
        "expected missing permission name in error: {unheld_body}"
    );

    // 4. Admin mints a token scoped only to runs:execute (with duplicates deduplicated).
    let (st_create, create_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_session),
        Some(json!({
            "name": "worker-only",
            "expires_in_days": 90,
            "scopes": ["worker:execute", "worker:execute"]
        })),
    )
    .await;
    assert_eq!(
        st_create,
        StatusCode::CREATED,
        "create failed: {create_val}"
    );
    let created: CreateApiTokenResponse =
        serde_json::from_value(create_val).expect("parse scoped token");
    assert_eq!(created.token.scopes, Some(vec![Permission::WorkerExecute]));
    assert!(created.token.last_used_at.is_none());

    // 5. Scoped token succeeds on worker:execute endpoint (/api/worker/lease).
    let (st_lease, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&created.access_token),
        Some(json!({ "worker_id": "scoped-worker-1" })),
    )
    .await;
    assert_eq!(st_lease, StatusCode::OK);

    // 6. Scoped token is rejected with 403 on users:manage and keys:manage endpoints.
    let (st_users, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/users",
        Some(&created.access_token),
        None,
    )
    .await;
    assert_eq!(st_users, StatusCode::FORBIDDEN);

    let (st_keys, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/keys",
        Some(&created.access_token),
        Some(json!({
            "name": "should-fail",
            "purpose": "source_credential",
            "plaintext": "secret-val"
        })),
    )
    .await;
    assert_eq!(st_keys, StatusCode::FORBIDDEN);

    // 7. /api/auth/me reflects only the intersected scopes.
    let (st_me, me_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&created.access_token),
        None,
    )
    .await;
    assert_eq!(st_me, StatusCode::OK);
    assert_eq!(me_val["permissions"], json!(["worker:execute"]));

    // 8. Personal API tokens cannot manage tokens (including minting unscoped or broader tokens).
    let (st_esc_none, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&created.access_token),
        Some(json!({ "name": "escalate-unscoped", "expires_in_days": 7 })),
    )
    .await;
    assert_eq!(st_esc_none, StatusCode::FORBIDDEN);

    let (st_esc_broader, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&created.access_token),
        Some(json!({
            "name": "escalate-broader",
            "expires_in_days": 7,
            "scopes": ["users:manage"]
        })),
    )
    .await;
    assert_eq!(st_esc_broader, StatusCode::FORBIDDEN);

    // 9. GET /api/auth/tokens shows scopes and populated last_used_at.
    let (st_list, list_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&admin_session),
        None,
    )
    .await;
    assert_eq!(st_list, StatusCode::OK);
    let listed: Vec<ApiTokenSummary> = serde_json::from_value(list_val).expect("parse list");
    let rec = listed
        .iter()
        .find(|t| t.id == created.token.id)
        .expect("worker-only token");
    assert_eq!(rec.scopes, Some(vec![Permission::WorkerExecute]));
    assert!(
        rec.last_used_at.is_some(),
        "expected last_used_at to be populated after authentication"
    );

    // 10. Audit event for auth.token.create records granted scopes in metadata.
    let (st_audit, audit_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?action=auth.token.create",
        Some(&admin_session),
        None,
    )
    .await;
    assert_eq!(st_audit, StatusCode::OK);
    let audit_list: AuditListResponse = serde_json::from_value(audit_val).expect("parse audit");
    let create_entry = audit_list
        .entries
        .iter()
        .find(|e| e.action == "auth.token.create" && e.resource_id == created.token.id.to_string())
        .expect("auth.token.create audit entry");
    assert_eq!(create_entry.metadata["scopes"], json!(["worker:execute"]));
}

#[tokio::test]
async fn role_revocation_immediately_shrinks_active_scoped_token_permissions() {
    let fx = setup_fixture().await;
    let admin_session = login(&fx.app, "admin.tokens", &fx.admin_password).await;
    let operator_session = login(&fx.app, "riley.operator", &fx.operator_password).await;

    // Operator mints a token scoped to connections:manage + catalog:read.
    let (st_create, create_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&operator_session),
        Some(json!({
            "name": "operator-scoped",
            "expires_in_days": 30,
            "scopes": ["connections:manage", "catalog:read"]
        })),
    )
    .await;
    assert_eq!(st_create, StatusCode::CREATED);
    let created: CreateApiTokenResponse = serde_json::from_value(create_val).expect("parse");

    // Works for connections:manage initially.
    let (st_before, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&created.access_token),
        Some(json!({ "name": "op-scoped-conn", "kind": "mssql-bak" })),
    )
    .await;
    assert_eq!(st_before, StatusCode::CREATED);

    // Admin revokes Operator role and assigns only Viewer (which lacks connections:manage).
    let (st_update, update_val) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/users/{}", fx.operator_id),
        Some(&admin_session),
        Some(json!({ "roles": ["viewer"] })),
    )
    .await;
    assert_eq!(
        st_update,
        StatusCode::OK,
        "update user failed: {update_val}"
    );

    // Immediately, connections:manage is denied (unbak revokes existing tokens on permission reduction
    // and intersects live permissions on every request).
    let (st_after_conn, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&created.access_token),
        Some(json!({ "name": "op-scoped-conn-2", "kind": "mssql-bak" })),
    )
    .await;
    assert!(
        st_after_conn == StatusCode::UNAUTHORIZED || st_after_conn == StatusCode::FORBIDDEN,
        "expected 401 or 403 after role revocation, got {st_after_conn}"
    );
}

#[tokio::test]
async fn last_used_at_updates_are_throttled_within_five_minute_window() {
    let store = Arc::new(InMemoryStore::new());
    let admin_password = runtime_test_password();
    let admin = store
        .create_user(NewUser {
            username: "throttle.admin".to_owned(),
            display_name: "Throttle Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_password)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let store_dyn: Arc<dyn MetadataStore> = Arc::clone(&store) as Arc<dyn MetadataStore>;
    let app = build_router(AppState::new(store_dyn));
    let session = login(&app, "throttle.admin", &admin_password).await;

    // Create a legacy/unscoped token (omitting scopes).
    let (st, val) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&session),
        Some(json!({ "name": "throttled-token", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let created: CreateApiTokenResponse = serde_json::from_value(val).expect("parse");
    assert_eq!(created.token.scopes, None);
    assert_eq!(created.token.last_used_at, None);
    assert_eq!(store.token_last_used_write_count(), 0);

    // Issue 5 rapid authenticated requests with the personal token.
    for _ in 0..5 {
        let (st_me, _) = send_json(
            &app,
            Method::GET,
            "/api/auth/me",
            Some(&created.access_token),
            None,
        )
        .await;
        assert_eq!(st_me, StatusCode::OK);
    }

    // Only 1 write occurred despite 5 authenticated requests within the throttle window.
    assert_eq!(store.token_last_used_write_count(), 1);

    let tokens = store
        .list_personal_api_tokens(admin.id)
        .await
        .expect("list tokens");
    let rec = tokens
        .iter()
        .find(|t| t.id == created.token.id)
        .expect("throttled token");
    assert!(rec.last_used_at.is_some());
}

#[tokio::test]
async fn personal_api_tokens_cannot_list_create_extend_or_revoke_tokens() {
    let fx = setup_fixture().await;
    let admin_session = login(&fx.app, "admin.tokens", &fx.admin_password).await;
    let viewer_session = login(&fx.app, "morgan.viewer", &fx.viewer_password).await;

    // 1. Mint a 7-day catalog:read scoped token (T1), a second token (T2), and an unscoped token (U1).
    let (st_t1, val_t1) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_session),
        Some(json!({
            "name": "scoped-7d-t1",
            "expires_in_days": 7,
            "scopes": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(st_t1, StatusCode::CREATED, "t1 failed: {val_t1}");
    let t1: CreateApiTokenResponse = serde_json::from_value(val_t1).expect("parse t1");

    let (st_t2, val_t2) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_session),
        Some(json!({
            "name": "other-token-t2",
            "expires_in_days": 30,
            "scopes": ["runs:execute"]
        })),
    )
    .await;
    assert_eq!(st_t2, StatusCode::CREATED, "t2 failed: {val_t2}");
    let t2: CreateApiTokenResponse = serde_json::from_value(val_t2).expect("parse t2");

    let (st_u1, val_u1) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_session),
        Some(json!({
            "name": "unscoped-u1",
            "expires_in_days": 30
        })),
    )
    .await;
    assert_eq!(st_u1, StatusCode::CREATED, "u1 failed: {val_u1}");
    let u1: CreateApiTokenResponse = serde_json::from_value(val_u1).expect("parse u1");

    // 2. Scoped 7-day token T1 cannot self-extend lifetime to 365 days, list tokens, or revoke T2/T1.
    let (st_extend, extend_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&t1.access_token),
        Some(json!({
            "name": "extended-365d-marker",
            "expires_in_days": 365,
            "scopes": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(
        st_extend,
        StatusCode::FORBIDDEN,
        "scoped token must not mint 365-day token: {extend_body}"
    );

    let (st_list_t1, list_t1_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&t1.access_token),
        None,
    )
    .await;
    assert_eq!(
        st_list_t1,
        StatusCode::FORBIDDEN,
        "scoped token must not list tokens: {list_t1_body}"
    );

    let (st_del_t2, del_t2_body) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", t2.token.id),
        Some(&t1.access_token),
        None,
    )
    .await;
    assert_eq!(
        st_del_t2,
        StatusCode::FORBIDDEN,
        "scoped token must not revoke unrelated token T2: {del_t2_body}"
    );

    let (st_del_self, del_self_body) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", t1.token.id),
        Some(&t1.access_token),
        None,
    )
    .await;
    assert_eq!(
        st_del_self,
        StatusCode::FORBIDDEN,
        "personal token must not use DELETE /api/auth/tokens/{{id}}: {del_self_body}"
    );

    // T2 remains active and usable after the rejected revocation attempt.
    let (st_t2_me, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&t2.access_token),
        None,
    )
    .await;
    assert_eq!(st_t2_me, StatusCode::OK);

    // 3. Unscoped personal API token U1 is also rejected on GET, POST, and DELETE /api/auth/tokens.
    let (st_u1_list, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&u1.access_token),
        None,
    )
    .await;
    assert_eq!(st_u1_list, StatusCode::FORBIDDEN);

    let (st_u1_create, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&u1.access_token),
        Some(json!({ "name": "unscoped-child", "expires_in_days": 7 })),
    )
    .await;
    assert_eq!(st_u1_create, StatusCode::FORBIDDEN);

    let (st_u1_del, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", t2.token.id),
        Some(&u1.access_token),
        None,
    )
    .await;
    assert_eq!(st_u1_del, StatusCode::FORBIDDEN);

    // 4. Viewer token V1 pinned to scopes=["catalog:read"] (equal to Viewer's full role permissions)
    // cannot mint an unscoped token or manage tokens.
    let (st_v1, val_v1) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({
            "name": "viewer-pinned-v1",
            "expires_in_days": 30,
            "scopes": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(st_v1, StatusCode::CREATED, "v1 failed: {val_v1}");
    let v1: CreateApiTokenResponse = serde_json::from_value(val_v1).expect("parse v1");

    let (st_v1_unscoped, v1_unscoped_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&v1.access_token),
        Some(json!({
            "name": "viewer-unscoped-marker",
            "expires_in_days": 30
        })),
    )
    .await;
    assert_eq!(
        st_v1_unscoped,
        StatusCode::FORBIDDEN,
        "pinned viewer token must not mint unscoped token: {v1_unscoped_body}"
    );

    let (st_v1_list, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&v1.access_token),
        None,
    )
    .await;
    assert_eq!(st_v1_list, StatusCode::FORBIDDEN);

    let (st_v1_del, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", v1.token.id),
        Some(&v1.access_token),
        None,
    )
    .await;
    assert_eq!(st_v1_del, StatusCode::FORBIDDEN);

    // 5. Interactive sessions still list and revoke tokens normally; none of the marker tokens exist.
    let (st_admin_list, admin_list_val) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/tokens",
        Some(&admin_session),
        None,
    )
    .await;
    assert_eq!(st_admin_list, StatusCode::OK);
    let admin_tokens: Vec<ApiTokenSummary> =
        serde_json::from_value(admin_list_val).expect("parse admin tokens");
    assert_eq!(admin_tokens.len(), 3);
    assert!(
        admin_tokens
            .iter()
            .all(|t| t.name != "extended-365d-marker" && t.name != "unscoped-child")
    );

    let (st_viewer_revoke, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/tokens/{}", v1.token.id),
        Some(&viewer_session),
        None,
    )
    .await;
    assert_eq!(st_viewer_revoke, StatusCode::OK);
}

#[tokio::test]
async fn store_personal_token_mutations_reject_personal_token_actor_directly() {
    let store = InMemoryStore::new();
    let password = runtime_test_password();
    let admin = store
        .create_user(NewUser {
            username: "defense.admin".to_owned(),
            display_name: "Defense Admin".to_owned(),
            password_hash: hash_password(&secret_string(&password)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let interactive_actor = AuthUser::interactive(admin);

    let created = store
        .create_personal_api_token(
            &interactive_actor,
            CreateApiTokenRequest {
                name: "direct-pat".to_owned(),
                expires_in_days: 7,
                scopes: Some(vec![Permission::CatalogRead]),
                workspace_id: None,
            },
        )
        .await
        .expect("interactive actor can mint personal API token");

    let token_hash = hash_bearer_token(&secret_string(&created.access_token));
    let authenticated = store
        .authenticate_token(&token_hash, 0, true)
        .await
        .expect("personal token authenticates");
    assert_eq!(authenticated.personal_token_id, Some(created.token.id));
    assert_eq!(
        authenticated.explicit_scopes,
        Some(vec![Permission::CatalogRead])
    );
    assert_eq!(authenticated.expires_at, created.token.expires_at);

    let pat_actor = AuthUser::from_authenticated_token(authenticated);
    assert!(pat_actor.personal_token_id.is_some());
    assert!(matches!(
        pat_actor.require_interactive_session(),
        Err(ServerError::Forbidden(_))
    ));

    // Defense in depth: store methods reject personal API token actors even if called directly.
    let create_err = store
        .create_personal_api_token(
            &pat_actor,
            CreateApiTokenRequest {
                name: "should-fail".to_owned(),
                expires_in_days: 365,
                scopes: Some(vec![Permission::CatalogRead]),
                workspace_id: None,
            },
        )
        .await
        .expect_err("store create_personal_api_token must reject personal API token actor");
    assert!(matches!(create_err, ServerError::Forbidden(_)));

    let revoke_err = store
        .revoke_personal_api_token(&pat_actor, created.token.id)
        .await
        .expect_err("store revoke_personal_api_token must reject personal API token actor");
    assert!(matches!(revoke_err, ServerError::Forbidden(_)));

    // Mint an interactive session and verify store session-revocation methods also reject PAT actors.
    let expires_at =
        jiff::Timestamp::from_second(jiff::Timestamp::now().as_second() + 3600).expect("ts");
    let interactive_bearer = store
        .mint_pqc_session_token_with_metadata(
            interactive_actor.id(),
            "login",
            expires_at,
            unbak_server::store::SessionClientMetadata::default(),
        )
        .await
        .expect("mint interactive session");
    let interactive_hash = hash_bearer_token(&interactive_bearer);
    let sessions = store
        .list_user_sessions(interactive_actor.id(), &interactive_hash)
        .await
        .expect("list interactive sessions");
    assert_eq!(sessions.len(), 1);
    let session_id = sessions[0].id;

    let revoke_sess_err = store
        .revoke_user_session(&pat_actor, session_id)
        .await
        .expect_err("store revoke_user_session must reject personal API token actor");
    assert!(matches!(revoke_sess_err, ServerError::Forbidden(_)));

    let logout_all_err = store
        .logout_other_sessions(&pat_actor, &token_hash)
        .await
        .expect_err("store logout_other_sessions must reject personal API token actor");
    assert!(matches!(logout_all_err, ServerError::Forbidden(_)));

    let argon2_limiter = unbak_server::Argon2Limiter::new(4);
    let change_pw_err = store
        .change_own_password(
            &pat_actor,
            secret_string(&password),
            secret_string(runtime_test_password()),
            "plaintext",
            false,
            &argon2_limiter,
        )
        .await
        .expect_err("store change_own_password must reject personal API token actor");
    assert!(matches!(change_pw_err, ServerError::Forbidden(_)));

    // Interactive session must remain intact after rejected store calls.
    let remaining_sessions = store
        .list_user_sessions(interactive_actor.id(), &interactive_hash)
        .await
        .expect("list remaining sessions");
    assert_eq!(remaining_sessions.len(), 1);
    assert_eq!(remaining_sessions[0].id, session_id);
}

#[tokio::test]
async fn scoped_personal_api_token_cannot_change_password_or_mint_interactive_session() {
    let fx = setup_fixture().await;
    let admin_session = login(&fx.app, "admin.tokens", &fx.admin_password).await;

    // Create a narrowly scoped [audit:read] personal API token.
    let (create_status, create_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_session),
        Some(json!({
            "name": "audit-reader-pat",
            "expires_in_days": 7,
            "scopes": ["audit:read"],
        })),
    )
    .await;
    assert_eq!(create_status, StatusCode::CREATED, "{create_body}");
    let pat: CreateApiTokenResponse =
        serde_json::from_value(create_body).expect("parse CreateApiTokenResponse");

    // Baseline: scoped [audit:read] PAT is denied on interactive and admin routes (HTTP 403).
    let (sessions_st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/sessions",
        Some(&pat.access_token),
        None,
    )
    .await;
    assert_eq!(sessions_st, StatusCode::FORBIDDEN);

    let (users_st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/users",
        Some(&pat.access_token),
        None,
    )
    .await;
    assert_eq!(users_st, StatusCode::FORBIDDEN);

    // Target: POST /api/auth/change-password with a scoped PAT must return HTTP 403
    // and must not mint an interactive session token or rotate the password.
    let rotated_password = runtime_test_password();
    let (pat_change_st, pat_change_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/change-password",
        Some(&pat.access_token),
        Some(json!({
            "current_password": fx.admin_password,
            "new_password": rotated_password,
            "revoke_api_tokens": false,
        })),
    )
    .await;
    assert_eq!(pat_change_st, StatusCode::FORBIDDEN, "{pat_change_body}");
    assert!(
        pat_change_body.get("access_token").is_none(),
        "rejected change-password must not return an access_token: {pat_change_body}"
    );

    // Original interactive session and original password remain valid.
    let (interactive_sessions_st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/sessions",
        Some(&admin_session),
        None,
    )
    .await;
    assert_eq!(interactive_sessions_st, StatusCode::OK);

    // Interactive login session can still rotate password cleanly when SSO-only mode is disabled.
    let (interactive_change_st, interactive_change_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/change-password",
        Some(&admin_session),
        Some(json!({
            "current_password": fx.admin_password,
            "new_password": rotated_password,
            "revoke_api_tokens": false,
        })),
    )
    .await;
    assert_eq!(
        interactive_change_st,
        StatusCode::OK,
        "interactive password change should succeed: {interactive_change_body}"
    );
    assert!(
        interactive_change_body["access_token"]
            .as_str()
            .is_some_and(|t| t.starts_with(PQC_TOKEN_PREFIX)),
        "expected PQC session token from interactive password change"
    );
}
