//! Integration tests for bounded Argon2id concurrency and `POST /api/auth/login` load shedding.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::Role;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, argon2_max_concurrency, build_router,
    hash_password_async, secret_string,
};

/// Serialize burst tests in this binary so one test's 24-request saturation burst does not
/// interfere with the other test's setup or post-burst single-login assertions.
static BURST_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let builder = Request::builder().method(method).uri(uri);
    let req = match body {
        Some(val) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(val.to_string()))
            .expect("build request"),
        None => builder.body(Body::empty()).expect("build request"),
    };

    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn login_burst_sheds_excess_load_and_keeps_healthz_responsive() {
    let _serial = BURST_TEST_LOCK.lock().await;
    let store = Arc::new(InMemoryStore::new());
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

    let app = build_router(AppState::new(store));

    // Warm up dummy password hash so the burst exercises steady-state verification.
    let (warmup_status, warmup_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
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
            send_json(&app, Method::GET, "/healthz", None).await
        })
    };

    let (health_status, health_body) = health_handle.await.expect("join healthz");
    assert_eq!(health_status, StatusCode::OK);
    assert_eq!(health_body["status"], "ok");

    let mut unauthorized_count = 0usize;
    let mut too_many_count = 0usize;
    for handle in handles {
        let (status, body) = handle.await.expect("join login task");
        match status {
            StatusCode::UNAUTHORIZED => {
                assert_eq!(body["error"]["code"], "unauthorized");
                unauthorized_count += 1;
            }
            StatusCode::TOO_MANY_REQUESTS => {
                assert_eq!(body["error"]["code"], "too_many_requests");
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
    let (ok_status, ok_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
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
    let _serial = BURST_TEST_LOCK.lock().await;
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store).with_login_concurrency_limit(24));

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
        let (status, body) = handle.await.expect("join login task");
        match status {
            StatusCode::UNAUTHORIZED => {
                assert_eq!(body["error"]["code"], "unauthorized");
                unauthorized_count += 1;
            }
            StatusCode::TOO_MANY_REQUESTS => {
                assert_eq!(body["error"]["code"], "too_many_requests");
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
