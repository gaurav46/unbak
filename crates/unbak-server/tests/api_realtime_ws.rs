//! End-to-end TCP WebSocket integration tests for `GET /api/events/ws`:
//! - In-band `ML-DSA-65` bearer authentication (no tokens in URLs) + `4401` rejection on invalid tokens
//! - Cross-user real-time event fanout across concurrent subscribers
//! - Deny-by-default server-side RBAC filtering (Viewers never receive admin-only user/role events)
//! - Live `profile_updated` delivery when an admin grants a user new permissions
//! - Immediate `session_revoked` + close code `4401` when an admin revokes an active user's sessions
//! - Fail-closed re-validation on broadcast lag (`RecvError::Lagged`), client `Ping`, and periodic recheck
//! - Pre-auth message size cap (`WS_MAX_MESSAGE_SIZE`), concurrent connection cap (`429`), and graceful shutdown (`1001` / `503`)

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tower::ServiceExt as _;
use unbak_server::models::{Permission, Role};
use unbak_server::{
    AppState, AuthUser, EventHub, EventSeverity, InMemoryStore, MetadataStore, NewUser,
    RealtimeEventDraft, RealtimeEventKind, WS_CLOSE_GOING_AWAY, WS_CLOSE_TRY_AGAIN_LATER,
    WS_CLOSE_UNAUTHORIZED, WS_CLOSE_WORKSPACE_FORBIDDEN, WS_MAX_MESSAGE_SIZE, WsClientFrame,
    WsServerFrame, authenticate_bearer_token, authenticate_token_hash, build_router,
    hash_bearer_token, hash_password, secret_string,
};
use uuid::Uuid;

struct TestServer {
    addr: std::net::SocketAddr,
    ws_url: String,
    app: axum::Router,
    store: Arc<InMemoryStore>,
    events: EventHub,
    serve_handle: tokio::task::JoinHandle<()>,
    admin_id: Uuid,
    viewer_id: Uuid,
}

async fn spawn_test_server_with_hub_and_origins(
    events: EventHub,
    allowed_origins: Vec<String>,
) -> TestServer {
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

    let store_dyn: Arc<dyn MetadataStore> = Arc::clone(&store) as Arc<dyn MetadataStore>;
    let state = AppState::new(store_dyn)
        .with_events(events.clone())
        .with_allowed_origins(allowed_origins);
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let serve_app = app.clone();
    let shutdown = events.shutdown_token();
    let serve_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app)
            .with_graceful_shutdown(async move {
                shutdown.cancelled().await;
            })
            .await;
    });

    TestServer {
        addr,
        ws_url: format!("ws://{addr}/api/events/ws"),
        app,
        store,
        events,
        serve_handle,
        admin_id: admin.id,
        viewer_id: viewer.id,
    }
}

async fn spawn_test_server_with_hub(events: EventHub) -> TestServer {
    spawn_test_server_with_hub_and_origins(events, Vec::new()).await
}

async fn spawn_test_server() -> TestServer {
    spawn_test_server_with_hub(EventHub::new()).await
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

fn auth_frame_json(token: &str) -> String {
    serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(token),
        workspace_id: None,
    })
    .expect("serialize auth frame")
}

async fn read_ws_frame<S>(stream: &mut S) -> WsServerFrame
where
    S: futures::Stream<Item = Result<Message, WsError>> + Unpin,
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

async fn expect_close_code<S>(stream: &mut S, expected_code: u16)
where
    S: futures::Stream<Item = Result<Message, WsError>> + Unpin,
{
    let close_msg = timeout(Duration::from_secs(2), async {
        while let Some(item) = stream.next().await {
            let msg = item.expect("close ok");
            if matches!(msg, Message::Ping(_) | Message::Pong(_)) {
                continue;
            }
            return msg;
        }
        panic!("stream ended without close frame");
    })
    .await
    .expect("close timeout");

    match close_msg {
        Message::Close(Some(cf)) => assert_eq!(u16::from(cf.code), expected_code),
        other => panic!("expected Close({expected_code}), got {other:?}"),
    }
}

#[tokio::test]
async fn websocket_rejects_invalid_token_with_4401() {
    let srv = spawn_test_server().await;
    let (mut ws, _) = connect_async(&srv.ws_url).await.expect("connect ws");

    ws.send(Message::Text(
        auth_frame_json("unbak_pqt_invalid_token").into(),
    ))
    .await
    .expect("send");

    let frame = read_ws_frame(&mut ws).await;
    assert!(matches!(
        frame,
        WsServerFrame::Error { ref code, .. } if code == "unauthorized"
    ));

    expect_close_code(&mut ws, WS_CLOSE_UNAUTHORIZED).await;
}

#[tokio::test]
async fn websocket_streams_rbac_filtered_events_live_profile_updates_and_instant_revocation() {
    let srv = spawn_test_server().await;
    let admin_token = login(&srv.app, "ws.admin", "admin-pass-123").await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    let (mut admin_ws, _) = connect_async(&srv.ws_url).await.expect("admin connect");
    let (mut viewer_ws, _) = connect_async(&srv.ws_url).await.expect("viewer connect");

    // Authenticate both sockets in-band (zero tokens in URL).
    admin_ws
        .send(Message::Text(auth_frame_json(&admin_token).into()))
        .await
        .expect("send admin auth");
    viewer_ws
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send viewer auth");

    assert!(matches!(
        read_ws_frame(&mut admin_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == srv.admin_id
    ));
    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == srv.viewer_id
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
        &srv.app,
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
        &srv.app,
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
        &srv.app,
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
            assert_eq!(event.screen, "security");
        }
        other => panic!("expected PqcKeysRotated for viewer (without UserCreated), got {other:?}"),
    }
    let _ = read_ws_frame(&mut admin_ws).await;

    // 4. Admin grants Viewer `audit:read` override -> Viewer receives live `ProfileUpdated` WITHOUT logout!
    let (status, _) = http_json(
        &srv.app,
        Method::PATCH,
        &format!("/api/users/{}", srv.viewer_id),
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
            assert_eq!(user.id, srv.viewer_id);
            assert!(
                user.permissions
                    .contains(&unbak_server::models::Permission::AuditRead)
            );
        }
        other => panic!("expected ProfileUpdated for viewer, got {other:?}"),
    }
    // Non-platform-admin Viewer must NOT receive the instance-wide `UserUpdated` event even after
    // receiving `audit:read`, though `ProfileUpdated` was still delivered via `affects_auth_state()`.
    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("serialize ping");
    viewer_ws
        .send(Message::Text(ping_json.into()))
        .await
        .expect("send ping");
    assert!(
        matches!(read_ws_frame(&mut viewer_ws).await, WsServerFrame::Pong),
        "non-platform-admin viewer must not receive UserUpdated even with audit:read"
    );
    match read_ws_frame(&mut admin_ws).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::UserUpdated);
        }
        other => panic!("expected UserUpdated for platform admin, got {other:?}"),
    }

    // 5. Admin revokes Viewer's sessions -> Viewer immediately gets `SessionRevoked` + Close(4401)!
    let (status, _) = http_json(
        &srv.app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", srv.viewer_id),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut viewer_ws, WS_CLOSE_UNAUTHORIZED).await;
}

#[tokio::test]
async fn websocket_revalidates_session_on_lagged_broadcast_before_resync() {
    let srv = spawn_test_server().await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;
    let (mut viewer_ws, _) = connect_async(&srv.ws_url).await.expect("viewer connect");

    viewer_ws
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == srv.viewer_id
    ));

    // Revoke the viewer's sessions directly in the store, then overflow the 512-slot broadcast ring
    // buffer synchronously so the subscriber hits `RecvError::Lagged` without receiving the
    // revocation event itself.
    let admin_profile = srv.store.get_user(srv.admin_id).await.expect("get admin");
    let admin_actor = AuthUser::interactive(admin_profile);
    srv.store
        .revoke_user_sessions(&admin_actor, srv.viewer_id)
        .await
        .expect("revoke viewer");

    for idx in 0..600_u32 {
        srv.events.publish_in_workspace(
            Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::ConnectionCreated,
                actor_id: Some(srv.admin_id),
                actor_username: "ws.admin".to_owned(),
                actor_role: "admin".to_owned(),
                resource_kind: "connection".to_owned(),
                resource_id: format!("conn-{idx}"),
                parent_id: None,
                route_context: None,
                summary: format!("burst connection {idx}"),
                affected_user_ids: None,
                severity: EventSeverity::Info,
            },
        );
    }

    // Must fail closed with `SessionRevoked` + Close(4401) rather than sending `Resync` and continuing.
    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut viewer_ws, WS_CLOSE_UNAUTHORIZED).await;
}

