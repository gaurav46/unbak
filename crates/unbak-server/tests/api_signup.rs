//! Integration tests for opt-in self-service signup with domain allowlist,
//! admin policy management (`GET`/`PUT /api/settings/signup`), high-risk role guardrails,
//! ML-KEM-768 PQC-sealed registration, and audit logging.

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_keys::encapsulate_seal;
use unbak_server::models::{
    AuditListResponse, LoginResponse, PqcChallengeResponse, PqcPublicKeysResponse, Role,
    SignupStatusResponse, UserProfile, WorkspaceSignupSettings,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};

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

async fn fetch_pqc_keys(app: &Router) -> PqcPublicKeysResponse {
    let (status, body) = send_json(app, Method::GET, "/api/crypto/pqc-keys", None, None).await;
    assert_eq!(status, StatusCode::OK, "pqc-keys failed: {body}");
    serde_json::from_value(body).expect("parse PqcPublicKeysResponse")
}

async fn fetch_pqc_challenge(app: &Router) -> PqcChallengeResponse {
    let (status, body) =
        send_json(app, Method::POST, "/api/crypto/pqc-challenge", None, None).await;
    assert_eq!(status, StatusCode::OK, "pqc-challenge failed: {body}");
    serde_json::from_value(body).expect("parse PqcChallengeResponse")
}

async fn seal_password_pqc(
    app: &Router,
    keys: &PqcPublicKeysResponse,
    aad_prefix: &str,
    password: &str,
) -> Value {
    let challenge = fetch_pqc_challenge(app).await;
    let ek_bytes = STANDARD
        .decode(&keys.credential_kem.public_key_b64)
        .expect("decode EK");
    let aad = format!("{aad_prefix}:{}", challenge.challenge);
    let mut env = encapsulate_seal(
        &ek_bytes,
        &keys.credential_kem.key_id,
        aad.as_bytes(),
        password.as_bytes(),
    )
    .expect("encapsulate_seal");
    env.challenge = Some(challenge.challenge);
    serde_json::to_value(&env).expect("serialize envelope")
}

async fn bootstrap_user(
    store: &InMemoryStore,
    username: &str,
    password: &str,
    roles: Vec<Role>,
) -> UserProfile {
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("User {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user")
}

async fn login_user(app: &Router, username: &str, password: &str) -> LoginResponse {
    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": username,
            "password": password,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    serde_json::from_value(body).expect("parse LoginResponse")
}

fn setup_router() -> (Arc<InMemoryStore>, Router) {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>));
    (store, app)
}

#[tokio::test]
async fn signup_is_disabled_by_default_and_rejects_registration() {
    let (_store, app) = setup_router();
    let signup_pw = format!("Sgn!{}", uuid::Uuid::new_v4().simple());

    let (status, body) = send_json(&app, Method::GET, "/api/auth/signup/status", None, None).await;
    assert_eq!(status, StatusCode::OK);
    let parsed: SignupStatusResponse = serde_json::from_value(body).expect("parse status");
    assert!(!parsed.enabled);

    let (signup_status, signup_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Maya Lin",
            "email": "maya.lin@acme.com",
            "username": "maya.lin",
            "password": signup_pw
        })),
    )
    .await;
    assert_eq!(signup_status, StatusCode::FORBIDDEN, "body: {signup_body}");
}

