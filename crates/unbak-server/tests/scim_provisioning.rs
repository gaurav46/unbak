//! Integration tests for Native SCIM 2.0 Users & Groups provisioning (RFC 7643 & RFC 7644)
//! and admin console management APIs (`/api/scim/*`):
//! - Discovery endpoints (`ServiceProviderConfig`, `ResourceTypes`, `Schemas`)
//! - SCIM bearer token lifecycle, zero-downtime rotation, revocation, and strict scope isolation
//!   (SCIM tokens cannot access `/api/*`; user `unbak_pqt_` tokens cannot access `/scim/v2/*`)
//! - `/scim/v2/Users` CRUD, `filter` queries (`userName`, `externalId`), Okta & Entra ID `PatchOp`
//!   variants, and immediate revocation of interactive sessions + personal API tokens on
//!   deactivation or `DELETE`
//! - `/scim/v2/Groups` CRUD, `PATCH` member add/remove/replace, live RBAC role sync via
//!   `PUT /api/scim/groups/{id}/mapping`, and preservation of explicit per-user `deny` overrides
//! - Safety guardrails blocking SCIM mutations on local service accounts and the last active admin
//! - Tamper-evident `ML-DSA-65` signed audit trail (`GET /api/scim/activity` and `GET /api/audit/verify`)

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt as _;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, Permission, PermissionEffect, PermissionOverride,
    ProvisioningSource, Role, ScimActivityEntry, ScimGroupSummary, ScimTokenSummary,
    UpdateUserRequest, UserProfile,
};
use unbak_server::{
    AppState, AuthUser, InMemoryStore, MetadataStore, NewUser, build_router, hash_password,
    secret_string,
};
use uuid::Uuid;

async fn send_request(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    content_type: &str,
    body: Option<Value>,
) -> (StatusCode, Option<String>, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = match body {
        Some(val) => builder
            .header(header::CONTENT_TYPE, content_type)
            .body(Body::from(val.to_string()))
            .expect("request"),
        None => builder.body(Body::empty()).expect("request"),
    };
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let resp_ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read body");
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, resp_ct, json_val)
}

async fn send_api(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, _, val) = send_request(app, method, uri, token, "application/json", body).await;
    (status, val)
}

async fn send_scim(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Option<String>, Value) {
    send_request(app, method, uri, token, "application/scim+json", body).await
}

