//! Integration tests for first-class multi-tenant workspaces:
//! - Workspace CRUD, archive/unarchive lifecycle, and default workspace protection
//! - Non-member isolation with uniform 403/404 responses (no existence oracle)
//! - Workspace-scoped RBAC with direct bindings, group-inherited bindings, and deny-wins overrides
//! - Per-workspace resource name uniqueness and cross-workspace reference rejection (422)
//! - Workspace-scoped audit queries and real-time WebSocket event isolation
//! - Unscoped API token defaulting to Default Workspace vs workspace-pinned API tokens

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt as _;
use unbak_server::auth::WORKSPACE_HEADER;
use unbak_server::models::{
    DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_SLUG, Permission, PermissionEffect, PermissionOverride,
    Role, Workspace, WorkspaceSummary,
};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, WsClientFrame, WsServerFrame,
    build_router, hash_password, secret_string,
};
use uuid::Uuid;

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    workspace: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(ws) = workspace {
        builder = builder.header(WORKSPACE_HEADER, ws);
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

async fn login(app: &Router, username: &str, password: &str) -> String {
    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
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

struct Fixture {
    app: Router,
    admin_token: String,
    approver_token: String,
    alice_id: Uuid,
    alice_token: String,
    bob_id: Uuid,
    bob_token: String,
}

async fn setup_fixture() -> Fixture {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = "AdminPass!1234";
    let approver_pw = "ApproverPass!1234";
    let alice_pw = "AlicePass!1234";
    let bob_pw = "BobPass!1234";

    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("insert admin");

    store
        .create_user(NewUser {
            username: "approver".to_owned(),
            display_name: "Policy Approver".to_owned(),
            password_hash: hash_password(&secret_string(approver_pw)).expect("hash"),
            roles: vec![Role::Approver],
        })
        .await
        .expect("insert approver");

    let alice = store
        .create_user(NewUser {
            username: "alice".to_owned(),
            display_name: "Alice Analyst".to_owned(),
            password_hash: hash_password(&secret_string(alice_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert alice");

    let bob = store
        .create_user(NewUser {
            username: "bob".to_owned(),
            display_name: "Bob Operator".to_owned(),
            password_hash: hash_password(&secret_string(bob_pw)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("insert bob");

    let store_dyn: Arc<dyn MetadataStore> = store;
    let state = AppState::new(store_dyn).with_events(EventHub::new());
    let app = build_router(state);

    let admin_token = login(&app, "admin", admin_pw).await;
    let approver_token = login(&app, "approver", approver_pw).await;
    let alice_token = login(&app, "alice", alice_pw).await;
    let bob_token = login(&app, "bob", bob_pw).await;

    Fixture {
        app,
        admin_token,
        approver_token,
        alice_id: alice.id,
        alice_token,
        bob_id: bob.id,
        bob_token,
    }
}

#[tokio::test]
async fn workspace_crud_lifecycle_and_non_member_isolation() {
    let fx = setup_fixture().await;

    // Non-admin cannot create a workspace.
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.alice_token),
        None,
        Some(json!({
            "slug": "finance-analytics",
            "display_name": "Finance Analytics",
            "description": "Finance team workspace"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Platform admin creates Finance Analytics workspace.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "finance-analytics",
            "display_name": "Finance Analytics",
            "description": "Finance team workspace"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create workspace: {body}");
    let created: Workspace = serde_json::from_value(body).expect("Workspace");
    let fin_id = created.id;
    assert_eq!(created.slug, "finance-analytics");
    assert_eq!(created.display_name, "Finance Analytics");

    // Duplicate slug is rejected with 409 Conflict.
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "finance-analytics",
            "display_name": "Duplicate Finance"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Default Workspace cannot be archived.
    let (status, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/workspaces/{DEFAULT_WORKSPACE_ID}"),
        Some(&fx.admin_token),
        None,
        Some(json!({ "status": "archived" })),
    )
    .await;
    assert!(
        status == StatusCode::CONFLICT || status == StatusCode::UNPROCESSABLE_ENTITY,
        "expected conflict/validation archiving default workspace, got {status}"
    );

    // Alice (not a member of Finance Analytics) sees only Default Workspace in GET /api/workspaces.
    let (status, list_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/workspaces",
        Some(&fx.alice_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let alice_ws: Vec<WorkspaceSummary> = serde_json::from_value(list_body).expect("list");
    assert_eq!(alice_ws.len(), 1);
    assert_eq!(alice_ws[0].slug, DEFAULT_WORKSPACE_SLUG);

    // Non-member receives uniform 403 for both a real foreign workspace ID and a random nonexistent ID.
    let random_ws = Uuid::new_v4();
    let (foreign_status, foreign_err) = send_json(
        &fx.app,
        Method::GET,
        "/api/connections",
        Some(&fx.alice_token),
        Some(&fin_id.to_string()),
        None,
    )
    .await;
    let (missing_status, missing_err) = send_json(
        &fx.app,
        Method::GET,
        "/api/connections",
        Some(&fx.alice_token),
        Some(&random_ws.to_string()),
        None,
    )
    .await;
    assert_eq!(foreign_status, StatusCode::FORBIDDEN);
    assert_eq!(missing_status, StatusCode::FORBIDDEN);
    assert_eq!(foreign_err["error"], missing_err["error"]);

    // Non-member GET /api/workspaces/{fin_id} returns 404 without leaking existence.
    let (status, _) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/workspaces/{fin_id}"),
        Some(&fx.alice_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Archive and unarchive Finance Analytics as platform admin.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/workspaces/{fin_id}"),
        Some(&fx.admin_token),
        None,
        Some(json!({ "display_name": "Finance Ops", "status": "archived" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "archive failed: {body}");
    assert_eq!(body["display_name"], "Finance Ops");
    assert_eq!(body["status"], "archived");

    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/workspaces/{fin_id}"),
        Some(&fx.admin_token),
        None,
        Some(json!({ "status": "active" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "unarchive failed: {body}");
    assert_eq!(body["status"], "active");
}

#[tokio::test]
async fn workspace_scoped_rbac_group_inheritance_and_deny_wins() {
    let fx = setup_fixture().await;

    // Create Workspace B ("sandbox").
    let (status, ws_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "sandbox",
            "display_name": "Sandbox"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sandbox_id = ws_body["id"].as_str().expect("sandbox_id").to_owned();

    // Create a group "sandbox-ops", add Alice to it, and bind the group as `operator` in Sandbox.
    let (status, grp_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/groups",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "sandbox-ops",
            "display_name": "Sandbox Operators",
            "roles": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create group: {grp_body}");
    let group_id = grp_body["id"].as_str().expect("group_id").to_owned();

    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/groups/{group_id}/members"),
        Some(&fx.admin_token),
        None,
        Some(json!({ "user_id": fx.alice_id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &fx.app,
        Method::PUT,
        &format!("/api/workspaces/{sandbox_id}/groups/{group_id}"),
        Some(&fx.admin_token),
        None,
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Alice is Viewer in Default Workspace -> cannot create connection there (403).
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.alice_token),
        None,
        Some(json!({
            "name": "shared-conn-name",
            "kind": "postgres",
            "config": { "host": "db.internal", "port": 5432, "database": "app", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Alice inherits `operator` in Sandbox via group binding -> CAN create connection in Sandbox!
    let (status, conn_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.alice_token),
        Some(&sandbox_id),
        Some(json!({
            "name": "shared-conn-name",
            "kind": "postgres",
            "config": { "host": "sandbox-db.internal", "port": 5432, "database": "sandbox", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "group-inherited operator should create connection in sandbox: {conn_body}"
    );

    // Explicit DENY override on `connections:manage` for Alice must win over Sandbox's group grant.
    let (status, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/users/{}", fx.alice_id),
        Some(&fx.admin_token),
        None,
        Some(json!({
            "permission_overrides": [
                PermissionOverride {
                    permission: Permission::ConnectionsManage,
                    effect: PermissionEffect::Deny,
                    reason: "deny-wins test".to_owned(),
                }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Re-login as Alice (downgrade revokes prior session) and verify deny wins in Sandbox.
    let alice_token_2 = login(&fx.app, "alice", "AlicePass!1234").await;
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&alice_token_2),
        Some(&sandbox_id),
        Some(json!({
            "name": "blocked-by-deny",
            "kind": "postgres",
            "config": { "host": "sandbox-db.internal", "port": 5432, "database": "sandbox", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "explicit deny override must beat workspace group grant"
    );
}

#[tokio::test]
async fn per_workspace_name_uniqueness_and_cross_workspace_reference_rejection() {
    let fx = setup_fixture().await;

    // Create Workspace B ("analytics") and add Bob as operator.
    let (status, ws_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({ "slug": "analytics", "display_name": "Analytics" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let analytics_id = ws_body["id"].as_str().expect("analytics_id").to_owned();

    let (status, _) = send_json(
        &fx.app,
        Method::PUT,
        &format!("/api/workspaces/{analytics_id}/members/{}", fx.bob_id),
        Some(&fx.admin_token),
        None,
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Create connection "primary-db" in Default Workspace and ANOTHER "primary-db" in Analytics!
    let (status, conn_default) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.bob_token),
        None,
        Some(json!({
            "name": "primary-db",
            "kind": "postgres",
            "config": { "host": "default-db.internal", "port": 5432, "database": "app", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "default conn: {conn_default}");
    let conn_default_id = conn_default["id"].as_str().expect("id").to_owned();

    let (status, conn_analytics) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.bob_token),
        Some(&analytics_id),
        Some(json!({
            "name": "primary-db",
            "kind": "postgres",
            "config": { "host": "analytics-db.internal", "port": 5432, "database": "analytics", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "per-workspace duplicate name should succeed: {conn_analytics}"
    );
    let conn_analytics_id = conn_analytics["id"].as_str().expect("id").to_owned();

    // Listing connections in Analytics returns ONLY Analytics's connection.
    let (status, list_analytics) = send_json(
        &fx.app,
        Method::GET,
        "/api/connections",
        Some(&fx.bob_token),
        Some(&analytics_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let items = list_analytics.as_array().expect("array");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], conn_analytics_id);

    // Single-resource GET of Default Workspace's connection from Analytics returns 404.
    let (status, _) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/connections/{conn_default_id}"),
        Some(&fx.bob_token),
        Some(&analytics_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Create sink in Analytics.
    let (status, sink_analytics) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&fx.bob_token),
        Some(&analytics_id),
        Some(json!({
            "name": "warehouse-sink",
            "kind": "postgres",
            "config": { "host": "warehouse.internal", "port": 5432, "database": "dw", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "sink: {sink_analytics}");
    let sink_analytics_id = sink_analytics["id"].as_str().expect("sink id").to_owned();

    // Cross-workspace reference: creating a policy in Analytics referencing Default Workspace's connection must fail with 422.
    let (status, err_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.admin_token),
        Some(&analytics_id),
        Some(json!({
            "name": "cross-ws-policy",
            "environment": "lower-env",
            "connection_id": conn_default_id,
            "sink_id": sink_analytics_id,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "cross-workspace policy reference should be rejected: {err_body}"
    );
}

#[tokio::test]
async fn workspace_scoped_audit_websocket_and_api_tokens() {
    let fx = setup_fixture().await;

    // Create Workspace B ("payments").
    let (status, ws_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({ "slug": "payments", "display_name": "Payments" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let payments_id: Uuid = ws_body["id"].as_str().expect("id").parse().expect("uuid");

    // Mint a workspace-pinned API token for Payments and an unscoped token (defaults to Default Workspace).
    let (status, pinned_tok_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "payments-ci",
            "expires_in_days": 30,
            "workspace_id": payments_id
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "pinned token: {pinned_tok_body}"
    );
    let pinned_tok = pinned_tok_body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned();

    let (status, unscoped_tok_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "legacy-ci",
            "expires_in_days": 30
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let unscoped_tok = unscoped_tok_body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned();

    // Pinned token works in Payments, fails with 403 when trying to target Default Workspace.
    let (status, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/connections",
        Some(&pinned_tok),
        Some(&payments_id.to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/connections",
        Some(&pinned_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Unscoped token defaults to Default Workspace.
    let (status, me_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&unscoped_tok),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        me_body["active_workspace_id"].as_str(),
        Some(DEFAULT_WORKSPACE_ID.to_string().as_str())
    );

    // Spawn TCP listener to test WebSocket workspace isolation.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let app_for_srv = fx.app.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app_for_srv).await;
    });

    let ws_url = format!("ws://{addr}/api/events/ws");
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");
    let auth_frame = serde_json::to_string(&WsClientFrame::Auth {
        token: secret_string(&fx.admin_token),
        workspace_id: Some(payments_id.to_string()),
    })
    .expect("auth frame");
    ws.send(Message::Text(auth_frame.into()))
        .await
        .expect("send auth");

    // Read Authenticated frame.
    let ready_msg = timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("authenticated timeout")
        .expect("authenticated frame")
        .expect("ws ok");
    let ready_frame: WsServerFrame =
        serde_json::from_str(ready_msg.to_text().expect("text")).expect("parse authenticated");
    assert!(matches!(ready_frame, WsServerFrame::Authenticated { .. }));

    // Create a connection in Default Workspace (should NOT arrive on Payments WS).
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "default-only-conn",
            "kind": "postgres",
            "config": { "host": "def.internal", "port": 5432, "database": "def", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    // Create a connection in Payments Workspace (SHOULD arrive on Payments WS).
    let (status, pay_conn) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.admin_token),
        Some(&payments_id.to_string()),
        Some(json!({
            "name": "payments-only-conn",
            "kind": "postgres",
            "config": { "host": "pay.internal", "port": 5432, "database": "pay", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pay_conn_id = pay_conn["id"].as_str().expect("pay_conn_id");

    // The first event received on Payments WS must be payments-only-conn, NOT default-only-conn.
    let event_msg = timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("event timeout")
        .expect("event frame")
        .expect("ws ok");
    let event_frame: WsServerFrame =
        serde_json::from_str(event_msg.to_text().expect("text")).expect("parse event");
    match event_frame {
        WsServerFrame::Event { event: ev } => {
            assert_eq!(ev.resource_id, pay_conn_id);
            assert_eq!(ev.workspace_id, Some(payments_id));
        }
        other => panic!("expected Event frame for payments connection, got {other:?}"),
    }

    // Audit query scoped to Payments Workspace returns only Payments entries.
    let (status, audit_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?limit=50",
        Some(&fx.admin_token),
        Some(&payments_id.to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entries = audit_body["entries"].as_array().expect("entries");
    assert!(!entries.is_empty());
    assert!(
        entries
            .iter()
            .all(|e| e["workspace_id"].as_str() == Some(payments_id.to_string().as_str())),
        "all audit entries returned for Payments must belong to Payments: {entries:?}"
    );

    // Audit chain V3 verification succeeds with explicit workspace_id hashing.
    let (status, verify_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit/verify",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "audit verify: {verify_body}");
    assert_eq!(verify_body["chain_valid"], json!(true));
}

#[tokio::test]
async fn cross_workspace_mutators_doc_entries_and_token_pinning_fail_closed() {
    let fx = setup_fixture().await;

    // Create Workspace B ("clinical") and add Bob as admin/operator in Workspace B.
    let (status, ws_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({ "slug": "clinical", "display_name": "Clinical" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let clinical_id = ws_body["id"].as_str().expect("clinical_id").to_owned();

    // Non-member Alice cannot pin a personal API token to Clinical (403 Forbidden).
    let (status, err) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&fx.alice_token),
        None,
        Some(json!({
            "name": "alice-foreign-pin",
            "expires_in_days": 7,
            "workspace_id": clinical_id
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "non-member pinning token to foreign workspace must fail closed: {err}"
    );

    // Pinning to a nonexistent workspace also fails closed (403 Forbidden).
    let (status, err) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "missing-ws-pin",
            "expires_in_days": 7,
            "workspace_id": Uuid::new_v4()
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "pinning token to nonexistent workspace must fail closed: {err}"
    );

    // Seed resources in Default Workspace using admin_token.
    let (status, conn) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "default-idor-conn",
            "kind": "postgres",
            "config": { "host": "def.internal", "port": 5432, "database": "def", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn_id").to_owned();

    let (status, sink) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "default-idor-sink",
            "kind": "postgres",
            "config": { "host": "sink.internal", "port": 5432, "database": "dw", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink_id").to_owned();

    let (status, secret) = send_json(
        &fx.app,
        Method::POST,
        "/api/keys",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "default-idor-secret",
            "purpose": "connection_credentials",
            "kek_id": "kek-synthetic-01",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create secret: {secret}");
    let secret_id = secret["id"].as_str().expect("secret_id").to_owned();

    let (status, policy) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "default-idor-policy",
            "environment": "lower-env",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy: {policy}");
    let policy_id = policy["id"].as_str().expect("policy_id").to_owned();

    // Create, submit, and approve policy version 1 so we can create a pipeline and start a run.
    let (status, pv) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&fx.admin_token),
        None,
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "public",
                        "table_name": "patients",
                        "mode": "de_identify",
                        "columns": [
                            {
                                "column": "id",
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
    assert_eq!(status, StatusCode::CREATED, "create policy version: {pv}");

    let (status, sub) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "submit policy version: {sub}");

    let (status, app_resp) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&fx.approver_token),
        None,
        Some(json!({ "comment": "approved for test" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "approve policy version: {app_resp}");

    let (status, tag) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.admin_token),
        None,
        Some(json!({ "name": "default-idor-tag", "color": "blue" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create tag: {tag}");
    let tag_id = tag["id"].as_str().expect("tag_id").to_owned();

    let (status, pipeline) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "default-idor-pipeline",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create pipeline: {pipeline}");
    let pipeline_id = pipeline["id"].as_str().expect("pipeline_id").to_owned();

    // Start a run in Default Workspace to verify cross-workspace run mutation endpoints return 404.
    let (status, run) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{pipeline_id}/runs"),
        Some(&fx.admin_token),
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "start run: {run}");
    let run_id = run["id"].as_str().expect("run_id").to_owned();

    let (status, channel) = send_json(
        &fx.app,
        Method::POST,
        "/api/notifications/channels",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "default-idor-channel",
            "kind": "generic_webhook",
            "url": "https://hooks.example.com/unbak",
            "events": ["run_failed"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create channel: {channel}");
    let channel_id = channel["id"].as_str().expect("channel_id").to_owned();

    // Every mutator/execution call targeting Default Workspace resources while scoped to Clinical
    // must fail with 404 Not Found (no cross-workspace IDOR).
    let cross_ws_cases: Vec<(Method, String, Option<Value>)> = vec![
        (
            Method::PATCH,
            format!("/api/connections/{conn_id}"),
            Some(json!({ "name": "hijacked-conn" })),
        ),
        (Method::DELETE, format!("/api/connections/{conn_id}"), None),
        (
            Method::PATCH,
            format!("/api/sinks/{sink_id}"),
            Some(json!({ "name": "hijacked-sink" })),
        ),
        (Method::DELETE, format!("/api/sinks/{sink_id}"), None),
        (Method::DELETE, format!("/api/keys/{secret_id}"), None),
        (
            Method::PATCH,
            format!("/api/policies/{policy_id}"),
            Some(json!({ "name": "hijacked-policy" })),
        ),
        (
            Method::POST,
            format!("/api/policies/{policy_id}/archive"),
            None,
        ),
        (
            Method::PATCH,
            format!("/api/pipeline-tags/{tag_id}"),
            Some(json!({ "name": "hijacked-tag" })),
        ),
        (Method::DELETE, format!("/api/pipeline-tags/{tag_id}"), None),
        (
            Method::PATCH,
            format!("/api/pipelines/{pipeline_id}"),
            Some(json!({ "name": "hijacked-pipeline" })),
        ),
        (
            Method::DELETE,
            format!("/api/pipelines/{pipeline_id}"),
            None,
        ),
        (
            Method::PATCH,
            format!("/api/pipelines/{pipeline_id}/schedule"),
            Some(json!({ "schedule_enabled": false })),
        ),
        (
            Method::POST,
            format!("/api/pipelines/{pipeline_id}/runs"),
            Some(json!({})),
        ),
        (
            Method::POST,
            format!("/api/runs/{run_id}/commit"),
            Some(json!({ "commit_id": "commit-cross-ws", "leak_scan_passed": true })),
        ),
        (
            Method::POST,
            format!("/api/runs/{run_id}/post-job"),
            Some(json!({ "commit_id": "commit-cross-ws" })),
        ),
        (
            Method::POST,
            format!("/api/runs/{run_id}/retry-failed"),
            Some(json!({})),
        ),
        (
            Method::PATCH,
            format!("/api/notifications/channels/{channel_id}"),
            Some(json!({ "name": "hijacked-channel" })),
        ),
        (
            Method::DELETE,
            format!("/api/notifications/channels/{channel_id}"),
            None,
        ),
    ];

    for (method, path, payload) in cross_ws_cases {
        let (status, body) = send_json(
            &fx.app,
            method.clone(),
            &path,
            Some(&fx.admin_token),
            Some(&clinical_id),
            payload,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "cross-workspace {method} {path} must return 404, got {status}: {body}"
        );
    }

    // Cross-workspace doc_entries isolation: same object_ref in Default vs Clinical do not collide.
    let (status, doc_default) = send_json(
        &fx.app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "object_kind": "column",
            "object_ref": "public.patients.ssn",
            "description": "Default workspace description"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "default doc: {doc_default}");
    assert_eq!(doc_default["description"], "Default workspace description");

    let (status, doc_clinical) = send_json(
        &fx.app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&fx.admin_token),
        Some(&clinical_id),
        Some(json!({
            "object_kind": "column",
            "object_ref": "public.patients.ssn",
            "description": "Clinical workspace description"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "clinical doc: {doc_clinical}");
    assert_eq!(
        doc_clinical["description"],
        "Clinical workspace description"
    );
    assert_ne!(
        doc_default["id"], doc_clinical["id"],
        "doc_entries for the same object_ref in different workspaces must have distinct IDs"
    );

    // Audit chain remains valid after all cross-workspace operations.
    let (status, verify_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit/verify",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(verify_body["chain_valid"], json!(true));
}