#[tokio::test]
async fn signup_settings_require_users_manage_and_validate_domains_and_roles() {
    let (store, app) = setup_router();
    let admin_pw = format!("Adm!{}", uuid::Uuid::new_v4().simple());
    let viewer_pw = format!("Vwr!{}", uuid::Uuid::new_v4().simple());
    bootstrap_user(&store, "admin", &admin_pw, vec![Role::Admin]).await;
    bootstrap_user(&store, "viewer", &viewer_pw, vec![Role::Viewer]).await;

    let admin_login = login_user(&app, "admin", &admin_pw).await;
    let viewer_login = login_user(&app, "viewer", &viewer_pw).await;

    // Non-admin viewer cannot read or update signup settings.
    let (s, _) = send_json(
        &app,
        Method::GET,
        "/api/settings/signup",
        Some(&viewer_login.access_token),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    let (s, _) = send_json(
        &app,
        Method::PUT,
        "/api/settings/signup",
        Some(&viewer_login.access_token),
        Some(json!({
            "enabled": true,
            "allowed_domains": ["acme.com"],
            "default_role": "viewer"
        })),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Admin reads default disabled settings.
    let (s, body) = send_json(
        &app,
        Method::GET,
        "/api/settings/signup",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let defaults: WorkspaceSignupSettings = serde_json::from_value(body).expect("defaults");
    assert!(!defaults.enabled);
    assert!(defaults.allowed_domains.is_empty());
    assert_eq!(defaults.default_role, "viewer");

    // Enabling signup with empty allowed_domains is rejected (422).
    let (s, body) = send_json(
        &app,
        Method::PUT,
        "/api/settings/signup",
        Some(&admin_login.access_token),
        Some(json!({
            "enabled": true,
            "allowed_domains": [],
            "default_role": "viewer"
        })),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "body: {body}");

    // High-risk built-in roles (admin, approver) are rejected (422).
    for forbidden_role in ["admin", "approver"] {
        let (s, body) = send_json(
            &app,
            Method::PUT,
            "/api/settings/signup",
            Some(&admin_login.access_token),
            Some(json!({
                "enabled": true,
                "allowed_domains": ["acme.com"],
                "default_role": forbidden_role
            })),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::UNPROCESSABLE_ENTITY,
            "role {forbidden_role} should be rejected: {body}"
        );
    }

    // Create a custom role with a high-risk permission -> rejected as default signup role.
    let (s, body) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_login.access_token),
        Some(json!({
            "name": "risky_custom",
            "display_name": "Risky Custom",
            "description": "Contains high-risk permission",
            "permissions": ["catalog:read", "keys:manage"]
        })),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "create risky role: {body}");

    let (s, body) = send_json(
        &app,
        Method::PUT,
        "/api/settings/signup",
        Some(&admin_login.access_token),
        Some(json!({
            "enabled": true,
            "allowed_domains": ["acme.com"],
            "default_role": "risky_custom"
        })),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "body: {body}");

    // Non-viewer custom roles (even without high-risk perms) are rejected while signup lacks email verification.
    let (s, body) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_login.access_token),
        Some(json!({
            "name": "catalog_analyst",
            "display_name": "Catalog Analyst",
            "description": "Read-only catalog and audit access",
            "permissions": ["catalog:read", "audit:read"]
        })),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "create safe role: {body}");

    let (s, body) = send_json(
        &app,
        Method::PUT,
        "/api/settings/signup",
        Some(&admin_login.access_token),
        Some(json!({
            "enabled": true,
            "allowed_domains": ["acme.com"],
            "default_role": "catalog_analyst"
        })),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::UNPROCESSABLE_ENTITY,
        "non-viewer default role: {body}"
    );

    // Read-only `viewer` role is accepted and domains are normalized/deduplicated.
    let (s, body) = send_json(
        &app,
        Method::PUT,
        "/api/settings/signup",
        Some(&admin_login.access_token),
        Some(json!({
            "enabled": true,
            "allowed_domains": [" @ACME.COM ", "subsidiary.io", "acme.com"],
            "default_role": "viewer"
        })),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "update settings: {body}");
    let updated: WorkspaceSignupSettings = serde_json::from_value(body).expect("updated");
    assert!(updated.enabled);
    assert_eq!(updated.allowed_domains, vec!["acme.com", "subsidiary.io"]);
    assert_eq!(updated.default_role, "viewer");
    assert!(updated.updated_at.is_some());

    // Attempting to add a high-risk permission to or delete the active default `viewer` role fails with 409.
    let viewer_id = unbak_server::models::Role::Viewer.built_in_id();
    let (s, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{viewer_id}"),
        Some(&admin_login.access_token),
        Some(json!({
            "permissions": ["catalog:read", "audit:read", "users:manage"]
        })),
    )
    .await;
    assert!(
        s == StatusCode::CONFLICT || s == StatusCode::UNPROCESSABLE_ENTITY,
        "escalating default viewer role should fail: {s} {body}"
    );

    // Audit log recorded the settings update.
    let (s, body) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=settings.signup.update",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(body).expect("audit list");
    assert_eq!(audit.entries.len(), 1);
    assert_eq!(audit.entries[0].resource_kind, "signup_settings");
}

