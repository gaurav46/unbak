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

#[tokio::test]
async fn policy_governance_and_preset_cross_workspace_isolation() {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsa_author_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsa_approver_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsb_actor_pw = format!("Pw-{}!", Uuid::new_v4());

    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("insert admin");

    let wsa_author = store
        .create_user(NewUser {
            username: "wsa_author".to_owned(),
            display_name: "Workspace A Author".to_owned(),
            password_hash: hash_password(&secret_string(&wsa_author_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsa_author");

    let wsa_approver = store
        .create_user(NewUser {
            username: "wsa_approver".to_owned(),
            display_name: "Workspace A Approver".to_owned(),
            password_hash: hash_password(&secret_string(&wsa_approver_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsa_approver");

    let wsb_actor = store
        .create_user(NewUser {
            username: "wsb_actor".to_owned(),
            display_name: "Workspace B Actor".to_owned(),
            password_hash: hash_password(&secret_string(&wsb_actor_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsb_actor");

    let store_dyn: Arc<dyn MetadataStore> = store.clone();
    let state = AppState::new(store_dyn).with_events(EventHub::new());
    let app = build_router(state);

    let admin_token = login(&app, "admin", &admin_pw).await;
    let wsa_author_token = login(&app, "wsa_author", &wsa_author_pw).await;
    let wsa_approver_token = login(&app, "wsa_approver", &wsa_approver_pw).await;
    let wsb_actor_token = login(&app, "wsb_actor", &wsb_actor_pw).await;

    // Create Workspace A and Workspace B.
    let (st, ws_a) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        None,
        Some(json!({ "slug": "workspace-alpha", "display_name": "Workspace Alpha" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ws_a: {ws_a}");
    let ws_a_id = ws_a["id"].as_str().expect("ws_a id").to_owned();

    let (st, ws_b) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        None,
        Some(json!({ "slug": "workspace-beta", "display_name": "Workspace Beta" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create ws_b: {ws_b}");
    let ws_b_id = ws_b["id"].as_str().expect("ws_b id").to_owned();

    // Grant workspace-scoped memberships.
    for (ws_id, user_id, roles) in [
        (&ws_a_id, wsa_author.id, json!(["operator", "data_steward"])),
        (
            &ws_a_id,
            wsa_approver.id,
            json!(["approver", "data_steward"]),
        ),
        (
            &ws_b_id,
            wsb_actor.id,
            json!(["operator", "data_steward", "approver"]),
        ),
    ] {
        let (st, body) = send_json(
            &app,
            Method::PUT,
            &format!("/api/workspaces/{ws_id}/members/{user_id}"),
            Some(&admin_token),
            None,
            Some(json!({ "roles": roles })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "add member: {body}");
    }

    // Fetch a built-in rule pack ID and built-in transform preset ID.
    let (st, rule_packs_a) = send_json(
        &app,
        Method::GET,
        "/api/classification-rules",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let builtin_rule_pack_id = rule_packs_a
        .as_array()
        .expect("rule packs array")
        .iter()
        .find(|p| p["built_in"].as_bool() == Some(true))
        .expect("built-in rule pack")["id"]
        .as_str()
        .expect("id")
        .to_owned();

    let (st, presets_a) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let builtin_preset_id = presets_a
        .as_array()
        .expect("presets array")
        .iter()
        .find(|p| p["built_in"].as_bool() == Some(true))
        .expect("built-in preset")["id"]
        .as_str()
        .expect("id")
        .to_owned();

    // Create custom transform preset and custom classification rule pack in Workspace A.
    let (st, preset_a) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "wsa-redact-preset",
            "description": "Workspace A custom redaction preset",
            "action": "redact"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create preset_a: {preset_a}");
    let preset_a_id = preset_a["id"].as_str().expect("preset_a id").to_owned();

    let (st, pack_a) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "wsa-custom-pack",
            "version": "1.0.0",
            "description": "Workspace A custom rule pack",
            "rules": [{
                "id": "wsa.custom_code",
                "description": "Workspace A custom code",
                "label": "phi.direct",
                "name_pattern": "(?i)^wsa_code$",
                "preferred_types": ["string"],
                "required_types": [],
                "base_score": 0.9,
                "type_match_bonus": 0.05,
                "recommended_preset_id": preset_a_id
            }],
            "enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pack_a: {pack_a}");
    let pack_a_id = pack_a["id"].as_str().expect("pack_a id").to_owned();

    // Create connection, sink, active policy, and archived policy in Workspace A.
    let (st, conn_a) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "wsa-conn",
            "kind": "postgres",
            "config": { "host": "wsa.internal", "port": 5432, "database": "app", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "conn_a: {conn_a}");
    let conn_a_id = conn_a["id"].as_str().expect("conn_a id").to_owned();

    let (st, sink_a) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "wsa-sink",
            "kind": "postgres",
            "config": { "host": "dw.wsa.internal", "port": 5432, "database": "dw", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "sink_a: {sink_a}");
    let sink_a_id = sink_a["id"].as_str().expect("sink_a id").to_owned();

    let (st, pol_a) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "wsa-parent-policy",
            "environment": "lower-env",
            "connection_id": conn_a_id,
            "sink_id": sink_a_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "pol_a: {pol_a}");
    let pol_a_id = pol_a["id"].as_str().expect("pol_a id").to_owned();

    let (st, pol_archived) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "wsa-archived-policy",
            "environment": "lower-env",
            "connection_id": conn_a_id,
            "sink_id": sink_a_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "pol_archived: {pol_archived}");
    let pol_archived_id = pol_archived["id"]
        .as_str()
        .expect("pol_archived id")
        .to_owned();

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_archived_id}/archive"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let policy_definition = json!({
        "tables": [{
            "schema_name": "public",
            "table_name": "records",
            "columns": [
                {
                    "column": "secret_code",
                    "classification": "phi.direct",
                    "action": "redact",
                    "preset_id": preset_a_id
                },
                {
                    "column": "notes",
                    "classification": "phi.direct",
                    "action": "redact",
                    "preset_id": builtin_preset_id
                }
            ]
        }]
    });

    // Create v1, submit, and approve in Workspace A so we can derive a linked child.
    let (st, v1) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/versions"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({ "definition": policy_definition })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create v1: {v1}");

    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/versions/1/submit"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "submit v1: {body}");

    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/versions/1/approve"),
        Some(&wsa_approver_token),
        Some(&ws_a_id),
        Some(json!({ "comment": "Approved in Workspace A" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "approve v1: {body}");

    // Clone as linked child in Workspace A.
    let (st, pol_child) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/clone"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "wsa-child-policy",
            "copy_rules": true,
            "inheritance_mode": "linked_child"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "clone child: {pol_child}");
    let pol_child_id = pol_child["id"].as_str().expect("pol_child id").to_owned();

    // Create v2 and submit in Workspace A so there is a pending approval entry.
    let (st, v2) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/versions"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        Some(json!({ "definition": policy_definition })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create v2: {v2}");
    let v2_id = v2["id"].as_str().expect("v2 id").to_owned();

    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/versions/2/submit"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "submit v2: {body}");

    // -------------------------------------------------------------------------
    // Workspace B cross-workspace isolation checks
    // -------------------------------------------------------------------------

    // 1. Approval queue in Workspace B must never expose Workspace A policies/versions.
    for query in [
        "/api/approvals/queue".to_owned(),
        "/api/approvals/queue?show_all=true".to_owned(),
        format!("/api/approvals/queue?include_policy_id={pol_a_id}"),
        format!("/api/approvals/queue?version_id={v2_id}"),
    ] {
        let (st, body) = send_json(
            &app,
            Method::GET,
            &query,
            Some(&wsb_actor_token),
            Some(&ws_b_id),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "approval queue {query}: {body}");
        assert_eq!(
            body.as_array().expect("queue array").len(),
            0,
            "Workspace B saw foreign approval queue entries for {query}: {body}"
        );
    }

    // 2. All cross-workspace policy governance, inheritance, preview, privacy-summary, and
    //    subset-estimate endpoints must return 404 Not Found.
    let table_rule = json!({
        "schema_name": "public",
        "table_name": "records",
        "columns": [{ "column": "secret_code", "action": "redact" }]
    });
    for (method, path, body) in [
        (
            Method::GET,
            format!("/api/policies/{pol_a_id}/export"),
            None,
        ),
        (
            Method::GET,
            format!("/api/policies/{pol_a_id}/versions"),
            None,
        ),
        (
            Method::GET,
            format!("/api/policies/{pol_child_id}/inheritance"),
            None,
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/versions"),
            Some(json!({ "definition": policy_definition })),
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/versions/2/submit"),
            None,
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/versions/2/approve"),
            Some(json!({ "comment": "Cross-workspace approval attempt" })),
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/versions/2/reject"),
            Some(json!({ "comment": "Cross-workspace rejection attempt" })),
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/clone"),
            Some(json!({ "name": "hijacked-clone", "copy_rules": true })),
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_archived_id}/restore"),
            None,
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_child_id}/detach"),
            None,
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_child_id}/sync-parent"),
            Some(json!({})),
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/preview"),
            Some(json!({ "table_rule": table_rule })),
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/privacy-summary"),
            Some(json!({ "definition": policy_definition })),
        ),
        (
            Method::POST,
            format!("/api/policies/{pol_a_id}/subset-estimate"),
            Some(json!({ "definition": policy_definition })),
        ),
    ] {
        let (st, resp) = send_json(
            &app,
            method,
            &path,
            Some(&wsb_actor_token),
            Some(&ws_b_id),
            body,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "expected 404 for cross-workspace {path}, got {st}: {resp}"
        );
    }

    // 2b. Passing a foreign workspace's snapshot_id to Workspace B's own policy on
    //     preview, privacy-summary, and subset-estimate must return 404 Not Found
    //     (not 400 Validation) to avoid cross-workspace snapshot existence oracles.
    let conn_a_uuid = Uuid::parse_str(&conn_a_id).expect("conn_a uuid");
    let snap_a = store
        .register_snapshot(
            conn_a_uuid,
            "wsa_snapshot.bak".to_owned(),
            Some("WsaDb".to_owned()),
            None,
            vec![],
        )
        .await
        .expect("register Workspace A snapshot");

    let (st, conn_b) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        Some(json!({
            "name": "wsb-source",
            "kind": "postgres",
            "config": { "host": "db-b.local", "port": 5432, "database": "app_b" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "conn_b: {conn_b}");
    let conn_b_id = conn_b["id"].as_str().expect("conn_b id").to_owned();

    let (st, sink_b) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        Some(json!({
            "name": "wsb-sink",
            "kind": "local",
            "config": { "path": "/tmp/wsb-out" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "sink_b: {sink_b}");
    let sink_b_id = sink_b["id"].as_str().expect("sink_b id").to_owned();

    let (st, pol_b) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        Some(json!({
            "name": "wsb-policy",
            "environment": "lower-env",
            "connection_id": conn_b_id,
            "sink_id": sink_b_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "pol_b: {pol_b}");
    let pol_b_id = pol_b["id"].as_str().expect("pol_b id").to_owned();

    let wsb_policy_definition = json!({
        "tables": [{
            "schema_name": "public",
            "table_name": "records",
            "columns": [{
                "column": "secret_code",
                "classification": "phi.direct",
                "action": "redact",
                "preset_id": builtin_preset_id
            }]
        }]
    });
    for (path, body) in [
        (
            format!("/api/policies/{pol_b_id}/preview"),
            json!({ "table_rule": table_rule, "snapshot_id": snap_a.id }),
        ),
        (
            format!("/api/policies/{pol_b_id}/privacy-summary"),
            json!({ "definition": wsb_policy_definition, "snapshot_id": snap_a.id }),
        ),
        (
            format!("/api/policies/{pol_b_id}/subset-estimate"),
            json!({ "definition": wsb_policy_definition, "snapshot_id": snap_a.id }),
        ),
    ] {
        let (st, resp) = send_json(
            &app,
            Method::POST,
            &path,
            Some(&wsb_actor_token),
            Some(&ws_b_id),
            Some(body),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "expected 404 for foreign snapshot_id on {path}, got {st}: {resp}"
        );
    }

    // 3. Custom classification rule pack isolation + built-in pack preservation.
    let (st, packs_b) = send_json(
        &app,
        Method::GET,
        "/api/classification-rules",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let packs_b_arr = packs_b.as_array().expect("packs_b array");
    assert!(
        packs_b_arr
            .iter()
            .any(|p| p["id"].as_str() == Some(builtin_rule_pack_id.as_str())),
        "built-in rule packs must remain readable in Workspace B"
    );
    assert!(
        !packs_b_arr
            .iter()
            .any(|p| p["id"].as_str() == Some(pack_a_id.as_str())),
        "Workspace A custom rule pack leaked into Workspace B list"
    );

    let (st, resp) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/classification-rules/{pack_a_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        Some(json!({ "description": "hijacked" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "patch foreign pack: {resp}");

    let (st, resp) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/classification-rules/{pack_a_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "delete foreign pack: {resp}");

    // Built-in rule pack write/delete remains 403 Forbidden.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/classification-rules/{builtin_rule_pack_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        Some(json!({ "description": "attempt built-in edit" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/classification-rules/{builtin_rule_pack_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Workspace B cannot create a rule pack referencing Workspace A's custom preset.
    let (st, resp) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        Some(json!({
            "name": "wsb-cross-preset-pack",
            "version": "1.0.0",
            "rules": [{
                "id": "wsb.ref_foreign_preset",
                "description": "Cross-workspace preset reference",
                "label": "phi.direct",
                "name_pattern": "(?i)^code$",
                "preferred_types": ["string"],
                "required_types": [],
                "base_score": 0.9,
                "type_match_bonus": 0.05,
                "recommended_preset_id": preset_a_id
            }]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "referencing foreign custom preset in rule pack must fail validation: {resp}"
    );

    // 4. Custom transform preset isolation + usage/propagate/export filtering.
    let (st, presets_b) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let presets_b_arr = presets_b.as_array().expect("presets_b array");
    assert!(
        presets_b_arr
            .iter()
            .any(|p| p["id"].as_str() == Some(builtin_preset_id.as_str())),
        "built-in transform presets must remain readable in Workspace B"
    );
    assert!(
        !presets_b_arr
            .iter()
            .any(|p| p["id"].as_str() == Some(preset_a_id.as_str())),
        "Workspace A custom preset leaked into Workspace B list"
    );

    for (method, path, body) in [
        (
            Method::PATCH,
            format!("/api/transform-presets/{preset_a_id}"),
            Some(json!({ "description": "hijacked" })),
        ),
        (
            Method::DELETE,
            format!("/api/transform-presets/{preset_a_id}"),
            None,
        ),
        (
            Method::POST,
            format!("/api/transform-presets/{preset_a_id}/propagate"),
            Some(json!({ "policy_ids": [pol_a_id], "include_overrides": false })),
        ),
        (
            Method::POST,
            format!("/api/transform-presets/{builtin_preset_id}/propagate"),
            Some(json!({ "policy_ids": [pol_a_id], "include_overrides": false })),
        ),
    ] {
        let (st, resp) = send_json(
            &app,
            method,
            &path,
            Some(&wsb_actor_token),
            Some(&ws_b_id),
            body,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "expected 404 for cross-workspace preset {path}, got {st}: {resp}"
        );
    }

    // Filtered usage and export queries for a foreign custom preset return 200 OK with empty results.
    let (st, usage_foreign_b) = send_json(
        &app,
        Method::GET,
        &format!("/api/transform-presets/usage?preset_id={preset_a_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "usage_foreign_b: {usage_foreign_b}");
    assert_eq!(
        usage_foreign_b
            .as_array()
            .expect("usage_foreign_b array")
            .len(),
        0,
        "Workspace B saw foreign custom preset usage: {usage_foreign_b}"
    );

    let (st, export_foreign_b) = send_json(
        &app,
        Method::GET,
        &format!("/api/transform-presets/export?ids={preset_a_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "export_foreign_b: {export_foreign_b}");
    assert_eq!(
        export_foreign_b["presets"]
            .as_array()
            .expect("export_foreign_b presets")
            .len(),
        0,
        "Workspace B exported foreign custom preset: {export_foreign_b}"
    );

    // Built-in preset write/delete remains 403 Forbidden.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{builtin_preset_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        Some(json!({ "description": "attempt built-in edit" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/transform-presets/{builtin_preset_id}"),
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Unfiltered usage in Workspace B must exclude preset_a and report 0 occurrences for built-ins used in Workspace A.
    let (st, usage_b) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets/usage",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "usage_b: {usage_b}");
    let usage_b_arr = usage_b.as_array().expect("usage_b array");
    assert!(
        !usage_b_arr
            .iter()
            .any(|u| u["preset_id"].as_str() == Some(preset_a_id.as_str())),
        "Workspace A custom preset appeared in Workspace B usage"
    );
    for entry in usage_b_arr {
        assert_eq!(
            entry["affected_policy_count"].as_u64(),
            Some(0),
            "Workspace A policy usage leaked into Workspace B: {entry}"
        );
    }

    // Unfiltered export in Workspace B must exclude preset_a.
    let (st, export_b) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets/export",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "export_b: {export_b}");
    assert!(
        !export_b["presets"]
            .as_array()
            .expect("presets array")
            .iter()
            .any(|p| p["name"].as_str() == Some("wsa-redact-preset")),
        "Workspace A custom preset leaked into Workspace B export: {export_b}"
    );

    // -------------------------------------------------------------------------
    // Workspace A same-workspace happy paths & audit workspace_id attribution
    // -------------------------------------------------------------------------
    let (st, queue_a) = send_json(
        &app,
        Method::GET,
        "/api/approvals/queue",
        Some(&wsa_approver_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "queue_a: {queue_a}");
    assert_eq!(queue_a.as_array().expect("queue_a array").len(), 1);

    let (st, usage_a) = send_json(
        &app,
        Method::GET,
        &format!("/api/transform-presets/usage?preset_id={preset_a_id}"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "usage_a: {usage_a}");
    assert_eq!(usage_a[0]["affected_policy_count"].as_u64(), Some(2));

    let (st, export_a) = send_json(
        &app,
        Method::GET,
        &format!("/api/transform-presets/export?ids={preset_a_id}"),
        Some(&wsa_author_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "export_a: {export_a}");
    assert_eq!(export_a["presets"].as_array().expect("presets").len(), 1);

    let (st, approve_v2) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/versions/2/approve"),
        Some(&wsa_approver_token),
        Some(&ws_a_id),
        Some(json!({ "comment": "Approved v2 in Workspace A" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "approve v2 in ws_a: {approve_v2}");

    // Verify audit attribution to Workspace A and isolation from Workspace B.
    let (st, audit_a) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=policy.version.approve",
        Some(&wsa_approver_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "audit_a: {audit_a}");
    let events_a = audit_a["entries"].as_array().expect("entries_a");
    assert!(
        !events_a.is_empty(),
        "expected policy.version.approve audit events in Workspace A"
    );
    for ev in events_a {
        assert_eq!(
            ev["workspace_id"].as_str(),
            Some(ws_a_id.as_str()),
            "audit event missing Workspace A workspace_id: {ev}"
        );
    }

    let (st, audit_b) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=policy.version.approve",
        Some(&wsb_actor_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "audit_b: {audit_b}");
    assert_eq!(
        audit_b["entries"].as_array().expect("entries_b").len(),
        0,
        "Workspace A audit events leaked into Workspace B"
    );
}
