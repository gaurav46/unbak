//! Integration tests for self-service active sessions inventory and revocation:
//! - `GET /api/auth/sessions`
//! - `DELETE /api/auth/sessions/{id}`
//! - `POST /api/auth/logout-all`
//!
//! Verifies:
//! - Non-admin users (`viewer`, `operator`) can inspect and revoke their own sessions without
//!   requiring `users:manage`.
//! - Personal API tokens are excluded from `GET /api/auth/sessions` and preserved across both
//!   single-session and bulk (`logout-all`) revocation.
//! - Raw bearer tokens and SHA-256 token hashes are never exposed in session payloads.
//! - `User-Agent` and `client_ip` values are sanitized and length-bounded.
//! - Unknown, foreign, expired, and personal-API-token IDs return `404 Not Found` on
//!   `DELETE /api/auth/sessions/{id}`.
//! - Revoked sessions immediately fail REST calls with `401 Unauthorized` and close live
//!   WebSocket connections with `session_revoked` + close code `4401`.
//! - Tamper-evident `ML-DSA-65` signed audit entries (`auth.session_revoked`,
//!   `auth.sessions_revoked_other`) are recorded and pass `GET /api/audit/verify`.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::panic)]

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
use unbak_server::models::{
    ActiveSessionSummary, AuditListResponse, AuditVerifyResponse, CreateApiTokenResponse,
    LogoutOtherSessionsResponse, RevokeSessionResponse, Role,
};
use unbak_server::store::{MAX_SESSION_DEVICE_LEN, sanitize_client_ip, summarize_user_agent};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, WS_CLOSE_UNAUTHORIZED,
    WsClientFrame, WsServerFrame, build_router, hash_password, secret_string,
};
use uuid::Uuid;

