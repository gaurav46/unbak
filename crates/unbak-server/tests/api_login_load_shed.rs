//! Integration tests for bounded Argon2id concurrency, per-instance isolation,
//! `POST /api/auth/login` load shedding (`429` + `Retry-After`), and admin mutation non-starvation.

#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt;
use unbak_server::models::Role;
use unbak_server::{
    AppState, EventHub, EventSeverity, InMemoryStore, LOGIN_MAX_BODY_BYTES, MetadataStore, NewUser,
    RealtimeEventDraft, RealtimeEventKind, WsClientFrame, WsServerFrame, argon2_max_concurrency,
    build_router, hash_password_async, secret_string,
};

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    bearer_token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = bearer_token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = match body {
        Some(val) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(val.to_string()))
            .expect("build request"),
        None => builder.body(Body::empty()).expect("build request"),
    };

    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn login_burst_sheds_excess_load_with_retry_after_and_keeps_healthz_responsive() {
    let store = Arc::new(InMemoryStore::new());
    let limiter = store.argon2_limiter();
    let password_hash = hash_password_async(secret_string("synthetic-valid-pass-123!"))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: "probe-valid-user".to_owned(),
            display_name: "Synthetic Probe User".to_owned(),
            password_hash,
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create user");

    let app = build_router(AppState::new(store).with_argon2_limiter(limiter));

    // Warm up dummy password hash so the burst exercises steady-state verification.
    let (warmup_status, _, warmup_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "nonexistent-probe-user",
            "password": "inert-probe-password-0000"
        })),
    )
    .await;
    assert_eq!(warmup_status, StatusCode::UNAUTHORIZED);
    assert_eq!(warmup_body["error"]["code"], "unauthorized");

    // Fire 24 concurrent login requests plus a concurrent /healthz probe.
    let barrier = Arc::new(tokio::sync::Barrier::new(25));
    let mut handles = Vec::with_capacity(24);
    for _ in 0..24 {
        let app = app.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            send_json(
                &app,
                Method::POST,
                "/api/auth/login",
                None,
                Some(json!({
                    "username": "nonexistent-probe-user",
                    "password": "inert-probe-password-0000"
                })),
            )
            .await
        }));
    }

    let health_handle = {
        let app = app.clone();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            send_json(&app, Method::GET, "/healthz", None, None).await
        })
    };

    let (health_status, _, health_body) = health_handle.await.expect("join healthz");
    assert_eq!(health_status, StatusCode::OK);
    assert_eq!(health_body["status"], "ok");

    let mut unauthorized_count = 0usize;
    let mut too_many_count = 0usize;
    for handle in handles {
        let (status, headers, body) = handle.await.expect("join login task");
        match status {
            StatusCode::UNAUTHORIZED => {
                assert_eq!(body["error"]["code"], "unauthorized");
                unauthorized_count += 1;
            }
            StatusCode::TOO_MANY_REQUESTS => {
                assert_eq!(body["error"]["code"], "too_many_requests");
                assert_eq!(
                    headers
                        .get(header::RETRY_AFTER)
                        .and_then(|v| v.to_str().ok()),
                    Some("1"),
                    "429 response must include Retry-After header"
                );
                too_many_count += 1;
            }
            other => panic!("unexpected status {other}: {body}"),
        }
    }

    assert!(
        too_many_count > 0,
        "expected excess concurrent logins to be shed with 429 (cap={}), got 401={unauthorized_count}, 429={too_many_count}",
        argon2_max_concurrency()
    );
    assert_eq!(unauthorized_count + too_many_count, 24);

    // After the burst drains, all permits must be released and valid login must succeed.
    let (ok_status, _, ok_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "probe-valid-user",
            "password": "synthetic-valid-pass-123!"
        })),
    )
    .await;
    assert_eq!(
        ok_status,
        StatusCode::OK,
        "post-burst login failed: {ok_body}"
    );
    assert_eq!(ok_body["token_type"], "Bearer");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn argon2_semaphore_sheds_excess_requests_even_with_higher_route_limit() {
    let store = Arc::new(InMemoryStore::new());
    let limiter = store.argon2_limiter();
    let app = build_router(
        AppState::new(store)
            .with_argon2_limiter(limiter)
            .with_login_concurrency_limit(24),
    );

    let barrier = Arc::new(tokio::sync::Barrier::new(24));
    let mut handles = Vec::with_capacity(24);
    for _ in 0..24 {
        let app = app.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            send_json(
                &app,
                Method::POST,
                "/api/auth/login",
                None,
                Some(json!({
                    "username": "nonexistent-probe-user",
                    "password": "inert-probe-password-0000"
                })),
            )
            .await
        }));
    }

    let mut unauthorized_count = 0usize;
    let mut too_many_count = 0usize;
    for handle in handles {
        let (status, headers, body) = handle.await.expect("join login task");
        match status {
            StatusCode::UNAUTHORIZED => {
                assert_eq!(body["error"]["code"], "unauthorized");
                unauthorized_count += 1;
            }
            StatusCode::TOO_MANY_REQUESTS => {
                assert_eq!(body["error"]["code"], "too_many_requests");
                assert_eq!(
                    headers
                        .get(header::RETRY_AFTER)
                        .and_then(|v| v.to_str().ok()),
                    Some("1"),
                    "429 response must include Retry-After header"
                );
                too_many_count += 1;
            }
            other => panic!("unexpected status {other}: {body}"),
        }
    }

    assert!(
        too_many_count > 0,
        "expected Argon2id semaphore to shed excess concurrent verifications (cap={}), got 401={unauthorized_count}, 429={too_many_count}",
        argon2_max_concurrency()
    );
    assert_eq!(unauthorized_count + too_many_count, 24);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn login_burst_does_not_starve_authenticated_admin_password_mutations() {
    let store = Arc::new(InMemoryStore::new());
    let limiter = store.argon2_limiter();
    let admin_hash = limiter
        .hash_password_async(secret_string("synthetic-admin-pass-123!"))
        .await
        .expect("hash admin password");
    store
        .create_user(NewUser {
            username: "burst-admin".to_owned(),
            display_name: "Synthetic Burst Admin".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    let target_hash = limiter
        .hash_password_async(secret_string("synthetic-target-pass-123!"))
        .await
        .expect("hash target password");
    let target_user = store
        .create_user(NewUser {
            username: "burst-target".to_owned(),
            display_name: "Synthetic Target User".to_owned(),
            password_hash: target_hash,
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create target user");

    let app = build_router(AppState::new(store).with_argon2_limiter(limiter));

    // Authenticate as admin before the unauthenticated login flood.
    let (login_status, _, login_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "burst-admin",
            "password": "synthetic-admin-pass-123!"
        })),
    )
    .await;
    assert_eq!(login_status, StatusCode::OK);
    let admin_token = login_body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned();

    // Launch 24 concurrent unauthenticated login requests simultaneously with authenticated admin
    // POST /api/users and POST /api/users/{id}/reset-password calls.
    let barrier = Arc::new(tokio::sync::Barrier::new(26));
    let mut login_handles = Vec::with_capacity(24);
    for _ in 0..24 {
        let app = app.clone();
        let barrier = Arc::clone(&barrier);
        login_handles.push(tokio::spawn(async move {
            barrier.wait().await;
            send_json(
                &app,
                Method::POST,
                "/api/auth/login",
                None,
                Some(json!({
                    "username": "nonexistent-probe-user",
                    "password": "inert-probe-password-0000"
                })),
            )
            .await
        }));
    }

    let create_user_handle = {
        let app = app.clone();
        let barrier = Arc::clone(&barrier);
        let token = admin_token.clone();
        tokio::spawn(async move {
            barrier.wait().await;
            send_json(
                &app,
                Method::POST,
                "/api/users",
                Some(&token),
                Some(json!({
                    "username": "created-during-burst",
                    "display_name": "Created During Burst",
                    "password": "synthetic-new-user-pass-456!",
                    "roles": ["viewer"]
                })),
            )
            .await
        })
    };

    let reset_pw_handle = {
        let app = app.clone();
        let barrier = Arc::clone(&barrier);
        let token = admin_token.clone();
        let target_id = target_user.id;
        tokio::spawn(async move {
            barrier.wait().await;
            send_json(
                &app,
                Method::POST,
                &format!("/api/users/{target_id}/reset-password"),
                Some(&token),
                Some(json!({
                    "password": "synthetic-reset-pass-789!"
                })),
            )
            .await
        })
    };

    let (create_status, _, create_body) = create_user_handle.await.expect("join create_user");
    assert_eq!(
        create_status,
        StatusCode::CREATED,
        "authenticated POST /api/users must not be starved by login burst: {create_body}"
    );

    let (reset_status, _, reset_body) = reset_pw_handle.await.expect("join reset_password");
    assert_eq!(
        reset_status,
        StatusCode::OK,
        "authenticated POST /api/users/{{id}}/reset-password must not be starved by login burst: {reset_body}"
    );

    let mut too_many_count = 0usize;
    for handle in login_handles {
        let (status, _, _) = handle.await.expect("join login task");
        if status == StatusCode::TOO_MANY_REQUESTS {
            too_many_count += 1;
        }
    }
    assert!(
        too_many_count > 0,
        "expected unauthenticated login burst to shed excess requests with 429"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn incomplete_login_bodies_do_not_starve_legitimate_login_and_time_out_cleanly() {
    let store = Arc::new(InMemoryStore::new());
    let limiter = store.argon2_limiter();
    let password_hash = limiter
        .hash_password_async(secret_string("synthetic-slowloris-pass-123!"))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: "slowloris-valid-user".to_owned(),
            display_name: "Synthetic Slowloris User".to_owned(),
            password_hash,
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create user");

    let limit = 2usize;
    let events = EventHub::new();
    let shutdown = events.shutdown_token();
    let app = build_router(
        AppState::new(store)
            .with_argon2_limiter(limiter)
            .with_events(events)
            .with_login_concurrency_limit(limit)
            .with_login_request_timeout(Duration::from_secs(3)),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let server_shutdown = shutdown.clone();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await;
    });

    // Open `limit` incomplete POST /api/auth/login TCP connections (Content-Length: 64, only `{` sent).
    let partial_request = format!(
        "POST /api/auth/login HTTP/1.1\r\n\
         Host: {addr}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: 64\r\n\r\n{{"
    );
    let mut stalled_sockets = Vec::with_capacity(limit);
    for _ in 0..limit {
        let mut stream = TcpStream::connect(addr).await.expect("connect stalled");
        stream
            .write_all(partial_request.as_bytes())
            .await
            .expect("write partial request");
        stalled_sockets.push(stream);
    }

    // Give the server time to accept and begin reading the incomplete request bodies.
    tokio::time::sleep(Duration::from_millis(100)).await;

    // While all stalled sockets remain open, a legitimate login must still return HTTP 200 OK.
    let valid_body = json!({
        "username": "slowloris-valid-user",
        "password": "synthetic-slowloris-pass-123!"
    })
    .to_string();
    let valid_request = format!(
        "POST /api/auth/login HTTP/1.1\r\n\
         Host: {addr}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n{valid_body}",
        valid_body.len()
    );
    let mut legit = TcpStream::connect(addr).await.expect("connect legit");
    legit
        .write_all(valid_request.as_bytes())
        .await
        .expect("write legit request");
    let mut legit_resp = Vec::new();
    timeout(Duration::from_secs(5), legit.read_to_end(&mut legit_resp))
        .await
        .expect("legit login should not time out")
        .expect("read legit response");
    let legit_text = String::from_utf8_lossy(&legit_resp);
    assert!(
        legit_text.starts_with("HTTP/1.1 200 OK\r\n"),
        "expected HTTP 200 OK while stalled sockets are open, got:\n{legit_text}"
    );
    assert!(
        legit_text.contains("\"token_type\":\"Bearer\""),
        "expected Bearer token in login response, got:\n{legit_text}"
    );

    // Every stalled socket must time out cleanly with HTTP 408 Request Timeout.
    for mut stream in stalled_sockets {
        let mut buf = [0u8; 512];
        let n = timeout(Duration::from_secs(6), stream.read(&mut buf))
            .await
            .expect("stalled socket should receive 408 before deadline")
            .expect("read stalled socket");
        let resp_head = String::from_utf8_lossy(&buf[..n]);
        assert!(
            resp_head.starts_with("HTTP/1.1 408 Request Timeout\r\n"),
            "expected HTTP 408 Request Timeout on stalled connection, got:\n{resp_head}"
        );
    }

    shutdown.cancel();
    let _ = timeout(Duration::from_secs(3), server_handle).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oversized_login_body_is_rejected_with_413_without_consuming_permit() {
    let store = Arc::new(InMemoryStore::new());
    let limiter = store.argon2_limiter();
    let password_hash = limiter
        .hash_password_async(secret_string("synthetic-limit-pass-123!"))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: "limit-valid-user".to_owned(),
            display_name: "Synthetic Limit User".to_owned(),
            password_hash,
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create user");

    let app = build_router(
        AppState::new(store)
            .with_argon2_limiter(limiter)
            .with_login_concurrency_limit(1),
    );

    let oversized_payload = "x".repeat(LOGIN_MAX_BODY_BYTES + 1024);
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, oversized_payload.len())
        .body(Body::from(oversized_payload))
        .expect("build oversized request");
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let (status, _, body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "limit-valid-user",
            "password": "synthetic-limit-pass-123!"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "valid login failed: {body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn websocket_route_is_excluded_from_global_http_request_timeout() {
    let store = Arc::new(InMemoryStore::new());
    let limiter = store.argon2_limiter();
    let password_hash = limiter
        .hash_password_async(secret_string("synthetic-ws-pass-123!"))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: "ws-timeout-user".to_owned(),
            display_name: "Synthetic WS User".to_owned(),
            password_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create user");

    let events = EventHub::new();
    let shutdown = events.shutdown_token();
    let app = build_router(
        AppState::new(store)
            .with_argon2_limiter(limiter)
            .with_events(events.clone())
            .with_request_timeout(Duration::from_millis(150)),
    );

    let (login_status, _, login_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "ws-timeout-user",
            "password": "synthetic-ws-pass-123!"
        })),
    )
    .await;
    assert_eq!(login_status, StatusCode::OK);
    let token = login_body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned();

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let server_shutdown = shutdown.clone();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await;
    });

    let ws_url = format!("ws://{addr}/api/events/ws");
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");
    let auth_frame = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&token),
        workspace_id: None,
    })
    .expect("serialize auth frame");
    ws.send(Message::Text(auth_frame.into()))
        .await
        .expect("send auth");

    let first_msg = timeout(Duration::from_secs(2), ws.next())
        .await
        .expect("auth ack deadline")
        .expect("ws stream item")
        .expect("ws frame");
    match first_msg {
        Message::Text(text) => {
            let parsed: WsServerFrame = serde_json::from_str(&text).expect("parse server frame");
            assert!(matches!(parsed, WsServerFrame::Authenticated { .. }));
        }
        other => panic!("unexpected ws frame: {other:?}"),
    }

    // Sleep longer than `request_timeout` (150ms) and verify the WebSocket stays alive.
    tokio::time::sleep(Duration::from_millis(300)).await;
    events.publish_global(RealtimeEventDraft {
        kind: RealtimeEventKind::UserCreated,
        actor_id: None,
        actor_username: "system".to_owned(),
        actor_role: "admin".to_owned(),
        resource_kind: "user".to_owned(),
        resource_id: "probe-1".to_owned(),
        parent_id: None,
        route_context: None,
        summary: "live event after http timeout".to_owned(),
        affected_user_ids: None,
        severity: EventSeverity::Info,
    });

    let event_msg = timeout(Duration::from_secs(2), ws.next())
        .await
        .expect("live event deadline")
        .expect("ws stream open")
        .expect("ws event frame");
    match event_msg {
        Message::Text(text) => {
            let parsed: WsServerFrame = serde_json::from_str(&text).expect("parse event frame");
            assert!(matches!(parsed, WsServerFrame::Event { .. }));
        }
        other => panic!("unexpected ws event frame: {other:?}"),
    }

    shutdown.cancel();
    let _ = timeout(Duration::from_secs(3), server_handle).await;
}
