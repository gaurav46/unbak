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
use std::time::Duration;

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
use unbak_server::store::API_TOKEN_LAST_USED_THROTTLE_SECS;
use unbak_server::{
    AppState, AuthUser, InMemoryStore, MetadataStore, NewUser, ServerError, build_router,
    hash_bearer_token, hash_password, secret_string,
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
async fn scim_guardrails_block_service_account_local_accounts_and_last_admin_mutations() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP Guardrails").await;

    // Create a second local admin so ≥2 admins exist (proving ownership boundary blocks
    // mutations even when last-admin protection alone would not fire).
    let admin2_pw = runtime_password();
    let admin2 = fx
        .store
        .create_user(NewUser {
            username: "admin2.local".to_owned(),
            display_name: "Second Local Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin2_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create second local admin");

    // 1. Local accounts (including local admins when ≥2 admins exist) cannot be overwritten,
    //    flipped from Local -> Scim, or deactivated via SCIM PUT/PATCH/DELETE.
    let (status, _, err) = send_scim(
        &fx.app,
        Method::PUT,
        &format!("/scim/v2/Users/{}", admin2.id),
        Some(&scim_token),
        Some(json!({
            "userName": "admin2.local",
            "displayName": "Hijacked Admin",
            "active": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "local admin PUT: {err}");
    let admin2_after_put = fx.store.get_user(admin2.id).await.expect("admin2 exists");
    assert_eq!(
        admin2_after_put.provisioning_source,
        ProvisioningSource::Local
    );
    assert!(admin2_after_put.active);
    assert_eq!(admin2_after_put.display_name, "Second Local Admin");

    let (status, _, err) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Users/{}", admin2.id),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{ "op": "replace", "path": "active", "value": false }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "local admin PATCH: {err}");

    let (status, _, err) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Users/{}", admin2.id),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "local admin DELETE: {err}");

    // 2. Adding a local admin to an unmapped SCIM group MUST preserve their non-SCIM `admin`
    //    role (never replace it with `["viewer"]`).
    let (status, _, grp_res) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"],
            "displayName": "unmapped-idp-group",
            "members": [{ "value": admin2.id.to_string() }]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create unmapped group: {grp_res}"
    );
    let unmapped_group_id: Uuid = grp_res["id"].as_str().expect("id").parse().expect("uuid");
    let admin2_after_group = fx.store.get_user(admin2.id).await.expect("admin2 exists");
    assert_eq!(
        admin2_after_group.roles,
        vec!["admin".to_owned()],
        "local admin roles must not be wiped when added to an unmapped SCIM group"
    );

    // Mapping that group to `operator` unions with `admin`, and removing the member restores `["admin"]`.
    let (status, _) = send_api(
        &fx.app,
        Method::PUT,
        &format!("/api/scim/groups/{unmapped_group_id}/mapping"),
        Some(&fx.admin_token),
        Some(json!({ "mapped_role": "operator" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let admin2_with_op = fx.store.get_user(admin2.id).await.expect("admin2 exists");
    assert_eq!(
        admin2_with_op.roles,
        vec!["admin".to_owned(), "operator".to_owned()]
    );

    let (status, _, _) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Groups/{unmapped_group_id}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let admin2_restored = fx.store.get_user(admin2.id).await.expect("admin2 exists");
    assert_eq!(admin2_restored.roles, vec!["admin".to_owned()]);

    // 3. Last-admin protection still returns 409 Conflict when a SCIM-provisioned user is the
    //    last active full admin.
    let (status, _, scim_admin_res) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "scim.sole.admin@example.com",
            "displayName": "SCIM Admin",
            "active": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let scim_admin_id: Uuid = scim_admin_res["id"]
        .as_str()
        .expect("id")
        .parse()
        .expect("uuid");
    let admin_actor = AuthUser::interactive(fx.store.get_user(fx.admin_id).await.expect("admin"));
    fx.store
        .update_user(
            &admin_actor,
            scim_admin_id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                active: None,
                roles: Some(vec!["admin".to_owned()]),
                permission_overrides: None,
            },
        )
        .await
        .expect("promote scim user to admin");
    let scim_admin_actor =
        AuthUser::interactive(fx.store.get_user(scim_admin_id).await.expect("scim admin"));
    // Deactivate both local admins so the SCIM user is now the sole active full admin.
    for local_id in [fx.admin_id, admin2.id] {
        fx.store
            .update_user(
                &scim_admin_actor,
                local_id,
                UpdateUserRequest {
                    display_name: None,
                    email: None,
                    active: Some(false),
                    roles: None,
                    permission_overrides: None,
                },
            )
            .await
            .expect("deactivate local admin");
    }

    let (status, _, err) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Users/{scim_admin_id}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{ "op": "replace", "path": "active", "value": false }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "last SCIM admin PATCH: {err}");

    let (status, _, err) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Users/{scim_admin_id}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "last SCIM admin DELETE: {err}"
    );

    // 4. Local service account cannot be mutated via SCIM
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
async fn scim_group_mapping_blocks_privilege_escalation_and_self_escalation() {
    let fx = setup_fixture().await;
    let (scim_tok_meta, scim_token) =
        create_scim_token(&fx.app, &fx.admin_token, "IdP Escalation").await;

    // Create a delegated user with `users:manage` ONLY (not full admin).
    let delegated_pw = runtime_password();
    let delegated = fx
        .store
        .create_user(NewUser {
            username: "delegated.mgr".to_owned(),
            display_name: "Delegated User Manager".to_owned(),
            password_hash: hash_password(&secret_string(&delegated_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create delegated");
    let admin_actor = AuthUser::interactive(fx.store.get_user(fx.admin_id).await.expect("admin"));
    fx.store
        .update_user(
            &admin_actor,
            delegated.id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                active: None,
                roles: None,
                permission_overrides: Some(vec![PermissionOverride {
                    permission: Permission::UsersManage,
                    effect: PermissionEffect::Grant,
                    reason: "Delegated user manager".to_owned(),
                }]),
            },
        )
        .await
        .expect("grant users:manage");
    let delegated_token = login(&fx.app, "delegated.mgr", &delegated_pw).await;

    // Create an admin-mapped SCIM group that a delegated actor might try to join via a minted token.
    let (status, _, admin_mapped_grp) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({ "displayName": "idp-admins" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let admin_mapped_group_id: Uuid = admin_mapped_grp["id"]
        .as_str()
        .expect("id")
        .parse()
        .expect("uuid");
    let (status, _) = send_api(
        &fx.app,
        Method::PUT,
        &format!("/api/scim/groups/{admin_mapped_group_id}/mapping"),
        Some(&fx.admin_token),
        Some(json!({ "mapped_role": "admin" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Delegated `users:manage`-only actor MUST NOT be able to mint or revoke SCIM bearer tokens
    // (blocks second-order privilege escalation via `PATCH /scim/v2/Groups/{admin_mapped_group_id}`).
    let (status, err) = send_api(
        &fx.app,
        Method::POST,
        "/api/scim/tokens",
        Some(&delegated_token),
        Some(json!({ "name": "Escalation Token" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "delegated users:manage actor must not create SCIM token: {err}"
    );
    let (status, err) = send_api(
        &fx.app,
        Method::DELETE,
        &format!("/api/scim/tokens/{}", scim_tok_meta.id),
        Some(&delegated_token),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "delegated users:manage actor must not revoke SCIM token: {err}"
    );

    // Even an actor with both `users:manage` and `roles:manage` who has a `deny` override on a
    // permission held by an existing mapped SCIM group role (`admin` -> `audit:read`) MUST NOT
    // be able to mint a SCIM token (dominance check against mapped SCIM groups).
    let restricted_admin_pw = runtime_password();
    let restricted_admin = fx
        .store
        .create_user(NewUser {
            username: "restricted.admin".to_owned(),
            display_name: "Restricted Admin".to_owned(),
            password_hash: hash_password(&secret_string(&restricted_admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create restricted admin");
    fx.store
        .update_user(
            &admin_actor,
            restricted_admin.id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                active: None,
                roles: None,
                permission_overrides: Some(vec![PermissionOverride {
                    permission: Permission::AuditRead,
                    effect: PermissionEffect::Deny,
                    reason: "No audit access".to_owned(),
                }]),
            },
        )
        .await
        .expect("deny audit:read");
    let restricted_admin_token = login(&fx.app, "restricted.admin", &restricted_admin_pw).await;
    let (status, err) = send_api(
        &fx.app,
        Method::POST,
        "/api/scim/tokens",
        Some(&restricted_admin_token),
        Some(json!({ "name": "Restricted Admin Token" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "admin lacking a permission of an existing mapped SCIM group must not mint SCIM token: {err}"
    );

    // Full admin without deny overrides CAN still mint a SCIM token even with an admin-mapped group.
    let (status, created_ok) = send_api(
        &fx.app,
        Method::POST,
        "/api/scim/tokens",
        Some(&fx.admin_token),
        Some(json!({ "name": "Full Admin Token" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "full admin should still create SCIM token: {created_ok}"
    );

    // Create a SCIM group containing the delegated user.
    let (status, _, grp_res) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "displayName": "escalate-me",
            "members": [{ "value": delegated.id.to_string() }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let group_id: Uuid = grp_res["id"].as_str().expect("id").parse().expect("uuid");

    // Delegated `users:manage` actor MUST NOT be able to map the group to `admin`!
    let (status, err) = send_api(
        &fx.app,
        Method::PUT,
        &format!("/api/scim/groups/{group_id}/mapping"),
        Some(&delegated_token),
        Some(json!({ "mapped_role": "admin" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "delegated user mapping to admin must be blocked: {err}"
    );
    let delegated_after = fx.store.get_user(delegated.id).await.expect("delegated");
    assert_eq!(delegated_after.roles, vec!["viewer".to_owned()]);

    // Delegated actor CAN map to `viewer` (within their own permissions).
    let (status, _) = send_api(
        &fx.app,
        Method::PUT,
        &format!("/api/scim/groups/{group_id}/mapping"),
        Some(&delegated_token),
        Some(json!({ "mapped_role": "viewer" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Full admin who is a member of a SCIM group MUST NOT self-escalate to `approver` (SoD).
    let (status, _, admin_grp_res) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "displayName": "admin-self-group",
            "members": [{ "value": fx.admin_id.to_string() }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let admin_group_id: Uuid = admin_grp_res["id"]
        .as_str()
        .expect("id")
        .parse()
        .expect("uuid");
    let (status, err) = send_api(
        &fx.app,
        Method::PUT,
        &format!("/api/scim/groups/{admin_group_id}/mapping"),
        Some(&fx.admin_token),
        Some(json!({ "mapped_role": "approver" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "admin self-escalation to approver via SCIM group must be blocked: {err}"
    );
}

#[tokio::test]
async fn scim_hardening_utf8_filters_bounds_bearer_case_and_token_expiration() {
    let fx = setup_fixture().await;

    // Optional expires_in_days on SCIM token creation
    let (status, bad_exp) = send_api(
        &fx.app,
        Method::POST,
        "/api/scim/tokens",
        Some(&fx.admin_token),
        Some(json!({ "name": "Bad Exp", "expires_in_days": 0 })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "zero days: {bad_exp}"
    );

    let (status, exp_resp) = send_api(
        &fx.app,
        Method::POST,
        "/api/scim/tokens",
        Some(&fx.admin_token),
        Some(json!({ "name": "Expiring Token", "expires_in_days": 30 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "expiring token: {exp_resp}");
    assert!(exp_resp["token"]["expires_at"].is_string());
    let scim_token = exp_resp["bearer_token"]
        .as_str()
        .expect("bearer")
        .to_owned();

    // Case-insensitive Bearer scheme (`bearer <token>`)
    let req = Request::builder()
        .method(Method::GET)
        .uri("/scim/v2/Users")
        .header(header::AUTHORIZATION, format!("bearer {scim_token}"))
        .body(Body::empty())
        .expect("req");
    let resp = fx.app.clone().oneshot(req).await.expect("oneshot");
    assert_eq!(resp.status(), StatusCode::OK);

    // Multi-byte UTF-8 outside quotes in `?filter=` MUST NOT panic (returns 200 or 400 cleanly)
    let (status, _, _) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=%F0%9F%94%A5%20eq%20%22x%22%20and%20%E2%9C%93%20eq%20%22y%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Invalid boolean in `active eq "..."` returns 400 invalidFilter
    let (status, _, err) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=active%20eq%20%22maybe%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "invalid active filter: {err}"
    );
    assert_eq!(err["scimType"], "invalidFilter");

    // Oversized filter (> 2048 bytes) returns 400 invalidFilter
    let long_val = "a".repeat(2100);
    let (status, _, err) = send_scim(
        &fx.app,
        Method::GET,
        &format!("/scim/v2/Users?filter=userName%20eq%20%22{long_val}%22"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "long filter: {err}");
    assert_eq!(err["scimType"], "invalidFilter");

    // Too many PATCH operations (> 200) returns 400 tooMany
    let (status, _, created) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({ "userName": "bounds.user@example.com", "active": true })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let uid = created["id"].as_str().expect("id");
    let ops: Vec<Value> = (0..201)
        .map(|_| json!({ "op": "replace", "path": "active", "value": true }))
        .collect();
    let (status, _, err) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Users/{uid}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": ops
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "too many ops: {err}");
    assert_eq!(err["scimType"], "tooMany");

    // Multi-byte UTF-8 inside members[...] path filter MUST NOT panic
    let (status, _, grp) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({ "displayName": "utf8-path-group" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let gid = grp["id"].as_str().expect("id");
    let (status, _, err) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{ "op": "remove", "path": "members[🔥 eq \"x\" and value eq \"not-a-uuid\"]" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "utf8 members path: {err}");
    assert_eq!(err["scimType"], "invalidPath");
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

#[tokio::test]
async fn scim_invalid_expired_and_revoked_tokens_never_acquire_write_lock() {
    let fx = setup_fixture().await;
    let (expiring_meta, expiring_bearer) =
        create_scim_token(&fx.app, &fx.admin_token, "expiring-scim").await;
    let (revoked_meta, revoked_bearer) =
        create_scim_token(&fx.app, &fx.admin_token, "revoked-scim").await;

    fx.store
        .expire_scim_token_for_test(expiring_meta.id)
        .expect("expire scim token");
    let (revoke_st, _) = send_api(
        &fx.app,
        Method::DELETE,
        &format!("/api/scim/tokens/{}", revoked_meta.id),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(revoke_st, StatusCode::OK);

    let write_locks_before = fx.store.inner_write_lock_count();
    let last_used_writes_before = fx.store.token_last_used_write_count();

    let invalid_bearer = "scim_live_unknown_token_never_issued";
    for bad_token in [invalid_bearer, &expiring_bearer, &revoked_bearer] {
        let (status, _, _) = send_scim(
            &fx.app,
            Method::GET,
            "/scim/v2/Users",
            Some(bad_token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let hash = hash_bearer_token(&secret_string(bad_token));
        let err = fx
            .store
            .authenticate_scim_token(&hash)
            .await
            .expect_err("rejected token must return Unauthorized");
        assert!(
            matches!(err, ServerError::Unauthorized(_)),
            "expected Unauthorized, got {err:?}"
        );
    }

    assert_eq!(
        fx.store.inner_write_lock_count(),
        write_locks_before,
        "invalid, expired, and revoked SCIM tokens must never acquire the store write lock"
    );
    assert_eq!(
        fx.store.token_last_used_write_count(),
        last_used_writes_before,
        "rejected SCIM tokens must not record last_used_at writes"
    );
}

#[tokio::test]
async fn scim_token_last_used_at_updates_are_throttled_per_window() {
    let fx = setup_fixture().await;
    let (summary, bearer) = create_scim_token(&fx.app, &fx.admin_token, "throttled-scim").await;
    assert_eq!(summary.last_used_at, None);

    let last_used_writes_before = fx.store.token_last_used_write_count();
    let inner_writes_before = fx.store.inner_write_lock_count();

    // Issue 5 rapid authenticated SCIM requests within the throttle window.
    for _ in 0..5 {
        let (status, _, _) =
            send_scim(&fx.app, Method::GET, "/scim/v2/Users", Some(&bearer), None).await;
        assert_eq!(status, StatusCode::OK);
    }

    assert_eq!(
        fx.store.token_last_used_write_count(),
        last_used_writes_before + 1,
        "only 1 last_used_at write should occur within the throttle window"
    );
    assert_eq!(
        fx.store.inner_write_lock_count(),
        inner_writes_before,
        "SCIM token auth must not acquire a blocking store write lock"
    );

    let tokens = fx.store.list_scim_tokens().await.expect("list scim tokens");
    let rec = tokens
        .iter()
        .find(|t| t.id == summary.id)
        .expect("throttled scim token");
    assert!(rec.last_used_at.is_some());

    // Once the throttle window elapses, the next request updates last_used_at once more.
    fx.store
        .backdate_scim_token_last_used_for_test(summary.id, API_TOKEN_LAST_USED_THROTTLE_SECS + 5)
        .expect("backdate last_used_at");

    for _ in 0..2 {
        let (status, _, _) =
            send_scim(&fx.app, Method::GET, "/scim/v2/Users", Some(&bearer), None).await;
        assert_eq!(status, StatusCode::OK);
    }

    assert_eq!(
        fx.store.token_last_used_write_count(),
        last_used_writes_before + 2,
        "last_used_at should update once more after the throttle window elapses"
    );
}

#[tokio::test]
async fn scim_authenticate_token_does_not_block_while_read_guard_is_held() {
    let fx = setup_fixture().await;
    let (summary, bearer) = create_scim_token(&fx.app, &fx.admin_token, "concurrent-scim").await;
    let valid_hash = hash_bearer_token(&secret_string(&bearer));
    let invalid_hash = hash_bearer_token(&secret_string("scim_live_invalid_while_read_held"));

    let last_used_writes_before = fx.store.token_last_used_write_count();

    // Hold a shared read guard on another OS thread so any blocking self.write() call would hang.
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let store_bg = Arc::clone(&fx.store);
    let holder = std::thread::spawn(move || {
        let _guard = store_bg
            .hold_read_lock_for_test()
            .expect("acquire store read lock");
        ready_tx.send(()).expect("signal read lock held");
        release_rx.recv().expect("wait for release signal");
    });
    ready_rx.recv().expect("background read lock ready");

    // Both valid (even with needs_touch == true) and invalid calls must finish without blocking.
    let valid_res = tokio::time::timeout(
        Duration::from_secs(2),
        fx.store.authenticate_scim_token(&valid_hash),
    )
    .await
    .expect("valid authenticate_scim_token must not block on held read guard")
    .expect("valid SCIM token should authenticate");
    assert_eq!(valid_res.token_id, summary.id);
    assert_eq!(
        fx.store.token_last_used_write_count(),
        last_used_writes_before,
        "contended try_write() should skip last_used_at update instead of blocking"
    );

    let invalid_res = tokio::time::timeout(
        Duration::from_secs(2),
        fx.store.authenticate_scim_token(&invalid_hash),
    )
    .await
    .expect("invalid authenticate_scim_token must not block on held read guard");
    assert!(
        matches!(invalid_res, Err(ServerError::Unauthorized(_))),
        "expected Unauthorized, got {invalid_res:?}"
    );

    release_tx.send(()).expect("release background read lock");
    holder.join().expect("join read lock holder thread");

    // Once the read guard is dropped, the subsequent auth persists last_used_at via try_write().
    let auth_after = fx
        .store
        .authenticate_scim_token(&valid_hash)
        .await
        .expect("authenticate after read guard release");
    assert_eq!(auth_after.token_id, summary.id);
    assert_eq!(
        fx.store.token_last_used_write_count(),
        last_used_writes_before + 1
    );
}


async fn create_scim_user_helper(
    app: &Router,
    scim_token: &str,
    username: &str,
    active: bool,
) -> Uuid {
    let (status, _, body) = send_scim(
        app,
        Method::POST,
        "/scim/v2/Users",
        Some(scim_token),
        Some(json!({
            "userName": username,
            "displayName": username,
            "active": active,
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create user {username}: {body}"
    );
    Uuid::parse_str(body["id"].as_str().expect("user id")).expect("uuid")
}

async fn create_scim_group_helper(
    app: &Router,
    scim_token: &str,
    display_name: &str,
    member_ids: &[Uuid],
) -> Uuid {
    let members: Vec<Value> = member_ids
        .iter()
        .map(|id| json!({ "value": id.to_string() }))
        .collect();
    let (status, _, body) = send_scim(
        app,
        Method::POST,
        "/scim/v2/Groups",
        Some(scim_token),
        Some(json!({
            "displayName": display_name,
            "members": members,
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create group {display_name}: {body}"
    );
    Uuid::parse_str(body["id"].as_str().expect("group id")).expect("uuid")
}

async fn map_scim_group_helper(
    app: &Router,
    admin_token: &str,
    group_id: Uuid,
    role: Option<&str>,
) -> StatusCode {
    let (status, _) = send_api(
        app,
        Method::PUT,
        &format!("/api/scim/groups/{group_id}/mapping"),
        Some(admin_token),
        Some(json!({ "mapped_role": role })),
    )
    .await;
    status
}

async fn scim_user_group_ids(app: &Router, scim_token: &str, user_id: Uuid) -> Vec<String> {
    let (status, _, body) = send_scim(
        app,
        Method::GET,
        &format!("/scim/v2/Users/{user_id}"),
        Some(scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get scim user {user_id}: {body}");
    body["groups"]
        .as_array()
        .expect("groups array")
        .iter()
        .map(|g| g["value"].as_str().expect("group value").to_owned())
        .collect()
}

#[tokio::test]
async fn scim_patch_single_member_syncs_incrementally_and_updates_user_groups_index() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP Patch").await;

    let u1 = create_scim_user_helper(&fx.app, &scim_token, "patch.u1@example.com", true).await;
    let u2 = create_scim_user_helper(&fx.app, &scim_token, "patch.u2@example.com", true).await;
    let u3 = create_scim_user_helper(&fx.app, &scim_token, "patch.u3@example.com", true).await;

    let gid = create_scim_group_helper(&fx.app, &scim_token, "ops-team", &[u1, u2]).await;
    assert_eq!(
        map_scim_group_helper(&fx.app, &fx.admin_token, gid, Some("operator")).await,
        StatusCode::OK
    );

    // Add single member u3 via PATCH; u1/u2 remain operators and u3 becomes operator.
    let (status, _, body) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{ "op": "add", "path": "members", "value": [{ "value": u3.to_string() }] }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch add u3: {body}");
    for uid in [u1, u2, u3] {
        let user = fx.store.get_user(uid).await.expect("user exists");
        assert!(user.roles.contains(&"operator".to_owned()));
        assert_eq!(
            scim_user_group_ids(&fx.app, &scim_token, uid).await,
            vec![gid.to_string()]
        );
    }

    // Remove single member u3 via PATCH; only u3 reverts to viewer, u1/u2 stay operators.
    let (status, _, body) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{ "op": "remove", "path": format!("members[value eq \"{u3}\"]") }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch remove u3: {body}");
    assert_eq!(
        fx.store.get_user(u3).await.expect("u3").roles,
        vec!["viewer".to_owned()]
    );
    assert!(
        scim_user_group_ids(&fx.app, &scim_token, u3)
            .await
            .is_empty()
    );
    for uid in [u1, u2] {
        let user = fx.store.get_user(uid).await.expect("user exists");
        assert!(user.roles.contains(&"operator".to_owned()));
        assert_eq!(
            scim_user_group_ids(&fx.app, &scim_token, uid).await,
            vec![gid.to_string()]
        );
    }
}

#[tokio::test]
async fn scim_simultaneous_admin_swap_succeeds_on_put_and_patch() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP Swap").await;

    let a1 = create_scim_user_helper(&fx.app, &scim_token, "swap.a1@example.com", true).await;
    let a2 = create_scim_user_helper(&fx.app, &scim_token, "swap.a2@example.com", true).await;
    let a3 = create_scim_user_helper(&fx.app, &scim_token, "swap.a3@example.com", true).await;

    let gid = create_scim_group_helper(&fx.app, &scim_token, "scim-admins", &[a1]).await;
    assert_eq!(
        map_scim_group_helper(&fx.app, &fx.admin_token, gid, Some("admin")).await,
        StatusCode::OK
    );

    // Demote initial local admin via a1 so a1 (via SCIM group) is the sole active full admin.
    let a1_actor = AuthUser::interactive(fx.store.get_user(a1).await.expect("a1"));
    fx.store
        .update_user(
            &a1_actor,
            fx.admin_id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                roles: Some(vec!["viewer".to_owned()]),
                active: None,
                permission_overrides: None,
            },
        )
        .await
        .expect("demote local admin");

    // 1. PUT swapping sole admin a1 -> a2 in one request must succeed.
    let (status, _, body) = send_scim(
        &fx.app,
        Method::PUT,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "displayName": "scim-admins",
            "members": [{ "value": a2.to_string() }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "PUT admin swap: {body}");
    assert_eq!(
        fx.store.get_user(a1).await.expect("a1").roles,
        vec!["viewer".to_owned()]
    );
    assert_eq!(
        fx.store.get_user(a2).await.expect("a2").roles,
        vec!["admin".to_owned()]
    );
    assert!(
        scim_user_group_ids(&fx.app, &scim_token, a1)
            .await
            .is_empty()
    );
    assert_eq!(
        scim_user_group_ids(&fx.app, &scim_token, a2).await,
        vec![gid.to_string()]
    );

    // 2. PATCH swapping sole admin a2 -> a3 in one request must also succeed.
    let (status, _, body) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [
                { "op": "remove", "path": format!("members[value eq \"{a2}\"]") },
                { "op": "add", "path": "members", "value": [{ "value": a3.to_string() }] }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "PATCH admin swap: {body}");
    assert_eq!(
        fx.store.get_user(a2).await.expect("a2").roles,
        vec!["viewer".to_owned()]
    );
    assert_eq!(
        fx.store.get_user(a3).await.expect("a3").roles,
        vec!["admin".to_owned()]
    );
    assert!(
        scim_user_group_ids(&fx.app, &scim_token, a2)
            .await
            .is_empty()
    );
    assert_eq!(
        scim_user_group_ids(&fx.app, &scim_token, a3).await,
        vec![gid.to_string()]
    );
}

#[tokio::test]
async fn scim_multi_admin_removal_blocked_and_rolls_back_group_index() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP MultiAdmin").await;

    let a1 = create_scim_user_helper(&fx.app, &scim_token, "multi.a1@example.com", true).await;
    let a2 = create_scim_user_helper(&fx.app, &scim_token, "multi.a2@example.com", true).await;
    let inactive =
        create_scim_user_helper(&fx.app, &scim_token, "multi.inactive@example.com", false).await;

    let gid = create_scim_group_helper(&fx.app, &scim_token, "dual-admins", &[a1, a2]).await;
    assert_eq!(
        map_scim_group_helper(&fx.app, &fx.admin_token, gid, Some("admin")).await,
        StatusCode::OK
    );

    // Demote local admin via a1 so a1 and a2 are the ONLY two active admins.
    let a1_actor = AuthUser::interactive(fx.store.get_user(a1).await.expect("a1"));
    fx.store
        .update_user(
            &a1_actor,
            fx.admin_id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                roles: Some(vec!["viewer".to_owned()]),
                active: None,
                permission_overrides: None,
            },
        )
        .await
        .expect("demote local admin");

    // 1. PATCH removing both active admins (even while adding an inactive user) must return 409.
    let (status, _, err) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [
                { "op": "remove", "path": format!("members[value eq \"{a1}\"]") },
                { "op": "remove", "path": format!("members[value eq \"{a2}\"]") },
                { "op": "add", "path": "members", "value": [{ "value": inactive.to_string() }] }
            ]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "PATCH remove both admins: {err}"
    );

    // 2. PUT replacing both active admins with only the inactive user must return 409.
    let (status, _, err) = send_scim(
        &fx.app,
        Method::PUT,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "displayName": "dual-admins",
            "members": [{ "value": inactive.to_string() }]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "PUT remove both admins: {err}"
    );

    // 3. DELETE group containing the last two active admins must return 409.
    let (status, _, err) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "DELETE last two admins group: {err}"
    );

    // 4. Clearing mapped_role on the group holding the last two active admins must fail with Conflict.
    let a1_actor = AuthUser::interactive(fx.store.get_user(a1).await.expect("a1"));
    let clear_err = fx
        .store
        .update_scim_group_mapping(
            &a1_actor,
            gid,
            unbak_server::models::UpdateScimGroupMappingRequest { mapped_role: None },
        )
        .await
        .expect_err("clearing mapping on last two admins must fail");
    assert!(
        clear_err.to_string().contains("last-admin protection"),
        "unexpected error: {clear_err}"
    );

    // Verify rollback preserved both admins and kept scim_group_ids_by_user consistent.
    for uid in [a1, a2] {
        assert_eq!(
            fx.store.get_user(uid).await.expect("admin").roles,
            vec!["admin".to_owned()]
        );
        assert_eq!(
            scim_user_group_ids(&fx.app, &scim_token, uid).await,
            vec![gid.to_string()]
        );
    }
    assert!(
        scim_user_group_ids(&fx.app, &scim_token, inactive)
            .await
            .is_empty(),
        "rolled-back candidate member must not leak into scim_group_ids_by_user"
    );
}

#[tokio::test]
async fn scim_deleted_user_cleans_up_group_membership_index() {
    let fx = setup_fixture().await;
    let (_, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "IdP DeleteUser").await;

    let doomed = create_scim_user_helper(&fx.app, &scim_token, "doomed.u@example.com", true).await;
    let keeper = create_scim_user_helper(&fx.app, &scim_token, "keeper.u@example.com", true).await;

    let g1 = create_scim_group_helper(&fx.app, &scim_token, "del-grp-1", &[doomed, keeper]).await;
    let g2 = create_scim_group_helper(&fx.app, &scim_token, "del-grp-2", &[doomed]).await;

    assert_eq!(
        scim_user_group_ids(&fx.app, &scim_token, doomed)
            .await
            .len(),
        2
    );

    // Delete user through admin API.
    let (status, body) = send_api(
        &fx.app,
        Method::DELETE,
        &format!("/api/users/{doomed}"),
        Some(&fx.admin_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "delete user: {body}");

    // Group records and summaries must no longer include the deleted user.
    let (status, _, g1_body) = send_scim(
        &fx.app,
        Method::GET,
        &format!("/scim/v2/Groups/{g1}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let g1_members = g1_body["members"].as_array().expect("members");
    assert_eq!(g1_members.len(), 1);
    assert_eq!(g1_members[0]["value"], keeper.to_string());

    let (status, _, g2_body) = send_scim(
        &fx.app,
        Method::GET,
        &format!("/scim/v2/Groups/{g2}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(g2_body["members"].as_array().expect("members").is_empty());

    // Subsequent mapping update and group deletion succeed cleanly after user removal.
    assert_eq!(
        map_scim_group_helper(&fx.app, &fx.admin_token, g1, Some("operator")).await,
        StatusCode::OK
    );
    assert_eq!(
        fx.store.get_user(keeper).await.expect("keeper").roles,
        vec!["operator".to_owned()]
    );
    let (status, _, _) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Groups/{g2}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}


#[tokio::test]
async fn scim_indexed_filters_pagination_duplicate_emails_and_service_account_exclusion() {
    let fx = setup_fixture().await;
    let (_tok_meta, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "Filter IdP").await;

    // Seed a local service account that must NEVER be returned even on exact indexed lookups.
    let svc_user = fx
        .store
        .create_user(NewUser {
            username: "svc.indexed@example.com".to_owned(),
            display_name: "Indexed Service Account".to_owned(),
            password_hash: "$argon2id$placeholder".to_owned(),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create svc user");
    fx.store
        .mark_service_account(svc_user.id)
        .await
        .expect("mark svc");

    // Provision two SCIM users sharing the same email address (case-differing) plus a third user.
    let (st, _, u1) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "Alice.One@Example.com",
            "displayName": "Alice Alpha",
            "externalId": "Ext-User-001",
            "emails": [{ "value": "Shared.Team@Example.com", "primary": true }],
            "active": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let u1_id = u1["id"].as_str().expect("u1 id").to_owned();

    let (st, _, u2) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "Alice.Two@Example.com",
            "displayName": "Alice Beta",
            "externalId": "Ext-User-002",
            "emails": [{ "value": "shared.team@example.com", "primary": true }],
            "active": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let u2_id = u2["id"].as_str().expect("u2 id").to_owned();

    let (st, _, _u3) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "bob.three@example.com",
            "displayName": "Bob Gamma",
            "externalId": "Ext-User-003",
            "emails": [{ "value": "bob.three@example.com", "primary": true }],
            "active": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Service account excluded even on exact indexed userName eq lookup.
    let (st, _, res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20eq%20%22SVC.INDEXED%40EXAMPLE.COM%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res["totalResults"], 0);
    assert_eq!(res["itemsPerPage"], 0);

    // Duplicate email returns both users in deterministic order (case-insensitive eq).
    let (st, _, dup_res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=emails.value%20eq%20%22SHARED.TEAM%40EXAMPLE.COM%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dup_res["totalResults"], 2);
    assert_eq!(dup_res["itemsPerPage"], 2);
    let dup_ids: Vec<&str> = dup_res["Resources"]
        .as_array()
        .expect("array")
        .iter()
        .map(|r| r["id"].as_str().expect("id"))
        .collect();
    assert!(dup_ids.contains(&u1_id.as_str()));
    assert!(dup_ids.contains(&u2_id.as_str()));

    // Multi-clause `and` filter combining indexed `emails.value eq` with `active eq true`.
    let (st, _, and_res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=emails.value%20eq%20%22shared.team%40example.com%22%20and%20active%20eq%20true",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(and_res["totalResults"], 1);
    assert_eq!(and_res["Resources"][0]["id"], u1_id);

    // Case-insensitive `sw` and `co` multi-clause filter.
    let (st, _, sw_co_res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20sw%20%22ALICE.%22%20and%20displayName%20co%20%22BETA%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sw_co_res["totalResults"], 1);
    assert_eq!(sw_co_res["Resources"][0]["id"], u2_id);

    // Unsupported attribute returns empty result even when paired with an indexed Eq clause.
    let (st, _, unsup_res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20eq%20%22alice.one%40example.com%22%20and%20title%20eq%20%22Engineer%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(unsup_res["totalResults"], 0);
    assert_eq!(unsup_res["itemsPerPage"], 0);

    // `count=0` returns exact totalResults with zero materialized records.
    let (st, _, zero_res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?count=0",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(zero_res["totalResults"], 5); // admin + viewer + 3 SCIM users (excluding service account)
    assert_eq!(zero_res["itemsPerPage"], 0);
    assert_eq!(zero_res["Resources"].as_array().expect("arr").len(), 0);

    // Out-of-range startIndex returns exact totalResults with zero items.
    let (st, _, oor_res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?startIndex=999&count=10",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(oor_res["totalResults"], 5);
    assert_eq!(oor_res["startIndex"], 999);
    assert_eq!(oor_res["itemsPerPage"], 0);
    assert_eq!(oor_res["Resources"].as_array().expect("arr").len(), 0);

    // Groups: case-insensitive eq/co/sw, unsupported attribute, count=0, out-of-range startIndex.
    let (st, _, g1) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "displayName": "Platform-Ops",
            "externalId": "Grp-Ext-Alpha",
            "members": [{ "value": u1_id }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let g1_id = g1["id"].as_str().expect("g1 id").to_owned();

    let (st, _, _) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "displayName": "Platform-Security",
            "externalId": "Grp-Ext-Beta",
            "members": [{ "value": u2_id }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _, g_eq) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=displayName%20eq%20%22platform-ops%22%20and%20externalId%20eq%20%22grp-ext-alpha%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_eq["totalResults"], 1);
    assert_eq!(g_eq["Resources"][0]["id"], g1_id);

    let (st, _, g_sw) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=displayName%20sw%20%22PLATFORM-%22%20and%20externalId%20co%20%22BETA%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_sw["totalResults"], 1);
    assert_eq!(g_sw["Resources"][0]["displayName"], "Platform-Security");

    let (st, _, g_unsup) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=unknownAttr%20eq%20%22foo%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_unsup["totalResults"], 0);

    let (st, _, g_zero) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?count=0",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_zero["totalResults"], 2);
    assert_eq!(g_zero["itemsPerPage"], 0);

    let (st, _, g_oor) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?startIndex=50&count=10",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_oor["totalResults"], 2);
    assert_eq!(g_oor["itemsPerPage"], 0);
}

#[tokio::test]
async fn scim_index_consistency_across_renames_patches_deletes_and_failed_rollbacks() {
    let fx = setup_fixture().await;
    let (_tok_meta, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "Mut IdP").await;

    // 1. Create a SCIM user, then rename username/email/externalId via PUT and verify old keys miss.
    let (st, _, u) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Users",
        Some(&scim_token),
        Some(json!({
            "userName": "old.name@example.com",
            "displayName": "Old Name",
            "externalId": "ext-old-1",
            "emails": [{ "value": "old.email@example.com", "primary": true }],
            "active": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let uid: Uuid = u["id"].as_str().expect("id").parse().expect("uuid");

    let (st, _, _) = send_scim(
        &fx.app,
        Method::PUT,
        &format!("/scim/v2/Users/{uid}"),
        Some(&scim_token),
        Some(json!({
            "userName": "new.name@example.com",
            "displayName": "New Name",
            "externalId": "ext-new-1",
            "emails": [{ "value": "new.email@example.com", "primary": true }],
            "active": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    for stale_filter in [
        "userName%20eq%20%22old.name%40example.com%22",
        "emails.value%20eq%20%22old.email%40example.com%22",
        "externalId%20eq%20%22ext-old-1%22",
    ] {
        let (st, _, res) = send_scim(
            &fx.app,
            Method::GET,
            &format!("/scim/v2/Users?filter={stale_filter}"),
            Some(&scim_token),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            res["totalResults"], 0,
            "stale filter should miss: {stale_filter}"
        );
    }
    for fresh_filter in [
        "userName%20eq%20%22NEW.NAME%40EXAMPLE.COM%22",
        "emails.value%20eq%20%22NEW.EMAIL%40EXAMPLE.COM%22",
        "externalId%20eq%20%22EXT-NEW-1%22",
    ] {
        let (st, _, res) = send_scim(
            &fx.app,
            Method::GET,
            &format!("/scim/v2/Users?filter={fresh_filter}"),
            Some(&scim_token),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            res["totalResults"], 1,
            "fresh filter should hit: {fresh_filter}"
        );
        assert_eq!(res["Resources"][0]["id"], uid.to_string());
    }

    // 2. Admin update_user email change keeps users_by_email_lower in sync.
    let admin_actor =
        AuthUser::interactive(fx.store.get_user(fx.admin_id).await.expect("admin profile"));
    fx.store
        .update_user(
            &admin_actor,
            uid,
            UpdateUserRequest {
                display_name: None,
                email: Some("admin.updated@example.com".to_owned()),
                roles: None,
                permission_overrides: None,
                active: None,
            },
        )
        .await
        .expect("admin email update");

    let (st, _, old_em) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=emails.value%20eq%20%22new.email%40example.com%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(old_em["totalResults"], 0);

    let (st, _, new_em) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=emails.value%20eq%20%22admin.updated%40example.com%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(new_em["totalResults"], 1);
    assert_eq!(new_em["Resources"][0]["id"], uid.to_string());

    // 3. Group create, PUT rename, PATCH rename/membership, and rollback on last-admin failure.
    let (st, _, grp) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "displayName": "SCIM-Admins",
            "externalId": "grp-admins-v1",
            "members": [{ "value": uid.to_string() }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let gid: Uuid = grp["id"].as_str().expect("gid").parse().expect("uuid");

    // Verify user's `groups` projection comes from scim_group_ids_by_user index.
    let (st, _, u_res) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20eq%20%22new.name%40example.com%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        u_res["Resources"][0]["groups"].as_array().expect("g").len(),
        1
    );
    assert_eq!(u_res["Resources"][0]["groups"][0]["value"], gid.to_string());

    // Map SCIM-Admins -> admin so `uid` gains admin role via SCIM, then demote local admin so `uid`
    // is the sole active administrator (triggering last-admin rollback on group mutations).
    let (st, _) = send_api(
        &fx.app,
        Method::PUT,
        &format!("/api/scim/groups/{gid}/mapping"),
        Some(&fx.admin_token),
        Some(json!({ "mapped_role": "admin" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Demote local admin using a second admin actor (uid) so uid becomes the sole active admin.
    let uid_actor = AuthUser::interactive(fx.store.get_user(uid).await.expect("uid profile"));
    fx.store
        .update_user(
            &uid_actor,
            fx.admin_id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                roles: Some(vec!["viewer".to_owned()]),
                permission_overrides: None,
                active: None,
            },
        )
        .await
        .expect("demote local admin");

    // Failed PUT (replace) rollback must restore displayName, externalId, and membership indexes.
    let (st, _, _) = send_scim(
        &fx.app,
        Method::PUT,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "displayName": "SCIM-Admins-Rolled-Back-Put",
            "externalId": "grp-admins-rollback-put",
            "members": []
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _, rolled_miss) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=displayName%20eq%20%22SCIM-Admins-Rolled-Back-Put%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rolled_miss["totalResults"], 0);

    let (st, _, orig_hit) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=displayName%20eq%20%22SCIM-Admins%22%20and%20externalId%20eq%20%22grp-admins-v1%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(orig_hit["totalResults"], 1);
    assert_eq!(orig_hit["Resources"][0]["id"], gid.to_string());

    // Failed PATCH rollback must also restore displayName and membership indexes.
    let (st, _, _) = send_scim(
        &fx.app,
        Method::PATCH,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        Some(json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [
                { "op": "replace", "path": "displayName", "value": "SCIM-Admins-Rolled-Back-Patch" },
                { "op": "remove", "path": format!("members[value eq \"{uid}\"]") }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _, patch_miss) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=displayName%20eq%20%22SCIM-Admins-Rolled-Back-Patch%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(patch_miss["totalResults"], 0);

    // Failed DELETE rollback must restore group indexes and user membership index.
    let (st, _, _) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _, del_rollback_hit) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=externalId%20eq%20%22grp-admins-v1%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(del_rollback_hit["totalResults"], 1);

    let (st, _, u_still_in_grp) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20eq%20%22new.name%40example.com%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        u_still_in_grp["Resources"][0]["groups"]
            .as_array()
            .expect("groups")
            .len(),
        1
    );

    // Restore local admin, then verify successful group DELETE and user delete clean all indexes.
    fx.store
        .update_user(
            &uid_actor,
            fx.admin_id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                roles: Some(vec!["admin".to_owned()]),
                permission_overrides: None,
                active: None,
            },
        )
        .await
        .expect("restore local admin");

    let (st, _, _) = send_scim(
        &fx.app,
        Method::DELETE,
        &format!("/scim/v2/Groups/{gid}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);

    let (st, _, g_gone) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=displayName%20eq%20%22SCIM-Admins%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_gone["totalResults"], 0);

    // Re-create a group with uid, then delete_user via admin API and verify indexes are purged.
    let (st, _, grp2) = send_scim(
        &fx.app,
        Method::POST,
        "/scim/v2/Groups",
        Some(&scim_token),
        Some(json!({
            "displayName": "Temp-Group",
            "members": [{ "value": uid.to_string() }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let gid2 = grp2["id"].as_str().expect("gid2");

    let admin_actor_restored = AuthUser::interactive(
        fx.store
            .get_user(fx.admin_id)
            .await
            .expect("admin restored"),
    );
    fx.store
        .delete_user(&admin_actor_restored, uid)
        .await
        .expect("delete user");

    let (st, _, u_gone) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20eq%20%22new.name%40example.com%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(u_gone["totalResults"], 0);

    let (st, _, grp2_after) = send_scim(
        &fx.app,
        Method::GET,
        &format!("/scim/v2/Groups/{gid2}"),
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(grp2_after["members"].as_array().expect("members").len(), 0);
}

#[tokio::test]
async fn scim_large_directory_2000_users_200_groups_indexed_queries_and_pagination() {
    let fx = setup_fixture().await;
    let (_tok_meta, scim_token) = create_scim_token(&fx.app, &fx.admin_token, "Scale IdP").await;
    let caller = fx
        .store
        .authenticate_scim_token(&unbak_server::hash_bearer_token(&secret_string(
            &scim_token,
        )))
        .await
        .expect("auth scim");

    let mut user_ids = Vec::with_capacity(2_000);
    for i in 0..2_000usize {
        let u = fx
            .store
            .create_user(NewUser {
                username: format!("scale.user.{i:04}@example.com"),
                display_name: format!("Scale User {i:04}"),
                password_hash: "$argon2id$placeholder".to_owned(),
                roles: vec![Role::Viewer],
            })
            .await
            .expect("create user");
        user_ids.push(u.id);
    }
    for g in 0..200usize {
        let members: Vec<Uuid> = (0..25).map(|m| user_ids[(g * 10 + m) % 2_000]).collect();
        fx.store
            .scim_create_group(
                &caller,
                unbak_server::models::ScimGroupWriteInput {
                    display_name: format!("scale-group-{g:04}"),
                    external_id: Some(format!("scale-ext-{g:04}")),
                    member_ids: members,
                },
            )
            .await
            .expect("create group");
    }

    // Indexed userName eq lookup
    let (st, _, u_eq) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?filter=userName%20eq%20%22SCALE.USER.1234%40EXAMPLE.COM%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(u_eq["totalResults"], 1);
    assert_eq!(u_eq["itemsPerPage"], 1);
    assert_eq!(u_eq["Resources"][0]["id"], user_ids[1234].to_string());
    assert!(
        !u_eq["Resources"][0]["groups"]
            .as_array()
            .expect("groups")
            .is_empty()
    );

    // Indexed displayName eq lookup
    let (st, _, g_eq) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?filter=displayName%20eq%20%22SCALE-GROUP-0123%22",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_eq["totalResults"], 1);
    assert_eq!(g_eq["itemsPerPage"], 1);
    assert_eq!(g_eq["Resources"][0]["displayName"], "scale-group-0123");
    assert_eq!(
        g_eq["Resources"][0]["members"].as_array().expect("m").len(),
        25
    );

    // Paginated Users list
    let (st, _, u_page1) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?startIndex=1&count=25",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(u_page1["totalResults"], 2_002); // 2,000 + admin + viewer
    assert_eq!(u_page1["startIndex"], 1);
    assert_eq!(u_page1["itemsPerPage"], 25);

    let (st, _, u_page2) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Users?startIndex=26&count=25",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(u_page2["totalResults"], 2_002);
    assert_eq!(u_page2["startIndex"], 26);
    assert_eq!(u_page2["itemsPerPage"], 25);
    assert_ne!(u_page1["Resources"][0]["id"], u_page2["Resources"][0]["id"]);

    // Paginated Groups list
    let (st, _, g_page) = send_scim(
        &fx.app,
        Method::GET,
        "/scim/v2/Groups?startIndex=51&count=25",
        Some(&scim_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(g_page["totalResults"], 200);
    assert_eq!(g_page["startIndex"], 51);
    assert_eq!(g_page["itemsPerPage"], 25);
    assert_eq!(g_page["Resources"][0]["displayName"], "scale-group-0050");
}
