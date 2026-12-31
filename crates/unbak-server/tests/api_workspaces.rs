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
async fn catalog_discovery_schema_drift_classification_sample_and_sink_workspace_isolation() {
    use unbak_server::models::{
        CatalogColumnDto, CatalogTableDto, ClassificationLabel, CompleteDiscoveryJobRequest,
        ProbeJobTargetKind, ProbeJobTargetSpec, ReportedClassificationSuggestion,
    };

    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsa_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsb_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsc_pw = format!("Pw-{}!", Uuid::new_v4());

    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("insert admin");

    let wsa_user = store
        .create_user(NewUser {
            username: "wsa_approver".to_owned(),
            display_name: "Workspace A Approver".to_owned(),
            password_hash: hash_password(&secret_string(&wsa_pw)).expect("hash"),
            roles: vec![Role::Approver, Role::DataSteward, Role::Operator],
        })
        .await
        .expect("insert wsa_approver");

    let wsb_user = store
        .create_user(NewUser {
            username: "wsb_approver".to_owned(),
            display_name: "Workspace B Approver".to_owned(),
            password_hash: hash_password(&secret_string(&wsb_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsb_approver");

    let wsc_user = store
        .create_user(NewUser {
            username: "wsc_viewer".to_owned(),
            display_name: "Workspace C Viewer".to_owned(),
            password_hash: hash_password(&secret_string(&wsc_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsc_viewer");

    // Seed synthetic sample dataset in Default Workspace (Workspace A).
    let seeded = store
        .seed_sample_dataset(None)
        .await
        .expect("seed sample dataset");
    let conn_a_sample_id = seeded.connection.id;
    let sink_a_id = seeded.sink.id;
    let sink_a_name = seeded.sink.name.clone();
    let snap_a_sample_id = seeded.snapshot.id;

    let store_dyn: Arc<dyn MetadataStore> = store.clone();
    let state = AppState::new(store_dyn).with_events(events.clone());
    let app = build_router(state);

    let admin_tok = login(&app, "admin", &admin_pw).await;
    let wsa_tok = login(&app, "wsa_approver", &wsa_pw).await;
    let wsb_tok = login(&app, "wsb_approver", &wsb_pw).await;
    let wsc_tok = login(&app, "wsc_viewer", &wsc_pw).await;

    // Create Workspace B and Workspace C.
    let (status, ws_b_val) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_tok),
        None,
        Some(json!({ "slug": "ws-b-iso", "display_name": "Workspace B" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create ws-b: {ws_b_val}");
    let ws_b_id = ws_b_val["id"].as_str().expect("ws_b_id").to_owned();

    let (status, ws_c_val) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_tok),
        None,
        Some(json!({ "slug": "ws-c-iso", "display_name": "Workspace C" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create ws-c: {ws_c_val}");
    let ws_c_id = ws_c_val["id"].as_str().expect("ws_c_id").to_owned();

    // Grant wsb_user Approver + Steward + Operator ONLY in Workspace B (remove from Default Workspace).
    let (status, _) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_b_id}/members/{}", wsb_user.id),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["approver", "data_steward", "operator"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &app,
        Method::DELETE,
        &format!(
            "/api/workspaces/{DEFAULT_WORKSPACE_ID}/members/{}",
            wsb_user.id
        ),
        Some(&admin_tok),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Grant wsc_user Viewer ONLY in Workspace C (no approver, no connections, no snapshots).
    let (status, _) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_c_id}/members/{}", wsc_user.id),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["viewer"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &app,
        Method::DELETE,
        &format!(
            "/api/workspaces/{DEFAULT_WORKSPACE_ID}/members/{}",
            wsc_user.id
        ),
        Some(&admin_tok),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Look up a seeded classification suggestion ID in Workspace A.
    let (status, cls_a_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{snap_a_sample_id}/classifications"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "list ws-a classifications: {cls_a_val}"
    );
    let sugg_a_id = cls_a_val["items"][0]["id"]
        .as_str()
        .expect("sugg_a_id")
        .to_owned();

    // Create a non-sample connection in Workspace A, discover two snapshots to produce schema drift,
    // enqueue a third pending discovery job, enqueue a probe job, and create a policy + version.
    let (status, conn_a2_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        Some(json!({
            "name": "wsa-drift-src",
            "kind": "postgres",
            "config": { "host": "pg-a.internal", "port": 5432, "database": "app", "username": "ro" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "conn_a2: {conn_a2_val}");
    let conn_a2_id = conn_a2_val["id"].as_str().expect("conn_a2_id").to_owned();

    // Helper to enqueue, lease, and complete a discovery scan with a given table column list.
    let complete_scan = |tables: Vec<CatalogTableDto>, key: &str| {
        let app = app.clone();
        let wsa_tok = wsa_tok.clone();
        let conn_a2_id = conn_a2_id.clone();
        let key = key.to_owned();
        async move {
            let (status, job_val) = send_json(
                &app,
                Method::POST,
                &format!("/api/connections/{conn_a2_id}/discover"),
                Some(&wsa_tok),
                Some(&DEFAULT_WORKSPACE_ID.to_string()),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::ACCEPTED, "discover: {job_val}");
            let job_id = job_val["id"].as_str().expect("job_id").to_owned();

            let (status, lease_val) = send_json(
                &app,
                Method::POST,
                "/api/worker/discovery/lease",
                Some(&wsa_tok),
                Some(&DEFAULT_WORKSPACE_ID.to_string()),
                Some(json!({ "worker_id": "worker-iso-1", "lease_ttl_secs": 60 })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "lease: {lease_val}");

            let req = CompleteDiscoveryJobRequest {
                worker_id: "worker-iso-1".to_owned(),
                snapshot_key: key,
                database_name: Some("app".to_owned()),
                backup_lsn: None,
                tables,
                suggestions: vec![ReportedClassificationSuggestion {
                    table_ref: "public.orders".to_owned(),
                    column_name: "order_id".to_owned(),
                    suggested_label: ClassificationLabel::Public,
                    detector: "builtin".to_owned(),
                    score: 0.9,
                    match_rate: Some(1.0),
                    masked_samples: vec![],
                }],
                table_samples: Vec::new(),
                json_schemas: Vec::new(),
            };
            let (status, done_val) = send_json(
                &app,
                Method::POST,
                &format!("/api/worker/discovery/{job_id}/complete"),
                Some(&wsa_tok),
                Some(&DEFAULT_WORKSPACE_ID.to_string()),
                Some(serde_json::to_value(&req).expect("serialize")),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "complete: {done_val}");
            done_val["snapshot"]["id"]
                .as_str()
                .expect("snap_id")
                .to_owned()
        }
    };

    let col_order_id = CatalogColumnDto {
        id: Uuid::new_v4(),
        ordinal: 0,
        name: "order_id".to_owned(),
        native_type: "bigint".to_owned(),
        logical_type: "Int64".to_owned(),
        nullable: false,
        is_primary_key: true,
        unsupported_reason: None,
        classification_label: None,
        description: None,
    };
    let col_email = CatalogColumnDto {
        id: Uuid::new_v4(),
        ordinal: 1,
        name: "customer_email".to_owned(),
        native_type: "text".to_owned(),
        logical_type: "String".to_owned(),
        nullable: true,
        is_primary_key: false,
        unsupported_reason: None,
        classification_label: None,
        description: None,
    };

    let _snap_a2_v1 = complete_scan(
        vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "public".to_owned(),
            table_name: "orders".to_owned(),
            primary_key: vec!["order_id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![col_order_id.clone()],
            foreign_keys: Vec::new(),
        }],
        "snap-v1",
    )
    .await;

    let snap_a2_v2 = complete_scan(
        vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "public".to_owned(),
            table_name: "orders".to_owned(),
            primary_key: vec!["order_id".to_owned()],
            estimated_rows: Some(20),
            estimated_bytes: Some(2048),
            description: None,
            columns: vec![col_order_id, col_email],
            foreign_keys: Vec::new(),
        }],
        "snap-v2",
    )
    .await;

    // Enqueue a pending discovery job in Workspace A (for list/cancel tests).
    let (status, pending_job_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_a2_id}/discover"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::ACCEPTED,
        "pending job: {pending_job_val}"
    );
    let pending_job_a_id = pending_job_val["id"].as_str().expect("job_id").to_owned();

    // Enqueue a probe job in Workspace A via the store (scoped to DEFAULT_WORKSPACE_ID).
    let wsa_actor = unbak_server::auth::AuthUser::interactive(wsa_user);
    let probe_job_a = store
        .enqueue_probe_job(
            &wsa_actor,
            ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Connection,
                target_id: Some(Uuid::parse_str(&conn_a2_id).expect("uuid")),
                connector_kind: "postgres".to_owned(),
                object_store_url: None,
                config: json!({ "host": "pg-a.internal", "port": 5432, "database": "app", "username": "ro" }),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
            Vec::new(),
        )
        .await
        .expect("enqueue probe job");

    // Fetch the schema change created in Workspace A.
    let (status, changes_a_val) = send_json(
        &app,
        Method::GET,
        "/api/schema-changes",
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "ws-a schema changes: {changes_a_val}"
    );
    let changes_a = changes_a_val.as_array().expect("array");
    assert!(
        !changes_a.is_empty(),
        "expected schema drift in Workspace A"
    );
    let change_a_id = changes_a[0]["id"].as_str().expect("change_a_id").to_owned();

    // Create a policy with v1 in Workspace A targeting conn_a2 and sink_a.
    let (status, pol_a_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        Some(json!({
            "name": "pol-a-drift",
            "environment": "lower-env",
            "connection_id": conn_a2_id,
            "sink_id": sink_a_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pol_a: {pol_a_val}");
    let pol_a_id = pol_a_val["id"].as_str().expect("pol_a_id").to_owned();

    let (status, pv_a_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_a_id}/versions"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "public",
                    "table_name": "orders",
                    "columns": [{ "column": "order_id", "action": "keep", "classification": "public" }],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pv_a: {pv_a_val}");

    // Also create a connection, sink, and policy in Workspace B so we can test cross-workspace
    // schema_change_ids passed with a same-workspace policy_id.
    let (status, conn_b_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&wsb_tok),
        Some(&ws_b_id),
        Some(json!({
            "name": "wsb-src",
            "kind": "postgres",
            "config": { "host": "pg-b.internal", "port": 5432, "database": "app", "username": "ro" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "conn_b: {conn_b_val}");
    let conn_b_id = conn_b_val["id"].as_str().expect("conn_b_id").to_owned();

    let (status, sink_b_val) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&wsb_tok),
        Some(&ws_b_id),
        Some(json!({
            "name": "wsb-sink",
            "kind": "postgres",
            "config": { "host": "dw-b.internal", "port": 5432, "database": "dw", "username": "svc" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "sink_b: {sink_b_val}");
    let sink_b_id = sink_b_val["id"].as_str().expect("sink_b_id").to_owned();

    let (status, pol_b_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&wsb_tok),
        Some(&ws_b_id),
        Some(json!({
            "name": "pol-b",
            "environment": "lower-env",
            "connection_id": conn_b_id,
            "sink_id": sink_b_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pol_b: {pol_b_val}");
    let pol_b_id = pol_b_val["id"].as_str().expect("pol_b_id").to_owned();

    let (status, pv_b_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_b_id}/versions"),
        Some(&wsb_tok),
        Some(&ws_b_id),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "public",
                    "table_name": "orders",
                    "columns": [{ "column": "order_id", "action": "keep", "classification": "public" }],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pv_b: {pv_b_val}");

    // Subscribe to realtime events before running cross-workspace probes to assert zero leakage.
    let mut rx = events.subscribe();

    // All single-resource cross-workspace reads and writes from Workspace B targeting Workspace A
    // MUST return 404 Not Found.
    let cross_ws_not_found_cases: Vec<(Method, String, Option<Value>)> = vec![
        (
            Method::GET,
            format!("/api/connections/{conn_a_sample_id}/snapshots"),
            None,
        ),
        (
            Method::POST,
            format!("/api/connections/{conn_a2_id}/discover"),
            None,
        ),
        (
            Method::GET,
            format!("/api/connections/{conn_a2_id}/discovery-jobs"),
            None,
        ),
        (
            Method::POST,
            format!("/api/connections/{conn_a2_id}/discovery-jobs/{pending_job_a_id}/cancel"),
            None,
        ),
        (
            Method::GET,
            format!("/api/probe-jobs/{}", probe_job_a.id),
            None,
        ),
        (
            Method::GET,
            format!("/api/snapshots/{snap_a_sample_id}/catalog"),
            None,
        ),
        (
            Method::GET,
            format!("/api/snapshots/{snap_a_sample_id}/classifications"),
            None,
        ),
        (
            Method::POST,
            format!("/api/classifications/{sugg_a_id}/review"),
            Some(json!({ "decision": "accept", "rationale": "cross-ws probe" })),
        ),
        (
            Method::POST,
            format!("/api/samples/{sugg_a_id}/unmask"),
            Some(json!({ "reason": "cross-ws probe" })),
        ),
        (
            Method::POST,
            format!("/api/schema-changes/{change_a_id}/resolve"),
            Some(json!({ "status": "acknowledged", "note": "cross-ws probe" })),
        ),
        (
            Method::POST,
            "/api/schema-changes/preview-draft".to_owned(),
            Some(json!({ "policy_id": pol_a_id, "schema_change_ids": [change_a_id] })),
        ),
        (
            Method::POST,
            "/api/schema-changes/preview-draft".to_owned(),
            Some(json!({ "policy_id": pol_b_id, "schema_change_ids": [change_a_id] })),
        ),
        (
            Method::POST,
            "/api/schema-changes/apply-to-draft".to_owned(),
            Some(json!({ "policy_id": pol_a_id, "schema_change_ids": [change_a_id] })),
        ),
        (
            Method::POST,
            "/api/schema-changes/apply-to-draft".to_owned(),
            Some(json!({ "policy_id": pol_b_id, "schema_change_ids": [change_a_id] })),
        ),
        (
            Method::GET,
            format!("/api/sinks/{sink_a_id}/policy-tables"),
            None,
        ),
        (
            Method::GET,
            format!("/api/lake/{sink_a_id}/duckdb.sql"),
            None,
        ),
        (
            Method::GET,
            format!("/api/lake/{sink_a_name}/duckdb.sql"),
            None,
        ),
    ];

    for (method, path, body) in cross_ws_not_found_cases {
        let (status, resp) = send_json(
            &app,
            method.clone(),
            &path,
            Some(&wsb_tok),
            Some(&ws_b_id),
            body,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "expected 404 for cross-workspace {method} {path}, got {status}: {resp}"
        );
    }

    // Verify no realtime event was emitted by any of the rejected cross-workspace requests.
    assert!(
        rx.try_recv().is_err(),
        "rejected cross-workspace requests must not emit realtime events"
    );

    // List and summary endpoints in Workspace B must exclude Workspace A resources even when
    // optional filters are omitted or pointed at Workspace A IDs.
    for path in [
        "/api/schema-changes".to_owned(),
        format!("/api/schema-changes?connection_id={conn_a2_id}"),
        format!("/api/schema-changes?snapshot_id={snap_a2_v2}"),
    ] {
        let (status, val) = send_json(
            &app,
            Method::GET,
            &path,
            Some(&wsb_tok),
            Some(&ws_b_id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{path}: {val}");
        assert_eq!(
            val.as_array().expect("array").len(),
            0,
            "Workspace B must not see Workspace A schema changes via {path}"
        );
    }

    for path in [
        "/api/schema-changes/summary".to_owned(),
        format!("/api/schema-changes/summary?connection_id={conn_a2_id}"),
    ] {
        let (status, val) = send_json(
            &app,
            Method::GET,
            &path,
            Some(&wsb_tok),
            Some(&ws_b_id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{path}: {val}");
        assert_eq!(val["unresolved_count"], 0, "{path}: {val}");
        assert_eq!(val["unresolved_breaking_count"], 0, "{path}: {val}");
    }

    // Governance readiness is strictly workspace-scoped.
    let (status, ready_a) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ready_a["has_connections"], true);
    assert_eq!(ready_a["has_snapshots"], true);
    assert_eq!(ready_a["has_approver"], true);

    let (status, ready_b) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&wsb_tok),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ready_b["has_connections"], true);
    assert_eq!(ready_b["has_snapshots"], false);
    assert_eq!(ready_b["has_approver"], true);

    let (status, ready_c) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&wsc_tok),
        Some(&ws_c_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ready_c["has_connections"], false);
    assert_eq!(ready_c["has_snapshots"], false);
    assert_eq!(ready_c["has_approver"], false);

    // Same-workspace workflows in Workspace A continue to succeed and record workspace_id on audits.
    let (status, unmask_ok) = send_json(
        &app,
        Method::POST,
        &format!("/api/samples/{sugg_a_id}/unmask"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        Some(json!({ "reason": "same-workspace verification" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws unmask: {unmask_ok}");
    assert!(
        !unmask_ok["unmasked_samples"]
            .as_array()
            .expect("samples")
            .is_empty()
    );

    let (status, review_ok) = send_json(
        &app,
        Method::POST,
        &format!("/api/classifications/{sugg_a_id}/review"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        Some(json!({ "decision": "accept", "rationale": "same-workspace verification" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws review: {review_ok}");

    let (status, resolve_ok) = send_json(
        &app,
        Method::POST,
        &format!("/api/schema-changes/{change_a_id}/resolve"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        Some(json!({ "status": "acknowledged", "note": "same-workspace verification" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws resolve: {resolve_ok}");

    let (status, sink_tables_ok) = send_json(
        &app,
        Method::GET,
        &format!("/api/sinks/{sink_a_id}/policy-tables"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "same-ws sink policy tables: {sink_tables_ok}"
    );

    let (status, duckdb_ok) = send_json(
        &app,
        Method::GET,
        &format!("/api/lake/{sink_a_id}/duckdb.sql"),
        Some(&wsa_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws duckdb views: {duckdb_ok}");

    // Verify audit events for unmask, review, and resolve are NOT present in Workspace B and ARE
    // recorded with Workspace A's workspace_id.
    let (status, audit_b) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let actions_b: Vec<&str> = audit_b["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|e| e["action"].as_str())
        .collect();
    assert!(!actions_b.contains(&"sample.unmask"));
    assert!(!actions_b.contains(&"classification.review"));
    assert!(!actions_b.contains(&"schema_change.acknowledge"));

    let (status, audit_a) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        Some(&DEFAULT_WORKSPACE_ID.to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let actions_a: Vec<&str> = audit_a["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|e| e["action"].as_str())
        .collect();
    assert!(actions_a.contains(&"sample.unmask"));
    assert!(actions_a.contains(&"classification.review"));
    assert!(actions_a.contains(&"schema_change.acknowledge"));
}
