//! End-to-end TCP WebSocket integration tests for `GET /api/events/ws`:
//! - In-band `ML-DSA-65` bearer authentication (no tokens in URLs) + `4401` rejection on invalid tokens
//! - Cross-user real-time event fanout across concurrent subscribers
//! - Deny-by-default server-side RBAC filtering (Viewers never receive admin-only user/role events)
//! - Live `profile_updated` delivery when an admin grants a user new permissions
//! - Immediate `session_revoked` + close code `4401` when an admin revokes an active user's sessions

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt as _;
use unbak_server::models::Role;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, WS_CLOSE_UNAUTHORIZED,
    WsClientFrame, WsServerFrame, build_router, hash_password, secret_string,
};
use uuid::Uuid;

async fn spawn_test_server() -> (String, axum::Router, Uuid, Uuid) {
    let store = Arc::new(InMemoryStore::new());
    let admin = store
        .create_user(NewUser {
            username: "ws.admin".to_owned(),
            display_name: "WS Admin".to_owned(),
            password_hash: hash_password(&secret_string("admin-pass-123")).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let viewer = store
        .create_user(NewUser {
            username: "ws.viewer".to_owned(),
            display_name: "WS Viewer".to_owned(),
            password_hash: hash_password(&secret_string("viewer-pass-123")).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    let app = build_router(AppState::new(store));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let serve_app = app.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app).await;
    });

    (
        format!("ws://{addr}/api/events/ws"),
        app,
        admin.id,
        viewer.id,
    )
}

async fn http_json(
    app: &axum::Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = if let Some(b) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(b.to_string()))
            .expect("request")
    } else {
        builder.body(Body::empty()).expect("request")
    };

    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("body");
    let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, parsed)
}

