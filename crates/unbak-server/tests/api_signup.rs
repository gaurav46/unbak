//! Integration tests for opt-in self-service signup with domain allowlist,
//! admin policy management (`GET`/`PUT /api/settings/signup`), strict read-only role allowlist,
//! isolated signup concurrency limiting, anti-enumeration uniform rejection,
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
    RoleRecord, SignupStatusResponse, UserProfile, WorkspaceSignupSettings,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

fn ephemeral_test_password(tag: &str) -> String {
    format!("{tag}-{}-Aa1!", Uuid::new_v4().simple())
}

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

    let (status, body) = send_json(&app, Method::GET, "/api/auth/signup/status", None, None).await;
    assert_eq!(status, StatusCode::OK);
    let parsed: SignupStatusResponse = serde_json::from_value(body).expect("parse status");
    assert!(!parsed.enabled);

    let signup_pass = ephemeral_test_password("signup-disabled");
    let (signup_status, signup_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Maya Lin",
            "email": "maya.lin@acme.com",
            "username": "maya.lin",
            "password": signup_pass
        })),
    )
    .await;
    assert_eq!(signup_status, StatusCode::FORBIDDEN, "body: {signup_body}");
}

#[tokio::test]
async fn signup_settings_require_users_manage_and_restrict_roles_to_read_only_allowlist() {
    let (store, app) = setup_router();
    let admin_pass = ephemeral_test_password("admin");
    let viewer_pass = ephemeral_test_password("viewer");
    bootstrap_user(&store, "admin", &admin_pass, vec![Role::Admin]).await;
    bootstrap_user(&store, "viewer", &viewer_pass, vec![Role::Viewer]).await;

    let admin_login = login_user(&app, "admin", &admin_pass).await;
    let viewer_login = login_user(&app, "viewer", &viewer_pass).await;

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

    // All non-viewer built-in roles (admin, approver, operator, data_steward) are rejected (422).
    for forbidden_role in ["admin", "approver", "operator", "data_steward"] {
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

    // Custom role with write or non-allowlisted permissions -> rejected as default signup role.
    for (name, perms) in [
        ("risky_custom", json!(["catalog:read", "keys:manage"])),
        ("steward_writer", json!(["catalog:read", "docs:write"])),
        ("audit_reader", json!(["catalog:read", "audit:read"])),
    ] {
        let (s, body) = send_json(
            &app,
            Method::POST,
            "/api/roles",
            Some(&admin_login.access_token),
            Some(json!({
                "name": name,
                "display_name": name,
                "description": "Not allowed for unverified signup",
                "permissions": perms
            })),
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "create role {name}: {body}");

        let (s, body) = send_json(
            &app,
            Method::PUT,
            "/api/settings/signup",
            Some(&admin_login.access_token),
            Some(json!({
                "enabled": true,
                "allowed_domains": ["acme.com"],
                "default_role": name
            })),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::UNPROCESSABLE_ENTITY,
            "role {name} should be rejected: {body}"
        );
    }

    // Create a read-only catalog_browser custom role (catalog:read only) -> accepted and protected.
    let (s, body) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_login.access_token),
        Some(json!({
            "name": "catalog_browser",
            "display_name": "Catalog Browser",
            "description": "Read-only catalog access",
            "permissions": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "create safe role: {body}");
    let safe_role: RoleRecord = serde_json::from_value(body).expect("parse safe role");

    let (s, body) = send_json(
        &app,
        Method::PUT,
        "/api/settings/signup",
        Some(&admin_login.access_token),
        Some(json!({
            "enabled": true,
            "allowed_domains": [" @ACME.COM ", "subsidiary.io", "acme.com"],
            "default_role": "catalog_browser"
        })),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "update settings: {body}");
    let updated: WorkspaceSignupSettings = serde_json::from_value(body).expect("updated");
    assert!(updated.enabled);
    assert_eq!(updated.allowed_domains, vec!["acme.com", "subsidiary.io"]);
    assert_eq!(updated.default_role, "catalog_browser");
    assert!(updated.updated_at.is_some());

    // Attempting to expand the active default signup role beyond catalog:read fails with 409.
    for extra_perm in ["docs:write", "users:manage"] {
        let (s, body) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/roles/{}", safe_role.id),
            Some(&admin_login.access_token),
            Some(json!({
                "permissions": ["catalog:read", extra_perm]
            })),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::CONFLICT,
            "escalating default role with {extra_perm}: {body}"
        );
    }

    // Attempting to delete the active default signup role fails with 409.
    let (s, body) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/roles/{}", safe_role.id),
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "deleting default role: {body}");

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
async fn pqc_self_service_signup_enforces_domain_allowlist_and_uniform_rejection() {
    let (store, app) = setup_router();
    let admin_pass = ephemeral_test_password("admin");
    bootstrap_user(&store, "admin", &admin_pass, vec![Role::Admin]).await;
    let admin_login = login_user(&app, "admin", &admin_pass).await;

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
    let signup_pass_1 = ephemeral_test_password("signup-one");
    let signup_pass_2 = ephemeral_test_password("signup-two");

    // Disallowed domain fails with 403 and does not leak acme.com.
    let bad_domain_sealed =
        seal_password_pqc(&app, &pqc_keys, "auth.signup:external.user", &signup_pass_1).await;
    let (bad_domain_status, bad_domain_body) = send_json(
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
    assert_eq!(
        bad_domain_status,
        StatusCode::FORBIDDEN,
        "disallowed domain: {bad_domain_body}"
    );
    let body_text = bad_domain_body.to_string();
    assert!(
        !body_text.contains("acme.com"),
        "error message must not leak internal allowlist entries: {body_text}"
    );

    // Suffix-spoofing domain (evilacme.com) also rejected with the same uniform 403.
    let (spoof_status, spoof_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Spoof User",
            "email": "spoof@evilacme.com",
            "username": "spoof.user",
            "password": signup_pass_1
        })),
    )
    .await;
    assert_eq!(spoof_status, StatusCode::FORBIDDEN);
    assert_eq!(spoof_body, bad_domain_body);

    // Valid PQC-sealed signup with allowed domain succeeds (201) and signs the user in.
    let sealed = seal_password_pqc(&app, &pqc_keys, "auth.signup:maya.lin", &signup_pass_1).await;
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
    assert_eq!(s, StatusCode::CREATED, "pqc signup failed: {body}");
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

    // Duplicate username returns the EXACT SAME 403 error as a disallowed domain
    // (preventing both allowlist probing and account enumeration).
    let dup_sealed =
        seal_password_pqc(&app, &pqc_keys, "auth.signup:maya.lin", &signup_pass_2).await;
    let (dup_status, dup_body) = send_json(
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
    assert_eq!(
        dup_status,
        StatusCode::FORBIDDEN,
        "duplicate username: {dup_body}"
    );
    assert_eq!(dup_body, bad_domain_body);
    assert!(!dup_body.to_string().contains("Maya Lin"));

    // Duplicate email (case-insensitive) also returns the EXACT SAME 403 error.
    let dup_email_sealed =
        seal_password_pqc(&app, &pqc_keys, "auth.signup:maya.lin2", &signup_pass_2).await;
    let (dup_email_status, dup_email_body) = send_json(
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
        dup_email_status,
        StatusCode::FORBIDDEN,
        "duplicate email: {dup_email_body}"
    );
    assert_eq!(dup_email_body, bad_domain_body);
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

#[tokio::test]
async fn signup_concurrency_is_isolated_from_login_semaphore() {
    let store = Arc::new(InMemoryStore::new());
    let admin_pass = ephemeral_test_password("admin-isolation");
    bootstrap_user(&store, "admin", &admin_pass, vec![Role::Admin]).await;

    let state = AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>)
        .with_signup_concurrency_limit(1);
    let signup_sem = state.signup_semaphore();
    let app = build_router(state);

    // Hold the sole signup concurrency permit to simulate saturated signup traffic.
    let _held_permit = signup_sem.acquire_owned().await.expect("acquire permit");

    let signup_pass = ephemeral_test_password("signup-429");
    let (signup_status, signup_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/signup",
        None,
        Some(json!({
            "display_name": "Queued User",
            "email": "queued@acme.com",
            "username": "queued.user",
            "password": signup_pass
        })),
    )
    .await;
    assert_eq!(
        signup_status,
        StatusCode::TOO_MANY_REQUESTS,
        "saturated signup must shed with 429: {signup_body}"
    );

    // Existing login endpoint remains completely unaffected by signup saturation.
    let admin_login = login_user(&app, "admin", &admin_pass).await;
    assert_eq!(admin_login.user.username, "admin");
}
