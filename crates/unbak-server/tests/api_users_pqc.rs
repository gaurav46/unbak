//! Integration tests for granular RBAC permissions, Admin user & role management, safety
//! guardrails (self-lockout, last-admin, instant session revocation, four-eyes preservation),
//! and end-to-end NIST Post-Quantum Cryptography (`ML-KEM-768` + `ML-DSA-65`).

#![expect(clippy::expect_used)]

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
    assert_eq!(perms.len(), Permission::ALL.len());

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
    assert_eq!(audit.total, audit.entries.len() as u64);
    assert!(!audit.has_more);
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

    // Query pagination parameters slice entries while preserving total and chain validity.
    let (st, page_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=2&offset=1",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page: AuditListResponse = serde_json::from_value(page_val).expect("parse audit page");
    assert!(page.chain_valid);
    assert!(page.pqc_verified);
    assert_eq!(page.total, audit.total);
    assert_eq!(page.limit, 2);
    assert_eq!(page.offset, 1);
    assert_eq!(page.entries.len(), 2);
    assert_eq!(page.entries[0].seq, 2);
    assert_eq!(page.entries[1].seq, 3);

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
    // Provision a bootstrapped account holding both Admin and Approver so delegation satisfies the
    // privilege-subset check without allowing a standard Admin to mint `policies:approve`.
    let dual_admin_hash = hash_password_async(secret_string("synthetic-dual-admin-pass-1"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "dual.admin".to_owned(),
            display_name: "Dual Admin".to_owned(),
            password_hash: dual_admin_hash,
            roles: vec![Role::Admin, Role::Approver],
        })
        .await
        .expect("create dual admin");
    let (_, dual_admin_login_val) =
        pqc_login(&app, &keys_v2, "dual.admin", "synthetic-dual-admin-pass-1").await;
    let dual_admin_tok = serde_json::from_value::<LoginResponse>(dual_admin_login_val)
        .expect("dual admin login")
        .access_token;

    let (st, dual_role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&dual_admin_tok),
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
        Some(&dual_admin_tok),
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
async fn rbac_blocks_privilege_escalation_self_escalation_and_target_dominance_violations() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin = bootstrap_admin(&store, "bootadmin", "synthetic-admin-pass-1").await;
    let approver_hash = hash_password_async(secret_string("synthetic-approver-pass-1"))
        .await
        .expect("hash");
    let approver = store
        .create_user(NewUser {
            username: "bootapprover".to_owned(),
            display_name: "Bootstrap Approver".to_owned(),
            password_hash: approver_hash,
            roles: vec![Role::Approver],
        })
        .await
        .expect("create approver");

    let keys = fetch_pqc_keys(&app).await;
    let (_, admin_login_val) = pqc_login(&app, &keys, "bootadmin", "synthetic-admin-pass-1").await;
    let admin_tok = serde_json::from_value::<LoginResponse>(admin_login_val)
        .expect("admin login")
        .access_token;

    // Create delegated `role_only_mgr` (holds only `roles:manage`) and `user_only_mgr` (holds only `users:manage`).
    let (st, role_mgr_role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_tok),
        Some(json!({
            "name": "role_mgr",
            "display_name": "Role Manager",
            "description": "Delegated role manager",
            "permissions": ["roles:manage"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create role_mgr: {role_mgr_role_val}"
    );
    let role_mgr_role: RoleRecord =
        serde_json::from_value(role_mgr_role_val).expect("parse role_mgr");

    let (st, user_mgr_role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_tok),
        Some(json!({
            "name": "user_mgr",
            "display_name": "User Manager",
            "description": "Delegated user manager",
            "permissions": ["users:manage"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create user_mgr: {user_mgr_role_val}"
    );

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(json!({
            "username": "role_only_mgr",
            "display_name": "Role Only Manager",
            "password": "Synthetic-RoleMgr-Pass-1!",
            "roles": ["role_mgr"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(json!({
            "username": "user_only_mgr",
            "display_name": "User Only Manager",
            "password": "Synthetic-UserMgr-Pass-1!",
            "roles": ["user_mgr"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (_, role_login_val) =
        pqc_login(&app, &keys, "role_only_mgr", "Synthetic-RoleMgr-Pass-1!").await;
    let role_only_tok = serde_json::from_value::<LoginResponse>(role_login_val)
        .expect("role_only_mgr login")
        .access_token;

    let (_, user_login_val) =
        pqc_login(&app, &keys, "user_only_mgr", "Synthetic-UserMgr-Pass-1!").await;
    let user_only_tok = serde_json::from_value::<LoginResponse>(user_login_val)
        .expect("user_only_mgr login")
        .access_token;

    // Vector 1: role_only_mgr (only roles:manage) attempts to self-escalate by editing its own role.
    let (st_v1, body_v1) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{}", role_mgr_role.id),
        Some(&role_only_tok),
        Some(json!({
            "permissions": ["roles:manage", "samples:unmask", "keys:manage", "users:manage"]
        })),
    )
    .await;
    assert_eq!(st_v1, StatusCode::FORBIDDEN, "vector 1 body: {body_v1}");

    // Role manager also cannot create a new role with permissions it does not hold.
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&role_only_tok),
        Some(json!({
            "name": "escalated_role",
            "display_name": "Escalated Role",
            "description": "Unauthorized permissions",
            "permissions": ["roles:manage", "keys:manage"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "create_role subset check: {body}"
    );
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("keys:manage"),
        "error should name unauthorized permission: {body}"
    );

    // Vector 2: bootadmin (lacks samples:unmask & policies:approve) attempts self-escalation via overrides.
    let (st_v2, body_v2) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", admin.id),
        Some(&admin_tok),
        Some(json!({
            "permission_overrides": [
                { "permission": "samples:unmask", "effect": "grant" },
                { "permission": "policies:approve", "effect": "grant" }
            ]
        })),
    )
    .await;
    assert_eq!(st_v2, StatusCode::FORBIDDEN, "vector 2 body: {body_v2}");

    // Vector 2b: bootadmin attempts self-escalation via assigning the built-in approver role.
    let (st_v2b, body_v2b) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", admin.id),
        Some(&admin_tok),
        Some(json!({
            "roles": ["admin", "approver"]
        })),
    )
    .await;
    assert_eq!(st_v2b, StatusCode::FORBIDDEN, "vector 2b body: {body_v2b}");

    // Vector 3a: user_only_mgr (only users:manage) attempts to create higher-privileged approver.
    let (st_v3a, body_v3a) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&user_only_tok),
        Some(json!({
            "username": "escalated_approver",
            "display_name": "Escalated Approver",
            "password": "Escalated-Pass-4455!",
            "roles": ["approver"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(st_v3a, StatusCode::FORBIDDEN, "vector 3a body: {body_v3a}");

    // Vector 3b: user_only_mgr attempts to reset bootadmin password (target-dominance violation).
    let (st_v3b, body_v3b) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/reset-password", admin.id),
        Some(&user_only_tok),
        Some(json!({
            "password": "Takeover-Pass-5566!"
        })),
    )
    .await;
    assert_eq!(st_v3b, StatusCode::FORBIDDEN, "vector 3b body: {body_v3b}");

    // Cross-user target-dominance in update_user & delete_user:
    // user_only_mgr (lacks non-delegable permissions) cannot modify, reset, or delete bootadmin or bootapprover.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", admin.id),
        Some(&user_only_tok),
        Some(json!({ "display_name": "Hijacked Admin" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/users/{}", admin.id),
        Some(&user_only_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", approver.id),
        Some(&user_only_tok),
        Some(json!({ "active": false })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/reset-password", approver.id),
        Some(&user_only_tok),
        Some(json!({ "password": "Takeover-Approver-99!" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/users/{}", approver.id),
        Some(&user_only_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Role target-dominance in update_role (prevents stripping permissions from `approver` to
    // bypass user target-dominance, and blocks metadata-only edits on higher-privileged roles).
    let approver_role_id = Role::Approver.built_in_id();
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{approver_role_id}"),
        Some(&admin_tok),
        Some(json!({ "permissions": ["catalog:read"] })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "bootadmin must not strip permissions from approver role: {body}"
    );
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{approver_role_id}"),
        Some(&admin_tok),
        Some(json!({ "display_name": "Tampered Approver" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "bootadmin must not edit metadata on approver role: {body}"
    );

    // Delegated role_only_mgr (lacks `catalog:read`) cannot edit metadata or delete a custom role
    // holding `catalog:read`.
    let (st, higher_custom_role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_tok),
        Some(json!({
            "name": "catalog_reader_custom",
            "display_name": "Catalog Reader Custom",
            "description": "Custom role with catalog:read",
            "permissions": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let higher_custom_role: RoleRecord =
        serde_json::from_value(higher_custom_role_val).expect("parse higher_custom_role");

    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{}", higher_custom_role.id),
        Some(&role_only_tok),
        Some(json!({ "description": "Edited by lower-privileged role manager" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "role_only_mgr must not edit higher-privileged role metadata: {body}"
    );

    let (st, body) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/roles/{}", higher_custom_role.id),
        Some(&role_only_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "role_only_mgr must not delete higher-privileged role: {body}"
    );

    // Target-dominance in revoke_user_sessions: lower-privileged callers cannot kick sessions of
    // higher-privileged accounts.
    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", admin.id),
        Some(&user_only_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "user_only_mgr must not revoke bootadmin sessions: {body}"
    );

    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", approver.id),
        Some(&user_only_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "user_only_mgr must not revoke bootapprover sessions: {body}"
    );

    // Legitimate least-privilege administration still succeeds:
    // 1. role_only_mgr creates, edits, and deletes a role with a subset of its own permissions (`roles:manage`).
    let (st, sub_role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&role_only_tok),
        Some(json!({
            "name": "delegated_role_mgr",
            "display_name": "Delegated Role Manager",
            "description": "Equal-privilege delegated role",
            "permissions": ["roles:manage"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "legitimate create_role: {sub_role_val}"
    );
    let sub_role: RoleRecord = serde_json::from_value(sub_role_val).expect("parse sub_role");

    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/roles/{}", sub_role.id),
        Some(&role_only_tok),
        Some(json!({ "description": "Updated equal-privilege role" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/roles/{}", sub_role.id),
        Some(&role_only_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 2. user_only_mgr creates, updates, resets password of, revokes sessions of, and deletes an equal-privilege user.
    let (st, sub_user_val) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&user_only_tok),
        Some(json!({
            "username": "peer_user_mgr",
            "display_name": "Peer User Manager",
            "password": "Synthetic-PeerMgr-Pass-1!",
            "roles": ["user_mgr"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "legitimate create_user: {sub_user_val}"
    );
    let sub_user: UserProfile = serde_json::from_value(sub_user_val).expect("parse sub_user");

    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", sub_user.id),
        Some(&user_only_tok),
        Some(json!({ "display_name": "Updated Peer User Manager" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/reset-password", sub_user.id),
        Some(&user_only_tok),
        Some(json!({ "password": "Synthetic-PeerMgr-Pass-2!" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", sub_user.id),
        Some(&user_only_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/users/{}", sub_user.id),
        Some(&user_only_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn unknown_forged_pqc_token_matches_opaque_401_and_preserves_pqc_token_outcomes() {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use jiff::{SignedDuration, Timestamp};

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin = bootstrap_admin(&store, "probe.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    // Craft a structurally valid forged unbak_pqt_ token targeting the server's active key_id.
    let exp = (Timestamp::now() + SignedDuration::from_hours(1)).as_second();
    let claims_json = json!({
        "v": 1,
        "uid": "00000000-0000-0000-0000-000000000000",
        "exp": exp,
        "kid": keys.token_signing.key_id,
        "alg": PQC_SIG_ALGORITHM,
        "nonce": "0".repeat(64)
    });
    let claims_b64 = URL_SAFE_NO_PAD.encode(claims_json.to_string().as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(vec![0u8; 3309]);
    let forged_pqt = format!("{PQC_TOKEN_PREFIX}{claims_b64}.{sig_b64}");
    let unknown_tok = format!("nonpqc_test_{}", "0".repeat(64));

    let (st_pqt, body_pqt) =
        send_json(&app, Method::GET, "/api/auth/me", Some(&forged_pqt), None).await;
    let (st_tok, body_tok) =
        send_json(&app, Method::GET, "/api/auth/me", Some(&unknown_tok), None).await;
    assert_eq!(st_pqt, StatusCode::UNAUTHORIZED);
    assert_eq!(st_tok, StatusCode::UNAUTHORIZED);
    assert_eq!(body_pqt, body_tok);

    // Valid PQC token succeeds, tampered fails, expired fails, and revoked fails with identical 401.
    let (st, login_val) = pqc_login(&app, &keys, "probe.admin", "synthetic-admin-pass-1").await;
    assert_eq!(st, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(login_val).expect("login");

    let (st, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let mut tampered = login.access_token.clone();
    let tail = tampered.pop().expect("non-empty");
    tampered.push(if tail == 'A' { 'B' } else { 'A' });
    let (st, tampered_body) =
        send_json(&app, Method::GET, "/api/auth/me", Some(&tampered), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(tampered_body, body_tok);

    let expired_tok = store
        .mint_pqc_session_token_with_metadata(
            admin.id,
            "expired-session",
            Timestamp::now() - SignedDuration::from_secs(5),
            unbak_server::store::SessionClientMetadata::default(),
        )
        .await
        .expect("mint expired");
    let (st, expired_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(expired_tok.expose_secret().as_str()),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(expired_body, body_tok);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", admin.id),
        Some(&login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, revoked_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(revoked_body, body_tok);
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

#[tokio::test]
async fn pqc_challenge_flood_cannot_evict_legitimate_challenge_and_enforces_route_limits() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    // 1. Issue legitimate challenge C_legit.
    let victim = fetch_pqc_challenge(&app).await;

    // 2. Flood 4,096 unauthenticated POST /api/crypto/pqc-challenge requests.
    for _ in 0..4096 {
        let _ = fetch_pqc_challenge(&app).await;
    }

    // 3. Submit a tampered version of C_legit -> rejected with HTTP 422 without consuming C_legit.
    let mut tampered = victim.challenge.clone();
    let tail = tampered.pop().expect("non-empty challenge");
    tampered.push(if tail == 'A' { 'B' } else { 'A' });
    let tampered_env = seal_password_pqc_with_challenge(
        &keys,
        "auth.login:casey.admin",
        &tampered,
        "synthetic-admin-pass-1",
    );
    let (st_tampered, body_tampered) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": tampered_env
        })),
    )
    .await;
    assert_eq!(
        st_tampered,
        StatusCode::UNPROCESSABLE_ENTITY,
        "tampered challenge must be rejected: {body_tampered}"
    );

    // 4. Submit C_legit on POST /api/auth/login -> still valid after 4,096 flood requests!
    let victim_env = seal_password_pqc_with_challenge(
        &keys,
        "auth.login:casey.admin",
        &victim.challenge,
        "synthetic-admin-pass-1",
    );
    let (st_victim, body_victim) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": victim_env
        })),
    )
    .await;
    assert!(
        !body_victim
            .to_string()
            .contains("invalid, expired, or already-used PQC challenge token"),
        "legitimate challenge must not be evicted by flood: {body_victim}"
    );
    assert_eq!(
        st_victim,
        StatusCode::OK,
        "legitimate login with pre-flood challenge must succeed: {body_victim}"
    );

    // 5. Re-using C_legit with a fresh envelope is rejected with HTTP 422 (strict single-use).
    let reused_env = seal_password_pqc_with_challenge(
        &keys,
        "auth.login:casey.admin",
        &victim.challenge,
        "synthetic-admin-pass-1",
    );
    let (st_reused, body_reused) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": reused_env
        })),
    )
    .await;
    assert_eq!(
        st_reused,
        StatusCode::UNPROCESSABLE_ENTITY,
        "reused challenge with new ciphertext must be rejected: {body_reused}"
    );

    // 6. Oversized body on POST /api/crypto/pqc-challenge is rejected with HTTP 413.
    let oversized_req = Request::builder()
        .method(Method::POST)
        .uri("/api/crypto/pqc-challenge")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            "x".repeat(unbak_server::PQC_CHALLENGE_MAX_BODY_BYTES + 128),
        ))
        .expect("build oversized request");
    let oversized_resp = app.clone().oneshot(oversized_req).await.expect("oneshot");
    assert_eq!(oversized_resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn pqc_corrupt_ciphertext_cannot_consume_challenge_and_concurrent_replay_is_rejected() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(
        AppState::new(store.clone())
            .with_login_concurrency_limit(4)
            .with_argon2_limiter(unbak_server::Argon2Limiter::new(4)),
    );
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    // 1. Corrupt KEM ciphertext with a valid challenge fails at decapsulate_open WITHOUT consuming
    //    the challenge nonce (so unauthenticated corrupt-ciphertext floods cannot churn
    //    `consumed_challenges`).
    let fresh = fetch_pqc_challenge(&app).await;
    let corrupt_env = unbak_keys::PqcEncryptedEnvelope {
        key_id: keys.credential_kem.key_id.clone(),
        algorithm: unbak_keys::PQC_CREDENTIAL_ENVELOPE_ALGORITHM.to_owned(),
        kem_ciphertext_b64: STANDARD.encode([0x42u8; 32]),
        nonce_b64: STANDARD.encode([0x11u8; 12]),
        ciphertext_b64: STANDARD.encode([0x22u8; 32]),
        challenge: Some(fresh.challenge.clone()),
    };
    let (st_corrupt, body_corrupt) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": corrupt_env
        })),
    )
    .await;
    assert_eq!(
        st_corrupt,
        StatusCode::UNPROCESSABLE_ENTITY,
        "corrupt ciphertext must fail decapsulation: {body_corrupt}"
    );
    assert!(
        body_corrupt.to_string().contains("failed to decapsulate"),
        "expected decapsulation failure, got: {body_corrupt}"
    );

    // 2. Because Phase 1 did not consume `fresh`, a subsequent legitimate login with `fresh`
    //    still succeeds.
    let valid_env = seal_password_pqc_with_challenge(
        &keys,
        "auth.login:casey.admin",
        &fresh.challenge,
        "synthetic-admin-pass-1",
    );
    let (st_valid, body_valid) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "casey.admin",
            "pqc_encrypted_password": valid_env
        })),
    )
    .await;
    assert_eq!(
        st_valid,
        StatusCode::OK,
        "legitimate login after failed decapsulation on same challenge must succeed: {body_valid}"
    );

    // 3. Concurrent submission of the same valid challenge with two distinct valid envelopes:
    //    atomic Phase 2 re-check ensures at most one succeeds and the other returns HTTP 422.
    let race_challenge = fetch_pqc_challenge(&app).await;
    let env_a = seal_password_pqc_with_challenge(
        &keys,
        "auth.login:casey.admin",
        &race_challenge.challenge,
        "synthetic-admin-pass-1",
    );
    let env_b = seal_password_pqc_with_challenge(
        &keys,
        "auth.login:casey.admin",
        &race_challenge.challenge,
        "synthetic-admin-pass-1",
    );
    let (res_a, res_b) = tokio::join!(
        send_json(
            &app,
            Method::POST,
            "/api/auth/login",
            None,
            Some(json!({
                "username": "casey.admin",
                "pqc_encrypted_password": env_a
            })),
        ),
        send_json(
            &app,
            Method::POST,
            "/api/auth/login",
            None,
            Some(json!({
                "username": "casey.admin",
                "pqc_encrypted_password": env_b
            })),
        ),
    );
    let statuses = [res_a.0, res_b.0];
    assert!(
        statuses.contains(&StatusCode::OK) && statuses.contains(&StatusCode::UNPROCESSABLE_ENTITY),
        "exactly one concurrent redemption must succeed and the other must fail with 422: {res_a:?}, {res_b:?}"
    );
}

#[tokio::test]
async fn scoped_approver_delegation_lifecycle_and_four_eyes() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    // Bootstrap Administrator (mirrors main.rs: Admin + Operator + DataSteward; no Approver).
    let admin_hash = hash_password_async(secret_string("synthetic-admin-pass-1"))
        .await
        .expect("hash");
    let admin = store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Bootstrap Administrator".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin, Role::Operator, Role::DataSteward],
        })
        .await
        .expect("create bootstrap admin");

    let keys = fetch_pqc_keys(&app).await;
    let (_, admin_login_val) = pqc_login(&app, &keys, "admin", "synthetic-admin-pass-1").await;
    let admin_tok = serde_json::from_value::<LoginResponse>(admin_login_val)
        .expect("admin login")
        .access_token;

    // 1. Self-escalation remains blocked (cannot grant Approver or approver permissions to self).
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", admin.id),
        Some(&admin_tok),
        Some(json!({ "roles": ["admin", "operator", "data_steward", "approver"] })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "admin must not self-assign approver: {body}"
    );

    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", admin.id),
        Some(&admin_tok),
        Some(json!({
            "permission_overrides": [
                { "permission": "policies:approve", "effect": "grant" },
                { "permission": "samples:unmask", "effect": "grant" }
            ]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "admin must not self-grant approver permissions: {body}"
    );

    // 2. Admin provisions a new Approver user via POST /api/users with ML-KEM-768 encrypted password.
    let env_create = seal_password_pqc(
        &app,
        &keys,
        "users.create:morgan.new",
        "Synthetic-Approver-Pass-1!",
    )
    .await;
    let (st, created_val) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(json!({
            "username": "morgan.new",
            "display_name": "Morgan Approver",
            "pqc_encrypted_password": env_create,
            "roles": ["approver", "viewer"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "admin should create approver via scoped delegation: {created_val}"
    );
    let created: UserProfile = serde_json::from_value(created_val).expect("parse created approver");
    assert!(created.permissions.contains(&Permission::PoliciesApprove));
    assert!(created.permissions.contains(&Permission::SamplesUnmask));

    // 3. New Approver signs in and approves a policy version submitted by admin (four-eyes intact).
    let (_, approver_login_val) =
        pqc_login(&app, &keys, "morgan.new", "Synthetic-Approver-Pass-1!").await;
    let approver_tok = serde_json::from_value::<LoginResponse>(approver_login_val)
        .expect("approver login")
        .access_token;

    let (st, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "delegation-src",
            "kind": "mssql_bak",
            "config": { "bucket": "backups", "prefix": "prod/" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create connection: {conn_val}");
    let conn_id = conn_val["id"].as_str().expect("conn id");

    let (st, sink_val) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "delegation-sink",
            "kind": "iceberg",
            "object_store_url": "s3://lake/warehouse",
            "config": { "warehouse": "s3://lake/warehouse" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink: {sink_val}");
    let sink_id = sink_val["id"].as_str().expect("sink id");

    let (st, pol_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "delegation-policy",
            "description": "Delegation four-eyes verification",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {pol_val}");
    let policy_id = pol_val["id"].as_str().expect("policy id");

    let (st, ver_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&admin_tok),
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [
                            {
                                "column": "status",
                                "classification": "public",
                                "action": "keep"
                            }
                        ]
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy version: {ver_val}");

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Admin cannot approve their own policy version.
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&admin_tok),
        Some(json!({ "comment": "self approval attempt" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Newly provisioned Approver approves the submitted policy version.
    let (st, approve_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "four-eyes sign-off by delegated approver" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "approver should approve: {approve_val}");

    // 4. Lifecycle management: reset password, revoke sessions, deactivate, reactivate, delete.
    let env_reset = seal_password_pqc(
        &app,
        &keys,
        &format!("users.reset-password:{}", created.id),
        "Synthetic-Approver-Pass-2!",
    )
    .await;
    let (st, reset_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/reset-password", created.id),
        Some(&admin_tok),
        Some(json!({ "pqc_encrypted_password": env_reset })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reset approver password: {reset_val}");
    assert_eq!(reset_val["revoked_count"], 1);

    // Approver logs in with new password, then admin revokes sessions.
    let (_, approver_login2) =
        pqc_login(&app, &keys, "morgan.new", "Synthetic-Approver-Pass-2!").await;
    let approver_tok2 = serde_json::from_value::<LoginResponse>(approver_login2)
        .expect("approver re-login")
        .access_token;

    let (st, revoke_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", created.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "revoke approver sessions: {revoke_val}");
    assert_eq!(revoke_val["revoked_count"], 1);

    // Revoked token is immediately invalid.
    let (st, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&approver_tok2),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Deactivate & reactivate approver.
    let (st, deact_val) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", created.id),
        Some(&admin_tok),
        Some(json!({ "active": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "deactivate approver: {deact_val}");
    assert_eq!(deact_val["active"], false);

    let (st, act_val) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", created.id),
        Some(&admin_tok),
        Some(json!({ "active": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reactivate approver: {act_val}");
    assert_eq!(act_val["active"], true);

    // Delete approver.
    let (st, del_val) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/users/{}", created.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "delete approver: {del_val}");
    assert_eq!(del_val["deleted"], true);

    // 5. Verify every approver provisioning and lifecycle audit entry has `high_risk: true`
    //    and the ML-DSA-65 signed audit chain verifies cleanly.
    let (st, audit_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let entries = audit_val["entries"]
        .as_array()
        .expect("audit entries array");
    let created_id_str = created.id.to_string();
    let expected_actions = [
        "user.create",
        "user.password_reset",
        "user.sessions_revoke",
        "user.update",
        "user.delete",
    ];
    for action in expected_actions {
        let matching: Vec<&Value> = entries
            .iter()
            .filter(|e| {
                e["action"].as_str() == Some(action)
                    && e["resource_id"].as_str() == Some(created_id_str.as_str())
            })
            .collect();
        assert!(
            !matching.is_empty(),
            "expected audit entry for action `{action}` on approver"
        );
        for entry in matching {
            assert_eq!(
                entry["metadata"]["high_risk"].as_bool(),
                Some(true),
                "expected high_risk: true for `{action}` audit entry: {entry}"
            );
        }
    }

    let (st, verify_val) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "audit verify: {verify_val}");
    let verify: AuditVerifyResponse = serde_json::from_value(verify_val).expect("parse verify");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
    assert_eq!(verify.entries_checked, verify.signed_entries);
    assert!(verify.error.is_none());
}

#[tokio::test]
async fn users_manage_only_actor_cannot_delegate_approver_permissions() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let admin_hash = hash_password_async(secret_string("Admin-Pqc-Pass-1!"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "bootadmin".to_owned(),
            display_name: "Bootstrap Administrator".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create bootstrap admin");

    let keys = fetch_pqc_keys(&app).await;
    let (_, admin_login_val) = pqc_login(&app, &keys, "bootadmin", "Admin-Pqc-Pass-1!").await;
    let admin_tok = serde_json::from_value::<LoginResponse>(admin_login_val)
        .expect("admin login")
        .access_token;

    // Create a narrow helpdesk role holding ONLY `users:manage` (no `roles:manage`).
    let (st, role_val) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_tok),
        Some(json!({
            "name": "helpdesk_users_only",
            "display_name": "Helpdesk Users Only",
            "description": "Narrow user management role without roles:manage",
            "permissions": ["users:manage"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create helpdesk role: {role_val}");

    // Provision a narrow helpdesk user with ONLY `users:manage`.
    let (st, helpdesk_val) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(json!({
            "username": "helpdesk.narrow",
            "display_name": "Narrow Helpdesk",
            "password": "Helpdesk-Pass-1!",
            "roles": ["helpdesk_users_only"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create helpdesk user: {helpdesk_val}"
    );
    let (_, helpdesk_login_val) =
        pqc_login(&app, &keys, "helpdesk.narrow", "Helpdesk-Pass-1!").await;
    let helpdesk_tok = serde_json::from_value::<LoginResponse>(helpdesk_login_val)
        .expect("helpdesk login")
        .access_token;

    // 1. `users:manage`-only actor cannot create a user granting `policies:approve` via override.
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&helpdesk_tok),
        Some(json!({
            "username": "rogue.approver1",
            "display_name": "Rogue Approver 1",
            "password": "Rogue-Pass-123!",
            "roles": ["helpdesk_users_only"],
            "permission_overrides": [
                { "permission": "policies:approve", "effect": "grant", "reason": "attempt" }
            ]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "users:manage-only actor must not grant policies:approve on create: {body}"
    );

    // 2. `users:manage`-only actor cannot create a user granting `samples:unmask` via override.
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&helpdesk_tok),
        Some(json!({
            "username": "rogue.approver2",
            "display_name": "Rogue Approver 2",
            "password": "Rogue-Pass-123!",
            "roles": ["helpdesk_users_only"],
            "permission_overrides": [
                { "permission": "samples:unmask", "effect": "grant", "reason": "attempt" }
            ]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "users:manage-only actor must not grant samples:unmask on create: {body}"
    );

    // 3. Create a target user that `helpdesk.narrow` dominates and verify `helpdesk.narrow`
    //    still cannot grant `policies:approve` or `samples:unmask` via PATCH overrides.
    let (st, target_val) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&helpdesk_tok),
        Some(json!({
            "username": "minimal.target",
            "display_name": "Minimal Target",
            "password": "Target-Pass-123!",
            "roles": ["helpdesk_users_only"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "create minimal target: {target_val}"
    );
    let target: UserProfile = serde_json::from_value(target_val).expect("parse minimal target");

    for perm in ["policies:approve", "samples:unmask"] {
        let (st, body) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/users/{}", target.id),
            Some(&helpdesk_tok),
            Some(json!({
                "permission_overrides": [
                    { "permission": perm, "effect": "grant", "reason": "escalation attempt" }
                ]
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "users:manage-only actor must not grant {perm} via override update: {body}"
        );
    }

    // 4. Full admin creates a minimal approver-only user holding ONLY `{policies:approve, samples:unmask}`
    //    (using `helpdesk_users_only` with `users:manage` denied so the user's effective permissions
    //    are strictly `{policies:approve, samples:unmask}`); `helpdesk.narrow` must be blocked from
    //    updating, resetting password, revoking sessions, or deleting that approver-only user.
    let (st, approver_only_val) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_tok),
        Some(json!({
            "username": "approver.only",
            "display_name": "Approver Only",
            "password": "ApproverOnly-123!",
            "roles": ["helpdesk_users_only"],
            "permission_overrides": [
                { "permission": "users:manage", "effect": "deny", "reason": "approver only" },
                { "permission": "policies:approve", "effect": "grant", "reason": "delegated" },
                { "permission": "samples:unmask", "effect": "grant", "reason": "delegated" }
            ]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "full admin should create approver-only user: {approver_only_val}"
    );
    let approver_only: UserProfile =
        serde_json::from_value(approver_only_val).expect("parse approver_only");

    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", approver_only.id),
        Some(&helpdesk_tok),
        Some(json!({ "active": false })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "users:manage-only actor must not modify approver-only user: {body}"
    );

    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/reset-password", approver_only.id),
        Some(&helpdesk_tok),
        Some(json!({ "password": "Hijack-Approver-99!" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "users:manage-only actor must not reset password of approver-only user: {body}"
    );

    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", approver_only.id),
        Some(&helpdesk_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "users:manage-only actor must not revoke sessions of approver-only user: {body}"
    );

    let (st, body) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/users/{}", approver_only.id),
        Some(&helpdesk_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "users:manage-only actor must not delete approver-only user: {body}"
    );
}

#[tokio::test]
async fn audit_filtering_and_export_endpoints_enforce_rbac_and_escape_csv() {
    use axum::body::to_bytes;
    use axum::http::header;
    use jiff::{SignedDuration, Timestamp};
    use unbak_server::AuditEvent;
    use unbak_server::models::{AuditEntry, AuditListResponse};

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin = bootstrap_admin(&store, "audit.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;
    let (st, login_val) = pqc_login(&app, &keys, "audit.admin", "synthetic-admin-pass-1").await;
    assert_eq!(st, StatusCode::OK);
    let admin_login: LoginResponse = serde_json::from_value(login_val).expect("admin login");

    // Create a viewer (who lacks audit:read) to verify RBAC enforcement on /api/audit/export.
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_login.access_token),
        Some(json!({
            "username": "audit.viewer",
            "display_name": "Audit Viewer",
            "password": "Synthetic-Viewer-Pass-1!",
            "roles": ["viewer"],
            "permission_overrides": []
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, viewer_login_val) =
        pqc_login(&app, &keys, "audit.viewer", "Synthetic-Viewer-Pass-1!").await;
    assert_eq!(st, StatusCode::OK);
    let viewer_login: LoginResponse =
        serde_json::from_value(viewer_login_val).expect("viewer login");

    // Append a controlled audit entry containing a spreadsheet formula payload.
    let formula_entry = store
        .append_audit(AuditEvent {
            actor_id: Some(admin.id),
            actor_role: "admin".to_owned(),
            action: "policy.approve".to_owned(),
            resource_kind: "policy".to_owned(),
            resource_id: "=HYPERLINK(\"http://evil.invalid\")".to_owned(),
            metadata: json!({"note": "+cmd|' /C calc'!A0"}),
            ..Default::default()
        })
        .await
        .expect("append formula entry");

    // 1. RBAC: viewer without audit:read gets 403 on /api/audit/export.
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=csv")
        .header(
            "Authorization",
            format!("Bearer {}", viewer_login.access_token),
        )
        .body(Body::empty())
        .expect("build viewer export request");
    let resp = app.clone().oneshot(req).await.expect("viewer export");
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 2. Invalid date range (from > to) returns 400 on both /api/audit and /api/audit/export.
    let future_ts = Timestamp::now() + SignedDuration::from_hours(2);
    let past_ts = Timestamp::now() - SignedDuration::from_hours(2);
    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/audit?from={future_ts}&to={past_ts}"),
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let req = Request::builder()
        .method(Method::GET)
        .uri(format!(
            "/api/audit/export?format=csv&from={future_ts}&to={past_ts}"
        ))
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build invalid range export request");
    let resp = app
        .clone()
        .oneshot(req)
        .await
        .expect("invalid range export");
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // Invalid format returns 400.
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=xml")
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build invalid format request");
    let resp = app
        .clone()
        .oneshot(req)
        .await
        .expect("invalid format export");
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // Invalid sort order on /api/audit returns 400 Bad Request (including empty value).
    for invalid_uri in ["/api/audit?order=sideways", "/api/audit?order="] {
        let (st, err_val) = send_json(
            &app,
            Method::GET,
            invalid_uri,
            Some(&admin_login.access_token),
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::BAD_REQUEST,
            "expected 400 for {invalid_uri}"
        );
        assert!(
            err_val["error"]["message"]
                .as_str()
                .is_some_and(|m| m.contains("asc") && m.contains("desc")),
            "unexpected error body for {invalid_uri}: {err_val}"
        );
    }

    // Valid sort orders: default/asc returns oldest-first, desc returns newest-first.
    let (st_default, default_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=2&offset=0",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st_default, StatusCode::OK);
    let default_list: AuditListResponse =
        serde_json::from_value(default_val).expect("parse default audit list");
    assert!(default_list.entries.len() >= 2);
    assert!(default_list.entries[0].seq < default_list.entries[1].seq);

    let (st_desc, desc_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?order=desc&limit=2&offset=0",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st_desc, StatusCode::OK);
    let desc_list: AuditListResponse =
        serde_json::from_value(desc_val).expect("parse desc audit list");
    assert!(desc_list.entries.len() >= 2);
    assert!(desc_list.entries[0].seq > desc_list.entries[1].seq);
    assert_eq!(desc_list.entries[0].seq, desc_list.total);

    // 3. Filtered GET /api/audit returns exact matching entries and preserves global chain status.
    let (st, filtered_val) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/audit?actor_id={}&actor_role=admin&action=policy.&resource_kind=policy&resource_id=%3DHYPERLINK(%22http://evil.invalid%22)&from={past_ts}&to={future_ts}",
            admin.id
        ),
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let filtered: AuditListResponse =
        serde_json::from_value(filtered_val).expect("parse filtered audit list");
    assert!(filtered.chain_valid);
    assert!(filtered.pqc_verified);
    assert_eq!(filtered.total, 1);
    assert!(!filtered.has_more);
    assert_eq!(filtered.entries[0].id, formula_entry.id);

    // 4. GET /api/audit/export?format=csv downloads escaped CSV and records audit.export.
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=csv&action=policy.approve&resource_kind=policy&resource_id=%3DHYPERLINK(%22http://evil.invalid%22)")
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build csv export request");
    let resp = app.clone().oneshot(req).await.expect("csv export");
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/csv; charset=utf-8")
    );
    assert!(
        resp.headers()
            .get(header::CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("attachment") && v.contains(".csv"))
    );
    let csv_bytes = to_bytes(resp.into_body(), usize::MAX)
        .await
        .expect("collect csv body");
    let csv_text = String::from_utf8(csv_bytes.to_vec()).expect("utf8 csv");
    assert!(csv_text.starts_with("seq,id,occurred_at,actor_id,"));
    assert!(
        csv_text.contains("\"'=HYPERLINK(\"\"http://evil.invalid\"\")\""),
        "formula cell must be prefixed with single quote and RFC 4180 escaped: {csv_text}"
    );

    // 5. GET /api/audit/export?format=json downloads JSON array and records another audit.export.
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=json&action=policy.approve")
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build json export request");
    let resp = app.clone().oneshot(req).await.expect("json export");
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/json; charset=utf-8")
    );
    assert!(
        resp.headers()
            .get(header::CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("attachment") && v.contains(".json"))
    );
    let json_bytes = to_bytes(resp.into_body(), usize::MAX)
        .await
        .expect("collect json body");
    let json_text = String::from_utf8(json_bytes.to_vec()).expect("utf8 json");
    assert!(
        !json_text.contains('\n'),
        "JSON audit export must be compact without pretty-print newlines"
    );
    let exported_entries: Vec<AuditEntry> =
        serde_json::from_slice(&json_bytes).expect("parse exported json entries");
    assert_eq!(exported_entries.len(), 1);
    assert_eq!(exported_entries[0].id, formula_entry.id);

    // 6. Malformed timestamp returns 422 Unprocessable Entity on both /api/audit and /api/audit/export.
    let (st, _) = send_json(
        &app,
        Method::GET,
        "/api/audit?from=not-a-timestamp",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=csv&from=not-a-timestamp")
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build malformed timestamp export request");
    let resp = app
        .clone()
        .oneshot(req)
        .await
        .expect("malformed timestamp export");
    assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // 7. Byte-bounded export sets X-Audit-Export-Truncated: true when capped below total matches.
    let capped_app = build_router(AppState::new(store.clone()).with_audit_export_max_bytes(512));
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=json")
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build byte-capped export request");
    let resp = capped_app.oneshot(req).await.expect("byte-capped export");
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("x-audit-export-truncated")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    let capped_bytes = to_bytes(resp.into_body(), usize::MAX)
        .await
        .expect("collect capped json body");
    let capped_entries: Vec<AuditEntry> =
        serde_json::from_slice(&capped_bytes).expect("parse capped json entries");
    assert_eq!(capped_entries.len(), 1);

    // Verify all three audit.export entries were appended to the audit log.
    let (st, export_events_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=audit.export",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let export_events: AuditListResponse =
        serde_json::from_value(export_events_val).expect("parse audit.export events");
    assert_eq!(export_events.total, 3);
    assert!(export_events.chain_valid);
    assert!(export_events.pqc_verified);
}

#[tokio::test]
async fn self_service_password_change_rotates_tokens_for_all_non_admin_roles_and_redacts_secrets() {
    use unbak_server::models::{ChangePasswordRequest, ChangePasswordResponse};

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    let (admin_status, admin_login_val) =
        pqc_login(&app, &keys, "casey.admin", "synthetic-admin-pass-1").await;
    assert_eq!(admin_status, StatusCode::OK);
    let admin_login: LoginResponse =
        serde_json::from_value(admin_login_val).expect("parse admin login");

    let cases: [(&str, Role, bool); 4] = [
        ("pat.viewer", Role::Viewer, true),
        ("alex.steward", Role::DataSteward, false),
        ("morgan.approver", Role::Approver, true),
        ("sam.operator", Role::Operator, false),
    ];

    let mut all_passwords: Vec<String> = Vec::new();

    for (idx, (username, role, use_pqc)) in cases.iter().enumerate() {
        let initial_pw = format!("initial-pass-{idx}-alpha");
        let rotated_pw = format!("rotated-pass-{idx}-omega");
        all_passwords.push(initial_pw.clone());
        all_passwords.push(rotated_pw.clone());

        let hash = hash_password_async(secret_string(&initial_pw))
            .await
            .expect("hash");
        store
            .create_user(NewUser {
                username: (*username).to_owned(),
                display_name: format!("Synthetic {username}"),
                password_hash: hash,
                roles: vec![*role],
            })
            .await
            .expect("create user");

        // Sign in from two concurrent sessions (tab A and sibling tab B).
        let (st_a, login_a_val) = pqc_login(&app, &keys, username, &initial_pw).await;
        assert_eq!(st_a, StatusCode::OK, "login A failed for {username}");
        let login_a: LoginResponse = serde_json::from_value(login_a_val).expect("login A");
        assert!(
            !login_a.user.permissions.contains(&Permission::UsersManage),
            "{username} must not have users:manage"
        );

        let (st_b, login_b_val) = pqc_login(&app, &keys, username, &initial_pw).await;
        assert_eq!(st_b, StatusCode::OK, "login B failed for {username}");
        let login_b: LoginResponse = serde_json::from_value(login_b_val).expect("login B");

        // 1. Wrong current password returns 401 and MUST NOT revoke active session.
        let (wrong_st, wrong_body) = send_json(
            &app,
            Method::POST,
            "/api/auth/change-password",
            Some(&login_a.access_token),
            Some(json!({
                "current_password": "wrong-current-password",
                "new_password": rotated_pw,
            })),
        )
        .await;
        assert_eq!(wrong_st, StatusCode::UNAUTHORIZED, "{wrong_body}");
        let (me_after_wrong, _) = send_json(
            &app,
            Method::GET,
            "/api/auth/me",
            Some(&login_a.access_token),
            None,
        )
        .await;
        assert_eq!(
            me_after_wrong,
            StatusCode::OK,
            "401 on wrong current password must not log out {username}"
        );

        // 2. Short password (< 8 chars) returns 422.
        let (short_st, _) = send_json(
            &app,
            Method::POST,
            "/api/auth/change-password",
            Some(&login_a.access_token),
            Some(json!({
                "current_password": initial_pw,
                "new_password": "short7",
            })),
        )
        .await;
        assert_eq!(short_st, StatusCode::UNPROCESSABLE_ENTITY);

        // 3. Reusing identical password returns 422.
        let (same_st, _) = send_json(
            &app,
            Method::POST,
            "/api/auth/change-password",
            Some(&login_a.access_token),
            Some(json!({
                "current_password": initial_pw,
                "new_password": initial_pw,
            })),
        )
        .await;
        assert_eq!(same_st, StatusCode::UNPROCESSABLE_ENTITY);

        // 4. Valid password change (ML-KEM-768 challenged envelopes OR plaintext over TLS).
        let payload = if *use_pqc {
            let cur_env = seal_password_pqc(
                &app,
                &keys,
                &format!("auth.change-password.current:{}", login_a.user.id),
                &initial_pw,
            )
            .await;
            let new_env = seal_password_pqc(
                &app,
                &keys,
                &format!("auth.change-password.new:{}", login_a.user.id),
                &rotated_pw,
            )
            .await;
            json!({
                "pqc_encrypted_current_password": cur_env,
                "pqc_encrypted_new_password": new_env,
            })
        } else {
            json!({
                "current_password": initial_pw,
                "new_password": rotated_pw,
            })
        };

        let (change_st, change_val) = send_json(
            &app,
            Method::POST,
            "/api/auth/change-password",
            Some(&login_a.access_token),
            Some(payload),
        )
        .await;
        assert_eq!(
            change_st,
            StatusCode::OK,
            "change-password failed for {username}: {change_val}"
        );
        let changed: ChangePasswordResponse =
            serde_json::from_value(change_val).expect("parse ChangePasswordResponse");
        assert_eq!(changed.token_type, "Bearer");
        assert_eq!(changed.token_signature_algorithm, PQC_SIG_ALGORITHM);
        assert!(changed.access_token.starts_with(PQC_TOKEN_PREFIX));
        assert_ne!(changed.access_token, login_a.access_token);
        assert_eq!(changed.user.username, *username);

        // Verify ChangePasswordResponse Debug redacts the rotated token.
        let resp_debug = format!("{changed:?}");
        assert!(
            !resp_debug.contains(&changed.access_token),
            "ChangePasswordResponse Debug leaked access_token"
        );

        // Rotated token works immediately; old tab A and sibling tab B tokens are revoked.
        let (me_new, _) = send_json(
            &app,
            Method::GET,
            "/api/auth/me",
            Some(&changed.access_token),
            None,
        )
        .await;
        assert_eq!(me_new, StatusCode::OK);

        let (me_old_a, _) = send_json(
            &app,
            Method::GET,
            "/api/auth/me",
            Some(&login_a.access_token),
            None,
        )
        .await;
        assert_eq!(me_old_a, StatusCode::UNAUTHORIZED);

        let (me_old_b, _) = send_json(
            &app,
            Method::GET,
            "/api/auth/me",
            Some(&login_b.access_token),
            None,
        )
        .await;
        assert_eq!(me_old_b, StatusCode::UNAUTHORIZED);

        // Old password fails login; new password succeeds.
        let (old_login_st, _) = pqc_login(&app, &keys, username, &initial_pw).await;
        assert_eq!(old_login_st, StatusCode::UNAUTHORIZED);

        let (new_login_st, _) = pqc_login(&app, &keys, username, &rotated_pw).await;
        assert_eq!(new_login_st, StatusCode::OK);
    }

    // Verify ChangePasswordRequest Debug redacts plaintext secrets.
    let req_dto = ChangePasswordRequest {
        current_password: Some("super-secret-current-pw".to_owned()),
        pqc_encrypted_current_password: None,
        new_password: Some("super-secret-new-pw".to_owned()),
        pqc_encrypted_new_password: None,
        revoke_api_tokens: false,
    };
    let req_debug = format!("{req_dto:?}");
    assert!(!req_debug.contains("super-secret-current-pw"));
    assert!(!req_debug.contains("super-secret-new-pw"));
    assert!(req_debug.contains("<redacted>"));

    // Verify auth.password_changed audit entries exist for all 4 users, PQC-verified, with zero plaintext passwords.
    let (audit_st, audit_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=auth.password_changed",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(audit_st, StatusCode::OK);
    let audit_serialized = audit_val.to_string();
    for pw in &all_passwords {
        assert!(
            !audit_serialized.contains(pw),
            "audit log leaked plaintext password!"
        );
    }
    let audit_list: AuditListResponse =
        serde_json::from_value(audit_val).expect("parse audit list");
    assert_eq!(audit_list.total, 4);
    assert!(audit_list.chain_valid);
    assert!(audit_list.pqc_verified);
}

#[tokio::test]
async fn self_service_password_change_preserves_api_tokens_by_default_and_revokes_on_opt_in() {
    use unbak_server::models::{
        ApiTokenStatus, ApiTokenSummary, ChangePasswordResponse, CreateApiTokenResponse,
    };

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    let (admin_st, admin_val) =
        pqc_login(&app, &keys, "casey.admin", "synthetic-admin-pass-1").await;
    assert_eq!(admin_st, StatusCode::OK);
    let admin_login: LoginResponse = serde_json::from_value(admin_val).expect("admin login");

    // Create a non-admin operator user.
    let initial_pw = "operator-initial-pass-1";
    let rotated_pw_1 = "operator-rotated-pass-2";
    let rotated_pw_2 = "operator-rotated-pass-3";
    let hash = hash_password_async(secret_string(initial_pw))
        .await
        .expect("hash");
    let operator = store
        .create_user(NewUser {
            username: "riley.operator".to_owned(),
            display_name: "Riley Operator".to_owned(),
            password_hash: hash,
            roles: vec![Role::Operator],
        })
        .await
        .expect("create operator");

    // Sign in from two browser sessions and create two personal API tokens.
    let (st_a, login_a_val) = pqc_login(&app, &keys, "riley.operator", initial_pw).await;
    assert_eq!(st_a, StatusCode::OK);
    let login_a: LoginResponse = serde_json::from_value(login_a_val).expect("login A");

    let (st_b, login_b_val) = pqc_login(&app, &keys, "riley.operator", initial_pw).await;
    assert_eq!(st_b, StatusCode::OK);
    let login_b: LoginResponse = serde_json::from_value(login_b_val).expect("login B");

    let (tok1_st, tok1_val) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&login_a.access_token),
        Some(json!({ "name": "worker-1", "expires_in_days": 90 })),
    )
    .await;
    assert_eq!(tok1_st, StatusCode::CREATED, "{tok1_val}");
    let tok1: CreateApiTokenResponse = serde_json::from_value(tok1_val).expect("tok1");

    let (tok2_st, tok2_val) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&login_a.access_token),
        Some(json!({ "name": "worker-2", "expires_in_days": 90 })),
    )
    .await;
    assert_eq!(tok2_st, StatusCode::CREATED, "{tok2_val}");
    let tok2: CreateApiTokenResponse = serde_json::from_value(tok2_val).expect("tok2");

    // 1. Default password change (revoke_api_tokens omitted) revokes both interactive sessions,
    //    leaves personal API tokens valid, and reports separate counts.
    let (chg1_st, chg1_val) = send_json(
        &app,
        Method::POST,
        "/api/auth/change-password",
        Some(&login_a.access_token),
        Some(json!({
            "current_password": initial_pw,
            "new_password": rotated_pw_1,
        })),
    )
    .await;
    assert_eq!(chg1_st, StatusCode::OK, "{chg1_val}");
    let chg1: ChangePasswordResponse = serde_json::from_value(chg1_val).expect("chg1");
    assert_eq!(chg1.revoked_sessions, 2);
    assert_eq!(chg1.revoked_api_tokens, 0);

    // Sibling browser session is revoked; both personal API tokens remain valid (200 OK).
    let (me_b, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&login_b.access_token),
        None,
    )
    .await;
    assert_eq!(me_b, StatusCode::UNAUTHORIZED);
    let (me_tok1, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&tok1.access_token),
        None,
    )
    .await;
    assert_eq!(me_tok1, StatusCode::OK);
    let (me_tok2, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&tok2.access_token),
        None,
    )
    .await;
    assert_eq!(me_tok2, StatusCode::OK);

    // 2. Opt-in password change (revoke_api_tokens: true) revokes both interactive sessions and
    //    both active personal API tokens with accurate separate counts.
    let (chg2_st, chg2_val) = send_json(
        &app,
        Method::POST,
        "/api/auth/change-password",
        Some(&chg1.access_token),
        Some(json!({
            "current_password": rotated_pw_1,
            "new_password": rotated_pw_2,
            "revoke_api_tokens": true,
        })),
    )
    .await;
    assert_eq!(chg2_st, StatusCode::OK, "{chg2_val}");
    let chg2: ChangePasswordResponse = serde_json::from_value(chg2_val).expect("chg2");
    assert_eq!(chg2.revoked_sessions, 1);
    assert_eq!(chg2.revoked_api_tokens, 2);

    // Both personal API tokens now return 401 and appear as revoked in GET /api/auth/tokens.
    let (me_tok1_after, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&tok1.access_token),
        None,
    )
    .await;
    assert_eq!(me_tok1_after, StatusCode::UNAUTHORIZED);
    let (me_tok2_after, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&tok2.access_token),
        None,
    )
    .await;
    assert_eq!(me_tok2_after, StatusCode::UNAUTHORIZED);

    let (list_st, list_val) = send_json(
        &app,
        Method::GET,
        "/api/auth/tokens",
        Some(&chg2.access_token),
        None,
    )
    .await;
    assert_eq!(list_st, StatusCode::OK);
    let summaries: Vec<ApiTokenSummary> = serde_json::from_value(list_val).expect("token list");
    assert_eq!(summaries.len(), 2);
    assert!(
        summaries
            .iter()
            .all(|t| t.status == ApiTokenStatus::Revoked)
    );

    // Verify audit log records both revoked_sessions and revoked_api_tokens.
    let (audit_st, audit_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=auth.password_changed",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(audit_st, StatusCode::OK);
    let audit_list: AuditListResponse = serde_json::from_value(audit_val).expect("audit list");
    assert_eq!(audit_list.entries.len(), 2);
    let meta_values: Vec<(u64, u64)> = audit_list
        .entries
        .iter()
        .map(|e| {
            (
                e.metadata["revoked_sessions"]
                    .as_u64()
                    .expect("revoked_sessions"),
                e.metadata["revoked_api_tokens"]
                    .as_u64()
                    .expect("revoked_api_tokens"),
            )
        })
        .collect();
    assert!(meta_values.contains(&(2, 0)));
    assert!(meta_values.contains(&(1, 2)));

    // 3. Admin session revocation still revokes personal API tokens unconditionally.
    let (tok3_st, tok3_val) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&chg2.access_token),
        Some(json!({ "name": "worker-3", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(tok3_st, StatusCode::CREATED);
    let tok3: CreateApiTokenResponse = serde_json::from_value(tok3_val).expect("tok3");

    let (revoke_st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/{}/revoke-sessions", operator.id),
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(revoke_st, StatusCode::OK);
    let (me_tok3_after, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&tok3.access_token),
        None,
    )
    .await;
    assert_eq!(me_tok3_after, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn self_service_logout_revokes_only_caller_token_and_appends_audit_entry() {
    use unbak_server::models::LogoutResponse;

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    bootstrap_admin(&store, "casey.admin", "synthetic-admin-pass-1").await;
    let keys = fetch_pqc_keys(&app).await;

    let hash = hash_password_async(secret_string("viewer-logout-pass-1"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "pat.viewer".to_owned(),
            display_name: "Pat Viewer".to_owned(),
            password_hash: hash,
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    let (st1, l1_val) = pqc_login(&app, &keys, "pat.viewer", "viewer-logout-pass-1").await;
    assert_eq!(st1, StatusCode::OK);
    let l1: LoginResponse = serde_json::from_value(l1_val).expect("login 1");

    let (st2, l2_val) = pqc_login(&app, &keys, "pat.viewer", "viewer-logout-pass-1").await;
    assert_eq!(st2, StatusCode::OK);
    let l2: LoginResponse = serde_json::from_value(l2_val).expect("login 2");

    // Log out session 1.
    let (logout_st, logout_val) = send_json(
        &app,
        Method::POST,
        "/api/auth/logout",
        Some(&l1.access_token),
        None,
    )
    .await;
    assert_eq!(logout_st, StatusCode::OK);
    let logout_resp: LogoutResponse =
        serde_json::from_value(logout_val).expect("parse LogoutResponse");
    assert!(logout_resp.logged_out);

    // Session 1 token is immediately rejected on /api/auth/me and on a replay of /api/auth/logout.
    let (me1_st, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&l1.access_token),
        None,
    )
    .await;
    assert_eq!(me1_st, StatusCode::UNAUTHORIZED);

    let (replay_st, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/logout",
        Some(&l1.access_token),
        None,
    )
    .await;
    assert_eq!(replay_st, StatusCode::UNAUTHORIZED);

    // Sibling session 2 remains valid.
    let (me2_st, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&l2.access_token),
        None,
    )
    .await;
    assert_eq!(me2_st, StatusCode::OK);

    // Audit log records auth.logout with valid PQC signature.
    let (admin_st, admin_val) =
        pqc_login(&app, &keys, "casey.admin", "synthetic-admin-pass-1").await;
    assert_eq!(admin_st, StatusCode::OK);
    let admin_login: LoginResponse = serde_json::from_value(admin_val).expect("admin login");

    let (audit_st, audit_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=auth.logout",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(audit_st, StatusCode::OK);
    let audit_list: AuditListResponse = serde_json::from_value(audit_val).expect("audit list");
    assert_eq!(audit_list.total, 1);
    assert_eq!(audit_list.entries[0].actor_id, Some(l1.user.id));
    assert!(audit_list.chain_valid);
    assert!(audit_list.pqc_verified);
}

#[tokio::test]
async fn self_service_password_change_sheds_load_with_429_when_argon2_limiter_is_saturated() {
    let store = Arc::new(InMemoryStore::new());
    let hash = hash_password_async(secret_string("burst-user-pass-1"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "burst.viewer".to_owned(),
            display_name: "Burst Viewer".to_owned(),
            password_hash: hash,
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create burst viewer");

    let limiter = unbak_server::Argon2Limiter::new(1);
    let app = build_router(AppState::new(store).with_argon2_limiter(limiter));

    let (login_st, login_val) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "burst.viewer",
            "password": "burst-user-pass-1"
        })),
    )
    .await;
    assert_eq!(login_st, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(login_val).expect("login");

    // Fire 16 concurrent wrong-current-password attempts against a 1-permit Argon2Limiter.
    let barrier = Arc::new(tokio::sync::Barrier::new(16));
    let mut handles = Vec::with_capacity(16);
    for _ in 0..16 {
        let app = app.clone();
        let tok = login.access_token.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            let req = Request::builder()
                .method(Method::POST)
                .uri("/api/auth/change-password")
                .header(header::AUTHORIZATION, format!("Bearer {tok}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "current_password": "wrong-password-for-burst",
                        "new_password": "new-valid-password-999"
                    })
                    .to_string(),
                ))
                .expect("request");
            let resp = app.oneshot(req).await.expect("oneshot");
            let status = resp.status();
            let retry_after = resp
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .map(ToOwned::to_owned);
            (status, retry_after)
        }));
    }

    let mut too_many = 0usize;
    for handle in handles {
        let (status, retry_after) = handle.await.expect("join");
        if status == StatusCode::TOO_MANY_REQUESTS {
            assert_eq!(retry_after.as_deref(), Some("1"));
            too_many += 1;
        } else {
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
    }
    assert!(
        too_many > 0,
        "expected Argon2Limiter saturation to shed excess change-password requests with 429"
    );
}

#[tokio::test]
async fn audit_status_filter_and_export_sanitization() {
    use axum::body::to_bytes;
    use unbak_server::AuditEvent;
    use unbak_server::models::{AuditEntry, AuditListResponse, AuditStatus};

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let admin_password = format!("pw-{}", uuid::Uuid::new_v4());
    let admin = bootstrap_admin(&store, "audit.status.admin", &admin_password).await;
    let keys = fetch_pqc_keys(&app).await;
    let (st, login_val) = pqc_login(&app, &keys, "audit.status.admin", &admin_password).await;
    assert_eq!(st, StatusCode::OK);
    let admin_login: LoginResponse = serde_json::from_value(login_val).expect("admin login");

    let failed_one = store
        .append_audit(AuditEvent {
            actor_id: Some(admin.id),
            actor_role: "admin".to_owned(),
            action: "run.commit_rejected".to_owned(),
            status: AuditStatus::Failed,
            error_message: Some("=CMD|' /C calc'!A0 checksum mismatch".to_owned()),
            resource_kind: "run".to_owned(),
            resource_id: "run-fail-1".to_owned(),
            metadata: json!({"reason": "checksum mismatch"}),
            ..Default::default()
        })
        .await
        .expect("append failed entry 1");

    let failed_two = store
        .append_audit(AuditEvent {
            actor_id: Some(admin.id),
            actor_role: "admin".to_owned(),
            action: "probe.fail".to_owned(),
            status: AuditStatus::Failed,
            error_message: Some("connection timed out after 5000ms".to_owned()),
            resource_kind: "probe_job".to_owned(),
            resource_id: "probe-fail-2".to_owned(),
            metadata: json!({"timeout_ms": 5000}),
            ..Default::default()
        })
        .await
        .expect("append failed entry 2");

    // 1. GET /api/audit?status=failed&limit=1 returns only failed entries with accurate total/has_more.
    let (st, page_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?status=failed&limit=1&offset=0",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "expected 200: {page_val}");
    let page: AuditListResponse = serde_json::from_value(page_val).expect("parse audit page");
    assert!(page.chain_valid);
    assert!(page.pqc_verified);
    assert_eq!(page.total, 2);
    assert!(page.has_more);
    assert_eq!(page.entries.len(), 1);
    assert_eq!(page.entries[0].id, failed_one.id);
    assert_eq!(
        page.entries[0].status,
        unbak_server::models::AuditStatus::Failed
    );
    assert_eq!(
        page.entries[0].error_message.as_deref(),
        Some("=CMD|' /C calc'!A0 checksum mismatch")
    );

    // 2. GET /api/audit?status=invalid returns HTTP 400 with a clear validation message.
    let (st, bad_val) = send_json(
        &app,
        Method::GET,
        "/api/audit?status=invalid",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "expected 400: {bad_val}");
    assert!(
        bad_val.to_string().contains("succeeded") && bad_val.to_string().contains("failed"),
        "expected clear validation message: {bad_val}"
    );

    // 3. GET /api/audit/export?format=csv&status=failed returns only failed rows with sanitized error_message.
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=csv&status=failed")
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build csv export request");
    let resp = app.clone().oneshot(req).await.expect("csv export");
    assert_eq!(resp.status(), StatusCode::OK);
    let csv_bytes = to_bytes(resp.into_body(), usize::MAX)
        .await
        .expect("collect csv body");
    let csv_text = String::from_utf8(csv_bytes.to_vec()).expect("utf8 csv");
    assert!(
        csv_text.starts_with(
            "seq,id,occurred_at,actor_id,actor_role,action,status,error_message,resource_kind,"
        ),
        "CSV header must include status and error_message columns: {csv_text}"
    );
    assert!(
        csv_text.contains("'=CMD|' /C calc'!A0 checksum mismatch"),
        "CSV error_message cell must neutralize leading formula characters: {csv_text}"
    );
    assert!(csv_text.contains(&failed_one.id.to_string()));
    assert!(csv_text.contains(&failed_two.id.to_string()));
    assert!(!csv_text.contains("auth.login"));

    // 4. GET /api/audit/export?format=json&status=failed returns JSON array with status and error_message.
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/audit/export?format=json&status=failed")
        .header(
            "Authorization",
            format!("Bearer {}", admin_login.access_token),
        )
        .body(Body::empty())
        .expect("build json export request");
    let resp = app.clone().oneshot(req).await.expect("json export");
    assert_eq!(resp.status(), StatusCode::OK);
    let json_bytes = to_bytes(resp.into_body(), usize::MAX)
        .await
        .expect("collect json body");
    let exported: Vec<AuditEntry> =
        serde_json::from_slice(&json_bytes).expect("parse exported json");
    assert_eq!(exported.len(), 2);
    assert!(
        exported
            .iter()
            .all(|e| e.status == unbak_server::models::AuditStatus::Failed)
    );
    assert_eq!(
        exported[1].error_message.as_deref(),
        Some("connection timed out after 5000ms")
    );

    // 5. GET /api/audit/export?format=csv&status=invalid returns HTTP 400.
    let (st, _) = send_json(
        &app,
        Method::GET,
        "/api/audit/export?format=csv&status=invalid",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}