async fn login(app: &Router, username: &str, password: &str) -> String {
    let (status, body) = send_api(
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

struct ScimFixture {
    app: Router,
    store: Arc<InMemoryStore>,
    admin_token: String,
    admin_id: Uuid,
    viewer_token: String,
}

fn runtime_password() -> String {
    format!("Scim!{}", Uuid::new_v4())
}

async fn setup_fixture() -> ScimFixture {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = runtime_password();
    let viewer_pw = runtime_password();
    let admin = store
        .create_user(NewUser {
            username: "admin.scim".to_owned(),
            display_name: "SCIM Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let _viewer = store
        .create_user(NewUser {
            username: "viewer.scim".to_owned(),
            display_name: "SCIM Viewer".to_owned(),
            password_hash: hash_password(&secret_string(&viewer_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    let state = AppState::new(store.clone());
    let app = build_router(state);
    let admin_token = login(&app, "admin.scim", &admin_pw).await;
    let viewer_token = login(&app, "viewer.scim", &viewer_pw).await;

    ScimFixture {
        app,
        store,
        admin_token,
        admin_id: admin.id,
        viewer_token,
    }
}

async fn create_scim_token(
    app: &Router,
    admin_token: &str,
    name: &str,
) -> (ScimTokenSummary, String) {
    let (status, body) = send_api(
        app,
        Method::POST,
        "/api/scim/tokens",
        Some(admin_token),
        Some(json!({ "name": name })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create scim token: {body}");
    let summary: ScimTokenSummary =
        serde_json::from_value(body["token"].clone()).expect("ScimTokenSummary");
    let bearer = body["bearer_token"]
        .as_str()
        .expect("bearer_token")
        .to_owned();
    assert_eq!(body["token_type"], "Bearer");
    assert!(bearer.starts_with("scim_live_"));
    (summary, bearer)
}

#[tokio::test]
async fn scim_discovery_endpoints_and_token_isolation_rotation() {
    let fx = setup_fixture().await;

    // Non-admin cannot access /api/scim/*
    let (status, _) = send_api(
        &fx.app,
        Method::GET,
        "/api/scim/tokens",
        Some(&fx.viewer_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = send_api(
        &fx.app,
        Method::POST,
        "/api/scim/tokens",
        Some(&fx.viewer_token),
        Some(json!({ "name": "Denied" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Create two SCIM tokens for zero-downtime rotation
    let (tok1_meta, tok1) = create_scim_token(&fx.app, &fx.admin_token, "IdP Primary").await;
    let (tok2_meta, tok2) = create_scim_token(&fx.app, &fx.admin_token, "IdP Rotation").await;
    assert!(tok1_meta.active);
    assert!(tok2_meta.active);
    assert_ne!(tok1, tok2);

    // Listing tokens never leaks plaintext bearer token
    let (status, list_val) = send_api(
        &fx.app,
        Method::GET,
        "/api/scim/tokens",
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let list_str = list_val.to_string();
    assert!(!list_str.contains(&tok1));
    assert!(!list_str.contains(&tok2));

    // Strict token scope isolation:
    // 1. SCIM token MUST NOT authenticate /api/* endpoints
    let (status, _) = send_api(&fx.app, Method::GET, "/api/auth/me", Some(&tok1), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = send_api(&fx.app, Method::GET, "/api/users", Some(&tok1), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 2. User unbak_pqt_ token MUST NOT authenticate /scim/v2/Users or /scim/v2/Groups
    let (status, _, err_body) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users",
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(err_body["status"], "401");

    // 3. Discovery endpoints succeed with SCIM token and return application/scim+json
    let (status, ct, spc) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/ServiceProviderConfig",
        Some(&tok1),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        ct.as_deref()
            .unwrap_or("")
            .starts_with("application/scim+json"),
        "expected scim+json content-type, got {ct:?}"
    );
    assert_eq!(spc["patch"]["supported"], true);
    assert_eq!(spc["filter"]["supported"], true);

    let (status, _, rts) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/ResourceTypes",
        Some(&tok1),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rts["totalResults"], 2);

    let (status, _, schemas) =
        send_scim(&fx.app, Method::GET, "/scim/v2/Schemas", Some(&tok2), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(schemas["totalResults"].as_u64().unwrap_or(0) >= 2);

    // Revoke token 1 -> immediately rejected, token 2 still works
    let (status, revoked) = send_api(
        &fx.app,
        Method::DELETE,
        &format!("/api/scim/tokens/{}", tok1_meta.id),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked["active"], false);
    assert!(revoked["revoked_at"].is_string());

    let (status, _, _) = send_scim(&fx.app, Method::GET, "/scim/v2/Users", Some(&tok1), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _, _) = send_scim(&fx.app, Method::GET, "/scim/v2/Users", Some(&tok2), None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn scim_users_crud_filter_patch_and_deactivation_revokes_sessions_and_api_tokens() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP Users").await;

    // POST /scim/v2/Users
    let (status, ct, created) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
            "userName": "alice.scim@example.com",
            "externalId": "ext-alice-001",
            "displayName": "Alice SCIM",
            "emails": [{ "value": "alice.scim@example.com", "primary": true }],
            "active": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create user: {created}");
    assert!(
        ct.as_deref()
            .unwrap_or("")
            .starts_with("application/scim+json")
    );
    let user_id: Uuid = created["id"].as_str().expect("id").parse().expect("uuid");
    assert_eq!(created["userName"], "alice.scim@example.com");
    assert_eq!(created["externalId"], "ext-alice-001");
    assert_eq!(created["active"], true);

    // Duplicate userName returns 409 uniqueness
    let (status, _, dup_err) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "alice.scim@example.com",
            "active": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(dup_err["scimType"], "uniqueness");

    // Verify UserProfile exposes provisioning_source = "scim" and scim_external_id
    let (status, users_val) = send_api(
        &fx.app,
        Method::GET,
        "/api/users",
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let users: Vec<UserProfile> = serde_json::from_value(users_val).expect("users");
    let alice_profile = users
        .iter()
        .find(|u| u.id == user_id)
        .expect("alice profile");
    assert_eq!(alice_profile.provisioning_source, ProvisioningSource::Scim);
    assert_eq!(
        alice_profile.scim_external_id.as_deref(),
        Some("ext-alice-001")
    );

    // Filter by userName and externalId
    let (status, _, by_name) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20eq%20%22alice.scim%40example.com%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(by_name["totalResults"], 1);
    assert_eq!(by_name["Resources"][0]["id"], user_id.to_string());

    let (status, _, by_ext) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=externalId%20eq%20%22ext-alice-001%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(by_ext["totalResults"], 1);

    // PUT /scim/v2/Users/{id}
    let (status, _, put_res) = send_scim(
        &fx.app,
        Method::PUT,
        &format!("/scim/v2/Users/{user_id}"),
        Some(&scim_token),
        Some(json!({
            "userName": "alice.scim@example.com",
            "externalId": "ext-alice-001",
            "displayName": "Alice Updated",
            "emails": [{ "value": "alice.updated@example.com", "primary": true }],
            "active": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "PUT user: {put_res}");
    assert_eq!(put_res["displayName"], "Alice Updated");

    // Give Alice an active ML-DSA-65 session AND a personal API token
    let alice_pw = runtime_password();
    let (status, _) = send_api(
        &fx.app,
        Method::POST,
        &format!("/api/users/{user_id}/reset-password"),
        Some(&fx.admin_token),
        Some(json!({ "password": alice_pw })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let alice_session = login(&fx.app, "alice.scim@example.com", &alice_pw).await;

    let (status, pat_resp) = send_api(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&alice_session),
        Some(json!({ "name": "Alice CLI", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create PAT: {pat_resp}");
    let alice_pat = pat_resp["access_token"].as_str().expect("PAT").to_owned();

    // Confirm both tokens work before deactivation
    let (s1, _) = send_api(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&alice_session),
        None,
    )
    .await;
    let (s2, _) = send_api(&fx.app, Method::GET, "/api/auth/me", Some(&alice_pat), None).await;
    assert_eq!(s1, StatusCode::OK);
    assert_eq!(s2, StatusCode::OK);

    // Okta-style PATCH deactivation (op: "replace", no path, value: { active: false })
    let (status, _, patched) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Users/{user_id}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{
                "op": "replace",
                "value": { "active": false }
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "PATCH deactivate: {patched}");
    assert_eq!(patched["active"], false);

    // Both interactive session AND personal API token MUST immediately return 401
    let (s1, _) = send_api(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&alice_session),
        None,
    )
    .await;
    let (s2, _) = send_api(&fx.app, Method::GET, "/api/auth/me", Some(&alice_pat), None).await;
    assert_eq!(s1, StatusCode::UNAUTHORIZED);
    assert_eq!(s2, StatusCode::UNAUTHORIZED);

    // Reactivate via Entra ID-style PATCH (op: "Replace", path: "active", value: "True")
    let (status, _, reactivated) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Users/{user_id}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{
                "op": "Replace",
                "path": "active",
                "value": "True"
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reactivated["active"], true);

    // Login again and test DELETE /scim/v2/Users/{id} -> 204 + immediate revocation
    let alice_session2 = login(&fx.app, "alice.scim@example.com", &alice_pw).await;
    let (status, _, _) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Users/{user_id}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (s_after_del, _) = send_api(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&alice_session2),
        None,
    )
    .await;
    assert_eq!(s_after_del, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn scim_groups_mapping_syncs_roles_and_preserves_deny_overrides() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP Groups").await;

    // Provision a SCIM user
    let (status, _, user_res) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "bob.scim@example.com",
            "displayName": "Bob SCIM",
            "active": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let bob_id: Uuid = user_res["id"].as_str().expect("id").parse().expect("uuid");

    // Admin adds an explicit per-user DENY override on `policies:approve`
    let admin_profile = fx.store.get_user(fx.admin_id).await.expect("admin exists");
    let admin_actor = AuthUser::interactive(admin_profile);
    fx.store
        .update_user(
            &admin_actor,
            bob_id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                active: None,
                roles: None,
                permission_overrides: Some(vec![PermissionOverride {
                    permission: Permission::PoliciesApprove,
                    effect: PermissionEffect::Deny,
                    reason: "Separation of duties".to_owned(),
                }]),
            },
        )
        .await
        .expect("add deny override");

    // POST /scim/v2/Groups with Bob as a member
    let (status, _, grp_res) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"],
            "displayName": "unbak-approvers",
            "externalId": "grp-approvers-01",
            "members": [{ "value": bob_id.to_string(), "display": "Bob SCIM" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create group: {grp_res}");
    let group_id: Uuid = grp_res["id"].as_str().expect("id").parse().expect("uuid");

    // Admin maps `unbak-approvers` -> `approver`
    let (status, mapped_val) = send_api(
        &fx.app,
        Method::PUT,
        &format!("/api/scim/groups/{group_id}/mapping"),
        Some(&fx.admin_token),
        Some(json!({ "mapped_role": "approver" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "map group: {mapped_val}");
    let mapped: ScimGroupSummary = serde_json::from_value(mapped_val).expect("ScimGroupSummary");
    assert_eq!(mapped.mapped_role.as_deref(), Some("approver"));
    assert_eq!(mapped.member_count, 1);

    // Bob now has role `approver`, BUT explicit `deny` on `policies:approve` MUST remain intact!
    let bob = fx.store.get_user(bob_id).await.expect("bob exists");
    assert_eq!(bob.roles, vec!["approver".to_owned()]);
    assert!(
        !bob.permissions.contains(&Permission::PoliciesApprove),
        "explicit deny override on policies:approve must survive SCIM group mapping"
    );
    assert!(
        bob.permission_overrides.iter().any(|o| {
            o.permission == Permission::PoliciesApprove && o.effect == PermissionEffect::Deny
        }),
        "deny override must still be recorded on user"
    );

    // PATCH /scim/v2/Groups/{id} to remove Bob -> role falls back to `viewer`
    let (status, _, patch_grp) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Groups/{group_id}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{
                "op": "remove",
                "path": format!("members[value eq \"{bob_id}\"]")
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch remove member: {patch_grp}");
    assert_eq!(patch_grp["members"].as_array().expect("members").len(), 0);

    let bob_after = fx.store.get_user(bob_id).await.expect("bob exists");
    assert_eq!(bob_after.roles, vec!["viewer".to_owned()]);

    // DELETE /scim/v2/Groups/{id} -> 204
    let (status, _, _) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Groups/{group_id}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn scim_guardrails_block_service_account_and_last_admin_mutations() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP Guardrails").await;

    // 1. Last active admin cannot be deactivated or deleted via SCIM
    let (status, _, err) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Users/{}", fx.admin_id),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{ "op": "replace", "path": "active", "value": false }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "last admin PATCH: {err}");

    let (status, _, err) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Users/{}", fx.admin_id),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "last admin DELETE: {err}");

    // 2. Local service account cannot be mutated via SCIM
    let svc_pw = runtime_password();
    let svc = fx
        .store
        .create_user(NewUser {
            username: "svc.worker".to_owned(),
            display_name: "Worker Service Account".to_owned(),
            password_hash: hash_password(&secret_string(&svc_pw)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("create svc");
    fx.store
        .mark_service_account(svc.id)
        .await
        .expect("mark service account");

    let (status, _, err) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Users/{}", svc.id),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{ "op": "replace", "path": "active", "value": false }]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "service account PATCH: {err}"
    );

    let (status, _, err) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Users/{}", svc.id),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "service account DELETE: {err}"
    );
}

#[tokio::test]
async fn scim_mutations_record_pqc_signed_audit_trail_and_activity_feed() {
    let fx = setup_fixture().await;
    let (tok_meta, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP Audit").await;

    let (status, _, user_res) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "carol.scim@example.com",
            "displayName": "Carol SCIM",
            "active": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let carol_id = user_res["id"].as_str().expect("id");

    let (status, _, _) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Users/{carol_id}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, _) = send_api(
        &fx.app,
        Method::DELETE,
        &format!("/api/scim/tokens/{}", tok_meta.id),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Recent SCIM activity feed returns scim.* entries newest-first
    let (status, act_val) = send_api(
        &fx.app,
        Method::GET,
        "/api/scim/activity?limit=20",
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entries: Vec<ScimActivityEntry> = serde_json::from_value(act_val).expect("activity");
    assert!(entries.iter().any(|e| e.action == "scim.token.created"));
    assert!(entries.iter().any(|e| e.action == "scim.user.created"));
    assert!(entries.iter().any(|e| e.action == "scim.user.deleted"));
    assert!(entries.iter().any(|e| e.action == "scim.token.revoked"));

    // PQC audit verification passes and plaintext SCIM token never appears in audit log
    let (status, verify_val) = send_api(
        &fx.app,
        Method::GET,
        "/api/audit/verify",
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_val).expect("verify");
    assert!(
        verify.chain_valid && verify.pqc_signatures_valid,
        "audit chain verification failed: {verify:?}"
    );

    let (status, audit_val) = send_api(
        &fx.app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_val).expect("audit list");
    let serialized = serde_json::to_string(&audit).expect("serialize");
    assert!(
        !serialized.contains(&scim_token),
        "plaintext SCIM token leaked into audit log!"
    );
}
