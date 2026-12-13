//! Integration tests verifying that `ApiJson<T>`, `ApiPath<T>`, and `ApiQuery<T>` convert Axum
//! JSON, path, and query extractor rejections into value-free structured JSON `ErrorEnvelope`
//! responses.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{LoginResponse, Role};
use unbak_server::{
    AppState, InMemoryStore, LOGIN_MAX_BODY_BYTES, MetadataStore, NewUser, build_router,
    hash_password_async, secret_string,
};

async fn setup_admin() -> (Router, String) {
    let store = Arc::new(InMemoryStore::new());
    let password_hash = hash_password_async(secret_string("synthetic-admin-pass-123!"))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: "extractor-admin".to_owned(),
            display_name: "Synthetic Admin".to_owned(),
            password_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    let app = build_router(AppState::new(store));
    let login_req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "username": "extractor-admin",
                "password": "synthetic-admin-pass-123!"
            })
            .to_string(),
        ))
        .expect("login request");
    let resp = app.clone().oneshot(login_req).await.expect("oneshot");
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read login body");
    let login: LoginResponse = serde_json::from_slice(&bytes).expect("parse login response");
    (app, login.access_token)
}

async fn send_raw(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    content_type: Option<&str>,
    body: &'static str,
) -> (StatusCode, Option<String>, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(ct) = content_type {
        builder = builder.header(header::CONTENT_TYPE, ct);
    }
    let req = builder.body(Body::from(body)).expect("build request");
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let resp_ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read response body");
    let json_val: Value = serde_json::from_slice(&bytes).expect("response body must be valid JSON");
    (status, resp_ct, json_val)
}

#[tokio::test]
async fn malformed_json_syntax_returns_value_free_json_envelope() {
    let (app, token) = setup_admin().await;
    let secret_marker = "DO_NOT_ECHO_SECRET_PAYLOAD_999";
    let (status, content_type, body) = send_raw(
        &app,
        Method::POST,
        "/api/connections",
        Some(&token),
        Some("application/json"),
        "{ \"name\": \"DO_NOT_ECHO_SECRET_PAYLOAD_999\"",
    )
    .await;

    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        content_type
            .as_deref()
            .is_some_and(|ct| ct.starts_with("application/json")),
        "expected application/json Content-Type, got {content_type:?}"
    );
    assert_eq!(body["error"]["code"], "validation_error");
    let msg = body["error"]["message"].as_str().expect("message string");
    assert!(!msg.is_empty());
    assert!(
        !msg.contains(secret_marker),
        "error message must be value-free, got: {msg}"
    );
}

#[tokio::test]
async fn json_schema_mismatch_and_invalid_enum_return_value_free_json_envelope() {
    let (app, token) = setup_admin().await;

    let cases = [
        (
            "/api/policies",
            "INVALID_ENUM_SECRET_VALUE",
            r#"{"name":"pol","environment":"INVALID_ENUM_SECRET_VALUE"}"#,
        ),
        (
            "/api/pipelines",
            "INVALID_UUID_SECRET_VALUE",
            r#"{"name":"pipe","source_id":"INVALID_UUID_SECRET_VALUE","sink_id":"00000000-0000-4000-8000-000000000001","policy_id":"00000000-0000-4000-8000-000000000002"}"#,
        ),
    ];

    for (uri, secret_marker, payload) in cases {
        let (status, content_type, body) = send_raw(
            &app,
            Method::POST,
            uri,
            Some(&token),
            Some("application/json"),
            payload,
        )
        .await;

        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {uri}, got {status}: {body}"
        );
        assert!(
            content_type
                .as_deref()
                .is_some_and(|ct| ct.starts_with("application/json")),
            "expected application/json for {uri}, got {content_type:?}"
        );
        assert_eq!(body["error"]["code"], "validation_error");
        let msg = body["error"]["message"].as_str().expect("message string");
        assert!(!msg.is_empty());
        assert!(
            !msg.contains(secret_marker),
            "error message must not echo invalid input values for {uri}: {msg}"
        );
    }
}

