//! End-to-end TCP WebSocket integration tests for `GET /api/events/ws`:
//! - In-band `ML-DSA-65` bearer authentication (no tokens in URLs) + `4401` rejection on invalid tokens
//! - Cross-user real-time event fanout across concurrent subscribers
//! - Deny-by-default server-side RBAC filtering (Viewers never receive admin-only user/role events)
//! - Live `profile_updated` delivery when an admin grants a user new permissions
//! - Immediate `session_revoked` + close code `4401` when an admin revokes an active user's sessions
//! - Fail-closed re-validation on broadcast lag (`RecvError::Lagged`), client `Ping`, and periodic recheck
//! - Pre-auth message size cap (`WS_MAX_MESSAGE_SIZE`), concurrent connection cap (`429`), and graceful shutdown (`1001` / `503`)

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
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tower::ServiceExt as _;
use unbak_server::models::Role;
use unbak_server::{
    AppState, AuthUser, EventHub, EventSeverity, InMemoryStore, MetadataStore, NewUser,
    RealtimeEventDraft, RealtimeEventKind, WS_CLOSE_GOING_AWAY, WS_CLOSE_UNAUTHORIZED,
    WS_MAX_MESSAGE_SIZE, WsClientFrame, WsServerFrame, build_router, hash_password, secret_string,
};
use uuid::Uuid;

struct TestServer {
    ws_url: String,
    app: axum::Router,
    store: Arc<InMemoryStore>,
    events: EventHub,
    serve_handle: tokio::task::JoinHandle<()>,
    admin_id: Uuid,
    viewer_id: Uuid,
}

async fn spawn_test_server_with_hub(events: EventHub) -> TestServer {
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
    let state = AppState::new(store_dyn).with_events(events.clone());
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
        ws_url: format!("ws://{addr}/api/events/ws"),
        app,
        store,
        events,
        serve_handle,
        admin_id: admin.id,
        viewer_id: viewer.id,
    }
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
            assert_eq!(event.screen, "users");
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
    let admin_actor = AuthUser {
        profile: admin_profile,
    };
    srv.store
        .revoke_user_sessions(&admin_actor, srv.viewer_id)
        .await
        .expect("revoke viewer");

    for idx in 0..600_u32 {
        srv.events.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::ConnectionCreated,
            actor_id: Some(srv.admin_id),
            actor_username: "ws.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "connection".to_owned(),
            resource_id: format!("conn-{idx}"),
            parent_id: None,
            summary: format!("burst connection {idx}"),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        });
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

    let admin_actor = AuthUser {
        profile: srv
            .store
            .get_user(srv.admin_id)
            .await
            .expect("admin profile"),
    };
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

    let admin_actor_2 = AuthUser {
        profile: srv_periodic
            .store
            .get_user(srv_periodic.admin_id)
            .await
            .expect("admin profile"),
    };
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

struct CountingWsStore {
    inner: Arc<InMemoryStore>,
    verify_pqc_calls: Arc<std::sync::atomic::AtomicUsize>,
}

