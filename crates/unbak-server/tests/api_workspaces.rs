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
use unbak_server::auth::{AuthUser, WORKSPACE_HEADER};
use unbak_server::error::ServerError;
use unbak_server::models::{
    DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_SLUG, Permission, PermissionEffect, PermissionOverride,
    Role, RotatePqcKeysRequest, SmtpTlsMode, UpdateWorkspaceSignupSettingsRequest,
    UpdateWorkspaceSmtpSettingsRequest, Workspace, WorkspaceSummary,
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
    alice_id: Uuid,
    alice_pw: String,
    alice_token: String,
    bob_id: Uuid,
    bob_token: String,
}

async fn setup_fixture() -> Fixture {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let alice_pw = format!("Pw-{}!", Uuid::new_v4());
    let bob_pw = format!("Pw-{}!", Uuid::new_v4());

    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("insert admin");

    let alice = store
        .create_user(NewUser {
            username: "alice".to_owned(),
            display_name: "Alice Analyst".to_owned(),
            password_hash: hash_password(&secret_string(&alice_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert alice");

    let bob = store
        .create_user(NewUser {
            username: "bob".to_owned(),
            display_name: "Bob Operator".to_owned(),
            password_hash: hash_password(&secret_string(&bob_pw)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("insert bob");

    let store_dyn: Arc<dyn MetadataStore> = store;
    let state = AppState::new(store_dyn).with_events(EventHub::new());
    let app = build_router(state);

    let admin_token = login(&app, "admin", &admin_pw).await;
    let alice_token = login(&app, "alice", &alice_pw).await;
    let bob_token = login(&app, "bob", &bob_pw).await;

    Fixture {
        app,
        admin_token,
        alice_id: alice.id,
        alice_pw,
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
    let alice_token_2 = login(&fx.app, "alice", &fx.alice_pw).await;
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
        Some(json!({ "roles": ["operator", "data_steward"] })),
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

    // Cross-workspace reference: creating a policy in Analytics referencing Default Workspace's connection must fail.
    let (status, err_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.bob_token),
        Some(&analytics_id),
        Some(json!({
            "name": "cross-ws-policy",
            "environment": "lower-env",
            "connection_id": conn_default_id,
            "sink_id": sink_analytics_id,
            "target_mode": "lake"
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
}

#[tokio::test]
async fn cross_workspace_mutations_and_token_pinning_fail_closed() {
    let fx = setup_fixture().await;

    // Create two workspaces: Analytics (Bob is operator) and Secret (Bob is NOT a member).
    let (status, ws_analytics) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({ "slug": "analytics-neg", "display_name": "Analytics Neg" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let analytics_id = ws_analytics["id"].as_str().expect("id").to_owned();

    let (status, ws_secret) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({ "slug": "secret-neg", "display_name": "Secret Neg" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let secret_id = ws_secret["id"].as_str().expect("id").to_owned();

    let (status, _) = send_json(
        &fx.app,
        Method::PUT,
        &format!("/api/workspaces/{analytics_id}/members/{}", fx.bob_id),
        Some(&fx.admin_token),
        None,
        Some(json!({ "roles": ["operator", "data_steward"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Create a connection, sink, and policy in Default Workspace.
    let (status, def_conn) = send_json(
        &fx.app,
        Method::POST,
        "/api/connections",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "def-conn-neg",
            "kind": "postgres",
            "config": { "host": "def.internal", "port": 5432, "database": "app", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let def_conn_id = def_conn["id"].as_str().expect("id").to_owned();

    let (status, def_sink) = send_json(
        &fx.app,
        Method::POST,
        "/api/sinks",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "def-sink-neg",
            "kind": "postgres",
            "config": { "host": "dw.internal", "port": 5432, "database": "dw", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let def_sink_id = def_sink["id"].as_str().expect("id").to_owned();

    let (status, def_policy) = send_json(
        &fx.app,
        Method::POST,
        "/api/policies",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "def-policy-neg",
            "environment": "lower-env",
            "connection_id": def_conn_id,
            "sink_id": def_sink_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "def_policy: {def_policy}");
    let def_policy_id = def_policy["id"].as_str().expect("id").to_owned();

    // Cross-workspace PATCH and DELETE targeting Default Workspace resources from Analytics return 404.
    for (method, path, body) in [
        (
            Method::PATCH,
            format!("/api/connections/{def_conn_id}"),
            Some(json!({ "name": "hijacked-conn" })),
        ),
        (
            Method::DELETE,
            format!("/api/connections/{def_conn_id}"),
            None,
        ),
        (
            Method::PATCH,
            format!("/api/sinks/{def_sink_id}"),
            Some(json!({ "name": "hijacked-sink" })),
        ),
        (Method::DELETE, format!("/api/sinks/{def_sink_id}"), None),
        (
            Method::PATCH,
            format!("/api/policies/{def_policy_id}"),
            Some(json!({ "name": "hijacked-policy" })),
        ),
        (
            Method::POST,
            format!("/api/policies/{def_policy_id}/archive"),
            None,
        ),
    ] {
        let (status, resp) = send_json(
            &fx.app,
            method,
            &path,
            Some(&fx.bob_token),
            Some(&analytics_id),
            body,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "expected 404 for cross-workspace {path}, got {status}: {resp}"
        );
    }

    // Bob cannot mint a personal API token pinned to Secret workspace.
    let (status, resp) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&fx.bob_token),
        Some(&analytics_id),
        Some(json!({
            "name": "unauthorized-ws-token",
            "expires_in_days": 30,
            "workspace_id": secret_id
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "expected 403 when pinning token to inaccessible workspace: {resp}"
    );
}

struct PlatformReadFixture {
    workspace_b_id: String,
    ws_b_admin_token: String,
    group_id: String,
}

async fn create_platform_read_markers(fx: &Fixture) -> String {
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/applications",
        Some(&fx.admin_token),
        None,
        Some(json!({ "name": "platform-ci-marker-app", "scopes": ["catalog:read"] })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create oauth app: {body}");

    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/scim/tokens",
        Some(&fx.admin_token),
        None,
        Some(json!({ "name": "platform-idp-marker-token" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create scim token: {body}");

    let (status, group) = send_json(
        &fx.app,
        Method::POST,
        "/api/groups",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "platform-marker-group",
            "display_name": "Platform Marker Group",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create group: {group}");
    group["id"].as_str().expect("group_id").to_owned()
}

async fn setup_platform_read_fixture(fx: &Fixture) -> PlatformReadFixture {
    let victim_pw = format!("Pw-{}!", Uuid::new_v4());
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/users",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "username": "tenant-a-victim",
            "display_name": "Tenant A Victim",
            "password": victim_pw,
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create victim: {body}");

#[tokio::test]
async fn workspace_only_admin_cannot_access_global_settings_smtp_or_pqc_rotation() {
    let fx = setup_fixture().await;

    // Platform admin creates Tenant B and grants Alice (global viewer, is_platform_admin=false)
    // the workspace-scoped `admin` role in Tenant B.
    let (status, ws_b) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({ "slug": "workspace-b", "display_name": "Workspace B" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create workspace-b: {ws_b}");
    let workspace_b_id = ws_b["id"].as_str().expect("workspace_b_id").to_owned();

    let ws_b_admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let (status, ws_b_admin) = send_json(
        Some(json!({
            "slug": "tenant-b",
            "display_name": "Tenant B"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create tenant-b: {ws_b}");
    let ws_b_id = ws_b["id"].as_str().expect("ws_b id").to_owned();

    let (status, body) = send_json(
        &fx.app,
        Method::PUT,
        &format!("/api/workspaces/{ws_b_id}/members/{}", fx.alice_id),
        Some(&fx.admin_token),
        None,
        Some(json!({ "roles": ["admin"] })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "assign alice tenant-b admin: {body}"
    );

    // Capture baseline global state before the workspace-only admin attempts mutations.
    let (status, initial_pqc) = send_json(
        &fx.app,
        Method::GET,
        "/api/crypto/pqc-keys",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let initial_kem_id = initial_pqc["credential_kem"]["key_id"]
        .as_str()
        .expect("initial kem key_id")
        .to_owned();
    let initial_audit_id = initial_pqc["audit_signing"]["key_id"]
        .as_str()
        .expect("initial audit key_id")
        .to_owned();

    let (status, initial_sys) = send_json(
        &fx.app,
        Method::GET,
        "/api/system/settings",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "platform admin GET system settings: {initial_sys}"
    );
    let initial_probe_private = initial_sys["settings"]
        .as_array()
        .expect("settings array")
        .iter()
        .find(|entry| entry["key"] == "probe_allow_private_networks")
        .expect("probe_allow_private_networks entry")["effective_value"]
        .clone();

    // Workspace-only admin sending X-Unbak-Workspace for Tenant B must receive 403 Forbidden
    // on every global runtime setting, SMTP setting, PQC rotation, and signup setting endpoint.
    let forbidden_cases = [
        (Method::GET, "/api/system/settings", None),
        (
            Method::PUT,
            "/api/system/settings/probe_allow_private_networks",
            Some(json!({ "value": true })),
        ),
        (
            Method::DELETE,
            "/api/system/settings/probe_allow_private_networks",
            None,
        ),
        (Method::GET, "/api/notifications/smtp", None),
        (
            Method::PUT,
            "/api/notifications/smtp",
            Some(json!({
                "host": "smtp.example.invalid",
                "port": 587,
                "tls_mode": "starttls",
                "from_address": "alerts@example.invalid"
            })),
        ),
        (Method::DELETE, "/api/notifications/smtp", None),
        (
            Method::POST,
            "/api/notifications/smtp/test",
            Some(json!({
                "host": "smtp.example.invalid",
                "port": 587,
                "tls_mode": "starttls",
                "from_address": "alerts@example.invalid"
            })),
        ),
        (
            Method::POST,
            "/api/crypto/pqc-keys/rotate",
            Some(json!({
                "reason": "workspace-admin-authz-check",
                "rotate_kem": true,
                "rotate_signing": false
            })),
        ),
        (Method::GET, "/api/settings/signup", None),
        (
            Method::PUT,
            "/api/settings/signup",
            Some(json!({
                "enabled": true,
                "allowed_domains": ["example.invalid"],
                "default_role": "viewer"
            })),
        ),
    ];

    for (method, path, body) in forbidden_cases {
        let (status, resp) = send_json(
            &fx.app,
            method.clone(),
            path,
            Some(&fx.alice_token),
            Some(&ws_b_id),
            body,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "workspace-only admin must get 403 on {method} {path}, got {status}: {resp}"
        );
    }

    // Confirm platform-wide state was not modified by any rejected request.
    let (status, after_pqc) = send_json(
        &fx.app,
        Method::GET,
        "/api/crypto/pqc-keys",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after_pqc["credential_kem"]["key_id"], initial_kem_id);
    assert_eq!(after_pqc["audit_signing"]["key_id"], initial_audit_id);

    let (status, after_sys) = send_json(
        &fx.app,
        Method::GET,
        "/api/system/settings",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let after_probe_private = after_sys["settings"]
        .as_array()
        .expect("settings array")
        .iter()
        .find(|entry| entry["key"] == "probe_allow_private_networks")
        .expect("probe_allow_private_networks entry")["effective_value"]
        .clone();
    assert_eq!(after_probe_private, initial_probe_private);

    let (status, after_smtp) = send_json(
        &fx.app,
        Method::GET,
        "/api/notifications/smtp",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after_smtp["configured"], false);

    let (status, after_signup) = send_json(
        &fx.app,
        Method::GET,
        "/api/settings/signup",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after_signup["enabled"], false);

    // Workspace-scoped notification channels remain accessible to the workspace admin.
    let (status, channels) = send_json(
        &fx.app,
        Method::GET,
        "/api/notifications/channels",
        Some(&fx.alice_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "workspace admin must keep access to /api/notifications/channels: {channels}"
    );

    // Platform administrator retains full read and write access to all global endpoints.
    let (status, body) = send_json(
        &fx.app,
        Method::PUT,
        "/api/system/settings/probe_allow_private_networks",
        Some(&fx.admin_token),
        None,
        Some(json!({ "value": true })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "platform admin PUT system setting: {body}"
    );
    assert_eq!(body["effective_value"], true);

    let (status, body) = send_json(
        &fx.app,
        Method::DELETE,
        "/api/system/settings/probe_allow_private_networks",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "platform admin DELETE system setting: {body}"
    );

    let (status, body) = send_json(
        &fx.app,
        Method::PUT,
        "/api/notifications/smtp",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "host": "smtp.example.invalid",
            "port": 587,
            "tls_mode": "starttls",
            "from_address": "alerts@example.invalid"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "platform admin PUT smtp: {body}");
    assert_eq!(body["configured"], true);

    let (status, body) = send_json(
        &fx.app,
        Method::DELETE,
        "/api/notifications/smtp",
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "platform admin DELETE smtp: {body}");
    assert_eq!(body["configured"], false);

    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/crypto/pqc-keys/rotate",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "reason": "platform-admin-rotation",
            "rotate_kem": true,
            "rotate_signing": false
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "platform admin rotate PQC keys: {body}"
    );
    assert_ne!(
        body["credential_kem"]["key_id"].as_str(),
        Some(initial_kem_id.as_str())
    );

    let (status, body) = send_json(
        &fx.app,
        Method::PUT,
        "/api/settings/signup",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "enabled": true,
            "allowed_domains": ["example.invalid"],
            "default_role": "viewer"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "platform admin PUT signup: {body}");
    assert_eq!(body["enabled"], true);

    // Explicit permission deny overrides must still apply to a platform administrator.
    let denied_admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let (status, created_admin) = send_json(
        &fx.app,
        Method::POST,
        "/api/users",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "username": "ws-b-admin",
            "display_name": "Workspace B Admin",
            "password": ws_b_admin_pw,
            "roles": ["viewer"]
            "username": "admin-restricted",
            "display_name": "Restricted Platform Admin",
            "password": denied_admin_pw,
            "roles": ["admin"],
            "permission_overrides": [
                { "permission": "system:settings_manage", "effect": "deny" },
                { "permission": "notifications:manage", "effect": "deny" },
                { "permission": "keys:manage", "effect": "deny" }
            ]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create ws-b-admin: {ws_b_admin}"
    );
    let ws_b_admin_id = ws_b_admin["id"].as_str().expect("ws_b_admin_id");

    let (status, body) = send_json(
        &fx.app,
        Method::PUT,
        &format!("/api/workspaces/{workspace_b_id}/members/{ws_b_admin_id}"),
        Some(&fx.admin_token),
        None,
        Some(json!({ "roles": ["admin"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "assign ws-b-admin role: {body}");

    let group_id = create_platform_read_markers(fx).await;
    let ws_b_admin_token = login(&fx.app, "ws-b-admin", &ws_b_admin_pw).await;
    PlatformReadFixture {
        workspace_b_id,
        ws_b_admin_token,
        group_id,
    }
}

#[tokio::test]
async fn workspace_scoped_admin_denied_platform_wide_read_endpoints() {
    let fx = setup_fixture().await;
    let pfx = setup_platform_read_fixture(&fx).await;

    let group_path = format!("/api/groups/{}", pfx.group_id);
    let endpoints = [
        "/api/users",
        "/api/auth/applications",
        "/api/scim/tokens",
        "/api/scim/groups",
        "/api/scim/activity",
        "/api/roles",
        "/api/groups",
        group_path.as_str(),
        "/api/settings/signup",
        "/api/notifications/smtp",
    ];

    // Workspace-scoped admin in Workspace B must receive 403 on all ten endpoints.
    for path in endpoints {
        let (status, body) = send_json(
            &fx.app,
            Method::GET,
            path,
            Some(&pfx.ws_b_admin_token),
            Some(&pfx.workspace_b_id),
            None,
        "create restricted admin: {created_admin}"
    );
    let denied_admin_token = login(&fx.app, "admin-restricted", &denied_admin_pw).await;

    for (method, path, body) in [
        (Method::GET, "/api/system/settings", None),
        (
            Method::PUT,
            "/api/system/settings/probe_allow_private_networks",
            Some(json!({ "value": true })),
        ),
        (Method::GET, "/api/notifications/smtp", None),
        (
            Method::POST,
            "/api/crypto/pqc-keys/rotate",
            Some(json!({
                "reason": "denied-override-check",
                "rotate_kem": true,
                "rotate_signing": false
            })),
        ),
    ] {
        let (status, resp) = send_json(
            &fx.app,
            method.clone(),
            path,
            Some(&denied_admin_token),
            None,
            body,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "expected 403 on {path}: {body}"
        );
        let serialized = body.to_string();
        assert!(
            serialized.contains("endpoint requires platform administrator role"),
            "expected platform-admin error on {path}, got: {body}"
        );
        for marker in [
            "tenant-a-victim",
            "platform-ci-marker-app",
            "platform-idp-marker-token",
            "platform-marker-group",
        ] {
            assert!(
                !serialized.contains(marker),
                "403 on {path} leaked {marker}: {body}"
            );
        }
    }

    // Platform administrator continues to read all ten endpoints with 200 OK.
    for path in endpoints {
        let (status, body) = send_json(
            &fx.app,
            Method::GET,
            path,
            Some(&fx.admin_token),
            None,
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "expected 200 for platform admin on {path}: {body}"
        );
        let serialized = body.to_string();
        if path == "/api/users" {
            assert!(serialized.contains("tenant-a-victim"));
        } else if path == "/api/auth/applications" {
            assert!(serialized.contains("platform-ci-marker-app"));
        } else if path == "/api/scim/tokens" {
            assert!(serialized.contains("platform-idp-marker-token"));
        } else if path == "/api/groups" || path == group_path.as_str() {
            assert!(serialized.contains("platform-marker-group"));
        }
    }

    // Interactive session guard remains enforced on GET /api/auth/applications for platform admins.
    let (status, pat_resp) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/tokens",
        Some(&fx.admin_token),
        None,
        Some(json!({ "name": "platform-admin-pat", "expires_in_days": 7 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create admin PAT: {pat_resp}");
    let pat = pat_resp["access_token"].as_str().expect("access_token");

    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/applications",
        Some(pat),
        None,
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "PAT must be blocked on GET /api/auth/applications: {body}"
    );
            "explicit deny override must still block platform admin on {method} {path}: {resp}"
        );
    }
}

#[tokio::test]
async fn store_global_mutations_require_platform_admin_for_defense_in_depth() {
    let store = InMemoryStore::new();
    let pw = format!("Pw-{}!", Uuid::new_v4());
    let viewer = store
        .create_user(NewUser {
            username: "ws.only.admin".to_owned(),
            display_name: "Workspace Only Admin".to_owned(),
            password_hash: hash_password(&secret_string(&pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create viewer");

    // Simulate a workspace-only admin AuthUser: `is_platform_admin` is false even though
    // workspace-resolved `profile.permissions` includes the privileged permissions.
    let mut profile = viewer;
    profile.is_platform_admin = false;
    profile.permissions = vec![
        Permission::SystemSettingsManage,
        Permission::NotificationsManage,
        Permission::KeysManage,
        Permission::UsersManage,
    ];
    let mut actor = AuthUser::interactive(profile);
    actor.is_platform_admin = false;

    let smtp_err = store
        .update_smtp_settings(
            &actor,
            UpdateWorkspaceSmtpSettingsRequest {
                host: "smtp.example.invalid".to_owned(),
                port: 587,
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@example.invalid".to_owned(),
                username: None,
                secret_id: None,
            },
        )
        .await
        .expect_err("update_smtp_settings must reject non-platform-admin");
    assert!(matches!(smtp_err, ServerError::Forbidden(_)));

    let clear_smtp_err = store
        .clear_smtp_settings(&actor)
        .await
        .expect_err("clear_smtp_settings must reject non-platform-admin");
    assert!(matches!(clear_smtp_err, ServerError::Forbidden(_)));

    let upsert_sys_err = store
        .upsert_runtime_setting_override(&actor, "probe_allow_private_networks", json!(true))
        .await
        .expect_err("upsert_runtime_setting_override must reject non-platform-admin");
    assert!(matches!(upsert_sys_err, ServerError::Forbidden(_)));

    let delete_sys_err = store
        .delete_runtime_setting_override(&actor, "probe_allow_private_networks")
        .await
        .expect_err("delete_runtime_setting_override must reject non-platform-admin");
    assert!(matches!(delete_sys_err, ServerError::Forbidden(_)));

    let rotate_pqc_err = store
        .rotate_pqc_keys(
            &actor,
            RotatePqcKeysRequest {
                rotate_kem: true,
                rotate_signing: false,
                reason: "store-defense-in-depth".to_owned(),
            },
        )
        .await
        .expect_err("rotate_pqc_keys must reject non-platform-admin");
    assert!(matches!(rotate_pqc_err, ServerError::Forbidden(_)));

    let signup_err = store
        .update_signup_settings(
            &actor,
            UpdateWorkspaceSignupSettingsRequest {
                enabled: true,
                allowed_domains: vec!["example.invalid".to_owned()],
                default_role: "viewer".to_owned(),
            },
        )
        .await
        .expect_err("update_signup_settings must reject non-platform-admin");
    assert!(matches!(signup_err, ServerError::Forbidden(_)));
}