#[tokio::test]
async fn websocket_revalidates_token_on_ping_and_periodic_recheck() {
    // Part A: Client `Ping` catches a revoked/expired token even without any broadcast event.
    let srv = spawn_test_server().await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;
    let (mut viewer_ws, _) = connect_async(&srv.ws_url).await.expect("viewer connect");

    viewer_ws
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::Authenticated { .. }
    ));

    let admin_actor = AuthUser::interactive(
        srv.store
            .get_user(srv.admin_id)
            .await
            .expect("admin profile"),
    );
    srv.store
        .revoke_user_sessions(&admin_actor, srv.viewer_id)
        .await
        .expect("revoke");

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
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut viewer_ws, WS_CLOSE_UNAUTHORIZED).await;

    // Part B: Periodic re-check closes idle revoked/expired sockets without any Ping or broadcast.
    let fast_hub = EventHub::new().with_auth_recheck_interval(Duration::from_millis(40));
    let srv_periodic = spawn_test_server_with_hub(fast_hub).await;
    let viewer_token_2 = login(&srv_periodic.app, "ws.viewer", "viewer-pass-123").await;
    let (mut idle_ws, _) = connect_async(&srv_periodic.ws_url)
        .await
        .expect("idle connect");

    idle_ws
        .send(Message::Text(auth_frame_json(&viewer_token_2).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut idle_ws).await,
        WsServerFrame::Authenticated { .. }
    ));

    let admin_actor_2 = AuthUser::interactive(
        srv_periodic
            .store
            .get_user(srv_periodic.admin_id)
            .await
            .expect("admin profile"),
    );
    srv_periodic
        .store
        .revoke_user_sessions(&admin_actor_2, srv_periodic.viewer_id)
        .await
        .expect("revoke");

    assert!(matches!(
        read_ws_frame(&mut idle_ws).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut idle_ws, WS_CLOSE_UNAUTHORIZED).await;
}

#[tokio::test]
async fn websocket_rejects_oversized_pre_auth_frame() {
    let srv = spawn_test_server().await;
    let (mut ws, _) = connect_async(&srv.ws_url).await.expect("connect ws");

    let oversized = "x".repeat(WS_MAX_MESSAGE_SIZE + 1024);
    let _ = ws.send(Message::Text(oversized.into())).await;

    // Server must reject oversized frame before auth and terminate the connection.
    let outcome = timeout(Duration::from_secs(2), async {
        while let Some(item) = ws.next().await {
            match item {
                Ok(Message::Text(text)) => {
                    let frame: WsServerFrame =
                        serde_json::from_str(text.as_str()).expect("valid server frame");
                    assert!(
                        !matches!(frame, WsServerFrame::Authenticated { .. }),
                        "oversized frame must never authenticate"
                    );
                }
                Ok(Message::Close(_)) | Err(_) => return true,
                Ok(_) => continue,
            }
        }
        true
    })
    .await
    .expect("oversized frame rejection timed out");
    assert!(outcome);
}

#[tokio::test]
async fn websocket_enforces_concurrent_connection_cap_with_429() {
    let capped_hub = EventHub::new().with_max_connections(1);
    let srv = spawn_test_server_with_hub(capped_hub).await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    let (mut first_ws, _) = connect_async(&srv.ws_url).await.expect("first connect");
    first_ws
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut first_ws).await,
        WsServerFrame::Authenticated { .. }
    ));
    assert_eq!(srv.events.active_connections(), 1);

    // Second concurrent upgrade must fail with HTTP 429 Too Many Requests.
    let second_err = connect_async(&srv.ws_url)
        .await
        .expect_err("second upgrade must hit 429 cap");
    match second_err {
        WsError::Http(resp) => assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS),
        other => panic!("expected HTTP 429 upgrade rejection, got {other:?}"),
    }

    // Closing the first socket releases its permit so a subsequent connection succeeds.
    let _ = first_ws.close(None).await;
    drop(first_ws);
    timeout(Duration::from_secs(2), async {
        while srv.events.active_connections() > 0 {
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("permit should be released after first socket closes");

    let (mut replacement_ws, _) = connect_async(&srv.ws_url)
        .await
        .expect("replacement connect after release");
    replacement_ws
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut replacement_ws).await,
        WsServerFrame::Authenticated { .. }
    ));
}

#[tokio::test]
async fn websocket_closes_cleanly_with_1001_on_graceful_shutdown() {
    let srv = spawn_test_server().await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    let (mut authed_ws, _) = connect_async(&srv.ws_url).await.expect("authed connect");
    authed_ws
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut authed_ws).await,
        WsServerFrame::Authenticated { .. }
    ));

    // Also hold an unauthenticated pre-auth socket open to verify shutdown cancels `await_initial_auth`.
    let (mut pending_ws, _) = connect_async(&srv.ws_url).await.expect("pending connect");

    srv.events.shutdown();

    expect_close_code(&mut authed_ws, WS_CLOSE_GOING_AWAY).await;
    expect_close_code(&mut pending_ws, WS_CLOSE_GOING_AWAY).await;
    drop(authed_ws);
    drop(pending_ws);

    // Graceful server shutdown must finish promptly once WebSockets exit cleanly.
    timeout(Duration::from_secs(2), srv.serve_handle)
        .await
        .expect("axum graceful shutdown should not hang on open websockets")
        .expect("serve task join");

    // Upgrade attempts against a router whose EventHub is already shutting down return HTTP 503.
    let draining_hub = EventHub::new();
    draining_hub.shutdown();
    let store: Arc<dyn MetadataStore> = Arc::new(InMemoryStore::new());
    let draining_app = build_router(AppState::new(store).with_events(draining_hub));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, draining_app).await;
    });
    let err = connect_async(format!("ws://{addr}/api/events/ws"))
        .await
        .expect_err("draining server must reject WS upgrades with 503");
    match err {
        WsError::Http(resp) => assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE),
        other => panic!("expected HTTP 503 upgrade rejection, got {other:?}"),
    }
}

