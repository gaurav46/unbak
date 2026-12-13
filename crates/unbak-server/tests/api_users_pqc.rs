//! Integration tests for granular RBAC permissions, Admin user & role management, safety
//! guardrails (self-lockout, last-admin, instant session revocation, four-eyes preservation),
//! and end-to-end NIST Post-Quantum Cryptography (`ML-KEM-768` + `ML-DSA-65`).

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use jiff::SignedDuration;
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_keys::{
    ML_DSA_65_VK_LEN, ML_KEM_768_EK_LEN, PQC_CREDENTIAL_ENVELOPE_ALGORITHM, PQC_SIG_ALGORITHM,
    encapsulate_seal,
};
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, LoginResponse, Permission, PqcChallengeResponse,
    PqcPublicKeysResponse, Role, RoleRecord, UserProfile,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, PQC_TOKEN_PREFIX, build_router,
    hash_password_async, secret_string,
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

fn seal_password_pqc_with_challenge(
    keys: &PqcPublicKeysResponse,
    aad_prefix: &str,
    challenge: &str,
    password: &str,
) -> Value {
    let ek_bytes = STANDARD
        .decode(&keys.credential_kem.public_key_b64)
        .expect("decode EK");
    let aad = format!("{aad_prefix}:{challenge}");
    let mut env = encapsulate_seal(
        &ek_bytes,
        &keys.credential_kem.key_id,
        aad.as_bytes(),
        password.as_bytes(),
    )
    .expect("encapsulate_seal");
    env.challenge = Some(challenge.to_owned());
    serde_json::to_value(&env).expect("serialize envelope")
}

async fn seal_password_pqc(
    app: &Router,
    keys: &PqcPublicKeysResponse,
    aad_prefix: &str,
    password: &str,
) -> Value {
    let challenge = fetch_pqc_challenge(app).await;
    seal_password_pqc_with_challenge(keys, aad_prefix, &challenge.challenge, password)
}

async fn pqc_login(
    app: &Router,
    keys: &PqcPublicKeysResponse,
    username: &str,
    password: &str,
) -> (StatusCode, Value) {
    let aad_prefix = format!("auth.login:{username}");
    let env = seal_password_pqc(app, keys, &aad_prefix, password).await;
    send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": username,
            "pqc_encrypted_password": env
        })),
    )
    .await
}

async fn bootstrap_admin(store: &InMemoryStore, username: &str, password: &str) -> UserProfile {
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Admin {username}"),
            password_hash: hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin")
}