#[async_trait::async_trait]
impl MetadataStore for CountingWsStore {
    async fn create_user(
        &self,
        _user: NewUser,
    ) -> unbak_server::Result<unbak_server::models::UserProfile> {
        unimplemented!()
    }
    async fn authenticate_password(
        &self,
        _username: &str,
        _password: unbak_server::ZeroizingSecret,
    ) -> unbak_server::Result<unbak_server::models::UserProfile> {
        unimplemented!()
    }
    async fn store_token(
        &self,
        _user_id: Uuid,
        _name: &str,
        _token_hash: [u8; 32],
        _expires_at: jiff::Timestamp,
    ) -> unbak_server::Result<()> {
        unimplemented!()
    }
    async fn authenticate_token(
        &self,
        token_hash: &[u8; 32],
    ) -> unbak_server::Result<unbak_server::models::UserProfile> {
        self.inner.authenticate_token(token_hash).await
    }
    async fn list_connections(
        &self,
    ) -> unbak_server::Result<Vec<unbak_server::models::Connection>> {
        unimplemented!()
    }
    async fn create_connection(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::CreateConnectionRequest,
    ) -> unbak_server::Result<unbak_server::models::Connection> {
        unimplemented!()
    }
    async fn list_sinks(&self) -> unbak_server::Result<Vec<unbak_server::models::SinkRecord>> {
        unimplemented!()
    }
    async fn create_sink(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::CreateSinkRequest,
    ) -> unbak_server::Result<unbak_server::models::SinkRecord> {
        unimplemented!()
    }
    async fn list_secrets(&self) -> unbak_server::Result<Vec<unbak_server::models::SecretRef>> {
        unimplemented!()
    }
    async fn create_secret(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::CreateSecretRequest,
    ) -> unbak_server::Result<unbak_server::models::SecretRef> {
        unimplemented!()
    }
    async fn rotate_secret(
        &self,
        _actor: &AuthUser,
        _secret_id: Uuid,
        _req: unbak_server::models::RotateSecretRequest,
    ) -> unbak_server::Result<unbak_server::models::SecretRef> {
        unimplemented!()
    }
    async fn register_snapshot(
        &self,
        _connection_id: Uuid,
        _snapshot_key: String,
        _database_name: Option<String>,
        _backup_lsn: Option<String>,
        _tables: Vec<unbak_server::models::CatalogTableDto>,
    ) -> unbak_server::Result<unbak_server::models::SourceSnapshot> {
        unimplemented!()
    }
    async fn list_snapshots(
        &self,
        _connection_id: Uuid,
    ) -> unbak_server::Result<Vec<unbak_server::models::SourceSnapshot>> {
        unimplemented!()
    }
    async fn get_catalog(
        &self,
        _snapshot_id: Uuid,
    ) -> unbak_server::Result<unbak_server::models::CatalogResponse> {
        unimplemented!()
    }
    async fn upsert_doc(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::UpsertDocRequest,
    ) -> unbak_server::Result<unbak_server::models::DocEntry> {
        unimplemented!()
    }
    async fn register_classification_suggestion(
        &self,
        _suggestion: unbak_server::NewClassificationSuggestion,
    ) -> unbak_server::Result<unbak_server::models::ClassificationSuggestion> {
        unimplemented!()
    }
    async fn list_classifications(
        &self,
        _snapshot_id: Uuid,
        _include_masked_samples: bool,
    ) -> unbak_server::Result<Vec<unbak_server::models::ClassificationSuggestion>> {
        unimplemented!()
    }
    async fn review_classification(
        &self,
        _actor: &AuthUser,
        _suggestion_id: Uuid,
        _req: unbak_server::models::ReviewClassificationRequest,
    ) -> unbak_server::Result<unbak_server::models::ClassificationRecord> {
        unimplemented!()
    }
    async fn unmask_sample(
        &self,
        _actor: &AuthUser,
        _suggestion_id: Uuid,
        _req: unbak_server::models::UnmaskSampleRequest,
    ) -> unbak_server::Result<unbak_server::models::UnmaskSampleResponse> {
        unimplemented!()
    }
    async fn list_policies(&self) -> unbak_server::Result<Vec<unbak_server::models::Policy>> {
        unimplemented!()
    }
    async fn create_policy(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::CreatePolicyRequest,
    ) -> unbak_server::Result<unbak_server::models::Policy> {
        unimplemented!()
    }
    async fn create_policy_version(
        &self,
        _actor: &AuthUser,
        _policy_id: Uuid,
        _req: unbak_server::models::CreatePolicyVersionRequest,
    ) -> unbak_server::Result<unbak_server::models::PolicyVersion> {
        unimplemented!()
    }
    async fn submit_policy_version(
        &self,
        _actor: &AuthUser,
        _policy_id: Uuid,
        _version: u32,
    ) -> unbak_server::Result<unbak_server::models::PolicyVersion> {
        unimplemented!()
    }
    async fn approve_policy_version(
        &self,
        _actor: &AuthUser,
        _policy_id: Uuid,
        _version: u32,
        _req: unbak_server::models::ApprovalDecisionRequest,
    ) -> unbak_server::Result<unbak_server::models::PolicyDecisionResponse> {
        unimplemented!()
    }
    async fn reject_policy_version(
        &self,
        _actor: &AuthUser,
        _policy_id: Uuid,
        _version: u32,
        _req: unbak_server::models::ApprovalDecisionRequest,
    ) -> unbak_server::Result<unbak_server::models::PolicyDecisionResponse> {
        unimplemented!()
    }
    async fn export_policy(
        &self,
        _policy_id: Uuid,
        _version: Option<u32>,
    ) -> unbak_server::Result<unbak_server::models::PolicyExport> {
        unimplemented!()
    }
    async fn list_pipelines(&self) -> unbak_server::Result<Vec<unbak_server::models::Pipeline>> {
        unimplemented!()
    }
    async fn create_pipeline(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::CreatePipelineRequest,
    ) -> unbak_server::Result<unbak_server::models::Pipeline> {
        unimplemented!()
    }
    async fn dry_run_pipeline(
        &self,
        _pipeline_id: Uuid,
    ) -> unbak_server::Result<unbak_server::models::DryRunResponse> {
        unimplemented!()
    }
    async fn start_run(
        &self,
        _actor: &AuthUser,
        _pipeline_id: Uuid,
        _req: unbak_server::models::StartRunRequest,
    ) -> unbak_server::Result<unbak_server::models::Run> {
        unimplemented!()
    }
    async fn get_run(&self, _run_id: Uuid) -> unbak_server::Result<unbak_server::models::Run> {
        unimplemented!()
    }
    async fn commit_run(
        &self,
        _actor: &AuthUser,
        _run_id: Uuid,
        _req: unbak_server::models::CommitRunRequest,
    ) -> unbak_server::Result<unbak_server::models::Run> {
        unimplemented!()
    }
    async fn abort_run(
        &self,
        _actor: &AuthUser,
        _run_id: Uuid,
        _req: unbak_server::models::AbortRunRequest,
    ) -> unbak_server::Result<unbak_server::models::Run> {
        unimplemented!()
    }
    async fn get_compliance_report(
        &self,
        _run_id: Uuid,
    ) -> unbak_server::Result<unbak_server::models::ComplianceReport> {
        unimplemented!()
    }
    async fn get_lineage(
        &self,
        _run_id: Uuid,
    ) -> unbak_server::Result<Vec<unbak_server::models::LineageEdge>> {
        unimplemented!()
    }
    async fn lease_next_partition(
        &self,
        _req: unbak_server::models::LeasePartitionRequest,
        _now: jiff::Timestamp,
    ) -> unbak_server::Result<Option<unbak_server::models::RunPartition>> {
        unimplemented!()
    }
    async fn heartbeat_partition(
        &self,
        _partition_row_id: Uuid,
        _req: unbak_server::models::HeartbeatRequest,
        _now: jiff::Timestamp,
    ) -> unbak_server::Result<unbak_server::models::RunPartition> {
        unimplemented!()
    }
    async fn complete_partition(
        &self,
        _partition_row_id: Uuid,
        _req: unbak_server::models::CompletePartitionRequest,
    ) -> unbak_server::Result<unbak_server::models::RunPartition> {
        unimplemented!()
    }
    async fn fail_partition(
        &self,
        _partition_row_id: Uuid,
        _req: unbak_server::models::FailPartitionRequest,
    ) -> unbak_server::Result<unbak_server::models::RunPartition> {
        unimplemented!()
    }
    async fn append_audit(
        &self,
        _event: unbak_server::AuditEvent,
    ) -> unbak_server::Result<unbak_server::models::AuditEntry> {
        unimplemented!()
    }
    async fn list_audit(&self) -> unbak_server::Result<unbak_server::models::AuditListResponse> {
        unimplemented!()
    }
    async fn verify_audit_log(
        &self,
    ) -> unbak_server::Result<unbak_server::models::AuditVerifyResponse> {
        unimplemented!()
    }
    async fn render_duckdb_views(&self, _sink_ref: &str) -> unbak_server::Result<String> {
        unimplemented!()
    }
    async fn pqc_public_keys(
        &self,
    ) -> unbak_server::Result<unbak_server::models::PqcPublicKeysResponse> {
        unimplemented!()
    }
    async fn decrypt_pqc_credential(
        &self,
        _aad: &str,
        _envelope: &unbak_server::models::PqcEncryptedEnvelope,
    ) -> unbak_server::Result<unbak_server::ZeroizingSecret> {
        unimplemented!()
    }
    async fn mint_pqc_session_token(
        &self,
        _user_id: Uuid,
        _name: &str,
        _expires_at: jiff::Timestamp,
    ) -> unbak_server::Result<unbak_server::ZeroizingSecret> {
        unimplemented!()
    }
    async fn verify_pqc_token(
        &self,
        token: &unbak_server::ZeroizingSecret,
    ) -> unbak_server::Result<Uuid> {
        self.verify_pqc_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.inner.verify_pqc_token(token).await
    }
    async fn rotate_pqc_keys(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::RotatePqcKeysRequest,
    ) -> unbak_server::Result<unbak_server::models::PqcPublicKeysResponse> {
        unimplemented!()
    }
    async fn list_users(&self) -> unbak_server::Result<Vec<unbak_server::models::UserProfile>> {
        unimplemented!()
    }
    async fn get_user(
        &self,
        _user_id: Uuid,
    ) -> unbak_server::Result<unbak_server::models::UserProfile> {
        unimplemented!()
    }
    async fn create_user_admin(
        &self,
        _actor: &AuthUser,
        _username: String,
        _display_name: String,
        _password_hash: String,
        _roles: Vec<String>,
        _permission_overrides: Vec<unbak_server::models::PermissionOverride>,
        _pqc_transport: &str,
    ) -> unbak_server::Result<unbak_server::models::UserProfile> {
        unimplemented!()
    }
    async fn update_user(
        &self,
        _actor: &AuthUser,
        _user_id: Uuid,
        _req: unbak_server::models::UpdateUserRequest,
    ) -> unbak_server::Result<unbak_server::models::UserProfile> {
        unimplemented!()
    }
    async fn reset_user_password(
        &self,
        _actor: &AuthUser,
        _user_id: Uuid,
        _password_hash: String,
        _pqc_transport: &str,
    ) -> unbak_server::Result<unbak_server::models::RevokeSessionsResponse> {
        unimplemented!()
    }
    async fn revoke_user_sessions(
        &self,
        _actor: &AuthUser,
        _user_id: Uuid,
    ) -> unbak_server::Result<unbak_server::models::RevokeSessionsResponse> {
        unimplemented!()
    }
    async fn delete_user(
        &self,
        _actor: &AuthUser,
        _user_id: Uuid,
    ) -> unbak_server::Result<unbak_server::models::DeleteUserResponse> {
        unimplemented!()
    }
    async fn list_roles(&self) -> unbak_server::Result<Vec<unbak_server::models::RoleRecord>> {
        unimplemented!()
    }
    async fn create_role(
        &self,
        _actor: &AuthUser,
        _req: unbak_server::models::CreateRoleRequest,
    ) -> unbak_server::Result<unbak_server::models::RoleRecord> {
        unimplemented!()
    }
    async fn update_role(
        &self,
        _actor: &AuthUser,
        _role_id: Uuid,
        _req: unbak_server::models::UpdateRoleRequest,
    ) -> unbak_server::Result<unbak_server::models::RoleRecord> {
        unimplemented!()
    }
    async fn delete_role(
        &self,
        _actor: &AuthUser,
        _role_id: Uuid,
    ) -> unbak_server::Result<unbak_server::models::DeleteRoleResponse> {
        unimplemented!()
    }
}