#[tokio::test]
async fn pqc_self_service_signup_enforces_domain_allowlist_and_uniqueness() {
    let (store, app) = setup_router();
    let admin_pw = format!("Adm!{}", uuid::Uuid::new_v4().simple());
    let signup_pw = format!("Sgn!{}", uuid::Uuid::new_v4().simple());
    let signup_pw_2 = format!("Sgn2!{}", uuid::Uuid::new_v4().simple());
    bootstrap_user(&store, "admin", &admin_pw, vec![Role::Admin]).await;
    let admin_login = login_user(&app, "admin", &admin_pw).await;

    // Enable signup for acme.com with default role viewer.
    let (s, body) = send_json(
        &app,
        Method::PUT,
        "/api/settings/signup",
        Some(&admin_login.access_token),
        Some(json!({
            "enabled": true,
            "allowed_domains": ["acme.com"],
            "default_role": "viewer"
        })),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "enable signup: {body}");

    // Public status endpoint now reports enabled: true without leaking allowed_domains.
    let (s, body) = send_json(&app, Method::GET, "/api/auth/signup/status", None, None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(body, json!({ "enabled": true }));

    let pqc_keys = fetch_pqc_keys(&app).await;

    // Disallowed domain fails with 403 and does not leak acme.com.
    let bad_domain_sealed =
        seal_password_pqc(&app, &pqc_keys, "auth.signup:external.user", &signup_pw).await;
    let (s, body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "External User",
            "email": "external@gmail.com",
            "username": "external.user",
            "pqc_encrypted_password": bad_domain_sealed
        })),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "disallowed domain: {body}");
    let body_text = body.to_string();
    assert!(
        !body_text.contains("acme.com"),
        "error message must not leak internal allowlist entries: {body_text}"
    );

    // Suffix-spoofing domain (evilacme.com) also rejected.
    let (s, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Spoof User",
            "email": "spoof@evilacme.com",
            "username": "spoof.user",
            "password": signup_pw
        })),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Valid PQC-sealed signup with allowed domain succeeds (201) and signs the user in.
    let sealed = seal_password_pqc(&app, &pqc_keys, "auth.signup:maya.lin", &signup_pw).await;
    let (s, body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Maya Lin",
            "email": "Maya.Lin@ACME.COM",
            "username": "maya.lin",
            "pqc_encrypted_password": sealed
        })),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "signup failed: {body}");
    let signup_resp: LoginResponse = serde_json::from_value(body).expect("parse LoginResponse");
    assert_eq!(signup_resp.user.username, "maya.lin");
    assert_eq!(signup_resp.user.display_name, "Maya Lin");
    assert_eq!(signup_resp.user.roles, vec!["viewer"]);
    assert!(signup_resp.pqc_transport.contains("ML-KEM-768"));

    // Returned bearer token works for authenticated endpoints (/api/auth/me).
    let (s, me_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&signup_resp.access_token),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "me failed: {me_body}");
    let me: UserProfile = serde_json::from_value(me_body).expect("parse me");
    assert_eq!(me.id, signup_resp.user.id);

    // Duplicate username fails with uniform 403 without exposing existing user profile details.
    let dup_sealed = seal_password_pqc(&app, &pqc_keys, "auth.signup:maya.lin", &signup_pw_2).await;
    let (s, dup_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Another Person",
            "email": "another@acme.com",
            "username": "maya.lin",
            "pqc_encrypted_password": dup_sealed
        })),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "duplicate username: {dup_body}");
    assert!(!dup_body.to_string().contains("Maya Lin"));

    // Duplicate email (case-insensitive) fails with uniform 403 without exposing existing username/display_name.
    let dup_email_sealed =
        seal_password_pqc(&app, &pqc_keys, "auth.signup:maya.lin2", &signup_pw_2).await;
    let (s, dup_email_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Another Person",
            "email": "maya.lin@acme.com",
            "username": "maya.lin2",
            "pqc_encrypted_password": dup_email_sealed
        })),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::FORBIDDEN,
        "duplicate email: {dup_email_body}"
    );
    assert!(!dup_email_body.to_string().contains("Maya Lin"));

    // Audit log recorded the self-service signup event.
    let (s, audit_body) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=user.signup",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit list");
    assert_eq!(audit.entries.len(), 1);
    assert_eq!(audit.entries[0].resource_kind, "user");
    assert_eq!(
        audit.entries[0].resource_id,
        signup_resp.user.id.to_string()
    );
}