#[tokio::test]
async fn missing_json_content_type_returns_json_envelope() {
    let (app, token) = setup_admin().await;
    let (status, content_type, body) = send_raw(
        &app,
        Method::POST,
        "/api/connections",
        Some(&token),
        None,
        r#"{"name":"src","kind":"postgres"}"#,
    )
    .await;

    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        content_type
            .as_deref()
            .is_some_and(|ct| ct.starts_with("application/json"))
    );
    assert_eq!(body["error"]["code"], "validation_error");
    let msg = body["error"]["message"].as_str().expect("message string");
    assert!(msg.contains("application/json"));
}

#[tokio::test]
async fn invalid_uuid_path_parameter_returns_value_free_json_envelope() {
    let (app, token) = setup_admin().await;
    let bad_segment = "not-a-uuid-sensitive-marker";

    for uri in [
        format!("/api/connections/{bad_segment}/snapshots"),
        format!("/api/runs/{bad_segment}"),
        format!("/api/policies/{bad_segment}/versions/not-a-number/submit"),
    ] {
        let method = if uri.ends_with("/submit") {
            Method::POST
        } else {
            Method::GET
        };
        let (status, content_type, body) =
            send_raw(&app, method, &uri, Some(&token), None, "").await;

        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {uri}, got {status}: {body}"
        );
        assert!(
            content_type
                .as_deref()
                .is_some_and(|ct| ct.starts_with("application/json")),
            "expected application/json for {uri}, got {content_type:?}"
        );
        assert_eq!(body["error"]["code"], "validation_error");
        let msg = body["error"]["message"].as_str().expect("message string");
        assert!(!msg.is_empty());
        assert!(
            !msg.contains(bad_segment),
            "path rejection message must be value-free for {uri}, got: {msg}"
        );
    }
}

#[tokio::test]
async fn malformed_query_parameters_return_value_free_json_envelope() {
    let (app, token) = setup_admin().await;
    let secret_marker = "BAD_QUERY_SENSITIVE_VALUE";
    let policy_id = "00000000-0000-4000-8000-000000000001";

    for uri in [
        format!("/api/audit?limit={secret_marker}"),
        format!("/api/audit?offset={secret_marker}"),
        format!("/api/policies/{policy_id}/export?version={secret_marker}"),
    ] {
        let (status, content_type, body) =
            send_raw(&app, Method::GET, &uri, Some(&token), None, "").await;

        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {uri}, got {status}: {body}"
        );
        assert!(
            content_type
                .as_deref()
                .is_some_and(|ct| ct.starts_with("application/json")),
            "expected application/json for {uri}, got {content_type:?}"
        );
        assert_eq!(body["error"]["code"], "validation_error");
        let msg = body["error"]["message"].as_str().expect("message string");
        assert!(!msg.is_empty());
        assert!(
            !msg.contains(secret_marker),
            "query rejection message must be value-free for {uri}, got: {msg}"
        );
    }
}

#[tokio::test]
async fn oversized_json_body_returns_413_payload_too_large_json_envelope() {
    let (app, _token) = setup_admin().await;
    let secret_marker = "OVERSIZED_SECRET_PASSWORD_MARKER";
    let padding = "x".repeat(LOGIN_MAX_BODY_BYTES + 1024);
    let payload =
        format!(r#"{{"username":"extractor-admin","password":"{secret_marker}{padding}"}}"#);
    // Stream the body without Content-Length so RequestBodyLimitLayer lets the body reach
    // ApiJson<LoginRequest>, exercising the JsonRejection::BytesRejection (413) branch.
    let stream = futures::stream::iter([Ok::<Bytes, std::io::Error>(Bytes::from(payload))]);
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from_stream(stream))
        .expect("build oversized login request");

    let resp = app.clone().oneshot(req).await.expect("oneshot");
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    assert!(
        content_type
            .as_deref()
            .is_some_and(|ct| ct.starts_with("application/json")),
        "expected application/json Content-Type, got {content_type:?}"
    );
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read response body");
    let body: Value = serde_json::from_slice(&bytes).expect("response body must be valid JSON");
    assert_eq!(body["error"]["code"], "payload_too_large");
    let msg = body["error"]["message"].as_str().expect("message string");
    assert!(!msg.is_empty());
    assert!(
        !msg.contains(secret_marker),
        "413 error message must be value-free, got: {msg}"
    );
}