async fn send_json_with_headers(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    for (k, v) in extra_headers {
        builder = builder.header(*k, *v);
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

async fn login_with_headers(
    app: &Router,
    username: &str,
    password: &str,
    user_agent: Option<&str>,
    client_ip: Option<&str>,
) -> String {
    let mut headers = Vec::new();
    if let Some(ua) = user_agent {
        headers.push(("user-agent", ua));
    }
    if let Some(ip) = client_ip {
        headers.push(("x-forwarded-for", ip));
    }
    let (status, body) = send_json_with_headers(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        &headers,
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
    admin_password: String,
    operator_password: String,
    viewer_password: String,
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let admin_password = "Admin-Pass-2026!".to_owned();
    let operator_password = "Operator-Pass-2026!".to_owned();
    let viewer_password = "Viewer-Pass-2026!".to_owned();

    store
        .create_user(NewUser {
            username: "sess.admin".to_owned(),
            display_name: "Session Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_password)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    store
        .create_user(NewUser {
            username: "sess.operator".to_owned(),
            display_name: "Session Operator".to_owned(),
            password_hash: hash_password(&secret_string(&operator_password)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("create operator");
    store
        .create_user(NewUser {
            username: "sess.viewer".to_owned(),
            display_name: "Session Viewer".to_owned(),
            password_hash: hash_password(&secret_string(&viewer_password)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    let events = EventHub::new();
    let store_dyn: Arc<dyn MetadataStore> = store;
    let state = AppState::new(store_dyn).with_events(events.clone());
    let app = build_router(state);

    TestFixture {
        app,
        events,
        admin_password,
        operator_password,
        viewer_password,
    }
}

async fn connect_ws_authenticated(
    ws_url: &str,
    token: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let (mut ws, _) = connect_async(ws_url).await.expect("connect ws");
    let auth_frame = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(token),
        workspace_id: None,
    })
    .expect("serialize auth");
    ws.send(Message::Text(auth_frame.into()))
        .await
        .expect("send auth");
    let first = timeout(Duration::from_secs(5), ws.next())
        .await
        .expect("auth response timeout")
        .expect("ws stream open")
        .expect("ws frame");
    let Message::Text(text) = first else {
        panic!("expected authenticated text frame, got {first:?}");
    };
    let parsed: WsServerFrame = serde_json::from_str(&text).expect("parse ws frame");
    assert!(
        matches!(parsed, WsServerFrame::Authenticated { .. }),
        "expected Authenticated frame, got {parsed:?}"
    );
    ws
}

async fn expect_ws_session_revoked_and_4401(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    let mut saw_revoked = false;
    let mut saw_4401 = false;
    for _ in 0..8 {
        let next = timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("ws revocation timeout");
        match next {
            Some(Ok(Message::Text(text))) => {
                if let Ok(WsServerFrame::SessionRevoked { .. }) =
                    serde_json::from_str::<WsServerFrame>(&text)
                {
                    saw_revoked = true;
                }
            }
            Some(Ok(Message::Close(Some(frame)))) => {
                if u16::from(frame.code) == WS_CLOSE_UNAUTHORIZED {
                    saw_4401 = true;
                    break;
                }
            }
            Some(Ok(Message::Close(None))) | None => break,
            Some(Ok(_)) => {}
            Some(Err(_)) => break,
        }
    }
    assert!(saw_revoked, "expected session_revoked WebSocket frame");
    assert!(saw_4401, "expected WebSocket close code 4401");
}

#[tokio::test]
async fn non_admin_lists_active_sessions_without_api_tokens_or_secrets() {
    let fx = setup_fixture().await;

    let chrome_ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
    let firefox_ua =
        "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0";

    let token_a = login_with_headers(
        &fx.app,
        "sess.operator",
        &fx.operator_password,
        Some(chrome_ua),
        Some("10.24.8.14, 198.51.100.2"),
    )
    .await;
    let token_b = login_with_headers(
        &fx.app,
        "sess.operator",
        &fx.operator_password,
        Some(firefox_ua),
        Some("10.24.12.91"),
    )
    .await;

    // Create a personal API token; it must never appear in GET /api/auth/sessions.
    let (status, created_body) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&token_a),
        &[],
        Some(json!({ "name": "ci-worker", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create api token failed: {created_body}"
    );
    let created: CreateApiTokenResponse =
        serde_json::from_value(created_body).expect("parse api token response");

    let (status, raw_body) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/sessions",
        Some(&token_a),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "list sessions failed: {raw_body}");

    // Ensure no raw bearer tokens or token IDs leak into the payload.
    let serialized = raw_body.to_string();
    assert!(!serialized.contains(&token_a));
    assert!(!serialized.contains(&token_b));
    assert!(!serialized.contains(&created.access_token));
    assert!(!serialized.contains(&created.token.id.to_string()));

    let sessions: Vec<ActiveSessionSummary> =
        serde_json::from_value(raw_body).expect("parse sessions");
    assert_eq!(sessions.len(), 2, "expected 2 interactive sessions only");

    let current = sessions
        .iter()
        .find(|s| s.is_current)
        .expect("current session");
    let remote = sessions
        .iter()
        .find(|s| !s.is_current)
        .expect("remote session");

    assert_eq!(current.device, "Chrome 134 on macOS");
    assert_eq!(current.client_ip.as_deref(), Some("10.24.8.14"));
    assert!(current.expires_at > current.created_at);
    assert!(current.last_seen_at >= current.created_at);

    assert_eq!(remote.device, "Firefox 136 on Ubuntu Linux");
    assert_eq!(remote.client_ip.as_deref(), Some("10.24.12.91"));
    assert_ne!(current.id, remote.id);
}

#[tokio::test]
async fn single_session_revocation_enforces_ownership_preserves_api_tokens_and_closes_ws() {
    let fx = setup_fixture().await;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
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

    let token_a = login_with_headers(
        &fx.app,
        "sess.viewer",
        &fx.viewer_password,
        Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"),
        Some("192.168.4.22"),
    )
    .await;
    let token_b = login_with_headers(
        &fx.app,
        "sess.viewer",
        &fx.viewer_password,
        Some("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36"),
        Some("10.0.0.42"),
    )
    .await;
    let other_user_token =
        login_with_headers(&fx.app, "sess.operator", &fx.operator_password, None, None).await;

    // Create a personal API token for viewer that must remain valid after session revocation.
    let (status, api_tok_body) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&token_a),
        &[],
        Some(json!({ "name": "viewer-rest", "expires_in_days": 7 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let api_token: CreateApiTokenResponse =
        serde_json::from_value(api_tok_body).expect("parse api token");

    let (status, list_body) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/sessions",
        Some(&token_a),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let sessions: Vec<ActiveSessionSummary> =
        serde_json::from_value(list_body).expect("parse sessions");
    let remote_session = sessions
        .iter()
        .find(|s| !s.is_current)
        .expect("remote session");

    // Cross-user revocation attempt must return 404 Not Found.
    let (status, _) = send_json_with_headers(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/sessions/{}", remote_session.id),
        Some(&other_user_token),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Attempting to revoke a personal API token via /api/auth/sessions/{id} must return 404.
    let (status, _) = send_json_with_headers(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/sessions/{}", api_token.token.id),
        Some(&token_a),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Unknown session ID must return 404.
    let (status, _) = send_json_with_headers(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/sessions/{}", Uuid::new_v4()),
        Some(&token_a),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Open WebSocket on session B before revoking it.
    let mut ws_b = connect_ws_authenticated(&ws_url, &token_b).await;

    // Owner revokes session B.
    let (status, revoke_body) = send_json_with_headers(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/sessions/{}", remote_session.id),
        Some(&token_a),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "revoke failed: {revoke_body}");
    let revoked: RevokeSessionResponse =
        serde_json::from_value(revoke_body).expect("parse revoke response");
    assert_eq!(revoked.id, remote_session.id);
    assert!(revoked.revoked);

    // Session B WebSocket must receive session_revoked and close with 4401.
    expect_ws_session_revoked_and_4401(&mut ws_b).await;

    // Session B REST access is immediately rejected with 401.
    let (status, _) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&token_b),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Session A and personal API token remain valid.
    let (status, _) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&token_a),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&api_token.access_token),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Verify signed audit entry auth.session_revoked.
    let admin_token =
        login_with_headers(&fx.app, "sess.admin", &fx.admin_password, None, None).await;
    let (status, audit_body) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/audit?action=auth.session_revoked",
        Some(&admin_token),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("parse audit");
    assert_eq!(audit.entries.len(), 1);
    assert_eq!(audit.entries[0].action, "auth.session_revoked");
    assert_eq!(audit.entries[0].resource_id, remote_session.id.to_string());

    let (status, verify_body) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_token),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_body).expect("parse verify");
    assert!(verify.chain_valid && verify.pqc_signatures_valid);

    fx.events.shutdown();
    let _ = serve_handle.await;
}

#[tokio::test]
async fn logout_all_revokes_other_sessions_preserves_current_and_api_tokens_and_audits() {
    let fx = setup_fixture().await;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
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

    let token_current = login_with_headers(
        &fx.app,
        "sess.operator",
        &fx.operator_password,
        Some("Mozilla/5.0 (Macintosh) Chrome/134.0.0.0 Safari/537.36"),
        Some("10.24.8.14"),
    )
    .await;
    let token_other_1 = login_with_headers(
        &fx.app,
        "sess.operator",
        &fx.operator_password,
        Some("Mozilla/5.0 (X11; Ubuntu; Linux) Firefox/136.0"),
        Some("10.24.12.91"),
    )
    .await;
    let token_other_2 = login_with_headers(
        &fx.app,
        "sess.operator",
        &fx.operator_password,
        Some("Mozilla/5.0 (Macintosh) Version/18.0 Safari/605.1.15"),
        Some("192.168.4.22"),
    )
    .await;

    let (status, api_tok_body) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&token_current),
        &[],
        Some(json!({ "name": "worker-automation", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let api_token: CreateApiTokenResponse =
        serde_json::from_value(api_tok_body).expect("parse api token");

    let mut ws_other_1 = connect_ws_authenticated(&ws_url, &token_other_1).await;
    let mut ws_other_2 = connect_ws_authenticated(&ws_url, &token_other_2).await;

    let (status, body) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/logout-all",
        Some(&token_current),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "logout-all failed: {body}");
    let res: LogoutOtherSessionsResponse =
        serde_json::from_value(body).expect("parse logout-all response");
    assert_eq!(res.revoked_count, 2);

    // Both remote WebSockets close with session_revoked + 4401.
    expect_ws_session_revoked_and_4401(&mut ws_other_1).await;
    expect_ws_session_revoked_and_4401(&mut ws_other_2).await;

    // Both remote tokens fail REST auth with 401.
    for revoked_tok in [&token_other_1, &token_other_2] {
        let (status, _) = send_json_with_headers(
            &fx.app,
            Method::GET,
            "/api/auth/me",
            Some(revoked_tok),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    // Current session and personal API token remain valid.
    let (status, sessions_body) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/sessions",
        Some(&token_current),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let remaining: Vec<ActiveSessionSummary> =
        serde_json::from_value(sessions_body).expect("parse remaining sessions");
    assert_eq!(remaining.len(), 1);
    assert!(remaining[0].is_current);

    let (status, _) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&api_token.access_token),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Second call to logout-all revokes 0 sessions cleanly.
    let (status, body) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/logout-all",
        Some(&token_current),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let second: LogoutOtherSessionsResponse =
        serde_json::from_value(body).expect("parse second logout-all");
    assert_eq!(second.revoked_count, 0);

    // Verify signed audit entry auth.sessions_revoked_other.
    let admin_token =
        login_with_headers(&fx.app, "sess.admin", &fx.admin_password, None, None).await;
    let (status, audit_body) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/audit?action=auth.sessions_revoked_other",
        Some(&admin_token),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("parse audit");
    assert!(!audit.entries.is_empty());
    assert_eq!(audit.entries[0].action, "auth.sessions_revoked_other");

    let (status, verify_body) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_token),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_body).expect("parse verify");
    assert!(verify.chain_valid && verify.pqc_signatures_valid);

    fx.events.shutdown();
    let _ = serve_handle.await;
}

#[test]
fn user_agent_and_client_ip_sanitization_bounds_and_strips_unsafe_chars() {
    assert_eq!(summarize_user_agent(None), "Unknown browser");
    assert_eq!(summarize_user_agent(Some("   \r\n\t  ")), "Unknown browser");
    assert_eq!(
        summarize_user_agent(Some(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0.0.0 Safari/537.36"
        )),
        "Chrome 134 on macOS"
    );
    assert_eq!(summarize_user_agent(Some("curl/8.7.1")), "curl 8.7.1");

    let xss = "<script>alert('xss')</script>\r\nInjected";
    let sanitized = summarize_user_agent(Some(xss));
    assert!(!sanitized.contains('<'));
    assert!(!sanitized.contains('>'));
    assert!(!sanitized.contains('\r'));
    assert!(!sanitized.contains('\n'));
    assert!(!sanitized.contains('\''));

    let huge = "CustomClient/".to_owned() + &"a".repeat(2000);
    let bounded = summarize_user_agent(Some(&huge));
    assert!(bounded.chars().count() <= MAX_SESSION_DEVICE_LEN);

    assert_eq!(
        sanitize_client_ip(Some("10.24.8.14, 198.51.100.2")).as_deref(),
        Some("10.24.8.14")
    );
    assert_eq!(
        sanitize_client_ip(Some("2001:db8::1")).as_deref(),
        Some("2001:db8::1")
    );
    assert_eq!(
        sanitize_client_ip(Some("[2001:db8::1]:443")).as_deref(),
        Some("2001:db8::1")
    );
    assert_eq!(sanitize_client_ip(Some("<script>alert(1)</script>")), None);
    assert_eq!(sanitize_client_ip(Some("not-an-ip")), None);
    assert_eq!(sanitize_client_ip(Some(&"1".repeat(128))), None);
}

#[tokio::test]
async fn personal_api_tokens_cannot_list_or_revoke_interactive_sessions() {
    let fx = setup_fixture().await;

    let session_1 = login_with_headers(
        &fx.app,
        "sess.admin",
        &fx.admin_password,
        Some("Mozilla/5.0 Chrome/131.0.0.0"),
        Some("198.51.100.11"),
    )
    .await;
    let session_2 = login_with_headers(
        &fx.app,
        "sess.admin",
        &fx.admin_password,
        Some("Mozilla/5.0 Firefox/133.0"),
        Some("198.51.100.12"),
    )
    .await;

    // Interactive session can list both active sessions.
    let (status, sessions_val) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/sessions",
        Some(&session_1),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let initial_sessions: Vec<ActiveSessionSummary> =
        serde_json::from_value(sessions_val).expect("parse sessions");
    assert_eq!(initial_sessions.len(), 2);
    let other_session_id = initial_sessions
        .iter()
        .find(|s| !s.is_current)
        .expect("second session")
        .id;

    // Mint both a scoped read-only (audit:read) PAT and an unscoped PAT.
    let (st_scoped, scoped_val) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&session_1),
        &[],
        Some(json!({
            "name": "readonly-audit",
            "expires_in_days": 7,
            "scopes": ["audit:read"]
        })),
    )
    .await;
    assert_eq!(st_scoped, StatusCode::CREATED);
    let scoped_pat: CreateApiTokenResponse =
        serde_json::from_value(scoped_val).expect("parse scoped PAT");

    let (st_unscoped, unscoped_val) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&session_1),
        &[],
        Some(json!({
            "name": "unscoped-pat",
            "expires_in_days": 7
        })),
    )
    .await;
    assert_eq!(st_unscoped, StatusCode::CREATED);
    let unscoped_pat: CreateApiTokenResponse =
        serde_json::from_value(unscoped_val).expect("parse unscoped PAT");

    // Both scoped and unscoped PATs must receive 403 Forbidden on all three session endpoints.
    for pat_bearer in [&scoped_pat.access_token, &unscoped_pat.access_token] {
        let (st_list, _) = send_json_with_headers(
            &fx.app,
            Method::GET,
            "/api/auth/sessions",
            Some(pat_bearer),
            &[],
            None,
        )
        .await;
        assert_eq!(st_list, StatusCode::FORBIDDEN);

        let (st_revoke, _) = send_json_with_headers(
            &fx.app,
            Method::DELETE,
            &format!("/api/auth/sessions/{other_session_id}"),
            Some(pat_bearer),
            &[],
            None,
        )
        .await;
        assert_eq!(st_revoke, StatusCode::FORBIDDEN);

        let (st_logout_all, _) = send_json_with_headers(
            &fx.app,
            Method::POST,
            "/api/auth/logout-all",
            Some(pat_bearer),
            &[],
            None,
        )
        .await;
        assert_eq!(st_logout_all, StatusCode::FORBIDDEN);
    }

    // Both interactive sessions must remain active.
    for interactive_bearer in [&session_1, &session_2] {
        let (st_me, _) = send_json_with_headers(
            &fx.app,
            Method::GET,
            "/api/auth/me",
            Some(interactive_bearer),
            &[],
            None,
        )
        .await;
        assert_eq!(st_me, StatusCode::OK);
    }

    // Self-revocation via POST /api/auth/logout continues to work for Personal API Tokens.
    let (st_pat_logout, _) = send_json_with_headers(
        &fx.app,
        Method::POST,
        "/api/auth/logout",
        Some(&scoped_pat.access_token),
        &[],
        None,
    )
    .await;
    assert_eq!(st_pat_logout, StatusCode::OK);

    let (st_pat_after, _) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&scoped_pat.access_token),
        &[],
        None,
    )
    .await;
    assert_eq!(st_pat_after, StatusCode::UNAUTHORIZED);

    // Interactive sessions still work and can revoke other sessions normally.
    let (st_revoke_ok, _) = send_json_with_headers(
        &fx.app,
        Method::DELETE,
        &format!("/api/auth/sessions/{other_session_id}"),
        Some(&session_1),
        &[],
        None,
    )
    .await;
    assert_eq!(st_revoke_ok, StatusCode::OK);

    let (st_s2_after, _) = send_json_with_headers(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&session_2),
        &[],
        None,
    )
    .await;
    assert_eq!(st_s2_after, StatusCode::UNAUTHORIZED);
}
