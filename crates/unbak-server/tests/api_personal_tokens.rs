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
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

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
    ApiTokenStatus, ApiTokenSummary, AuditListResponse, AuditVerifyResponse,
    CreateApiTokenResponse, Permission, PermissionEffect, PermissionOverride,
    RevokeApiTokenResponse, Role,
};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, PQC_TOKEN_PREFIX,
    WS_CLOSE_UNAUTHORIZED, WsClientFrame, WsServerFrame, build_router, hash_password,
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
    operator_id: Uuid,
    viewer_id: Uuid,
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let admin = store
        .create_user(NewUser {
            username: "admin.tokens".to_owned(),
            display_name: "Admin".to_owned(),
            password_hash: hash_password(&secret_string("AdminPass!1234")).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let operator = store
        .create_user(NewUser {
            username: "riley.operator".to_owned(),
            display_name: "Riley Operator".to_owned(),
            password_hash: hash_password(&secret_string("OperatorPass!1234")).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("create operator");
    let viewer = store
        .create_user(NewUser {
            username: "morgan.viewer".to_owned(),
            display_name: "Morgan Viewer".to_owned(),
            password_hash: hash_password(&secret_string("ViewerPass!1234")).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");
    let _dual = store
        .create_user(NewUser {
            username: "dual.steward".to_owned(),
            display_name: "Dual Steward Approver".to_owned(),
            password_hash: hash_password(&secret_string("DualPass!12345")).expect("hash"),
            roles: vec![Role::DataSteward, Role::Approver],
        })
        .await
        .expect("create dual steward approver");

    let events = EventHub::new();
    let store_dyn: Arc<dyn MetadataStore> = store;
    let app = build_router(AppState::new(store_dyn).with_events(events.clone()));

    TestFixture {
        app,
        events,
        admin_id: admin.id,
        operator_id: operator.id,
        viewer_id: viewer.id,
    }
}

#[tokio::test]
async fn non_admin_create_list_worker_lease_and_isolated_revoke() {
    let fx = setup_fixture().await;
    let operator_session = login(&fx.app, "riley.operator", "OperatorPass!1234").await;
    let viewer_session = login(&fx.app, "morgan.viewer", "ViewerPass!1234").await;
    let admin_session = login(&fx.app, "admin.tokens", "AdminPass!1234").await;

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

    // Operator personal token works for /api/worker/lease.
    let (lease_ok, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&t1.access_token),
        Some(json!({ "worker_id": "worker-local-1", "lease_secs": 30 })),
    )
    .await;
    assert_eq!(lease_ok, StatusCode::OK);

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
    let viewer_session = login(&fx.app, "morgan.viewer", "ViewerPass!1234").await;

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
    let admin_session = login(&fx.app, "admin.tokens", "AdminPass!1234").await;

    // 1. Admin revoke-sessions revokes personal tokens.
    let op_session = login(&fx.app, "riley.operator", "OperatorPass!1234").await;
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
    let op_session2 = login(&fx.app, "riley.operator", "OperatorPass!1234").await;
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
    let viewer_session = login(&fx.app, "morgan.viewer", "ViewerPass!1234").await;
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

    let op_session = login(&fx.app, "riley.operator", "OperatorPass!1234").await;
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
async fn personal_token_enforces_privilege_subset_four_eyes_and_body_size_limit() {
    let fx = setup_fixture().await;
    let admin_session = login(&fx.app, "admin.tokens", "AdminPass!1234").await;
    let viewer_session = login(&fx.app, "morgan.viewer", "ViewerPass!1234").await;

    // 1. Oversized body (> 4 KiB) on POST /api/auth/tokens is rejected with 413 Payload Too Large.
    let oversized_name = "x".repeat(5 * 1024);
    let (oversized_st, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": oversized_name, "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(oversized_st, StatusCode::PAYLOAD_TOO_LARGE);

    // 2. Privilege-subset enforcement: a viewer's personal token cannot self-escalate or call
    //    endpoints outside the viewer's live effective permissions.
    let (st, viewer_tok_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&viewer_session),
        Some(json!({ "name": "viewer-subset-check", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let viewer_tok: CreateApiTokenResponse = serde_json::from_value(viewer_tok_val).expect("parse");

    let (lease_denied, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&viewer_tok.access_token),
        Some(json!({ "worker_id": "viewer-worker", "lease_secs": 30 })),
    )
    .await;
    assert_eq!(lease_denied, StatusCode::FORBIDDEN);

    let (users_denied, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/users",
        Some(&viewer_tok.access_token),
        Some(json!({
            "username": "escalated.user",
            "display_name": "Escalated",
            "password": "EscalatedPass!1234",
            "roles": ["admin"]
        })),
    )
    .await;
    assert_eq!(users_denied, StatusCode::FORBIDDEN);

    let (self_escalate_denied, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/users/{}", fx.viewer_id),
        Some(&viewer_tok.access_token),
        Some(json!({ "roles": ["admin"] })),
    )
    .await;
    assert_eq!(self_escalate_denied, StatusCode::FORBIDDEN);

    // 3. Four-eyes enforcement (author_id != approver_id): a user holding both DataSteward
    //    (PoliciesAuthor) and Approver (PoliciesApprove) cannot bypass four-eyes by authoring
    //    with their session token and approving with a separate personal API token bound to the
    //    same actor.id().
    let dual_session = login(&fx.app, "dual.steward", "DualPass!12345").await;
    let (st, dual_tok_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&dual_session),
        Some(json!({ "name": "dual-approver-bot", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let dual_tok: CreateApiTokenResponse = serde_json::from_value(dual_tok_val).expect("parse");

    let (st, conn_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&admin_session),
        Some(json!({
            "name": "four-eyes-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "synthetic-baks" }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create connection failed: {conn_val}"
    );
    let conn_id = conn_val["id"].as_str().expect("conn id");

    let (st, sink_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&admin_session),
        Some(json!({
            "name": "four-eyes-sink",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-lake/warehouse"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink failed: {sink_val}");
    let sink_id = sink_val["id"].as_str().expect("sink id");

    let (st, pol_val) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&dual_session),
        Some(json!({
            "name": "personal-token-four-eyes-policy",
            "description": "Verify four-eyes holds across personal tokens",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy failed: {pol_val}");
    let policy_id = pol_val["id"].as_str().expect("policy id");

    let (st, pv_val) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&dual_session),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "entity_type": "patient",
                    "entity_key_column": "ssn",
                    "columns": [
                        {
                            "column": "status",
                            "classification": "public",
                            "action": "keep"
                        }
                    ]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create version failed: {pv_val}");

    let (st, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&dual_session),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Attempting to approve the same user's policy version with a separate personal API token
    // MUST fail with 403 four_eyes_violation.
    let (approve_st, approve_err) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&dual_tok.access_token),
        Some(json!({ "comment": "attempting self-approval via personal token" })),
    )
    .await;
    assert_eq!(approve_st, StatusCode::FORBIDDEN);
    assert_eq!(approve_err["error"]["code"], "four_eyes_violation");
}