#[tokio::test]
async fn pqc_ml_kem_768_login_ml_dsa_65_tokens_and_tamper_rejection() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;

    let keys = fetch_pqc_keys(&app).await;
    assert_eq!(keys.credential_kem.algorithm, "ML-KEM-768");
    assert_eq!(keys.credential_kem.standard, "NIST FIPS 203");
    assert_eq!(
        STANDARD
            .decode(&keys.credential_kem.public_key_b64)
            .expect("ek")
            .len(),
        ML_KEM_768_EK_LEN
    );
    assert_eq!(keys.audit_signing.algorithm, PQC_SIG_ALGORITHM);
    assert_eq!(keys.audit_signing.standard, "NIST FIPS 204");
    assert_eq!(
        STANDARD
            .decode(&keys.audit_signing.public_key_b64)
            .expect("vk")
            .len(),
        ML_DSA_65_VK_LEN
    );
    assert_eq!(keys.token_signing.algorithm, PQC_SIG_ALGORITHM);

    // PQC ML-KEM-768 encrypted login succeeds and mints an ML-DSA-65 signed bearer token.
    let (status, body) = pqc_login(&app, &keys, "casey.admin", "synthetic-admin-pass-1").await;
    assert_eq!(status, StatusCode::OK, "pqc login failed: {body}");
    let login: LoginResponse = serde_json::from_value(body).expect("parse LoginResponse");
    assert_eq!(login.pqc_transport, PQC_CREDENTIAL_ENVELOPE_ALGORITHM);
    assert_eq!(login.token_signature_algorithm, PQC_SIG_ALGORITHM);
    assert!(login.access_token.starts_with(PQC_TOKEN_PREFIX));
    assert_eq!(login.user.active_sessions, 1);
    assert!(login.user.permissions.contains(&Permission::UsersManage));
    assert!(login.user.permissions.contains(&Permission::RolesManage));
    // Separation of duties preserved by default on built-in admin.
    assert!(!login.user.permissions.contains(&Permission::SamplesUnmask));
    assert!(
        !login
            .user
            .permissions
            .contains(&Permission::PoliciesApprove)
    );

    // Valid PQC bearer token authenticates /api/auth/me.
    let (st, me_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let me: UserProfile = serde_json::from_value(me_body).expect("parse me");
    assert_eq!(me.username, "casey.admin");

    // Tampered ML-DSA-65 signature on bearer token is rejected with 401.
    let mut forged = login.access_token.clone();
    let tail = forged.pop().expect("non-empty");
    forged.push(if tail == 'A' { 'B' } else { 'A' });
    let (st, _) = send_json(&app, Method::GET, "/api/auth/me", Some(&forged), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Wrong AAD on ML-KEM-768 credential envelope fails closed with 422.
    let wrong_aad_env = seal_password_pqc(
        &app,
        &keys,
        "auth.login:other.user",
        "synthetic-admin-pass-1",
    )
    .await;
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": wrong_aad_env
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Neither password nor pqc_encrypted_password fails with 422.
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": "casey.admin" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn admin_user_role_permission_overrides_session_revocation_and_guardrails() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin = bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    let (_, admin_login_val) =
        pqc_login(&app, &keys, "casey.admin", "synthetic-admin-pass-1").await;
    let admin_login: LoginResponse = serde_json::from_value(admin_login_val).expect("login");
    let admin_tok = admin_login.access_token;

    // GET /api/permissions returns all 16 permissions with high_risk flags.
    let (st, perms_val) = send_json(
        &app,
        Method::GET,
        "/api/permissions",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let perms = perms_val.as_array().expect("permissions array");
    assert_eq!(perms.len(), 16);

    // GET /api/roles returns the 5 seeded built-in roles.
    let (st, roles_val) = send_json(&app, Method::GET, "/api/roles", Some(&admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let roles: Vec<RoleRecord> = serde_json::from_value(roles_val).expect("parse roles");
    assert_eq!(roles.len(), 5);
    assert!(roles.iter().all(|r| r.built_in));
    let admin_role = roles
        .iter()
        .find(|r| r.name == "admin")
        .expect("admin role");

    // Built-in roles cannot be deleted; admin role cannot drop users:manage or roles:manage.
    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/roles/{}", admin_role.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{}", admin_role.id),
        Some(&admin_tok),
        Some(json!({ "permissions": ["catalog:read"] })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Create custom role `compliance_auditor`.
    let (st, custom_role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_tok),
        Some(json!({
            "name": "compliance_auditor",
            "display_name": "Compliance Auditor",
            "description": "Read-only governance auditor with key metadata and PQC audit access",
            "permissions": ["catalog:read", "audit:read", "keys:read"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create role failed: {custom_role_val}"
    );
    let custom_role: RoleRecord = serde_json::from_value(custom_role_val).expect("custom role");
    assert!(!custom_role.built_in);
    assert_eq!(custom_role.permissions.len(), 3);

    // Create new user with ML-KEM-768 encapsulated password + custom role + explicit grant/deny overrides.
    let create_env = seal_password_pqc(
        &app,
        &keys,
        "users.create:taylor.auditor",
        "synthetic-auditor-pass-9",
    )
    .await;
    let (st, created_user_val) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(json!({
            "username": "taylor.auditor",
            "display_name": "Taylor Auditor",
            "pqc_encrypted_password": create_env,
            "roles": ["compliance_auditor"],
            "permission_overrides": [
                {
                    "permission": "docs:write",
                    "effect": "grant",
                    "reason": "Annotate compliance glossary"
                },
                {
                    "permission": "keys:read",
                    "effect": "deny",
                    "reason": "Scoped out of key metadata for this audit"
                }
            ]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create user failed: {created_user_val}"
    );
    let auditor: UserProfile = serde_json::from_value(created_user_val).expect("auditor profile");
    // Effective permissions: catalog:read + audit:read + docs:write (grant) - keys:read (deny).
    assert!(auditor.permissions.contains(&Permission::CatalogRead));
    assert!(auditor.permissions.contains(&Permission::AuditRead));
    assert!(auditor.permissions.contains(&Permission::DocsWrite));
    assert!(!auditor.permissions.contains(&Permission::KeysRead));

    // Sign in as newly created user via ML-KEM-768.
    let (st, aud_login_val) =
        pqc_login(&app, &keys, "taylor.auditor", "synthetic-auditor-pass-9").await;
    assert_eq!(st, StatusCode::OK);
    let aud_login: LoginResponse = serde_json::from_value(aud_login_val).expect("auditor login");
    let aud_tok = aud_login.access_token;

    // Enforce custom role & override permissions across API endpoints!
    let (st, _) = send_json(&app, Method::GET, "/api/audit", Some(&aud_tok), None).await;
    assert_eq!(st, StatusCode::OK, "audit:read from custom role allowed");

    let (st, _) = send_json(&app, Method::GET, "/api/keys", Some(&aud_tok), None).await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "explicit deny override on keys:read must beat role permission"
    );

    let (st, _) = send_json(
        &app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&aud_tok),
        Some(json!({
            "object_kind": "glossary",
            "object_ref": "hipaa.safe_harbor",
            "description": "Synthetic compliance note",
            "tags": ["compliance"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "explicit grant on docs:write allowed");

    // Non-admin cannot access user/role/PQC-rotation endpoints.
    for (method, path) in [
        (Method::GET, "/api/users"),
        (Method::GET, "/api/roles"),
        (Method::POST, "/api/crypto/pqc-keys/rotate"),
    ] {
        let body = if method == Method::POST {
            Some(json!({"reason": "unauthorized"}))
        } else {
            None
        };
        let (st, _) = send_json(&app, method, path, Some(&aud_tok), body).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "expected 403 for {path}");
    }

    // Shrinking a role's permissions IMMEDIATELY revokes active sessions of users assigned that role.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{}", custom_role.id),
        Some(&admin_tok),
        Some(json!({ "permissions": ["catalog:read"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Old auditor token is immediately revoked (401)!
    let (st, _) = send_json(&app, Method::GET, "/api/audit", Some(&aud_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Re-login reflects reduced permissions (`audit:read` now forbidden).
    let (st, aud_login2_val) =
        pqc_login(&app, &keys, "taylor.auditor", "synthetic-auditor-pass-9").await;
    assert_eq!(st, StatusCode::OK);
    let aud_tok2 = serde_json::from_value::<LoginResponse>(aud_login2_val)
        .expect("relogin")
        .access_token;
    let (st, _) = send_json(&app, Method::GET, "/api/audit", Some(&aud_tok2), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Reset password via ML-KEM-768 revokes active sessions and replaces credentials.
    let reset_env = seal_password_pqc(
        &app,
        &keys,
        &format!("users.reset-password:{}", auditor.id),
        "synthetic-rotated-pass-77",
    )
    .await;
    let (st, reset_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/reset-password", auditor.id),
        Some(&admin_tok),
        Some(json!({ "pqc_encrypted_password": reset_env })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reset_body["revoked_count"], 1);
    let (st, _) = send_json(&app, Method::GET, "/api/auth/me", Some(&aud_tok2), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Old password rejected, new password works.
    let (st, _) = pqc_login(&app, &keys, "taylor.auditor", "synthetic-auditor-pass-9").await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, aud_login3_val) =
        pqc_login(&app, &keys, "taylor.auditor", "synthetic-rotated-pass-77").await;
    assert_eq!(st, StatusCode::OK);
    let aud_tok3 = serde_json::from_value::<LoginResponse>(aud_login3_val)
        .expect("login 3")
        .access_token;

    // Explicit revoke-sessions revokes active session immediately.
    let (st, rev_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", auditor.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rev_body["revoked_count"], 1);
    let (st, _) = send_json(&app, Method::GET, "/api/auth/me", Some(&aud_tok3), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Self-lockout & last-admin protection guardrails.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", admin.id),
        Some(&admin_tok),
        Some(json!({ "active": false })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "cannot deactivate self");

    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", admin.id),
        Some(&admin_tok),
        Some(json!({ "roles": ["viewer"] })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "cannot strip own admin role");

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/users/{}", admin.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "cannot delete self");

    // Cannot delete custom role while still assigned to taylor.auditor.
    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/roles/{}", custom_role.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Reassign taylor.auditor to viewer, then delete custom role and delete user.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", auditor.id),
        Some(&admin_tok),
        Some(json!({ "roles": ["viewer"], "active": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, del_role) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/roles/{}", custom_role.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(del_role["deleted"], true);

    let (st, del_user) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/users/{}", auditor.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(del_user["deleted"], true);
}

#[tokio::test]
async fn pqc_key_rotation_preserves_audit_verification_and_four_eyes_stays_enforced() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;

    let keys_v1 = fetch_pqc_keys(&app).await;
    assert_eq!(keys_v1.credential_kem.key_id, "pqc-kem-v1");
    assert_eq!(keys_v1.audit_signing.key_id, "pqc-audit-v1");
    assert!(keys_v1.retired_signing_keys.is_empty());

    let (_, login_val) = pqc_login(&app, &keys_v1, "casey.admin", "synthetic-admin-pass-1").await;
    let admin_tok = serde_json::from_value::<LoginResponse>(login_val)
        .expect("login")
        .access_token;

    // Rotate both ML-KEM-768 and ML-DSA-65 keys.
    let (st, rot_val) = send_json(
        &app,
        Method::POST,
        "/api/crypto/pqc-keys/rotate",
        Some(&admin_tok),
        Some(json!({
            "reason": "Quarterly post-quantum key rotation",
            "rotate_kem": true,
            "rotate_signing": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "pqc rotate failed: {rot_val}");
    let keys_v2: PqcPublicKeysResponse = serde_json::from_value(rot_val).expect("parse v2 keys");
    assert_eq!(keys_v2.credential_kem.key_id, "pqc-kem-v2");
    assert_eq!(keys_v2.audit_signing.key_id, "pqc-audit-v2");
    assert_eq!(keys_v2.token_signing.key_id, "pqc-token-v2");
    assert_eq!(keys_v2.retired_signing_keys.len(), 2);

    // Pre-rotation bearer token STILL authenticates cleanly via retired token verifying key.
    let (st, _) = send_json(&app, Method::GET, "/api/auth/me", Some(&admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);

    // Stale KEM v1 envelope is rejected after rotation; KEM v2 envelope succeeds.
    let (st, _) = pqc_login(&app, &keys_v1, "casey.admin", "synthetic-admin-pass-1").await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let (st, _) = pqc_login(&app, &keys_v2, "casey.admin", "synthetic-admin-pass-1").await;
    assert_eq!(st, StatusCode::OK);

    // Audit log contains entries signed by BOTH pqc-audit-v1 AND pqc-audit-v2, and all verify!
    let (st, audit_val) = send_json(&app, Method::GET, "/api/audit", Some(&admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_val).expect("parse audit");
    assert!(audit.chain_valid);
    assert!(audit.pqc_verified);
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.pqc_key_id.as_deref() == Some("pqc-audit-v1"))
    );
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.pqc_key_id.as_deref() == Some("pqc-audit-v2"))
    );

    let (st, verify_val) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_val).expect("parse verify");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
    assert_eq!(verify.entries_checked, verify.signed_entries);
    assert!(verify.entries_checked >= 3);
    assert!(verify.error.is_none());

    // Four-eyes invariant remains enforced even if a custom role grants BOTH policies:author AND policies:approve!
    let (st, dual_role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_tok),
        Some(json!({
            "name": "dual_governance",
            "display_name": "Dual Governance",
            "description": "Has both author and approve permissions to verify four-eyes invariant",
            "permissions": ["catalog:read", "connections:manage", "policies:author", "policies:approve"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create dual role: {dual_role_val}");

    let dual_env = seal_password_pqc(
        &app,
        &keys_v2,
        "users.create:dual.user",
        "synthetic-dual-pass-8",
    )
    .await;
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(json!({
            "username": "dual.user",
            "display_name": "Dual User",
            "pqc_encrypted_password": dual_env,
            "roles": ["dual_governance"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (_, dual_login_val) = pqc_login(&app, &keys_v2, "dual.user", "synthetic-dual-pass-8").await;
    let dual_tok = serde_json::from_value::<LoginResponse>(dual_login_val)
        .expect("dual login")
        .access_token;

    let (_, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&dual_tok),
        Some(json!({"name": "c-four-eyes", "kind": "mssql-bak", "config": {}})),
    )
    .await;
    let (_, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&dual_tok),
        Some(json!({"name": "s-four-eyes", "kind": "clickhouse", "config": {}})),
    )
    .await;
    let (_, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&dual_tok),
        Some(json!({
            "name": "pol-four-eyes",
            "connection_id": conn["id"],
            "sink_id": sink["id"],
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    let pol_id = pol["id"].as_str().expect("pol id");
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions"),
        Some(&dual_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{ "column": "id", "classification": "public", "action": "keep" }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/submit"),
        Some(&dual_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, err_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/approve"),
        Some(&dual_tok),
        Some(json!({"comment": "self-approval attempt"})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err_body["error"]["code"], "four_eyes_violation");
}

#[tokio::test]
async fn pqc_credential_envelopes_reject_replay_missing_unknown_expired_and_rotated_challenges() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    // 1. Replaying an identical POST /api/auth/login envelope is rejected on the second call.
    let login_env = seal_password_pqc(
        &app,
        &keys,
        "auth.login:casey.admin",
        "synthetic-admin-pass-1",
    )
    .await;
    let login_payload = json!({
        "username": "casey.admin",
        "pqc_encrypted_password": login_env
    });
    let (st1, body1) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(login_payload.clone()),
    )
    .await;
    assert_eq!(st1, StatusCode::OK, "initial login should succeed: {body1}");
    let admin_tok = serde_json::from_value::<LoginResponse>(body1)
        .expect("parse LoginResponse")
        .access_token;

    let (st2, body2) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(login_payload),
    )
    .await;
    assert_eq!(
        st2,
        StatusCode::UNPROCESSABLE_ENTITY,
        "replayed login envelope must be rejected: {body2}"
    );

    // 2. Replaying an identical POST /api/users envelope is rejected on the second call.
    let create_env = seal_password_pqc(
        &app,
        &keys,
        "users.create:replay.user",
        "synthetic-replay-pass-1",
    )
    .await;
    let create_payload = json!({
        "username": "replay.user",
        "display_name": "Replay User",
        "pqc_encrypted_password": create_env,
        "roles": ["viewer"]
    });
    let (st1, created_val) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(create_payload.clone()),
    )
    .await;
    assert_eq!(
        st1,
        StatusCode::CREATED,
        "initial create_user should succeed: {created_val}"
    );
    let created_user: UserProfile =
        serde_json::from_value(created_val).expect("parse created UserProfile");

    let (st2, body2) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(create_payload),
    )
    .await;
    assert_eq!(
        st2,
        StatusCode::UNPROCESSABLE_ENTITY,
        "replayed create_user envelope must be rejected before user lookup/creation: {body2}"
    );

    // 3. Replaying an identical POST /api/users/{id}/reset-password envelope is rejected on the second call.
    let reset_env = seal_password_pqc(
        &app,
        &keys,
        &format!("users.reset-password:{}", created_user.id),
        "synthetic-replay-pass-2",
    )
    .await;
    let reset_payload = json!({ "pqc_encrypted_password": reset_env });
    let reset_uri = format!("/api/users/{}/reset-password", created_user.id);
    let (st1, body1) = send_json(
        &app,
        Method::POST,
        &reset_uri,
        Some(&admin_tok),
        Some(reset_payload.clone()),
    )
    .await;
    assert_eq!(
        st1,
        StatusCode::OK,
        "initial reset_user_password should succeed: {body1}"
    );
    let (st2, body2) = send_json(
        &app,
        Method::POST,
        &reset_uri,
        Some(&admin_tok),
        Some(reset_payload),
    )
    .await;
    assert_eq!(
        st2,
        StatusCode::UNPROCESSABLE_ENTITY,
        "replayed reset_user_password envelope must be rejected: {body2}"
    );

    // 4. Missing challenge field on PqcEncryptedEnvelope is rejected with 422.
    let ek_bytes = STANDARD
        .decode(&keys.credential_kem.public_key_b64)
        .expect("decode EK");
    let no_challenge_env = encapsulate_seal(
        &ek_bytes,
        &keys.credential_kem.key_id,
        b"auth.login:casey.admin",
        b"synthetic-admin-pass-1",
    )
    .expect("encapsulate_seal");
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": no_challenge_env
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 5. Unknown/fabricated challenge is rejected with 422.
    let fake_challenge_env = seal_password_pqc_with_challenge(
        &keys,
        "auth.login:casey.admin",
        "unissued-challenge-token",
        "synthetic-admin-pass-1",
    );
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": fake_challenge_env
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 6. Challenge issued before KEM key rotation is invalidated by rotation.
    let pre_rot_challenge = fetch_pqc_challenge(&app).await;
    let (st, rot_val) = send_json(
        &app,
        Method::POST,
        "/api/crypto/pqc-keys/rotate",
        Some(&admin_tok),
        Some(json!({
            "reason": "Invalidate pre-rotation challenges",
            "rotate_kem": true,
            "rotate_signing": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "rotate failed: {rot_val}");
    let keys_v2: PqcPublicKeysResponse = serde_json::from_value(rot_val).expect("parse v2 keys");
    let pre_rot_env = seal_password_pqc_with_challenge(
        &keys_v2,
        "auth.login:casey.admin",
        &pre_rot_challenge.challenge,
        "synthetic-admin-pass-1",
    );
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": pre_rot_env
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 7. Expired challenge is rejected deterministically with 422 (no wall-clock sleep).
    let short_ttl_store =
        Arc::new(InMemoryStore::new().with_pqc_challenge_ttl(SignedDuration::ZERO));
    let short_ttl_app = build_router(AppState::new(short_ttl_store.clone()));
    bootstrap_admin(&short_ttl_store, "casey.admin", "synthetic-admin-pass-1").await;
    let short_keys = fetch_pqc_keys(&short_ttl_app).await;
    let expired_env = seal_password_pqc(
        &short_ttl_app,
        &short_keys,
        "auth.login:casey.admin",
        "synthetic-admin-pass-1",
    )
    .await;
    let (st, body) = send_json(
        &short_ttl_app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": expired_env
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expired challenge must be rejected: {body}"
    );
    assert!(
        body.to_string().contains("has expired"),
        "expected specific expired-challenge error message, got: {body}"
    );
}
