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
use jiff::Timestamp;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt as _;
use unbak_server::auth::WORKSPACE_HEADER;
use unbak_server::models::{
    CatalogColumnDto, CatalogTableDto, ClassificationLabel, ColumnAction, CompletePartitionRequest,
    DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_SLUG, FailPartitionRequest, HeartbeatRequest,
    IncrementalWriteStrategy, LeasePartitionRequest, PartitionWriteManifest, Permission,
    PermissionEffect, PermissionOverride, PolicyColumnRule, PolicyDefinition, PolicyEnvironment,
    PolicyIncrementalConfig, PolicyTableRule, Role, TableMode, Workspace, WorkspaceSummary,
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
async fn pipeline_and_run_operations_enforce_workspace_ownership() {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let approver_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsb_op_pw = format!("Pw-{}!", Uuid::new_v4());

    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("insert admin");

    let approver = store
        .create_user(NewUser {
            username: "approver_a".to_owned(),
            display_name: "Workspace A Approver".to_owned(),
            password_hash: hash_password(&secret_string(&approver_pw)).expect("hash"),
            roles: vec![Role::Approver],
        })
        .await
        .expect("insert approver");

    let wsb_operator = store
        .create_user(NewUser {
            username: "wsb_operator".to_owned(),
            display_name: "Workspace B Operator".to_owned(),
            password_hash: hash_password(&secret_string(&wsb_op_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsb_operator");

    let store_dyn: Arc<dyn MetadataStore> = Arc::clone(&store) as Arc<dyn MetadataStore>;
    let app = build_router(AppState::new(store_dyn).with_events(EventHub::new()));

    let admin_token = login(&app, "admin", &admin_pw).await;
    let approver_token = login(&app, "approver_a", &approver_pw).await;
    let wsb_token = login(&app, "wsb_operator", &wsb_op_pw).await;

    // Create Workspace A and Workspace B.
    let (status, ws_a) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        None,
        Some(json!({ "slug": "tenant-a", "display_name": "Tenant A" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create ws_a: {ws_a}");
    let ws_a_id = ws_a["id"].as_str().expect("ws_a id").to_owned();

    let (status, ws_b) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        None,
        Some(json!({ "slug": "tenant-b", "display_name": "Tenant B" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create ws_b: {ws_b}");
    let ws_b_id = ws_b["id"].as_str().expect("ws_b id").to_owned();

    // Grant approver_a Approver in Workspace A, and wsb_operator full roles ONLY in Workspace B.
    let (status, body) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_a_id}/members/{}", approver.id),
        Some(&admin_token),
        None,
        Some(json!({ "roles": ["approver"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "add approver to ws_a: {body}");

    let (status, body) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_b_id}/members/{}", wsb_operator.id),
        Some(&admin_token),
        None,
        Some(json!({ "roles": ["operator", "data_steward", "approver"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "add wsb_operator to ws_b: {body}");

    // Provision connection, catalog snapshot, sink, incremental policy, and scheduled pipeline in Workspace A.
    let (status, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-src",
            "kind": "postgres",
            "config": { "host": "db.internal", "port": 5432, "database": "claims" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create conn: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    store
        .register_snapshot(
            conn_id,
            "snap-ws-a-v1".to_owned(),
            None,
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Claims".to_owned(),
                estimated_rows: Some(100),
                estimated_bytes: Some(8192),
                primary_key: vec!["claim_id".to_owned()],
                foreign_keys: vec![],
                description: None,
                columns: vec![
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 0,
                        name: "claim_id".to_owned(),
                        logical_type: "int64".to_owned(),
                        native_type: "bigint".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 1,
                        name: "updated_at".to_owned(),
                        logical_type: "timestamp_microsecond".to_owned(),
                        native_type: "datetime2".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    },
                ],
            }],
        )
        .await
        .expect("register snapshot");

    let (status, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://clickhouse.internal:8123", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (status, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": PolicyEnvironment::ProdAnalytics,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy: {pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    let policy_def = PolicyDefinition {
        tables: vec![PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: "Claims".to_owned(),
            mode: TableMode::Incremental,
            incremental: Some(PolicyIncrementalConfig {
                replication_method: Default::default(),
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: Some(60),
                delete_mode: Default::default(),
            }),
            entity_type: None,
            entity_key_column: None,
            columns: vec![
                PolicyColumnRule {
                    column: "claim_id".to_owned(),
                    output_name: None,
                    action: ColumnAction::Keep,
                    classification: Some(ClassificationLabel::Public),
                    key_name: None,
                    transform_params: None,
                    comment: None,
                    preset_id: None,
                    entity_type: None,
                    fk_override: false,
                    locked_for_children: false,
                },
                PolicyColumnRule {
                    column: "updated_at".to_owned(),
                    output_name: None,
                    action: ColumnAction::Keep,
                    classification: Some(ClassificationLabel::Public),
                    key_name: None,
                    transform_params: None,
                    comment: None,
                    preset_id: None,
                    entity_type: None,
                    fk_override: false,
                    locked_for_children: false,
                },
            ],
            rows: vec![],
            where_filter: None,
        }],
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };

    let (status, ver) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({ "definition": policy_def })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create version: {ver}");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "submit version: {body}");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_token),
        Some(&ws_a_id),
        Some(json!({ "comment": "approved for ws_a" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "approve version: {body}");

    let (status, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-pipeline",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "schedule_cron": "0 * * * *",
            "schedule_enabled": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create pipeline: {pipe}");
    let pipeline_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("pipeline id");

    // Set an initial watermark in Workspace A.
    let (status, wm) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "watermark_value": "2026-01-01T00:00:00Z",
            "reason": "initial ws_a watermark"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "set initial watermark: {wm}");
    let initial_watermark = wm["watermark_value"]
        .as_str()
        .expect("watermark_value")
        .to_owned();

    // Run 1: start, complete all partitions, and commit so compliance/privacy reports & lineage exist.
    let (status, committed_run) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipeline_id}/runs"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "start run 1: {committed_run}");
    let committed_run_id: Uuid =
        serde_json::from_value(committed_run["id"].clone()).expect("committed_run_id");

    let leased = store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-a".to_owned(),
                run_id: Some(committed_run_id),
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            Timestamp::now(),
        )
        .await
        .expect("lease")
        .expect("leased partition");
    store
        .complete_partition(
            leased.id,
            CompletePartitionRequest {
                worker_id: "worker-a".to_owned(),
                write_manifest: PartitionWriteManifest {
                    partition_id: leased.partition_id.clone(),
                    rows_in: 10,
                    rows_out: 10,
                    bytes_written: 1024,
                    artifact_ids: vec!["art-1".to_owned()],
                    rows_rejected: 0,
                    rejection_reasons: Default::default(),
                    dead_letter_artifacts: Vec::new(),
                },
                lineage_edges: Vec::new(),
                log_entries: Vec::new(),
            },
        )
        .await
        .expect("complete partition");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{committed_run_id}/commit"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "commit_id": "commit-ws-a-1",
            "leak_scan_passed": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "commit run 1: {body}");

    // Run 2: start an active run with 2 partitions; lease & fail one partition with a checkpoint so
    // reset-checkpoint, post-job/results, and abort are all valid in Workspace A.
    let (status, active_run) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipeline_id}/runs"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "start run 2: {active_run}");
    let active_run_id: Uuid =
        serde_json::from_value(active_run["id"].clone()).expect("active_run_id");

    let leased_active = store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "worker-a".to_owned(),
                run_id: Some(active_run_id),
                lease_ttl_secs: Some(60),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            Timestamp::now(),
        )
        .await
        .expect("lease active")
        .expect("leased active partition");
    let partition_row_id = leased_active.id;
    store
        .heartbeat_partition(
            partition_row_id,
            HeartbeatRequest {
                worker_id: "worker-a".to_owned(),
                lease_ttl_secs: Some(60),
                checkpoint: Some(json!({ "last_pk": 5 })),
            },
            Timestamp::now(),
        )
        .await
        .expect("heartbeat with checkpoint");
    store
        .fail_partition(
            partition_row_id,
            FailPartitionRequest {
                worker_id: "worker-a".to_owned(),
                error_kind: "transient".to_owned(),
                error_detail: "transient test error".to_owned(),
                retryable: true,
                failure_origin: None,
                error_category: None,
                log_entries: Vec::new(),
                rows_rejected: 0,
                rejection_reasons: Default::default(),
                dead_letter_artifacts: Vec::new(),
            },
        )
        .await
        .expect("fail partition");

    // Control check: GET /api/runs/{id} from Workspace B returns 404.
    let (status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/runs/{active_run_id}"),
        Some(&wsb_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // All 16 single-resource pipeline and run endpoints must return 404 from Workspace B.
    let cross_ws_probes = vec![
        (
            Method::POST,
            format!("/api/pipelines/{pipeline_id}/clear"),
            Some(json!({})),
        ),
        (
            Method::POST,
            format!("/api/pipelines/{pipeline_id}/dry-run"),
            None,
        ),
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/sync-summary"),
            None,
        ),
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/timeline"),
            None,
        ),
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/watermarks"),
            None,
        ),
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
            None,
        ),
        (
            Method::PUT,
            format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
            Some(json!({
                "watermark_value": "2026-06-01T00:00:00Z",
                "reason": "cross-ws override attempt"
            })),
        ),
        (
            Method::DELETE,
            format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
            None,
        ),
        (
            Method::POST,
            format!("/api/runs/{active_run_id}/abort"),
            Some(json!({ "reason": "cross-ws abort attempt" })),
        ),
        (
            Method::POST,
            format!("/api/runs/{active_run_id}/post-job/results"),
            Some(json!({
                "script_id": Uuid::new_v4(),
                "script_name": "cross-ws-script",
                "destination_kind": "clickhouse",
                "status": "succeeded",
                "on_failure": "warn_continue"
            })),
        ),
        (
            Method::POST,
            format!("/api/runs/{active_run_id}/partitions/{partition_row_id}/reset-checkpoint"),
            None,
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/compliance-report"),
            None,
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/privacy-report"),
            None,
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/privacy-report?format=csv"),
            None,
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/lineage"),
            None,
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/logs"),
            None,
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/logs/download"),
            None,
        ),
    ];

    for (method, path, body) in cross_ws_probes {
        let (status, resp) = send_json(
            &app,
            method.clone(),
            &path,
            Some(&wsb_token),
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

    // bulk-schedule from Workspace B must treat Workspace A's pipeline_id as not_found without mutating it.
    let (status, bulk_resp) = send_json(
        &app,
        Method::POST,
        "/api/pipelines/bulk-schedule",
        Some(&wsb_token),
        Some(&ws_b_id),
        Some(json!({
            "pipeline_ids": [pipeline_id],
            "schedule_enabled": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "bulk-schedule: {bulk_resp}");
    assert_eq!(bulk_resp["updated"].as_array().expect("updated").len(), 0);
    assert_eq!(bulk_resp["skipped"].as_array().expect("skipped").len(), 0);
    let errors = bulk_resp["errors"].as_array().expect("errors");
    assert_eq!(errors.len(), 1, "expected 1 error: {bulk_resp}");
    assert_eq!(errors[0]["pipeline_id"], pipeline_id.to_string());
    assert_eq!(errors[0]["code"], "not_found");

    // Verify Workspace A state is completely untouched.
    let (status, pipe_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pipe_after["schedule_enabled"], true);

    let (status, wm_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(wm_after["watermark_value"], initial_watermark);

    let (status, run_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/runs/{active_run_id}"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(run_after["status"], "aborted");
    assert_eq!(
        run_after["post_job_results"]
            .as_array()
            .expect("post_job_results")
            .len(),
        0
    );

    // Same-workspace operations in Workspace A succeed and record workspace_id == ws_a_id on audit events.
    let (status, dry_run_resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipeline_id}/dry-run"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert!(
        status == StatusCode::OK || status == StatusCode::UNPROCESSABLE_ENTITY,
        "expected same-workspace dry-run to pass ownership check, got {status}: {dry_run_resp}"
    );

    for (method, path) in [
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/sync-summary"),
        ),
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/timeline"),
        ),
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/watermarks"),
        ),
        (
            Method::GET,
            format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/compliance-report"),
        ),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/privacy-report"),
        ),
        (Method::GET, format!("/api/runs/{committed_run_id}/lineage")),
        (Method::GET, format!("/api/runs/{committed_run_id}/logs")),
        (
            Method::GET,
            format!("/api/runs/{committed_run_id}/logs/download"),
        ),
    ] {
        let (status, resp) = send_json(
            &app,
            method.clone(),
            &path,
            Some(&admin_token),
            Some(&ws_a_id),
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "expected 200 for same-workspace {method} {path}, got {status}: {resp}"
        );
    }

    // Same-workspace mutations: reset-checkpoint, abort, post-job/results (on a fresh run), clear,
    // watermark update/reset, and bulk-schedule.
    let (status, resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{active_run_id}/partitions/{partition_row_id}/reset-checkpoint"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws reset-checkpoint: {resp}");

    let (status, resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{active_run_id}/abort"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({ "reason": "operator abort in ws_a" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws abort: {resp}");

    let (status, clear_run) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipeline_id}/clear"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "same-ws clear: {clear_run}");
    let clear_run_id: Uuid = serde_json::from_value(clear_run["id"].clone()).expect("clear_run_id");

    let (status, resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{clear_run_id}/post-job/results"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "script_id": Uuid::new_v4(),
            "script_name": "ws-a-post-job",
            "destination_kind": "clickhouse",
            "status": "succeeded",
            "on_failure": "warn_continue"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws post-job result: {resp}");

    let (status, resp) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws reset watermark: {resp}");

    let (status, resp) = send_json(
        &app,
        Method::POST,
        "/api/pipelines/bulk-schedule",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "pipeline_ids": [pipeline_id],
            "schedule_enabled": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws bulk-schedule: {resp}");
    assert_eq!(resp["updated"].as_array().expect("updated").len(), 1);

    // Verify all mutation audit events are recorded under Workspace A's workspace_id.
    let (status, audit_a) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "audit ws_a: {audit_a}");
    let actions_a: Vec<&str> = audit_a["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|e| {
            assert_eq!(
                e["workspace_id"].as_str(),
                Some(ws_a_id.as_str()),
                "unexpected workspace_id in ws_a audit: {e}"
            );
            e["action"].as_str()
        })
        .collect();
    for expected_action in [
        "pipeline.watermark_updated",
        "pipeline.watermark_reset",
        "pipeline.clear",
        "pipeline.schedule.bulk_update",
        "run.reset_partition_checkpoint",
        "run.abort",
        "run.post_job_script.executed",
    ] {
        assert!(
            actions_a.contains(&expected_action),
            "expected audit action `{expected_action}` in Workspace A audit log, got: {actions_a:?}"
        );
    }
}