#[tokio::test]
async fn websocket_ping_bounds_pqc_reverification_while_enforcing_revocation() {
    use jiff::{SignedDuration, Timestamp};

    // Part A: Steady-state Ping, periodic recheck_interval, Lagged, and auth-event revalidations
    // use O(1) token-hash lookup without calling verify_pqc_token, while still enforcing revocation.
    let inner = Arc::new(InMemoryStore::new());
    let admin = inner
        .create_user(NewUser {
            username: "ws.ping.admin".to_owned(),
            display_name: "WS Ping Admin".to_owned(),
            password_hash: hash_password(&secret_string("admin-pass-123")).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let viewer = inner
        .create_user(NewUser {
            username: "ws.ping.viewer".to_owned(),
            display_name: "WS Ping Viewer".to_owned(),
            password_hash: hash_password(&secret_string("viewer-pass-123")).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    let token = inner
        .mint_pqc_session_token_with_metadata(
            viewer.id,
            "ws-ping-test",
            Timestamp::now() + SignedDuration::from_hours(1),
            unbak_server::store::SessionClientMetadata::default(),
        )
        .await
        .expect("mint token");

    let store: Arc<dyn MetadataStore> = inner.clone();
    let events = EventHub::new().with_auth_recheck_interval(Duration::from_millis(40));
    let app = build_router(AppState::new(store).with_events(events.clone()));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let (mut ws, _) = connect_async(format!("ws://{addr}/api/events/ws"))
        .await
        .expect("connect");
    ws.send(Message::Text(
        auth_frame_json(token.expose_secret().as_str()).into(),
    ))
    .await
    .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == viewer.id
    ));
    assert_eq!(inner.pqc_verify_count(), 1);
    assert_eq!(inner.token_auth_count(), 1);

    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("ping json");
    for _ in 0..5 {
        ws.send(Message::Text(ping_json.clone().into()))
            .await
            .expect("send ping");
        assert!(matches!(read_ws_frame(&mut ws).await, WsServerFrame::Pong));
    }
    // Steady-state pings run O(1) token-hash revalidation with zero PQC verifications.
    assert_eq!(inner.pqc_verify_count(), 1);
    assert_eq!(inner.token_auth_count(), 6);

    // Waiting for periodic recheck_interval runs authenticate_token without verify_pqc_token.
    let before_tick = inner.token_auth_count();
    timeout(Duration::from_secs(2), async {
        while inner.token_auth_count() == before_tick {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("periodic recheck_interval should fire");
    assert_eq!(inner.pqc_verify_count(), 1);

    // Targeted auth event runs authenticate_token without verify_pqc_token.
    let before_event = inner.token_auth_count();
    events.publish_global(RealtimeEventDraft {
        kind: RealtimeEventKind::UserUpdated,
        actor_id: Some(admin.id),
        actor_username: "ws.ping.admin".to_owned(),
        actor_role: "admin".to_owned(),
        resource_kind: "user".to_owned(),
        resource_id: viewer.id.to_string(),
        parent_id: None,
        route_context: None,
        summary: "Targeted user update".to_owned(),
        affected_user_ids: Some(vec![viewer.id]),
        severity: EventSeverity::Info,
    });
    ws.send(Message::Text(ping_json.clone().into()))
        .await
        .expect("sync ping after auth event");
    assert!(matches!(read_ws_frame(&mut ws).await, WsServerFrame::Pong));
    assert!(inner.token_auth_count() >= before_event + 2);
    assert_eq!(inner.pqc_verify_count(), 1);

    // Overflowing the broadcast ring buffer (Lagged) runs authenticate_token without verify_pqc_token.
    // Publish an admin-only event kind so the viewer receives only `Resync` without 512 queued `Event` frames.
    for idx in 0..600_u32 {
        events.publish_global(RealtimeEventDraft {
            kind: RealtimeEventKind::UserCreated,
            actor_id: Some(admin.id),
            actor_username: "ws.ping.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: format!("user-{idx}"),
            parent_id: None,
            route_context: None,
            summary: format!("burst {idx}"),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        });
    }
    assert!(matches!(
        read_ws_frame(&mut ws).await,
        WsServerFrame::Resync { skipped } if skipped > 0
    ));
    assert_eq!(inner.pqc_verify_count(), 1);

    // Part B: In-band WsClientFrame::Auth rotation runs full ML-DSA-65 verification and rejects
    // invalid signatures even if their token hash exists in the store.
    let token_2 = inner
        .mint_pqc_session_token_with_metadata(
            viewer.id,
            "ws-ping-rotated",
            Timestamp::now() + SignedDuration::from_hours(1),
            unbak_server::store::SessionClientMetadata::default(),
        )
        .await
        .expect("mint token 2");
    ws.send(Message::Text(
        auth_frame_json(token_2.expose_secret().as_str()).into(),
    ))
    .await
    .expect("send in-band auth rotation");
    assert!(matches!(
        read_ws_frame(&mut ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == viewer.id
    ));
    assert_eq!(inner.pqc_verify_count(), 2);

    // Revoking the rotated session is enforced immediately on the very next Ping without PQC verify.
    let admin_actor = AuthUser::interactive(admin);
    inner
        .revoke_user_sessions(&admin_actor, viewer.id)
        .await
        .expect("revoke viewer");
    ws.send(Message::Text(ping_json.clone().into()))
        .await
        .expect("send post-revoke ping");
    assert!(matches!(
        read_ws_frame(&mut ws).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut ws, WS_CLOSE_UNAUTHORIZED).await;
    assert_eq!(inner.pqc_verify_count(), 2);

    // Tampered token with a seeded hash fails full ML-DSA-65 verification on initial Auth.
    let token_3 = inner
        .mint_pqc_session_token_with_metadata(
            viewer.id,
            "ws-tamper-base",
            Timestamp::now() + SignedDuration::from_hours(1),
            unbak_server::store::SessionClientMetadata::default(),
        )
        .await
        .expect("mint token 3");
    let mut tampered = token_3.expose_secret().as_str().to_owned();
    let last = tampered.pop().expect("non-empty token");
    tampered.push(if last == 'A' { 'B' } else { 'A' });
    let tampered_hash = hash_bearer_token(&secret_string(tampered.as_str()));
    inner
        .store_token(
            viewer.id,
            tampered_hash,
            Timestamp::now() + SignedDuration::from_hours(1),
        )
        .await
        .expect("seed tampered hash");

    let (mut ws_bad, _) = connect_async(format!("ws://{addr}/api/events/ws"))
        .await
        .expect("connect bad");
    ws_bad
        .send(Message::Text(auth_frame_json(&tampered).into()))
        .await
        .expect("send tampered auth");
    assert!(matches!(
        read_ws_frame(&mut ws_bad).await,
        WsServerFrame::Error { ref code, .. } if code == "unauthorized"
    ));
    expect_close_code(&mut ws_bad, WS_CLOSE_UNAUTHORIZED).await;
    assert_eq!(inner.pqc_verify_count(), 3);
}

fn ws_request_with_origin(
    ws_url: &str,
    origin: Option<&str>,
) -> tokio_tungstenite::tungstenite::handshake::client::Request {
    let mut req = ws_url.into_client_request().expect("ws client request");
    if let Some(origin_val) = origin {
        req.headers_mut().insert(
            header::ORIGIN,
            axum::http::HeaderValue::from_str(origin_val).expect("origin header"),
        );
    }
    req
}

#[tokio::test]
async fn websocket_validates_origin_header_before_upgrade() {
    let srv = spawn_test_server_with_hub_and_origins(
        EventHub::new(),
        vec!["http://127.0.0.1:5173".to_owned()],
    )
    .await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    // 1. Disallowed cross-origin Origin must be rejected with HTTP 403 before acquiring any permit.
    for bad_origin in [
        "https://untrusted.example",
        "null",
        "http://127.0.0.1:9999",
        "https://untrusted.example/path",
    ] {
        let err = connect_async(ws_request_with_origin(&srv.ws_url, Some(bad_origin)))
            .await
            .expect_err("disallowed origin must be rejected");
        match err {
            WsError::Http(resp) => assert_eq!(
                resp.status(),
                StatusCode::FORBIDDEN,
                "expected 403 for origin {bad_origin}"
            ),
            other => panic!("expected HTTP 403 for origin {bad_origin}, got {other:?}"),
        }
    }
    assert_eq!(srv.events.active_pre_auth_connections(), 0);
    assert_eq!(srv.events.active_connections(), 0);

    // 2. Same-origin HTTP and HTTPS (reverse-proxy TLS termination) upgrade with HTTP 101.
    for same_origin in [
        format!("http://{}", srv.addr),
        format!("https://{}", srv.addr),
    ] {
        let (mut ws, resp) = connect_async(ws_request_with_origin(&srv.ws_url, Some(&same_origin)))
            .await
            .expect("same-origin upgrade must succeed");
        assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
        ws.send(Message::Text(auth_frame_json(&viewer_token).into()))
            .await
            .expect("send auth");
        assert!(matches!(
            read_ws_frame(&mut ws).await,
            WsServerFrame::Authenticated { user_id, .. } if user_id == srv.viewer_id
        ));
        let _ = ws.close(None).await;
    }

    // 3. Explicit allow-listed Origin (--cors-origin) upgrades with HTTP 101.
    let (mut allowlisted_ws, resp) = connect_async(ws_request_with_origin(
        &srv.ws_url,
        Some("http://127.0.0.1:5173"),
    ))
    .await
    .expect("allow-listed origin upgrade must succeed");
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    allowlisted_ws
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut allowlisted_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == srv.viewer_id
    ));
    let _ = allowlisted_ws.close(None).await;

    // 4. Non-browser client omitting Origin upgrades with HTTP 101.
    let (mut no_origin_ws, resp) = connect_async(ws_request_with_origin(&srv.ws_url, None))
        .await
        .expect("missing origin upgrade must succeed");
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    let _ = no_origin_ws.close(None).await;
}

#[tokio::test]
async fn websocket_isolates_pre_auth_slots_from_authenticated_pool_and_enforces_per_user_cap() {
    let hub = EventHub::new()
        .with_max_connections(3)
        .with_max_pre_auth_connections(2)
        .with_max_connections_per_user(2);
    let srv = spawn_test_server_with_hub(hub).await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;
    let admin_token = login(&srv.app, "ws.admin", "admin-pass-123").await;

    // Saturate the 2 pre-auth handshake slots with idle unauthenticated connections.
    let (idle_1, _) = connect_async(&srv.ws_url).await.expect("idle 1");
    let (mut idle_2, _) = connect_async(&srv.ws_url).await.expect("idle 2");
    assert_eq!(srv.events.active_pre_auth_connections(), 2);
    assert_eq!(srv.events.active_connections(), 0);

    // Excess unauthenticated handshake is shed with HTTP 429 without touching authenticated slots.
    let overflow_err = connect_async(&srv.ws_url)
        .await
        .expect_err("3rd pre-auth handshake must hit 429");
    match overflow_err {
        WsError::Http(resp) => assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS),
        other => panic!("expected HTTP 429 on pre-auth cap, got {other:?}"),
    }
    assert_eq!(srv.events.active_connections(), 0);

    // Release one pre-auth slot while keeping `idle_1` open in pre-auth.
    let _ = idle_2.close(None).await;
    drop(idle_2);
    timeout(Duration::from_secs(2), async {
        while srv.events.active_pre_auth_connections() > 1 {
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("idle_2 pre-auth permit released");

    // Authenticated connections promote into the isolated 3-slot authenticated pool and release
    // their pre-auth permit immediately, so all 3 authenticated sockets succeed while `idle_1`
    // remains unauthenticated.
    let (mut viewer_ws_1, _) = connect_async(&srv.ws_url).await.expect("viewer 1");
    viewer_ws_1
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("auth viewer 1");
    assert!(matches!(
        read_ws_frame(&mut viewer_ws_1).await,
        WsServerFrame::Authenticated { .. }
    ));

    let (mut viewer_ws_2, _) = connect_async(&srv.ws_url).await.expect("viewer 2");
    viewer_ws_2
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("auth viewer 2");
    assert!(matches!(
        read_ws_frame(&mut viewer_ws_2).await,
        WsServerFrame::Authenticated { .. }
    ));

    let (mut admin_ws_1, _) = connect_async(&srv.ws_url).await.expect("admin 1");
    admin_ws_1
        .send(Message::Text(auth_frame_json(&admin_token).into()))
        .await
        .expect("auth admin 1");
    assert!(matches!(
        read_ws_frame(&mut admin_ws_1).await,
        WsServerFrame::Authenticated { .. }
    ));

    assert_eq!(srv.events.active_pre_auth_connections(), 1);
    assert_eq!(srv.events.active_connections(), 3);
    assert_eq!(srv.events.active_connections_for_user(srv.viewer_id), 2);
    assert_eq!(srv.events.active_connections_for_user(srv.admin_id), 1);

    // Free one global authenticated slot so upgrade succeeds, then verify per-user cap (2) rejects
    // a 3rd concurrent socket for `ws.viewer` with `too_many_requests` + Close(1013).
    let _ = admin_ws_1.close(None).await;
    drop(admin_ws_1);
    timeout(Duration::from_secs(2), async {
        while srv.events.active_connections() > 2 {
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("admin_ws_1 authenticated slot released");

    let (mut viewer_ws_3, _) = connect_async(&srv.ws_url).await.expect("viewer 3 upgrade");
    viewer_ws_3
        .send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("auth viewer 3");
    assert!(matches!(
        read_ws_frame(&mut viewer_ws_3).await,
        WsServerFrame::Error { ref code, .. } if code == "too_many_requests"
    ));
    expect_close_code(&mut viewer_ws_3, WS_CLOSE_TRY_AGAIN_LATER).await;

    assert_eq!(srv.events.active_connections(), 2);
    assert_eq!(srv.events.active_connections_for_user(srv.viewer_id), 2);
    assert_eq!(srv.events.active_pre_auth_connections(), 1);

    drop(idle_1);
    drop(viewer_ws_1);
    drop(viewer_ws_2);
}

async fn read_ws_text<S>(stream: &mut S) -> String
where
    S: futures::Stream<Item = Result<Message, WsError>> + Unpin,
{
    timeout(Duration::from_secs(3), async {
        while let Some(msg) = stream.next().await {
            match msg.expect("ws msg") {
                Message::Text(text) => return text.to_string(),
                Message::Ping(_) | Message::Pong(_) => continue,
                other => panic!("unexpected ws frame before text: {other:?}"),
            }
        }
        panic!("ws stream closed unexpectedly");
    })
    .await
    .expect("timed out waiting for ws text frame")
}

#[tokio::test]
async fn websocket_fanout_delivers_identical_preserialized_wire_json_to_subscribers() {
    let srv = spawn_test_server().await;
    let admin_token = login(&srv.app, "ws.admin", "admin-pass-123").await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    let (mut admin_ws, _) = connect_async(&srv.ws_url).await.expect("admin connect");
    let (mut viewer_ws_1, _) = connect_async(&srv.ws_url).await.expect("viewer 1 connect");
    let (mut viewer_ws_2, _) = connect_async(&srv.ws_url).await.expect("viewer 2 connect");

    for (ws, tok, expected_id) in [
        (&mut admin_ws, &admin_token, srv.admin_id),
        (&mut viewer_ws_1, &viewer_token, srv.viewer_id),
        (&mut viewer_ws_2, &viewer_token, srv.viewer_id),
    ] {
        ws.send(Message::Text(auth_frame_json(tok).into()))
            .await
            .expect("send auth");
        assert!(matches!(
            read_ws_frame(ws).await,
            WsServerFrame::Authenticated { user_id, .. } if user_id == expected_id
        ));
    }

    let published = srv.events.publish_in_workspace(
        Some(unbak_server::models::DEFAULT_WORKSPACE_ID),
        RealtimeEventDraft {
            kind: RealtimeEventKind::PolicyVersionSubmitted,
            actor_id: Some(srv.admin_id),
            actor_username: "ws.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "policy_version".to_owned(),
            resource_id: "pol-v42".to_owned(),
            parent_id: Some("pol-parent".to_owned()),
            route_context: None,
            summary: "Submitted policy version for review".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        },
    );
    let expected_json = serde_json::to_string(&WsServerFrame::Event { event: published })
        .expect("expected event JSON");

    let admin_raw = read_ws_text(&mut admin_ws).await;
    let viewer_1_raw = read_ws_text(&mut viewer_ws_1).await;
    let viewer_2_raw = read_ws_text(&mut viewer_ws_2).await;

    assert_eq!(admin_raw, expected_json);
    assert_eq!(viewer_1_raw, expected_json);
    assert_eq!(viewer_2_raw, expected_json);
}

#[tokio::test]
async fn websocket_ping_resets_recheck_interval_without_overlapping_ticks() {
    let hub = EventHub::new().with_auth_recheck_interval(Duration::from_millis(350));
    let srv = spawn_test_server_with_hub(hub).await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    let (mut ws, _) = connect_async(&srv.ws_url).await.expect("connect");
    ws.send(Message::Text(auth_frame_json(&viewer_token).into()))
        .await
        .expect("send auth");
    assert!(matches!(
        read_ws_frame(&mut ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == srv.viewer_id
    ));

    let auth_before_pings = srv.store.token_auth_count();
    let pqc_before_pings = srv.store.pqc_verify_count();
    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("ping json");

    // Send 4 pings spaced 100ms apart (400ms total > 350ms auth_recheck_interval, leaving 250ms
    // jitter slack per ping under CI load). If recheck_interval were not reset on Ping, at least
    // one overlapping server tick would fire.
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        ws.send(Message::Text(ping_json.clone().into()))
            .await
            .expect("send ping");
        assert!(matches!(read_ws_frame(&mut ws).await, WsServerFrame::Pong));
    }

    assert_eq!(
        srv.store.token_auth_count() - auth_before_pings,
        4,
        "expected exactly one authenticate_token per ping and zero overlapping recheck ticks"
    );
    assert_eq!(srv.store.pqc_verify_count(), pqc_before_pings);

    // Once the socket goes silent past auth_recheck_interval, the periodic recheck still fires.
    let auth_before_silent = srv.store.token_auth_count();
    timeout(Duration::from_secs(3), async {
        while srv.store.token_auth_count() == auth_before_silent {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("silent socket should still trigger periodic recheck_interval");
    assert_eq!(srv.store.pqc_verify_count(), pqc_before_pings);
}

#[tokio::test]
async fn websocket_role_events_target_only_assigned_users_and_skip_metadata_or_delete() {
    let srv = spawn_test_server().await;
    let admin_token = login(&srv.app, "ws.admin", "admin-pass-123").await;
    let viewer_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    // Create a custom role and a second user assigned to that custom role.
    let (status, created_role) = http_json(
        &srv.app,
        Method::POST,
        "/api/roles",
        Some(&admin_token),
        Some(json!({
            "name": "custom_analyst",
            "display_name": "Custom Analyst",
            "description": "Synthetic analyst role",
            "permissions": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let role_id = created_role["id"].as_str().expect("role id").to_owned();

    let (status, created_user) = http_json(
        &srv.app,
        Method::POST,
        "/api/users",
        Some(&admin_token),
        Some(json!({
            "username": "ws.analyst",
            "display_name": "WS Analyst",
            "password": "analyst-pass-123",
            "roles": ["custom_analyst"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let analyst_id: Uuid = created_user["id"]
        .as_str()
        .expect("analyst id")
        .parse()
        .expect("uuid");
    let analyst_token = login(&srv.app, "ws.analyst", "analyst-pass-123").await;

    // Create a second unassigned custom role to verify RoleDeleted targeting.
    let (status, unused_role) = http_json(
        &srv.app,
        Method::POST,
        "/api/roles",
        Some(&admin_token),
        Some(json!({
            "name": "unused_temp_role",
            "display_name": "Unused Temp Role",
            "description": "Disposable synthetic role",
            "permissions": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let unused_role_id = unused_role["id"]
        .as_str()
        .expect("unused role id")
        .to_owned();

    // Connect 3 WebSocket clients: admin, unaffected viewer, and affected analyst.
    let (mut admin_ws, _) = connect_async(&srv.ws_url).await.expect("admin connect");
    let (mut viewer_ws, _) = connect_async(&srv.ws_url).await.expect("viewer connect");
    let (mut analyst_ws, _) = connect_async(&srv.ws_url).await.expect("analyst connect");
    for (ws, tok, uid) in [
        (&mut admin_ws, &admin_token, srv.admin_id),
        (&mut viewer_ws, &viewer_token, srv.viewer_id),
        (&mut analyst_ws, &analyst_token, analyst_id),
    ] {
        ws.send(Message::Text(auth_frame_json(tok).into()))
            .await
            .expect("send auth");
        assert!(matches!(
            read_ws_frame(ws).await,
            WsServerFrame::Authenticated { user_id, .. } if user_id == uid
        ));
    }

    let mut raw_events = srv.events.subscribe();
    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("ping json");

    // 1. Metadata-only role update emits affected_user_ids: Some([]) and triggers 0 WS revalidations.
    let auth_before = srv.store.token_auth_count();
    let pqc_before = srv.store.pqc_verify_count();
    let (status, _) = http_json(
        &srv.app,
        Method::PATCH,
        &format!("/api/roles/{role_id}"),
        Some(&admin_token),
        Some(json!({ "display_name": "Custom Analyst Renamed" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let meta_ev = raw_events.recv().await.expect("role metadata event");
    assert_eq!(meta_ev.event.kind, RealtimeEventKind::RoleUpdated);
    assert_eq!(meta_ev.event.affected_user_ids, Some(Vec::new()));
    // Admin receives the RoleUpdated event frame; synchronize all sockets via Ping/Pong.
    assert!(matches!(
        read_ws_frame(&mut admin_ws).await,
        WsServerFrame::Event { ref event } if event.kind == RealtimeEventKind::RoleUpdated
    ));
    // Only the single HTTP PATCH request authenticated a token (1 token_auth, 1 pqc_verify); 0 WS revalidations.
    assert_eq!(srv.store.token_auth_count() - auth_before, 1);
    assert_eq!(srv.store.pqc_verify_count() - pqc_before, 1);

    // 2. Permission-expanding role update targets ONLY analyst_id and sends ProfileUpdated.
    let auth_before = srv.store.token_auth_count();
    let pqc_before = srv.store.pqc_verify_count();
    let (status, _) = http_json(
        &srv.app,
        Method::PATCH,
        &format!("/api/roles/{role_id}"),
        Some(&admin_token),
        Some(json!({ "permissions": ["catalog:read", "audit:read"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let expand_ev = raw_events.recv().await.expect("role expand event");
    assert_eq!(expand_ev.event.kind, RealtimeEventKind::RoleUpdated);
    assert_eq!(expand_ev.event.affected_user_ids, Some(vec![analyst_id]));

    // Analyst receives ProfileUpdated with the newly granted permission, and does NOT receive
    // the instance-wide RoleUpdated event frame because analyst is not a platform admin.
    assert!(matches!(
        read_ws_frame(&mut analyst_ws).await,
        WsServerFrame::ProfileUpdated { ref user }
            if user.id == analyst_id && user.permissions.contains(&Permission::AuditRead)
    ));
    assert!(matches!(
        read_ws_frame(&mut admin_ws).await,
        WsServerFrame::Event { ref event } if event.kind == RealtimeEventKind::RoleUpdated
    ));
    // 1 HTTP PATCH auth + 1 analyst WS revalidation = 2 token_auths (NOT 4); 1 PQC verify (HTTP only, 0 WS).
    assert_eq!(srv.store.token_auth_count() - auth_before, 2);
    assert_eq!(srv.store.pqc_verify_count() - pqc_before, 1);

    analyst_ws
        .send(Message::Text(ping_json.clone().into()))
        .await
        .expect("send analyst ping");
    assert!(
        matches!(read_ws_frame(&mut analyst_ws).await, WsServerFrame::Pong),
        "non-platform-admin analyst must not receive RoleUpdated even with audit:read"
    );

    // 3. Permission-shrinking role update revokes ONLY analyst_ws; viewer_ws stays open and healthy.
    let (status, _) = http_json(
        &srv.app,
        Method::PATCH,
        &format!("/api/roles/{role_id}"),
        Some(&admin_token),
        Some(json!({ "permissions": ["catalog:read"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let shrink_ev = raw_events.recv().await.expect("role shrink event");
    assert_eq!(shrink_ev.event.kind, RealtimeEventKind::RoleUpdated);
    assert_eq!(shrink_ev.event.affected_user_ids, Some(vec![analyst_id]));

    assert!(matches!(
        read_ws_frame(&mut analyst_ws).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut analyst_ws, WS_CLOSE_UNAUTHORIZED).await;
    assert!(matches!(
        read_ws_frame(&mut admin_ws).await,
        WsServerFrame::Event { ref event } if event.kind == RealtimeEventKind::RoleUpdated
    ));

    // Unaffected viewer socket remains open.
    viewer_ws
        .send(Message::Text(ping_json.into()))
        .await
        .expect("viewer ping");
    assert!(matches!(
        read_ws_frame(&mut viewer_ws).await,
        WsServerFrame::Pong
    ));

    // 4. Role deletion emits affected_user_ids: Some([]) and triggers 0 WS revalidations.
    let auth_before = srv.store.token_auth_count();
    let pqc_before = srv.store.pqc_verify_count();
    let (status, _) = http_json(
        &srv.app,
        Method::DELETE,
        &format!("/api/roles/{unused_role_id}"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let del_ev = raw_events.recv().await.expect("role deleted event");
    assert_eq!(del_ev.event.kind, RealtimeEventKind::RoleDeleted);
    assert_eq!(del_ev.event.affected_user_ids, Some(Vec::new()));
    assert!(matches!(
        read_ws_frame(&mut admin_ws).await,
        WsServerFrame::Event { ref event } if event.kind == RealtimeEventKind::RoleDeleted
    ));
    // 1 HTTP DELETE auth + 0 WS revalidations.
    assert_eq!(srv.store.token_auth_count() - auth_before, 1);
    assert_eq!(srv.store.pqc_verify_count() - pqc_before, 1);
}

#[tokio::test]
async fn ws_revalidation_and_role_update_burst_1024_connections_uses_hash_lookups() {
    use jiff::{SignedDuration, Timestamp};

    const TOTAL_CONNECTIONS: usize = 1024;
    const AFFECTED_ROLE_HOLDERS: usize = 8;

    let store = InMemoryStore::new();
    let user = store
        .create_user(NewUser {
            username: "bench.viewer".to_owned(),
            display_name: "Bench Viewer".to_owned(),
            password_hash: hash_password(&secret_string("bench-pass-123")).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create user");

    let expires = Timestamp::now() + SignedDuration::from_hours(1);
    let token = store
        .mint_pqc_session_token_with_metadata(
            user.id,
            "bench-token",
            expires,
            unbak_server::store::SessionClientMetadata::default(),
        )
        .await
        .expect("mint token");
    let raw = token.expose_secret().as_str().to_owned();
    let token_hash = hash_bearer_token(&token);

    // Initial handshake runs full ML-DSA-65 bearer verification once.
    let pqc_handshake_start = store.pqc_verify_count();
    let auth_handshake_start = store.token_auth_count();
    let _ = authenticate_bearer_token(&store, &raw, 0)
        .await
        .expect("initial bearer auth");
    assert_eq!(store.pqc_verify_count() - pqc_handshake_start, 1);
    assert_eq!(store.token_auth_count() - auth_handshake_start, 1);

    // Steady-state 1,024 idle revalidations: O(1) token-hash lookups with zero ML-DSA-65 verifies.
    let pqc_after_idle_start = store.pqc_verify_count();
    let auth_after_idle_start = store.token_auth_count();
    for _ in 0..TOTAL_CONNECTIONS {
        let _ = authenticate_token_hash(&store, &token_hash, 0, false)
            .await
            .expect("hash auth");
    }
    assert_eq!(store.pqc_verify_count() - pqc_after_idle_start, 0);
    assert_eq!(
        store.token_auth_count() - auth_after_idle_start,
        TOTAL_CONNECTIONS
    );

    // Targeted role-update burst: O(A) hash-only revalidations for affected role holders only.
    let pqc_after_role_start = store.pqc_verify_count();
    let auth_after_role_start = store.token_auth_count();
    for _ in 0..AFFECTED_ROLE_HOLDERS {
        let _ = authenticate_token_hash(&store, &token_hash, 0, false)
            .await
            .expect("targeted role hash auth");
    }
    assert_eq!(store.pqc_verify_count() - pqc_after_role_start, 0);
    assert_eq!(
        store.token_auth_count() - auth_after_role_start,
        AFFECTED_ROLE_HOLDERS
    );
}

#[tokio::test]
async fn self_service_password_change_revokes_sibling_ws_and_rotated_token_connects_cleanly() {
    let srv = spawn_test_server().await;

    // Sign in as viewer from two separate sessions (active tab + sibling tab).
    let active_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;
    let sibling_token = login(&srv.app, "ws.viewer", "viewer-pass-123").await;
    let admin_token = login(&srv.app, "ws.admin", "admin-pass-123").await;

    // Connect sibling viewer WS and an unrelated admin WS.
    let (mut sibling_ws, _) = connect_async(&srv.ws_url).await.expect("sibling connect");
    sibling_ws
        .send(Message::Text(auth_frame_json(&sibling_token).into()))
        .await
        .expect("sibling auth");
    assert!(matches!(
        read_ws_frame(&mut sibling_ws).await,
        WsServerFrame::Authenticated { .. }
    ));

    let (mut admin_ws, _) = connect_async(&srv.ws_url).await.expect("admin connect");
    admin_ws
        .send(Message::Text(auth_frame_json(&admin_token).into()))
        .await
        .expect("admin auth");
    assert!(matches!(
        read_ws_frame(&mut admin_ws).await,
        WsServerFrame::Authenticated { .. }
    ));

    // Rotate password from active session via POST /api/auth/change-password.
    let (status, body) = http_json(
        &srv.app,
        Method::POST,
        "/api/auth/change-password",
        Some(&active_token),
        Some(json!({
            "current_password": "viewer-pass-123",
            "new_password": "viewer-pass-rotated-456"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "change-password failed: {body}");
    let rotated_token = body["access_token"]
        .as_str()
        .expect("rotated access_token")
        .to_owned();

    // Sibling viewer WS must immediately receive SessionRevoked and close with 4401.
    assert!(matches!(
        read_ws_frame(&mut sibling_ws).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut sibling_ws, WS_CLOSE_UNAUTHORIZED).await;

    // Unrelated admin WS stays open and responds to Ping.
    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("ping json");
    admin_ws
        .send(Message::Text(ping_json.clone().into()))
        .await
        .expect("admin ping");
    let admin_reply = read_ws_frame(&mut admin_ws).await;
    assert!(
        matches!(
            admin_reply,
            WsServerFrame::Pong | WsServerFrame::Event { .. }
        ),
        "unexpected admin reply: {admin_reply:?}"
    );

    // Rotated token authenticates a fresh WS connection cleanly.
    let (mut rotated_ws, _) = connect_async(&srv.ws_url).await.expect("rotated connect");
    rotated_ws
        .send(Message::Text(auth_frame_json(&rotated_token).into()))
        .await
        .expect("rotated auth");
    assert!(matches!(
        read_ws_frame(&mut rotated_ws).await,
        WsServerFrame::Authenticated { .. }
    ));
    rotated_ws
        .send(Message::Text(ping_json.into()))
        .await
        .expect("rotated ping");
    assert!(matches!(
        read_ws_frame(&mut rotated_ws).await,
        WsServerFrame::Pong
    ));

    srv.events.shutdown_token().cancel();
    let _ = srv.serve_handle.await;
}

#[tokio::test]
async fn self_service_logout_immediately_disconnects_logged_out_ws_and_keeps_sibling_open() {
    let srv = spawn_test_server().await;

    let session_a = login(&srv.app, "ws.viewer", "viewer-pass-123").await;
    let session_b = login(&srv.app, "ws.viewer", "viewer-pass-123").await;

    let (mut ws_a, _) = connect_async(&srv.ws_url).await.expect("connect ws_a");
    ws_a.send(Message::Text(auth_frame_json(&session_a).into()))
        .await
        .expect("auth ws_a");
    assert!(matches!(
        read_ws_frame(&mut ws_a).await,
        WsServerFrame::Authenticated { .. }
    ));

    let (mut ws_b, _) = connect_async(&srv.ws_url).await.expect("connect ws_b");
    ws_b.send(Message::Text(auth_frame_json(&session_b).into()))
        .await
        .expect("auth ws_b");
    assert!(matches!(
        read_ws_frame(&mut ws_b).await,
        WsServerFrame::Authenticated { .. }
    ));

    // Sign out session_a -> only ws_a closes immediately with SessionRevoked + 4401.
    let (status, _) = http_json(
        &srv.app,
        Method::POST,
        "/api/auth/logout",
        Some(&session_a),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    assert!(matches!(
        read_ws_frame(&mut ws_a).await,
        WsServerFrame::SessionRevoked { .. }
    ));
    expect_close_code(&mut ws_a, WS_CLOSE_UNAUTHORIZED).await;

    // Sibling session_b WS remains open and answers Ping with Pong.
    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("ping json");
    ws_b.send(Message::Text(ping_json.into()))
        .await
        .expect("ping ws_b");
    assert!(matches!(
        read_ws_frame(&mut ws_b).await,
        WsServerFrame::Pong
    ));

    srv.events.shutdown_token().cancel();
    let _ = srv.serve_handle.await;
}

#[tokio::test]
async fn catalog_doc_classification_review_and_sample_unmask_emit_typed_route_context() {
    use unbak_core::{Sensitive, Zeroizing};
    use unbak_server::models::{ClassificationLabel, CreateConnectionRequest, UpsertDocRequest};
    use unbak_server::{NewClassificationSuggestion, RealtimeEventRouteContext};

    let srv = spawn_test_server().await;
    let steward_password = format!("steward-{}", Uuid::new_v4());
    let approver_password = format!("approver-{}", Uuid::new_v4());
    let steward = srv
        .store
        .create_user(NewUser {
            username: "ws.steward".to_owned(),
            display_name: "WS Steward".to_owned(),
            password_hash: hash_password(&secret_string(&steward_password)).expect("hash"),
            roles: vec![Role::DataSteward],
        })
        .await
        .expect("create steward");
    let approver = srv
        .store
        .create_user(NewUser {
            username: "ws.approver".to_owned(),
            display_name: "WS Approver".to_owned(),
            password_hash: hash_password(&secret_string(&approver_password)).expect("hash"),
            roles: vec![Role::Approver],
        })
        .await
        .expect("create approver");

    let steward_tok = login(&srv.app, "ws.steward", &steward_password).await;
    let approver_tok = login(&srv.app, "ws.approver", &approver_password).await;

    let admin_actor = AuthUser::interactive(
        srv.store
            .get_user(srv.admin_id)
            .await
            .expect("admin profile"),
    );
    let conn = srv
        .store
        .create_connection(
            &admin_actor,
            CreateConnectionRequest {
                name: "route-ctx-source".to_owned(),
                kind: "mssql-bak".to_owned(),
                config: json!({ "bucket": "s3://synthetic-route-ctx" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("create connection");
    let snapshot = srv
        .store
        .register_snapshot(
            conn.id,
            "nightly-route-ctx.bak".to_owned(),
            Some("SyntheticClinical".to_owned()),
            None,
            Vec::new(),
        )
        .await
        .expect("register snapshot");
    let column_id = Uuid::new_v4();
    let synthetic_canary_sample = "SYNTHETIC-SAMPLE-999-00-1234";
    let suggestion = srv
        .store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snapshot.id,
            column_id,
            table_ref: "dbo.Patients".to_owned(),
            column_name: "ssn".to_owned(),
            suggested_label: ClassificationLabel::PhiDirect,
            detector: "hipaa18.ssn_regex".to_owned(),
            score: 0.99,
            match_rate: Some(0.95),
            masked_samples: vec!["***-**-1234".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec![
                synthetic_canary_sample.to_owned(),
            ])),
        })
        .await
        .expect("register suggestion");

    let _ = (steward.id, approver.id);
    let mut rx = srv.events.subscribe();

    // 1. upsert_doc emits CatalogDocUpdated with route_context.table = saved.object_ref
    //    while preserving resource_id = doc.id and parent_id = saved.object_ref.
    let doc_req = UpsertDocRequest {
        object_kind: unbak_server::models::DocObjectKind::Table,
        object_ref: "dbo.Patients".to_owned(),
        description: "Synthetic patient demographics table".to_owned(),
        tags: vec!["clinical".to_owned()],
        owner: Some("steward".to_owned()),
    };
    let (doc_status, doc_body) = http_json(
        &srv.app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&steward_tok),
        Some(serde_json::to_value(doc_req).expect("doc req json")),
    )
    .await;
    assert_eq!(doc_status, StatusCode::OK, "upsert_doc failed: {doc_body}");
    let doc_id = doc_body["id"].as_str().expect("doc id").to_owned();
    let doc_ev = rx.try_recv().expect("doc event").event.clone();
    assert_eq!(doc_ev.kind, RealtimeEventKind::CatalogDocUpdated);
    assert_eq!(doc_ev.resource_id, doc_id);
    assert_eq!(doc_ev.parent_id.as_deref(), Some("dbo.Patients"));
    assert_eq!(
        doc_ev.route_context,
        Some(RealtimeEventRouteContext {
            connection_id: None,
            snapshot_id: None,
            table: Some("dbo.Patients".to_owned()),
            column: None,
            ..Default::default()
        })
    );

    // 2. review_classification emits ClassificationReviewed with resolved connection_id + snapshot_id
    //    while preserving parent_id = column_id.
    let (review_status, review_body) = http_json(
        &srv.app,
        Method::POST,
        &format!("/api/classifications/{}/review", suggestion.id),
        Some(&steward_tok),
        Some(json!({ "decision": "accept", "rationale": "Confirmed synthetic PHI" })),
    )
    .await;
    assert_eq!(
        review_status,
        StatusCode::OK,
        "review_classification failed: {review_body}"
    );
    let review_ev = rx.try_recv().expect("review event").event.clone();
    assert_eq!(review_ev.kind, RealtimeEventKind::ClassificationReviewed);
    assert_eq!(
        review_ev.parent_id.as_deref(),
        Some(column_id.to_string().as_str())
    );
    assert_eq!(
        review_ev.route_context,
        Some(RealtimeEventRouteContext {
            connection_id: Some(conn.id),
            snapshot_id: Some(snapshot.id),
            table: None,
            column: None,
            ..Default::default()
        })
    );

    // 3. unmask_sample emits SampleUnmasked with resolved connection_id + snapshot_id
    //    and NEVER includes raw sample values in the serialized frame.
    let (unmask_status, unmask_body) = http_json(
        &srv.app,
        Method::POST,
        &format!("/api/samples/{}/unmask", suggestion.id),
        Some(&approver_tok),
        Some(json!({ "reason": "Verify synthetic classifier accuracy" })),
    )
    .await;
    assert_eq!(
        unmask_status,
        StatusCode::OK,
        "unmask_sample failed: {unmask_body}"
    );
    let unmask_broadcast = rx.try_recv().expect("unmask event");
    assert_eq!(
        unmask_broadcast.event.kind,
        RealtimeEventKind::SampleUnmasked
    );
    assert_eq!(
        unmask_broadcast.event.route_context,
        Some(RealtimeEventRouteContext {
            connection_id: Some(conn.id),
            snapshot_id: Some(snapshot.id),
            table: None,
            column: None,
            ..Default::default()
        })
    );
    let frame_json = unmask_broadcast
        .frame_json
        .as_deref()
        .expect("pre-serialized frame json");
    assert!(
        !frame_json.contains(synthetic_canary_sample),
        "raw sample leaked into realtime event frame"
    );

    srv.events.shutdown_token().cancel();
    let _ = srv.serve_handle.await;
}

#[tokio::test]
async fn websocket_isolates_workspace_scoped_events_across_workspaces() {
    let srv = spawn_test_server().await;
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    srv.store
        .create_user(NewUser {
            username: "ws.iso.admin".to_owned(),
            display_name: "WS Iso Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create iso admin");
    let admin_token = login(&srv.app, "ws.iso.admin", &admin_pw).await;

    // Create Workspace A and Workspace B as platform admin.
    let (st_a, ws_a) = http_json(
        &srv.app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        Some(json!({
            "slug": "ws-alpha",
            "display_name": "Workspace Alpha",
            "description": "Synthetic tenant A"
        })),
    )
    .await;
    assert_eq!(st_a, StatusCode::CREATED, "create ws_a failed: {ws_a}");
    let ws_a_id: Uuid = serde_json::from_value(ws_a["id"].clone()).expect("ws_a id");

    let (st_b, ws_b) = http_json(
        &srv.app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        Some(json!({
            "slug": "ws-beta",
            "display_name": "Workspace Beta",
            "description": "Synthetic tenant B"
        })),
    )
    .await;
    assert_eq!(st_b, StatusCode::CREATED, "create ws_b failed: {ws_b}");
    let ws_b_id: Uuid = serde_json::from_value(ws_b["id"].clone()).expect("ws_b id");

    // Create a non-admin operator assigned to Workspace B only.
    let op_pw = format!("Pw-{}!", Uuid::new_v4());
    let op_user = srv
        .store
        .create_user(NewUser {
            username: "ws.beta.operator".to_owned(),
            display_name: "Beta Operator".to_owned(),
            password_hash: hash_password(&secret_string(&op_pw)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("create operator");

    let (bind_st, bind_body) = http_json(
        &srv.app,
        Method::PUT,
        &format!("/api/workspaces/{ws_b_id}/members/{}", op_user.id),
        Some(&admin_token),
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(bind_st, StatusCode::OK, "bind operator failed: {bind_body}");

    let op_token = login(&srv.app, "ws.beta.operator", &op_pw).await;

    // Connect the Workspace B operator to GET /api/events/ws scoped to ws_b_id.
    let (mut ws_b_client, _) = connect_async(&srv.ws_url).await.expect("connect ws_b");
    let ws_b_auth = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&op_token),
        workspace_id: Some(ws_b_id.to_string()),
    })
    .expect("serialize ws_b auth");
    ws_b_client
        .send(Message::Text(ws_b_auth.into()))
        .await
        .expect("send ws_b auth");
    assert!(matches!(
        read_ws_frame(&mut ws_b_client).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == op_user.id
    ));

    // Create a notification channel in Workspace A using X-Unbak-Workspace: <ws_a_id>.
    let create_a_req = Request::builder()
        .method(Method::POST)
        .uri("/api/notifications/channels")
        .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("X-Unbak-Workspace", ws_a_id.to_string())
        .body(Body::from(
            json!({
                "name": "ws-alpha-canary-channel",
                "kind": "email",
                "recipients": ["alerts@example.com"],
                "events": ["run_failed"]
            })
            .to_string(),
        ))
        .expect("build ws_a channel request");
    let create_a_resp = srv
        .app
        .clone()
        .oneshot(create_a_req)
        .await
        .expect("oneshot");
    assert_eq!(create_a_resp.status(), StatusCode::CREATED);

    // Also emit an unscoped workspace-scoped event (workspace_id: None) to verify fail-closed filtering.
    srv.events.publish_in_workspace(
        None,
        RealtimeEventDraft {
            kind: RealtimeEventKind::RunStarted,
            actor_id: None,
            actor_username: "system:scheduler".to_owned(),
            actor_role: "system:scheduler".to_owned(),
            resource_kind: "run".to_owned(),
            resource_id: Uuid::new_v4().to_string(),
            parent_id: None,
            route_context: None,
            summary: "Unscoped run started should fail closed".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        },
    );

    // Send a Ping fence; if any Workspace A or unscoped event leaked, it would arrive before Pong.
    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("serialize ping");
    ws_b_client
        .send(Message::Text(ping_json.into()))
        .await
        .expect("send ping");
    assert!(
        matches!(read_ws_frame(&mut ws_b_client).await, WsServerFrame::Pong),
        "Workspace B operator must not receive Workspace A or unscoped events"
    );

    // Now create a notification channel in Workspace B; Workspace B operator MUST receive it.
    let create_b_req = Request::builder()
        .method(Method::POST)
        .uri("/api/notifications/channels")
        .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("X-Unbak-Workspace", ws_b_id.to_string())
        .body(Body::from(
            json!({
                "name": "ws-beta-channel",
                "kind": "email",
                "recipients": ["beta-alerts@example.com"],
                "events": ["run_failed"]
            })
            .to_string(),
        ))
        .expect("build ws_b channel request");
    let create_b_resp = srv
        .app
        .clone()
        .oneshot(create_b_req)
        .await
        .expect("oneshot");
    assert_eq!(create_b_resp.status(), StatusCode::CREATED);

    match read_ws_frame(&mut ws_b_client).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::NotificationChannelCreated);
            assert_eq!(event.workspace_id, Some(ws_b_id));
        }
        other => panic!("expected Workspace B NotificationChannelCreated event, got {other:?}"),
    }

    // Explicitly global events still reach Workspace B subscribers.
    srv.events.publish_global(RealtimeEventDraft {
        kind: RealtimeEventKind::WorkerFleetUpdated,
        actor_id: None,
        actor_username: "system:worker-registry".to_owned(),
        actor_role: "system:worker-registry".to_owned(),
        resource_kind: "worker".to_owned(),
        resource_id: "worker-01".to_owned(),
        parent_id: None,
        route_context: None,
        summary: "Worker \"worker-01\" is online".to_owned(),
        affected_user_ids: None,
        severity: EventSeverity::Success,
    });
    match read_ws_frame(&mut ws_b_client).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::WorkerFleetUpdated);
            assert_eq!(event.workspace_id, None);
        }
        other => panic!("expected global WorkerFleetUpdated event, got {other:?}"),
    }

    srv.events.shutdown_token().cancel();
    let _ = srv.serve_handle.await;
}

#[tokio::test]
async fn websocket_blocks_identity_events_for_non_platform_workspace_admin() {
    let srv = spawn_test_server().await;
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    srv.store
        .create_user(NewUser {
            username: "ws.id.platform.admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create platform admin");
    let platform_admin_token = login(&srv.app, "ws.id.platform.admin", &admin_pw).await;

    // 1. Create workspace tenant-a and user ws_admin_a (base role: viewer), then assign workspace admin role.
    let (st_ws, ws_a) = http_json(
        &srv.app,
        Method::POST,
        "/api/workspaces",
        Some(&platform_admin_token),
        Some(json!({
            "slug": "tenant-a",
            "display_name": "Tenant A",
            "description": "Synthetic tenant A"
        })),
    )
    .await;
    assert_eq!(st_ws, StatusCode::CREATED, "create tenant-a failed: {ws_a}");
    let ws_a_id: Uuid = serde_json::from_value(ws_a["id"].clone()).expect("ws_a id");

    let ws_admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let ws_admin_user = srv
        .store
        .create_user(NewUser {
            username: "ws.admin.a".to_owned(),
            display_name: "Workspace Admin A".to_owned(),
            password_hash: hash_password(&secret_string(&ws_admin_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create ws_admin_a");

    let (bind_st, bind_body) = http_json(
        &srv.app,
        Method::PUT,
        &format!("/api/workspaces/{ws_a_id}/members/{}", ws_admin_user.id),
        Some(&platform_admin_token),
        Some(json!({ "roles": ["admin"] })),
    )
    .await;
    assert_eq!(
        bind_st,
        StatusCode::OK,
        "bind ws_admin_a failed: {bind_body}"
    );
    let ws_admin_token = login(&srv.app, "ws.admin.a", &ws_admin_pw).await;

    // 2. Confirm GET /api/users with X-Unbak-Workspace: ws_a_id returns 403 for ws_admin_a.
    let list_users_req = Request::builder()
        .method(Method::GET)
        .uri("/api/users")
        .header(header::AUTHORIZATION, format!("Bearer {ws_admin_token}"))
        .header("X-Unbak-Workspace", ws_a_id.to_string())
        .body(Body::empty())
        .expect("build list users request");
    let list_users_resp = srv
        .app
        .clone()
        .oneshot(list_users_req)
        .await
        .expect("oneshot");
    assert_eq!(list_users_resp.status(), StatusCode::FORBIDDEN);

    // 3. Connect ws_admin_a and platform_admin to /api/events/ws scoped to ws_a_id.
    let (mut ws_admin_client, _) = connect_async(&srv.ws_url)
        .await
        .expect("connect ws_admin_a");
    let ws_admin_auth = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&ws_admin_token),
        workspace_id: Some(ws_a_id.to_string()),
    })
    .expect("serialize ws_admin_a auth");
    ws_admin_client
        .send(Message::Text(ws_admin_auth.into()))
        .await
        .expect("send ws_admin_a auth");
    assert!(matches!(
        read_ws_frame(&mut ws_admin_client).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == ws_admin_user.id
    ));

    let (mut platform_ws, _) = connect_async(&srv.ws_url)
        .await
        .expect("connect platform_admin");
    let platform_auth = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&platform_admin_token),
        workspace_id: Some(ws_a_id.to_string()),
    })
    .expect("serialize platform_admin auth");
    platform_ws
        .send(Message::Text(platform_auth.into()))
        .await
        .expect("send platform_admin auth");
    assert!(matches!(
        read_ws_frame(&mut platform_ws).await,
        WsServerFrame::Authenticated { .. }
    ));

    // 4. As platform_admin, POST /api/users to create other_tenant_user.
    let other_pw = format!("Pw-{}!", Uuid::new_v4());
    let (create_st, create_body) = http_json(
        &srv.app,
        Method::POST,
        "/api/users",
        Some(&platform_admin_token),
        Some(json!({
            "username": "other.tenant.user",
            "display_name": "Other Tenant User",
            "password": other_pw,
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(
        create_st,
        StatusCode::CREATED,
        "create other_tenant_user failed: {create_body}"
    );

    // 5. Platform admin receives user_created; ws_admin_a receives pong without any user_created frame.
    match read_ws_frame(&mut platform_ws).await {
        WsServerFrame::Event { event } => {
            assert_eq!(event.kind, RealtimeEventKind::UserCreated);
            assert_eq!(event.workspace_id, None);
        }
        other => panic!("expected UserCreated for platform_admin, got {other:?}"),
    }

    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("serialize ping");
    ws_admin_client
        .send(Message::Text(ping_json.into()))
        .await
        .expect("send ping");
    assert!(
        matches!(
            read_ws_frame(&mut ws_admin_client).await,
            WsServerFrame::Pong
        ),
        "workspace-only admin must not receive instance-wide user_created event"
    );

    srv.events.shutdown_token().cancel();
    let _ = srv.serve_handle.await;
}

#[tokio::test]
async fn websocket_workspace_denial_closes_with_4403_on_initial_auth_and_live_revalidation() {
    let srv = spawn_test_server().await;
    let admin_pw = format!("Admin-{}!", Uuid::new_v4());
    srv.store
        .create_user(NewUser {
            username: "ws.admin.ws4403".to_owned(),
            display_name: "WS Admin 4403".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create ws.admin.ws4403");
    let admin_token = login(&srv.app, "ws.admin.ws4403", &admin_pw).await;

    // Create three workspaces: ws-alpha, ws-beta, and ws-gamma.
    let create_ws = |slug: &'static str, name: &'static str| {
        let app = srv.app.clone();
        let tok = admin_token.clone();
        async move {
            let (st, body) = http_json(
                &app,
                Method::POST,
                "/api/workspaces",
                Some(&tok),
                Some(json!({
                    "slug": slug,
                    "display_name": name,
                    "description": name
                })),
            )
            .await;
            assert_eq!(st, StatusCode::CREATED, "create {slug}: {body}");
            body["id"].as_str().expect("ws id").to_owned()
        }
    };
    let ws_alpha = create_ws("ws-alpha", "Workspace Alpha").await;
    let ws_beta = create_ws("ws-beta", "Workspace Beta").await;
    let ws_gamma = create_ws("ws-gamma", "Workspace Gamma").await;

    // Create tenant user with access to ws-alpha and ws-beta only (not ws-gamma).
    let tenant_pw = format!("Pw-{}!", Uuid::new_v4());
    let tenant_user = srv
        .store
        .create_user(NewUser {
            username: "tenant.ws".to_owned(),
            display_name: "Tenant WS User".to_owned(),
            password_hash: hash_password(&secret_string(&tenant_pw)).expect("hash"),
            roles: vec![],
        })
        .await
        .expect("create tenant.ws");

    for ws_id in [&ws_alpha, &ws_beta] {
        let (st, body) = http_json(
            &srv.app,
            Method::PUT,
            &format!("/api/workspaces/{ws_id}/members/{}", tenant_user.id),
            Some(&admin_token),
            Some(json!({ "roles": ["viewer"] })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "bind {ws_id}: {body}");
    }
    let tenant_token = login(&srv.app, "tenant.ws", &tenant_pw).await;

    // 1. Initial auth targeting inaccessible ws-gamma -> Error { code: "workspace_forbidden" } + 4403.
    let (mut denied_ws, _) = connect_async(&srv.ws_url).await.expect("connect denied_ws");
    let denied_auth = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&tenant_token),
        workspace_id: Some(ws_gamma.clone()),
    })
    .expect("serialize denied auth");
    denied_ws
        .send(Message::Text(denied_auth.into()))
        .await
        .expect("send denied auth");
    match read_ws_frame(&mut denied_ws).await {
        WsServerFrame::Error { code, .. } => {
            assert_eq!(code, "workspace_forbidden");
        }
        other => panic!("expected workspace_forbidden error frame, got {other:?}"),
    }
    expect_close_code(&mut denied_ws, WS_CLOSE_WORKSPACE_FORBIDDEN).await;

    // Bearer token remains valid after 4403.
    let (st, list_body) = http_json(
        &srv.app,
        Method::GET,
        "/api/workspaces",
        Some(&tenant_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "session must survive 4403: {list_body}");

    // 2. Live revalidation when ws-alpha membership is revoked -> WorkspaceAccessRevoked + 4403.
    let (mut alpha_ws, _) = connect_async(&srv.ws_url).await.expect("connect alpha_ws");
    let alpha_auth = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&tenant_token),
        workspace_id: Some(ws_alpha.clone()),
    })
    .expect("serialize alpha auth");
    alpha_ws
        .send(Message::Text(alpha_auth.into()))
        .await
        .expect("send alpha auth");
    assert!(matches!(
        read_ws_frame(&mut alpha_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == tenant_user.id
    ));

    let (st, _) = http_json(
        &srv.app,
        Method::DELETE,
        &format!("/api/workspaces/{ws_alpha}/members/{}", tenant_user.id),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    match read_ws_frame(&mut alpha_ws).await {
        WsServerFrame::WorkspaceAccessRevoked { reason } => {
            assert!(
                reason.to_lowercase().contains("workspace"),
                "unexpected reason: {reason}"
            );
        }
        other => panic!("expected WorkspaceAccessRevoked frame, got {other:?}"),
    }
    expect_close_code(&mut alpha_ws, WS_CLOSE_WORKSPACE_FORBIDDEN).await;

    // 3. Live revalidation when ws-beta is archived -> WorkspaceAccessRevoked + 4403.
    let (mut beta_ws, _) = connect_async(&srv.ws_url).await.expect("connect beta_ws");
    let beta_auth = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&tenant_token),
        workspace_id: Some(ws_beta.clone()),
    })
    .expect("serialize beta auth");
    beta_ws
        .send(Message::Text(beta_auth.into()))
        .await
        .expect("send beta auth");
    assert!(matches!(
        read_ws_frame(&mut beta_ws).await,
        WsServerFrame::Authenticated { user_id, .. } if user_id == tenant_user.id
    ));

    let (st, archive_body) = http_json(
        &srv.app,
        Method::PATCH,
        &format!("/api/workspaces/{ws_beta}"),
        Some(&admin_token),
        Some(json!({ "status": "archived" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "archive ws-beta: {archive_body}");

    match read_ws_frame(&mut beta_ws).await {
        WsServerFrame::WorkspaceAccessRevoked { .. } => {}
        other => panic!("expected WorkspaceAccessRevoked on archive, got {other:?}"),
    }
    expect_close_code(&mut beta_ws, WS_CLOSE_WORKSPACE_FORBIDDEN).await;

    srv.events.shutdown_token().cancel();
    let _ = srv.serve_handle.await;
}