#[tokio::test]
async fn websocket_ping_bounds_pqc_reverification_while_enforcing_revocation() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use jiff::{SignedDuration, Timestamp};

    // Part A: With default cooldown, repeated Pings skip redundant ML-DSA-65 verification
    // while still catching immediate session revocation via authenticate_token.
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
        .mint_pqc_session_token(
            viewer.id,
            "ws-ping-test",
            Timestamp::now() + SignedDuration::from_hours(1),
        )
        .await
        .expect("mint token");

    let verify_calls = Arc::new(AtomicUsize::new(0));
    let counting: Arc<dyn MetadataStore> = Arc::new(CountingWsStore {
        inner: Arc::clone(&inner),
        verify_pqc_calls: Arc::clone(&verify_calls),
    });
    let events = EventHub::new().with_ping_pqc_cooldown(Duration::from_secs(60));
    let app = build_router(AppState::new(counting).with_events(events));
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
    assert_eq!(verify_calls.load(Ordering::SeqCst), 1);

    let ping_json = serde_json::to_string(&WsClientFrame::Ping).expect("ping json");
    for _ in 0..5 {
        ws.send(Message::Text(ping_json.clone().into()))
            .await
            .expect("send ping");
        assert!(matches!(read_ws_frame(&mut ws).await, WsServerFrame::Pong));
    }
    // Cooldown prevented 5 redundant ML-DSA-65 verifications.
    assert_eq!(verify_calls.load(Ordering::SeqCst), 1);

    // Revoking the session is still enforced immediately on the very next Ping.
    let admin_actor = AuthUser { profile: admin };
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
    assert_eq!(verify_calls.load(Ordering::SeqCst), 1);

    // Part B: With zero cooldown, each Ping re-runs full PQC signature verification.
    let token_2 = inner
        .mint_pqc_session_token(
            viewer.id,
            "ws-ping-zero-cooldown",
            Timestamp::now() + SignedDuration::from_hours(1),
        )
        .await
        .expect("mint token 2");
    let verify_calls_zero = Arc::new(AtomicUsize::new(0));
    let counting_zero: Arc<dyn MetadataStore> = Arc::new(CountingWsStore {
        inner: Arc::clone(&inner),
        verify_pqc_calls: Arc::clone(&verify_calls_zero),
    });
    let zero_hub = EventHub::new().with_ping_pqc_cooldown(Duration::ZERO);
    let app_zero = build_router(AppState::new(counting_zero).with_events(zero_hub));
    let listener_2 = TcpListener::bind("127.0.0.1:0").await.expect("bind 2");
    let addr_2 = listener_2.local_addr().expect("local addr 2");
    tokio::spawn(async move {
        let _ = axum::serve(listener_2, app_zero).await;
    });

    let (mut ws_2, _) = connect_async(format!("ws://{addr_2}/api/events/ws"))
        .await
        .expect("connect 2");
    ws_2.send(Message::Text(
        auth_frame_json(token_2.expose_secret().as_str()).into(),
    ))
    .await
    .expect("send auth 2");
    assert!(matches!(
        read_ws_frame(&mut ws_2).await,
        WsServerFrame::Authenticated { .. }
    ));
    assert_eq!(verify_calls_zero.load(Ordering::SeqCst), 1);

    for _ in 0..2 {
        ws_2.send(Message::Text(ping_json.clone().into()))
            .await
            .expect("send ping 2");
        assert!(matches!(
            read_ws_frame(&mut ws_2).await,
            WsServerFrame::Pong
        ));
    }
    assert_eq!(verify_calls_zero.load(Ordering::SeqCst), 3);
}
