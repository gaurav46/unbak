//! Integration tests for bounded Argon2id concurrency, per-instance isolation,
//! `POST /api/auth/login` load shedding (`429` + `Retry-After`), and admin mutation non-starvation.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::Role;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, argon2_max_concurrency, build_router,
    hash_password_async, secret_string,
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