async fn login(app: &axum::Router, username: &str, password: &str) -> String {
    let (status, body) = http_json(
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

async fn read_ws_frame<S>(stream: &mut S) -> WsServerFrame
where
    S: futures::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    timeout(Duration::from_secs(3), async {
        while let Some(msg) = stream.next().await {
            match msg.expect("ws msg") {
                Message::Text(text) => {
                    return serde_json::from_str::<WsServerFrame>(text.as_str())
                        .expect("valid WsServerFrame JSON");
                }
                Message::Ping(_) | Message::Pong(_) => continue,
                other => panic!("unexpected ws frame before text: {other:?}"),
            }
        }
        panic!("ws stream closed unexpectedly");
    })
    .await
    .expect("timed out waiting for ws frame")
}

#[tokio::test]
async fn websocket_rejects_invalid_token_with_4401() {
    let (ws_url, _app, _admin_id, _viewer_id) = spawn_test_server().await;
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let auth = serde_json::to_string(&WsClientFrame::Auth {
        token: "unbak_pqt_invalid_token".to_owned(),
    })
    .expect("json");
    ws.send(Message::Text(auth.into())).await.expect("send");

    let frame = read_ws_frame(&mut ws).await;
    assert!(matches!(
        frame,
        WsServerFrame::Error { ref code, .. } if code == "unauthorized"
    ));

    let close_msg = timeout(Duration::from_secs(2), ws.next())
        .await
        .expect("close timeout")
        .expect("close item")
        .expect("close ok");
    match close_msg {
        Message::Close(Some(cf)) => assert_eq!(u16::from(cf.code), WS_CLOSE_UNAUTHORIZED),
        other => panic!("expected Close(4401), got {other:?}"),
    }
}

#[tokio::test]
async fn websocket_streams_rbac_filtered_events_live_profile_updates_and_instant_revocation() {
    let (ws_url, app, admin_id, viewer_id) = spawn_test_server().await;
    let admin_token = login(&app, "ws.admin", "admin-pass-123").await;
    let viewer_token = login(&app, "ws.viewer", "viewer-pass-123").await;

    let (mut admin_ws, _) = connect_async(&ws_url).await.expect("admin connect");
    let (mut viewer_ws, _) = connect_async(&ws_url).await.expect("viewer connect");

    // Authenticate both sockets in-band (zero tokens in URL).
    admin_ws
        .send(Message::Text(
            serde_json::to_string(&WsClientFrame::Auth {
                token: admin_token.clone(),
            })
            .expect("json")
            .into(),
        ))
        .await
        .expect("send admin auth");
    viewer_ws
        .send(Message::Text(
            serde_json::to_string(&WsClientFrame::Auth {
                token: viewer_token.clone(),
            })
            .expect("json")
            .into(),
        ))
        .await
        .expect("send viewer auth");

    assert!(matches!(
        read_ws_frame(&mut admin_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == admin_id
    ));
    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == viewer_id
    ));

    // Application heartbeat Ping -> Pong.
    viewer_ws
        .send(Message::Text(
            serde_json::to_string(&WsClientFrame::Ping)
                .expect("json")
                .into(),
        ))
        .await
        .expect("send ping");
    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::Pong
    ));

    // 1. Admin creates a connection -> BOTH Admin and Viewer receive `ConnectionCreated`.
    let (status, _) = http_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_token),
        Some(json!({
            "name": "live-ws-source",
            "kind": "postgres",
            "config": { "host": "pg.synthetic.example", "database": "clinical" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    match read_ws_frame(&mut admin_ws).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::ConnectionCreated);
            assert_eq!(event.screen, "connections");
            assert!(event.summary.contains("live-ws-source"));
        }
        other => panic!("expected ConnectionCreated for admin, got {other:?}"),
    }
    match read_ws_frame(&mut viewer_ws).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::ConnectionCreated);
            assert_eq!(event.screen, "connections");
        }
        other => panic!("expected ConnectionCreated for viewer, got {other:?}"),
    }

    // 2. Admin creates a new user -> Admin receives `UserCreated`, Viewer MUST NOT receive it!
    let (status, _) = http_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_token),
        Some(json!({
            "username": "ws.auditor",
            "display_name": "WS Auditor",
            "password": "synthetic-password-99",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    match read_ws_frame(&mut admin_ws).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::UserCreated);
            assert_eq!(event.screen, "users");
        }
        other => panic!("expected UserCreated for admin, got {other:?}"),
    }

    // 3. Admin rotates PQC keys -> Viewer receives PqcKeysRotated DIRECTLY (proving UserCreated was filtered out!).
    let (status, _) = http_json(
        &app,
        Method::POST,
        "/api/crypto/pqc-keys/rotate",
        Some(&admin_token),
        Some(json!({ "reason": "WS rotation test", "rotate_kem": true, "rotate_signing": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    match read_ws_frame(&mut viewer_ws).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::PqcKeysRotated);
            assert_eq!(event.screen, "users");
        }
        other => panic!("expected PqcKeysRotated for viewer (without UserCreated), got {other:?}"),
    }
    let _ = read_ws_frame(&mut admin_ws).await;

    // 4. Admin grants Viewer `audit:read` override -> Viewer receives live `ProfileUpdated` WITHOUT logout!
    let (status, _) = http_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{viewer_id}"),
        Some(&admin_token),
        Some(json!({
            "permission_overrides": [
                { "permission": "audit:read", "effect": "grant", "reason": "Live WS grant" }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    match read_ws_frame(&mut viewer_ws).await {
        WsServerFrame::ProfileUpdated { user } => {
            assert_eq!(user.id, viewer_id);
            assert!(
                user.permissions
                    .contains(&unbak_server::models::Permission::AuditRead)
            );
        }
        other => panic!("expected ProfileUpdated for viewer, got {other:?}"),
    }
    // Because Viewer now holds `audit:read`, Viewer also receives the UserUpdated event right after!
    match read_ws_frame(&mut viewer_ws).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::UserUpdated);
        }
        other => panic!("expected UserUpdated after live audit:read grant, got {other:?}"),
    }
    let _ = read_ws_frame(&mut admin_ws).await;

    // 5. Admin revokes Viewer's sessions -> Viewer immediately gets `SessionRevoked` + Close(4401)!
    let (status, _) = http_json(
        &app,
        Method::POST,
        &format!("/api/users/{viewer_id}/revoke-sessions"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    let close_msg = timeout(Duration::from_secs(2), viewer_ws.next())
        .await
        .expect("revocation close timeout")
        .expect("revocation close item")
        .expect("revocation close ok");
    match close_msg {
        Message::Close(Some(cf)) => assert_eq!(u16::from(cf.code), WS_CLOSE_UNAUTHORIZED),
        other => panic!("expected Close(4401) on revocation, got {other:?}"),
    }
}
