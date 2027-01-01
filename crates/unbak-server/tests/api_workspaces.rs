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
use unbak_server::auth::{AuthUser, WORKSPACE_HEADER};
use unbak_server::error::ServerError;
use unbak_server::models::{
    CatalogColumnDto, CatalogTableDto, ClassificationLabel, ColumnAction, CompletePartitionRequest,
    DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_SLUG, FailPartitionRequest, HeartbeatRequest,
    IncrementalWriteStrategy, LeasePartitionRequest, PartitionWriteManifest, Permission,
    PermissionEffect, PermissionOverride, PolicyColumnRule, PolicyDefinition, PolicyEnvironment,
    PolicyIncrementalConfig, PolicyTableRule, Role, RotatePqcKeysRequest, SmtpTlsMode, TableMode,
    UpdateWorkspaceSignupSettingsRequest, UpdateWorkspaceSmtpSettingsRequest, Workspace,
    WorkspaceSummary,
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

// --- Wave 114 tests from PR #1796 ---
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
}

// --- Wave 114 tests from PR #1802 ---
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

// --- Wave 114 tests from PR #1805 ---
#[tokio::test]
async fn cross_workspace_secret_mutations_and_probes_are_isolated() {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsb_admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let wsb_operator_pw = format!("Pw-{}!", Uuid::new_v4());

    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("insert admin");

    let wsb_admin = store
        .create_user(NewUser {
            username: "wsb_admin".to_owned(),
            display_name: "Workspace B Admin".to_owned(),
            password_hash: hash_password(&secret_string(&wsb_admin_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsb_admin");

    let wsb_operator = store
        .create_user(NewUser {
            username: "wsb_operator".to_owned(),
            display_name: "Workspace B Operator".to_owned(),
            password_hash: hash_password(&secret_string(&wsb_operator_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert wsb_operator");

    let store_dyn: Arc<dyn MetadataStore> = store;
    let state = AppState::new(store_dyn)
        .with_events(EventHub::new())
        .with_probe_policy(unbak_server::probes::ProbePolicy::allow_loopback_for_tests())
        .with_probe_long_poll_timeout(Duration::from_millis(50));
    let app = build_router(state);

    let admin_token = login(&app, "admin", &admin_pw).await;
    let wsb_admin_token = login(&app, "wsb_admin", &wsb_admin_pw).await;
    let wsb_operator_token = login(&app, "wsb_operator", &wsb_operator_pw).await;

    // Create Workspace A (ws-alpha) and Workspace B (ws-beta).
    let (status, ws_a) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        None,
        Some(json!({ "slug": "ws-alpha", "display_name": "Workspace Alpha" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "ws-alpha: {ws_a}");
    let ws_a_id = ws_a["id"].as_str().expect("ws_a id").to_owned();

    let (status, ws_b) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_token),
        None,
        Some(json!({ "slug": "ws-beta", "display_name": "Workspace Beta" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "ws-beta: {ws_b}");
    let ws_b_id = ws_b["id"].as_str().expect("ws_b id").to_owned();

    // Grant wsb_admin Admin role ONLY in ws-beta, and wsb_operator Operator role ONLY in ws-beta.
    for (uid, role) in [(wsb_admin.id, "admin"), (wsb_operator.id, "operator")] {
        let (status, resp) = send_json(
            &app,
            Method::PUT,
            &format!("/api/workspaces/{ws_b_id}/members/{uid}"),
            Some(&admin_token),
            None,
            Some(json!({ "roles": [role] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "assign {role} in ws-beta: {resp}");
    }

    // Create Workspace A secrets: tokenization key, credential secret, SSH tunnel secret, TLS client cert secret.
    let (status, ws_a_tok_secret) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-token-key",
            "purpose": "tokenization"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "ws_a_tok_secret create failed");
    let ws_a_tok_secret_id = ws_a_tok_secret["id"].as_str().expect("id").to_owned();
    let ws_a_tok_kek_id = ws_a_tok_secret["kek_id"]
        .as_str()
        .expect("kek_id")
        .to_owned();

    let (status, ws_a_cred_secret) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-db-cred",
            "purpose": "connection_credential",
            "storage_backend": "aws_secrets_manager",
            "external_ref": "alpha/db-cred"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "ws_a_cred_secret create failed"
    );
    let ws_a_cred_secret_id = ws_a_cred_secret["id"].as_str().expect("id").to_owned();

    let (status, ws_a_ssh_secret) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-ssh-key",
            "purpose": "ssh_tunnel_credential",
            "storage_backend": "aws_secrets_manager",
            "external_ref": "alpha/ssh-key"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "ws_a_ssh_secret create failed");
    let ws_a_ssh_secret_id = ws_a_ssh_secret["id"].as_str().expect("id").to_owned();

    let (status, ws_a_tls_secret) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-tls-cert",
            "purpose": "tls_client_cert",
            "storage_backend": "aws_secrets_manager",
            "external_ref": "alpha/tls-cert"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "ws_a_tls_secret create failed");
    let ws_a_tls_secret_id = ws_a_tls_secret["id"].as_str().expect("id").to_owned();

    // Create a saved connection and a saved sink in Workspace A bound to Workspace A's secrets.
    let (status, ws_a_conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-pg-conn",
            "kind": "postgres",
            "secret_id": ws_a_cred_secret_id,
            "ssh_tunnel_secret_id": ws_a_ssh_secret_id,
            "config": {
                "host": "127.0.0.1",
                "port": 5432,
                "database": "alpha_db",
                "sslmode": "require",
                "tls_client_secret_id": ws_a_tls_secret_id,
                "ssh_tunnel_method": "ssh_key",
                "ssh_tunnel_host": "127.0.0.1",
                "ssh_tunnel_port": 2222,
                "ssh_tunnel_user": "bastion",
                "ssh_tunnel_host_key_fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "ws_a_conn: {ws_a_conn}");
    let ws_a_conn_id = ws_a_conn["id"].as_str().expect("conn id").to_owned();

    let (status, ws_a_sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-ch-sink",
            "kind": "clickhouse",
            "secret_id": ws_a_cred_secret_id,
            "config": {
                "endpoint": "http://127.0.0.1:8123",
                "database": "alpha_analytics"
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "ws_a_sink: {ws_a_sink}");
    let ws_a_sink_id = ws_a_sink["id"].as_str().expect("sink id").to_owned();

    // Trigger a probe in Workspace A to obtain a real Workspace A probe job ID.
    let (status, ws_a_probe) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{ws_a_conn_id}/test"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "ws_a_probe: {ws_a_probe}");
    let ws_a_job_id = ws_a_probe["job_id"]
        .as_str()
        .expect("ws_a_job_id")
        .to_owned();

    // 1. Cross-workspace PATCH /api/keys/{id} -> 404 and secret unchanged.
    let (status, resp) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/keys/{ws_a_tok_secret_id}"),
        Some(&wsb_admin_token),
        Some(&ws_b_id),
        Some(json!({
            "name": "ws-a-token-key-cross-ws-marker",
            "reason": "cross-workspace-verification"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "cross-ws PATCH key: {resp}");

    // 2. Cross-workspace POST /api/keys/{id}/rotate -> 404 and secret unchanged.
    let (status, resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/keys/{ws_a_tok_secret_id}/rotate"),
        Some(&wsb_admin_token),
        Some(&ws_b_id),
        Some(json!({
            "kek_id": ws_a_tok_kek_id,
            "reason": "cross-workspace-rotate-verification"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "cross-ws rotate key: {resp}");

    // Verify Workspace A secret was NOT mutated.
    let (status, fetched_secret) = send_json(
        &app,
        Method::GET,
        &format!("/api/keys/{ws_a_tok_secret_id}"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "fetch ws_a secret failed");
    assert_eq!(fetched_secret["name"], "ws-a-token-key");
    assert_eq!(fetched_secret["version"], 1);

    // Failed cross-workspace mutation attempts must not emit key.update or key.rotate audit events for Workspace A.
    let (status, ws_a_audit_before) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=50",
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "ws_a_audit_before: {ws_a_audit_before}"
    );
    let ws_a_entries_before = ws_a_audit_before["entries"]
        .as_array()
        .expect("audit entries");
    assert!(
        !ws_a_entries_before
            .iter()
            .any(|e| matches!(e["action"].as_str(), Some("key.update" | "key.rotate"))),
        "unexpected key.update/key.rotate audit entry after rejected cross-workspace requests: {ws_a_audit_before}"
    );

    // 3. Cross-workspace POST /api/connections/{id}/test -> 404.
    let (status, resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{ws_a_conn_id}/test"),
        Some(&wsb_admin_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "cross-ws connection probe: {resp}"
    );

    // 4. Cross-workspace POST /api/sinks/{id}/test -> 404.
    let (status, resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/sinks/{ws_a_sink_id}/test"),
        Some(&wsb_admin_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "cross-ws sink probe: {resp}");

    // 5. Cross-workspace GET /api/probe-jobs/{job_id} -> 404.
    let (status, resp) = send_json(
        &app,
        Method::GET,
        &format!("/api/probe-jobs/{ws_a_job_id}"),
        Some(&wsb_admin_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "cross-ws get probe job: {resp}"
    );

    // 6. Cross-workspace draft connection probes referencing Workspace A secrets:
    //    - Workspace B Admin (KeysManage) -> 404 for primary, SSH tunnel, and TLS client secrets.
    for (label, payload) in [
        (
            "primary secret_id",
            json!({
                "kind": "postgres",
                "secret_id": ws_a_cred_secret_id,
                "config": { "host": "127.0.0.1", "port": 5432, "database": "alpha_db", "sslmode": "require" }
            }),
        ),
        (
            "ssh_tunnel_secret_id",
            json!({
                "kind": "postgres",
                "ssh_tunnel_secret_id": ws_a_ssh_secret_id,
                "config": {
                    "host": "127.0.0.1",
                    "port": 5432,
                    "database": "alpha_db",
                    "sslmode": "require",
                    "ssh_tunnel_method": "ssh_key",
                    "ssh_tunnel_host": "127.0.0.1",
                    "ssh_tunnel_port": 2222,
                    "ssh_tunnel_user": "bastion",
                    "ssh_tunnel_host_key_fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                }
            }),
        ),
        (
            "tls_client_secret_id",
            json!({
                "kind": "postgres",
                "config": {
                    "host": "127.0.0.1",
                    "port": 5432,
                    "database": "alpha_db",
                    "sslmode": "require",
                    "tls_client_secret_id": ws_a_tls_secret_id
                }
            }),
        ),
    ] {
        let (status, resp) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            Some(&wsb_admin_token),
            Some(&ws_b_id),
            Some(payload.clone()),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "cross-ws admin draft connection probe ({label}): {resp}"
        );

        // Workspace B Operator (no KeysManage) -> 403 even when host/port/sslmode/bastion match Workspace A's saved connection.
        let (status, resp) = send_json(
            &app,
            Method::POST,
            "/api/connections/test",
            Some(&wsb_operator_token),
            Some(&ws_b_id),
            Some(payload),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "cross-ws operator draft connection probe ({label}): {resp}"
        );
    }

    // Cross-workspace draft sink probe referencing Workspace A secret -> 404 (admin) / 403 (operator).
    let sink_draft_payload = json!({
        "kind": "clickhouse",
        "secret_id": ws_a_cred_secret_id,
        "config": { "endpoint": "http://127.0.0.1:8123", "database": "alpha_analytics" }
    });
    let (status, resp) = send_json(
        &app,
        Method::POST,
        "/api/sinks/test",
        Some(&wsb_admin_token),
        Some(&ws_b_id),
        Some(sink_draft_payload.clone()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "cross-ws admin draft sink probe: {resp}"
    );
    let (status, resp) = send_json(
        &app,
        Method::POST,
        "/api/sinks/test",
        Some(&wsb_operator_token),
        Some(&ws_b_id),
        Some(sink_draft_payload),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "cross-ws operator draft sink probe: {resp}"
    );

    // 7. Same-workspace operations continue to succeed cleanly.
    let (status, same_job) = send_json(
        &app,
        Method::GET,
        &format!("/api/probe-jobs/{ws_a_job_id}"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws get probe job: {same_job}");
    assert_eq!(same_job["id"], ws_a_job_id);
    assert_eq!(same_job["workspace_id"], ws_a_id);

    let (status, same_sink_probe) = send_json(
        &app,
        Method::POST,
        &format!("/api/sinks/{ws_a_sink_id}/test"),
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "same-ws sink probe: {same_sink_probe}"
    );

    let (status, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/keys/{ws_a_tok_secret_id}"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "name": "ws-a-token-key-renamed",
            "reason": "same-workspace-update"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws PATCH key: {updated}");
    assert_eq!(updated["name"], "ws-a-token-key-renamed");

    let (status, rotated) = send_json(
        &app,
        Method::POST,
        &format!("/api/keys/{ws_a_tok_secret_id}/rotate"),
        Some(&admin_token),
        Some(&ws_a_id),
        Some(json!({
            "kek_id": ws_a_tok_kek_id,
            "reason": "same-workspace-rotate"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-ws rotate key: {rotated}");
    assert_eq!(rotated["version"], 2);

    // Same-workspace key.update and key.rotate audit events are recorded under Workspace A.
    let (status, ws_a_audit_after) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=50",
        Some(&admin_token),
        Some(&ws_a_id),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "ws_a_audit_after: {ws_a_audit_after}"
    );
    let ws_a_entries_after = ws_a_audit_after["entries"]
        .as_array()
        .expect("audit entries");
    assert!(
        ws_a_entries_after
            .iter()
            .any(|e| e["action"] == "key.update" && e["resource_id"] == ws_a_tok_secret_id),
        "expected Workspace A key.update audit entry: {ws_a_audit_after}"
    );
    assert!(
        ws_a_entries_after
            .iter()
            .any(|e| e["action"] == "key.rotate" && e["resource_id"] == ws_a_tok_secret_id),
        "expected Workspace A key.rotate audit entry: {ws_a_audit_after}"
    );
}

// --- Wave 114 tests from PR #1806 ---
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

// --- Wave 114 tests from PR #1807 ---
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

    let store_dyn: Arc<dyn MetadataStore> = store;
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

// --- Wave 114 tests from PR #1808 ---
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
        let admin_tok = admin_tok.clone();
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
                Some(&admin_tok),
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
                Some(&admin_tok),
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

#[tokio::test]
async fn worker_execute_permission_blocks_workspace_operators_and_routes_events_to_job_workspace() {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let mut rx = events.subscribe();
    let state = AppState::new(store.clone()).with_events(events);
    let app = build_router(state);

    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let ws_admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let op_b_pw = format!("Pw-{}!", Uuid::new_v4());
    let worker_pw = format!("Pw-{}!", Uuid::new_v4());

    store
        .create_user(NewUser {
            username: "platform-admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("admin");

    let ws_admin = store
        .create_user(NewUser {
            username: "ws-admin-a".to_owned(),
            display_name: "Workspace Admin A".to_owned(),
            password_hash: hash_password(&secret_string(&ws_admin_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("ws_admin");

    let op_b = store
        .create_user(NewUser {
            username: "operator-b".to_owned(),
            display_name: "Operator B".to_owned(),
            password_hash: hash_password(&secret_string(&op_b_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("op_b");

    let worker = store
        .create_user(NewUser {
            username: "worker-svc".to_owned(),
            display_name: "Worker Service Account".to_owned(),
            password_hash: hash_password(&secret_string(&worker_pw)).expect("hash"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("worker");
    store
        .mark_service_account(worker.id)
        .await
        .expect("mark_service_account");

    let admin_tok = login(&app, "platform-admin", &admin_pw).await;
    let ws_admin_tok = login(&app, "ws-admin-a", &ws_admin_pw).await;
    let op_b_tok = login(&app, "operator-b", &op_b_pw).await;
    let worker_tok = login(&app, "worker-svc", &worker_pw).await;

    // Create Workspace A and Workspace B
    let (st, ws_a) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_tok),
        None,
        Some(json!({ "display_name": "Worker Tenant A", "slug": "worker-tenant-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "ws_a: {ws_a}");
    let ws_a_id = Uuid::parse_str(ws_a["id"].as_str().expect("ws_a id")).expect("uuid");

    let (st, ws_b) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_tok),
        None,
        Some(json!({ "display_name": "Worker Tenant B", "slug": "worker-tenant-b" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "ws_b: {ws_b}");
    let ws_b_id = Uuid::parse_str(ws_b["id"].as_str().expect("ws_b id")).expect("uuid");

    // Assign workspace-only Admin in Workspace A and workspace-only Operator in Workspace B
    let (st, body) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_a_id}/members/{}", ws_admin.id),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["admin"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "assign ws_admin: {body}");

    let (st, body) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_b_id}/members/{}", op_b.id),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "assign op_b: {body}");

    // Verify worker service account has worker:execute, is NOT platform_admin, and cannot access /api/users
    let (st, me_worker) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&worker_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "me worker: {me_worker}");
    assert_eq!(me_worker["is_platform_admin"], json!(false));
    let worker_perms: Vec<&str> = me_worker["permissions"]
        .as_array()
        .expect("permissions")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        worker_perms.contains(&"worker:execute"),
        "worker perms: {worker_perms:?}"
    );

    let (st, _) = send_json(
        &app,
        Method::GET,
        "/api/users",
        Some(&worker_tok),
        None,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "worker must not access /api/users"
    );

    // Verify Operator in Workspace B does NOT have worker:execute, and Workspace-only Admin in Workspace A does NOT have worker:execute
    let (st, me_op_b) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&op_b_tok),
        Some(&ws_b_id.to_string()),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let op_b_perms: Vec<&str> = me_op_b["permissions"]
        .as_array()
        .expect("permissions")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(op_b_perms.contains(&"runs:execute"));
    assert!(!op_b_perms.contains(&"worker:execute"));

    let (st, me_ws_admin) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&ws_admin_tok),
        Some(&ws_a_id.to_string()),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ws_admin_perms: Vec<&str> = me_ws_admin["permissions"]
        .as_array()
        .expect("permissions")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(ws_admin_perms.contains(&"runs:execute"));
    assert!(!ws_admin_perms.contains(&"worker:execute"));

    // Create a connection and discovery job in Workspace A
    let (st, conn_a) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(&ws_a_id.to_string()),
        Some(json!({
            "name": "ws-a-backup",
            "kind": "postgres"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "conn_a: {conn_a}");
    let conn_a_id = conn_a["id"].as_str().expect("conn_a_id").to_owned();

    let (st, disc_a) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_a_id}/discover"),
        Some(&admin_tok),
        Some(&ws_a_id.to_string()),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED, "disc_a: {disc_a}");
    let job_a_id = disc_a["id"].as_str().expect("job_a_id").to_owned();

    // All 14 /api/worker/* endpoints MUST return 403 for both Workspace B Operator AND Workspace A Admin
    let fake_id = Uuid::new_v4();
    let worker_requests: Vec<(String, Value)> = vec![
        (
            "/api/worker/work/lease".to_owned(),
            json!({ "worker_id": "attacker" }),
        ),
        (
            "/api/worker/lease".to_owned(),
            json!({ "worker_id": "attacker" }),
        ),
        (
            format!("/api/worker/partitions/{fake_id}/logs"),
            json!({ "worker_id": "attacker", "entries": [] }),
        ),
        (
            format!("/api/worker/partitions/{fake_id}/heartbeat"),
            json!({ "worker_id": "attacker" }),
        ),
        (
            format!("/api/worker/partitions/{fake_id}/complete"),
            json!({
                "worker_id": "attacker",
                "write_manifest": {
                    "partition_id": "p0",
                    "rows_in": 0,
                    "rows_out": 0,
                    "bytes_written": 0,
                    "artifact_ids": []
                }
            }),
        ),
        (
            format!("/api/worker/partitions/{fake_id}/fail"),
            json!({ "worker_id": "attacker", "error_kind": "data", "error_detail": "x", "retryable": false }),
        ),
        (
            "/api/worker/discovery/lease".to_owned(),
            json!({ "worker_id": "attacker" }),
        ),
        (
            format!("/api/worker/discovery/{job_a_id}/heartbeat"),
            json!({ "worker_id": "attacker" }),
        ),
        (
            format!("/api/worker/discovery/{job_a_id}/complete"),
            json!({
                "worker_id": "attacker",
                "snapshot_key": "k",
                "tables": [],
                "suggestions": []
            }),
        ),
        (
            format!("/api/worker/discovery/{job_a_id}/fail"),
            json!({ "worker_id": "attacker", "error_detail": "poisoned" }),
        ),
        (
            "/api/worker/probes/lease".to_owned(),
            json!({ "worker_id": "attacker" }),
        ),
        (
            format!("/api/worker/probes/{fake_id}/progress"),
            json!({ "worker_id": "attacker", "steps": [] }),
        ),
        (
            format!("/api/worker/probes/{fake_id}/complete"),
            json!({ "worker_id": "attacker", "steps": [], "total_latency_ms": 1 }),
        ),
        (
            format!("/api/worker/probes/{fake_id}/fail"),
            json!({ "worker_id": "attacker", "error_detail": "x" }),
        ),
    ];
    assert_eq!(worker_requests.len(), 14);

    for (path, payload) in &worker_requests {
        let (st, body) = send_json(
            &app,
            Method::POST,
            path,
            Some(&op_b_tok),
            Some(&ws_b_id.to_string()),
            Some(payload.clone()),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "op_b on {path} should be 403, got {st}: {body}"
        );

        let (st, body) = send_json(
            &app,
            Method::POST,
            path,
            Some(&ws_admin_tok),
            Some(&ws_a_id.to_string()),
            Some(payload.clone()),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "ws_admin on {path} should be 403, got {st}: {body}"
        );
    }

    // Drain any prior events before testing worker realtime event routing
    while rx.try_recv().is_ok() {}

    // Bootstrapped worker service account (whose own workspace_id is DEFAULT_WORKSPACE_ID)
    // leases Workspace A's discovery job and fails it; events MUST be published to ws_a_id.
    let (st, leased) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&worker_tok),
        None,
        Some(json!({ "worker_id": "fleet-worker-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "worker lease: {leased}");
    assert_eq!(leased["kind"], "discovery");
    assert_eq!(leased["lease"]["job"]["id"], job_a_id);

    let (st, failed) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{job_a_id}/fail"),
        Some(&worker_tok),
        None,
        Some(json!({
            "worker_id": "fleet-worker-1",
            "error_detail": "simulated worker error"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "worker fail: {failed}");

    let mut saw_ws_a_event = false;
    while let Ok(env) = rx.try_recv() {
        assert_ne!(
            env.event.workspace_id,
            Some(DEFAULT_WORKSPACE_ID),
            "worker event must not leak to default workspace: {env:?}"
        );
        if env.event.workspace_id == Some(ws_a_id) {
            saw_ws_a_event = true;
        }
    }
    assert!(
        saw_ws_a_event,
        "expected discovery worker events routed to ws_a_id"
    );

    // Verify worker:execute cannot be granted via custom roles, OAuth2 apps, or workspace-pinned PATs
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_tok),
        None,
        Some(json!({
            "name": "rogue-worker-role",
            "description": "attempt to grant worker:execute",
            "permissions": ["worker:execute"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "custom role with worker:execute: {body}"
    );

    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/auth/applications",
        Some(&admin_tok),
        None,
        Some(json!({
            "name": "rogue-oauth-app",
            "scopes": ["worker:execute"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "oauth app with worker:execute: {body}"
    );

    // User permission override granting worker:execute is rejected
    let (st, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", op_b.id),
        Some(&admin_tok),
        None,
        Some(json!({
            "permission_overrides": [{
                "permission": "worker:execute",
                "effect": "grant",
                "reason": "must be rejected"
            }]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "permission override with worker:execute: {body}"
    );

    // Workspace-pinned PAT with explicit worker:execute scope is rejected
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_tok),
        None,
        Some(json!({
            "name": "pinned-worker-pat",
            "expires_in_days": 7,
            "workspace_id": ws_a_id,
            "scopes": ["worker:execute"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "pinned PAT with worker:execute: {body}"
    );

    // Workspace-pinned unscoped PAT for platform admin MUST NOT inherit worker:execute
    let (st, pinned_pat) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_tok),
        None,
        Some(json!({
            "name": "pinned-unscoped-pat",
            "expires_in_days": 7,
            "workspace_id": ws_a_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "pinned unscoped PAT: {pinned_pat}");
    let pinned_tok = pinned_pat["access_token"].as_str().expect("pinned token");
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(pinned_tok),
        Some(&ws_a_id.to_string()),
        Some(json!({ "worker_id": "pinned-attempt" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "pinned PAT must not call /api/worker/*: {body}"
    );

    // Unpinned scoped PAT with scopes: ["worker:execute"] succeeds; scopes: ["catalog:read"] gets 403
    let (st, scoped_worker_pat) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_tok),
        None,
        Some(json!({
            "name": "scoped-worker-pat",
            "expires_in_days": 7,
            "scopes": ["worker:execute"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "scoped worker PAT: {scoped_worker_pat}"
    );
    let scoped_worker_tok = scoped_worker_pat["access_token"]
        .as_str()
        .expect("scoped worker token");
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(scoped_worker_tok),
        None,
        Some(json!({ "worker_id": "scoped-worker" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "scoped worker:execute PAT should succeed: {body}"
    );

    let (st, scoped_read_pat) = send_json(
        &app,
        Method::POST,
        "/api/auth/tokens",
        Some(&admin_tok),
        None,
        Some(json!({
            "name": "scoped-read-pat",
            "expires_in_days": 7,
            "scopes": ["catalog:read"]
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "scoped read PAT: {scoped_read_pat}"
    );
    let scoped_read_tok = scoped_read_pat["access_token"]
        .as_str()
        .expect("scoped read token");
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(scoped_read_tok),
        None,
        Some(json!({ "worker_id": "scoped-read" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "scoped catalog:read PAT should get 403: {body}"
    );
}

struct WorkspacePipelineResources {
    ws_id: String,
    conn_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
    tag_id: Uuid,
    pipeline_id: Uuid,
}

async fn provision_workspace_pipeline_resources(
    app: &Router,
    store: &Arc<InMemoryStore>,
    admin_token: &str,
    approver_token: &str,
    slug: &str,
    display_name: &str,
    approver_user_id: Uuid,
) -> WorkspacePipelineResources {
    let (status, ws) = send_json(
        app,
        Method::POST,
        "/api/workspaces",
        Some(admin_token),
        None,
        Some(json!({ "slug": slug, "display_name": display_name })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create workspace {slug}: {ws}");
    let ws_id = ws["id"].as_str().expect("ws id").to_owned();

    let (status, body) = send_json(
        app,
        Method::PUT,
        &format!("/api/workspaces/{ws_id}/members/{approver_user_id}"),
        Some(admin_token),
        None,
        Some(json!({ "roles": ["approver"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "grant approver in {slug}: {body}");

    let (status, conn) = send_json(
        app,
        Method::POST,
        "/api/connections",
        Some(admin_token),
        Some(&ws_id),
        Some(json!({
            "name": format!("{slug}-src"),
            "kind": "postgres",
            "config": { "host": "db.synthetic.example", "port": 5432, "database": "app" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create conn {slug}: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    store
        .register_snapshot(
            conn_id,
            format!("snap-{slug}-v1"),
            None,
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Orders".to_owned(),
                estimated_rows: Some(100),
                estimated_bytes: Some(4096),
                primary_key: vec!["order_id".to_owned()],
                foreign_keys: vec![],
                description: None,
                columns: vec![CatalogColumnDto {
                    id: Uuid::new_v4(),
                    ordinal: 0,
                    name: "order_id".to_owned(),
                    logical_type: "int64".to_owned(),
                    native_type: "bigint".to_owned(),
                    nullable: false,
                    is_primary_key: true,
                    unsupported_reason: None,
                    classification_label: Some("public".to_owned()),
                    description: None,
                }],
            }],
        )
        .await
        .expect("register snapshot");

    let (status, sink) = send_json(
        app,
        Method::POST,
        "/api/sinks",
        Some(admin_token),
        Some(&ws_id),
        Some(json!({
            "name": format!("{slug}-sink"),
            "kind": "clickhouse",
            "config": { "endpoint": "http://clickhouse.synthetic.example:8123", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink {slug}: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (status, pol) = send_json(
        app,
        Method::POST,
        "/api/policies",
        Some(admin_token),
        Some(&ws_id),
        Some(json!({
            "name": format!("{slug}-policy"),
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": PolicyEnvironment::ProdAnalytics,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy {slug}: {pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    let policy_def = PolicyDefinition {
        tables: vec![PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: "Orders".to_owned(),
            mode: TableMode::default(),
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![PolicyColumnRule {
                column: "order_id".to_owned(),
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
            }],
            rows: vec![],
            where_filter: None,
        }],
        subsetting: None,
        virtual_foreign_keys: vec![],
    };
    let (status, ver) = send_json(
        app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(admin_token),
        Some(&ws_id),
        Some(json!({ "definition": policy_def })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create version {slug}: {ver}");

    let (status, sub) = send_json(
        app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(admin_token),
        Some(&ws_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "submit version {slug}: {sub}");

    let (status, appr) = send_json(
        app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(approver_token),
        Some(&ws_id),
        Some(json!({ "comment": "approved" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "approve version {slug}: {appr}");

    let (status, tag) = send_json(
        app,
        Method::POST,
        "/api/pipeline-tags",
        Some(admin_token),
        Some(&ws_id),
        Some(json!({ "name": format!("{slug}-tag"), "color": "blue" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create tag {slug}: {tag}");
    let tag_id: Uuid = serde_json::from_value(tag["id"].clone()).expect("tag id");

    let prefix = format!("{}_", slug.replace('-', "_"));
    let (status, pipe) = send_json(
        app,
        Method::POST,
        "/api/pipelines",
        Some(admin_token),
        Some(&ws_id),
        Some(json!({
            "name": format!("{slug}-pipe"),
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "destination_table_prefix": prefix,
            "tag_ids": [tag_id]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create pipe {slug}: {pipe}");
    let pipeline_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("pipeline id");

    WorkspacePipelineResources {
        ws_id,
        conn_id,
        sink_id,
        policy_id,
        tag_id,
        pipeline_id,
    }
}

#[tokio::test]
async fn pipeline_lifecycle_api_enforces_workspace_ownership() {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let approver_pw = format!("Pw-{}!", Uuid::new_v4());
    let op_b_pw = format!("Pw-{}!", Uuid::new_v4());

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
            username: "approver".to_owned(),
            display_name: "Approver".to_owned(),
            password_hash: hash_password(&secret_string(&approver_pw)).expect("hash"),
            roles: vec![Role::Approver],
        })
        .await
        .expect("insert approver");
    let op_b = store
        .create_user(NewUser {
            username: "op_b".to_owned(),
            display_name: "Workspace B Operator".to_owned(),
            password_hash: hash_password(&secret_string(&op_b_pw)).expect("hash"),
            roles: vec![Role::Viewer],
        })
        .await
        .expect("insert op_b");

    let store_dyn: Arc<dyn MetadataStore> = Arc::clone(&store) as Arc<dyn MetadataStore>;
    let app = build_router(AppState::new(store_dyn).with_events(EventHub::new()));
    let admin_tok = login(&app, "admin", &admin_pw).await;
    let approver_tok = login(&app, "approver", &approver_pw).await;
    let op_b_tok = login(&app, "op_b", &op_b_pw).await;

    let ws_a = provision_workspace_pipeline_resources(
        &app,
        &store,
        &admin_tok,
        &approver_tok,
        "ws-a",
        "Workspace A",
        approver.id,
    )
    .await;
    let ws_b = provision_workspace_pipeline_resources(
        &app,
        &store,
        &admin_tok,
        &approver_tok,
        "ws-b",
        "Workspace B",
        approver.id,
    )
    .await;

    // Grant op_b Operator role ONLY in ws-b.
    let (status, body) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{}/members/{}", ws_b.ws_id, op_b.id),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "grant op_b in ws-b: {body}");

    // 1. Export ws-a pipeline as ws-b operator -> 404 (same-workspace admin -> 200).
    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{}/export", ws_a.pipeline_id),
        Some(&op_b_tok),
        Some("ws-b"),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "cross-workspace export must return 404: {body}"
    );
    let (status, export_a) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{}/export", ws_a.pipeline_id),
        Some(&admin_tok),
        Some("ws-a"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "same-workspace export: {export_a}");
    let (status, export_b) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{}/export", ws_b.pipeline_id),
        Some(&op_b_tok),
        Some("ws-b"),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "ws-b export own pipeline: {export_b}"
    );

    // 2. Clone ws-a pipeline as ws-b operator -> 404.
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", ws_a.pipeline_id),
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({
            "name": "marker-clone",
            "destination_table_prefix": "clone_"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "cross-workspace clone must return 404: {body}"
    );

    // 3. Overwrite ws-a pipeline via import update as ws-b operator -> 404, ws-a unchanged.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/pipelines/import",
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({
            "mode": "update",
            "target_pipeline_id": ws_a.pipeline_id,
            "export": export_b,
            "overrides": { "name": "hijacked-ws-a" }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "cross-workspace import update must return 404: {body}"
    );
    let (status, pipe_a_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{}", ws_a.pipeline_id),
        Some(&admin_tok),
        Some("ws-a"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pipe_a_after["name"], "ws-a-pipe");

    // 4. Import create in ws-b bound to ws-a resources -> 422; bound to ws-b resources + ws-a tag -> 404.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/pipelines/import",
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({
            "mode": "create",
            "export": export_a,
            "overrides": { "name": "ws-b-foreign-import" }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "cross-workspace import create bindings must return 422: {body}"
    );
    let mut export_b_for_tag_test = export_b.clone();
    export_b_for_tag_test["pipeline"]["destination_table_prefix"] = json!("wsb_ft_");
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/pipelines/import",
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({
            "mode": "create",
            "export": export_b_for_tag_test,
            "overrides": {
                "name": "ws-b-foreign-tag-import",
                "tag_ids": [ws_a.tag_id]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "cross-workspace import create tag must return 404: {body}"
    );

    // 5. PATCH ws-b pipeline to rebind to ws-a connection/sink/policy -> 422; foreign tag -> 404.
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/pipelines/{}", ws_b.pipeline_id),
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({
            "connection_id": ws_a.conn_id,
            "sink_id": ws_a.sink_id,
            "policy_id": ws_a.policy_id,
            "policy_version": 1
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "PATCH rebind to ws-a resources must return 422: {body}"
    );
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/pipelines/{}", ws_b.pipeline_id),
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({ "tag_ids": [ws_a.tag_id] })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "PATCH with ws-a tag must return 404: {body}"
    );

    // 6. POST /api/pipelines in ws-b with ws-a tag -> 404, and with ws-a bindings -> 422.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({
            "name": "ws-b-create-foreign-tag",
            "connection_id": ws_b.conn_id,
            "sink_id": ws_b.sink_id,
            "policy_id": ws_b.policy_id,
            "policy_version": 1,
            "target_mode": "lake",
            "destination_table_prefix": "ft_",
            "tag_ids": [ws_a.tag_id]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "POST pipeline with ws-a tag must return 404: {body}"
    );

    // 7. Same-workspace clone and per-workspace name uniqueness (ws-b can reuse ws-a's name).
    let (status, cloned_b) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", ws_b.pipeline_id),
        Some(&op_b_tok),
        Some("ws-b"),
        Some(json!({
            "name": "ws-a-pipe",
            "destination_table_prefix": "wsb_clone_"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "same-workspace clone reusing ws-a pipeline name must succeed: {cloned_b}"
    );
    assert_eq!(cloned_b["name"], "ws-a-pipe");
}

#[tokio::test]
async fn non_default_workspace_user_login_oidc_and_password_change_return_scoped_profile() {
    use std::collections::HashMap;
    use std::ffi::OsString;
    use std::sync::Mutex;

    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
    use axum::extract::{Query, State};
    use axum::routing::{get, post};
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde::Deserialize;
    use unbak_server::{OIDC_TX_COOKIE_NAME, OidcConfig, OidcEnvInput, OidcRuntime};

    #[derive(Clone)]
    struct MiniIdp {
        issuer: String,
        client_id: String,
        keypair: Arc<EcdsaKeyPair>,
        kid: String,
        jwk_x: String,
        jwk_y: String,
        codes: Arc<Mutex<HashMap<String, (String, String)>>>,
    }

    #[derive(Deserialize)]
    struct AuthQuery {
        state: String,
        nonce: String,
    }

    async fn discovery(State(s): State<MiniIdp>) -> axum::Json<Value> {
        axum::Json(json!({
            "issuer": s.issuer,
            "authorization_endpoint": format!("{}/authorize", s.issuer),
            "token_endpoint": format!("{}/token", s.issuer),
            "jwks_uri": format!("{}/jwks", s.issuer),
        }))
    }

    async fn jwks(State(s): State<MiniIdp>) -> axum::Json<Value> {
        axum::Json(json!({
            "keys": [{
                "kty": "EC",
                "crv": "P-256",
                "use": "sig",
                "alg": "ES256",
                "kid": s.kid,
                "x": s.jwk_x,
                "y": s.jwk_y,
            }]
        }))
    }

    async fn authorize(State(s): State<MiniIdp>, Query(q): Query<AuthQuery>) -> axum::Json<Value> {
        let code = format!("code-{}", Uuid::new_v4());
        s.codes
            .lock()
            .expect("lock")
            .insert(code.clone(), (q.nonce, q.state.clone()));
        axum::Json(json!({ "code": code, "state": q.state }))
    }

    async fn token(State(s): State<MiniIdp>, body: String) -> axum::Json<Value> {
        let code = reqwest::Url::parse(&format!("http://localhost/?{body}"))
            .expect("parse form")
            .query_pairs()
            .find(|(k, _)| k == "code")
            .map(|(_, v)| v.into_owned())
            .expect("code param");
        let (nonce, _) = s.codes.lock().expect("lock").remove(&code).expect("code");
        let now = Timestamp::now().as_second();
        let header = json!({ "alg": "ES256", "typ": "JWT", "kid": s.kid });
        let claims = json!({
            "iss": s.issuer,
            "sub": "oidc-tenant-only-sub",
            "aud": s.client_id,
            "exp": now + 3600,
            "iat": now,
            "nonce": nonce,
            "email": "oidc.tenant@example.test",
            "name": "OIDC Tenant User",
            "groups": ["corp-viewers"],
        });
        let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).expect("h"));
        let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).expect("p"));
        let signing = format!("{h}.{p}");
        let rng = SystemRandom::new();
        let sig = s.keypair.sign(&rng, signing.as_bytes()).expect("sign");
        let id_token = format!("{signing}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()));
        axum::Json(json!({
            "access_token": "mock-idp-access",
            "token_type": "Bearer",
            "expires_in": 3600,
            "id_token": id_token,
        }))
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind idp");
    let addr = listener.local_addr().expect("addr");
    let issuer = format!("http://{addr}");
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).expect("key");
    let keypair =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref()).expect("load");
    let pub_bytes = keypair.public_key().as_ref();
    let jwk_x = URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]);
    let jwk_y = URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]);
    let idp = MiniIdp {
        issuer: issuer.clone(),
        client_id: "unbak-ws-test-client".to_owned(),
        keypair: Arc::new(keypair),
        kid: "ws-test-kid".to_owned(),
        jwk_x,
        jwk_y,
        codes: Arc::new(Mutex::new(HashMap::new())),
    };
    let idp_router = Router::new()
        .route("/.well-known/openid-configuration", get(discovery))
        .route("/jwks", get(jwks))
        .route("/authorize", get(authorize))
        .route("/token", post(token))
        .with_state(idp);
    tokio::spawn(async move {
        let _ = axum::serve(listener, idp_router).await;
    });

    let oidc_env = OidcEnvInput {
        enabled: Some(OsString::from("true")),
        issuer_url: Some(OsString::from(&issuer)),
        client_id: Some(OsString::from("unbak-ws-test-client")),
        client_secret: Some(OsString::from("ws-test-secret")),
        redirect_url: Some(OsString::from(
            "http://127.0.0.1:8080/api/auth/oidc/callback",
        )),
        scopes: Some(OsString::from("openid profile email groups")),
        groups_claim: Some(OsString::from("groups")),
        role_mapping_json: Some(OsString::from(r#"{"viewer":["corp-viewers"]}"#)),
        cookie_secure: Some(OsString::from("false")),
        legacy_cookie_secure: None,
        session_ttl_hours: Some(OsString::from("8")),
        legacy_session_ttl_hours: None,
        require_sso_auth: Some(OsString::from("false")),
    };
    let oidc_cfg = OidcConfig::from_env_input(&oidc_env)
        .expect("oidc cfg")
        .expect("enabled");
    let oidc = Arc::new(OidcRuntime::new(oidc_cfg).expect("oidc runtime"));

    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    let tenant_pw = format!("Pw-{}!", Uuid::new_v4());
    let no_ws_pw = format!("Pw-{}!", Uuid::new_v4());

    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Platform Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("admin");
    let tenant_user = store
        .create_user(NewUser {
            username: "tenant.only".to_owned(),
            display_name: "Tenant Only".to_owned(),
            password_hash: hash_password(&secret_string(&tenant_pw)).expect("hash"),
            roles: vec![],
        })
        .await
        .expect("tenant_user");
    store
        .create_user(NewUser {
            username: "zero.ws".to_owned(),
            display_name: "Zero Workspaces".to_owned(),
            password_hash: hash_password(&secret_string(&no_ws_pw)).expect("hash"),
            roles: vec![],
        })
        .await
        .expect("zero_ws");

    let state = AppState::new(store.clone())
        .with_events(EventHub::new())
        .with_oidc(oidc);
    let app = build_router(state);
    let admin_tok = login(&app, "admin", &admin_pw).await;

    // Create non-default workspace and grant tenant.only the operator role there only.
    let (st, ws_body) = send_json(
        &app,
        Method::POST,
        "/api/workspaces",
        Some(&admin_tok),
        None,
        Some(json!({
            "slug": "ws-isolated",
            "display_name": "Isolated Tenant",
            "description": "Non-default tenant workspace"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create workspace: {ws_body}");
    let ws_id = ws_body["id"].as_str().expect("ws id").to_owned();

    let (st, bind_body) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_id}/members/{}", tenant_user.id),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bind tenant_user: {bind_body}");

    // 1. Local login resolves ws-isolated and returns workspace-scoped roles & permissions.
    let (st, login_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        None,
        Some(json!({ "username": "tenant.only", "password": tenant_pw })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "tenant login: {login_body}");
    assert_eq!(
        login_body["user"]["active_workspace_id"].as_str(),
        Some(ws_id.as_str())
    );
    let login_roles: Vec<&str> = login_body["user"]["roles"]
        .as_array()
        .expect("roles")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(login_roles, vec!["operator"]);
    let login_perms: Vec<&str> = login_body["user"]["permissions"]
        .as_array()
        .expect("permissions")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(login_perms.contains(&"pipelines:manage"));
    assert!(!login_perms.contains(&"users:manage"));
    let tenant_tok = login_body["access_token"]
        .as_str()
        .expect("token")
        .to_owned();

    // 2. Password change preserves active_workspace_id and workspace-scoped roles/permissions.
    let rotated_pw = format!("Rotated-{}!", Uuid::new_v4());
    let (st, cp_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/change-password",
        Some(&tenant_tok),
        Some(&ws_id),
        Some(json!({
            "current_password": tenant_pw,
            "new_password": rotated_pw,
            "revoke_api_tokens": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "change-password: {cp_body}");
    assert_eq!(
        cp_body["user"]["active_workspace_id"].as_str(),
        Some(ws_id.as_str())
    );
    let cp_roles: Vec<&str> = cp_body["user"]["roles"]
        .as_array()
        .expect("roles")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(cp_roles, vec!["operator"]);
    let cp_perms: Vec<&str> = cp_body["user"]["permissions"]
        .as_array()
        .expect("permissions")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(cp_perms.contains(&"pipelines:manage"));
    assert!(!cp_perms.contains(&"users:manage"));

    // 3. User with zero accessible workspaces receives active_workspace_id: null and empty permissions.
    let (st, zero_login) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        None,
        Some(json!({ "username": "zero.ws", "password": no_ws_pw })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "zero.ws login: {zero_login}");
    assert!(zero_login["user"]["active_workspace_id"].is_null());
    assert!(
        zero_login["user"]["permissions"]
            .as_array()
            .expect("perms")
            .is_empty()
    );

    // 4. OIDC callback resolves non-default workspace and scoped roles after default membership is removed.
    let run_oidc_login = || async {
        let auth_resp = app
            .clone()
            .oneshot(
                Request::get("/api/auth/oidc/authorize")
                    .body(Body::empty())
                    .expect("auth req"),
            )
            .await
            .expect("auth resp");
        assert_eq!(auth_resp.status(), StatusCode::FOUND);
        let set_cookie = auth_resp
            .headers()
            .get(header::SET_COOKIE)
            .expect("cookie")
            .to_str()
            .expect("utf8")
            .split(';')
            .next()
            .expect("pair")
            .to_owned();
        assert!(set_cookie.starts_with(&format!("{OIDC_TX_COOKIE_NAME}=")));
        let location = auth_resp
            .headers()
            .get(header::LOCATION)
            .expect("loc")
            .to_str()
            .expect("utf8")
            .to_owned();
        let idp_json: Value = reqwest::get(&location)
            .await
            .expect("idp auth")
            .json()
            .await
            .expect("idp json");
        let code = idp_json["code"].as_str().expect("code");
        let st_param = idp_json["state"].as_str().expect("state");

        let cb_resp = app
            .clone()
            .oneshot(
                Request::get(format!(
                    "/api/auth/oidc/callback?code={code}&state={st_param}"
                ))
                .header(header::COOKIE, &set_cookie)
                .body(Body::empty())
                .expect("cb req"),
            )
            .await
            .expect("cb resp");
        assert_eq!(cb_resp.status(), StatusCode::FOUND);
        let cb_loc = cb_resp
            .headers()
            .get(header::LOCATION)
            .expect("cb loc")
            .to_str()
            .expect("utf8");
        let parsed = reqwest::Url::parse(&format!("https://console.invalid{cb_loc}")).expect("url");
        let ex_code = parsed
            .query_pairs()
            .find(|(k, _)| k == "code")
            .map(|(_, v)| v.into_owned())
            .expect("exchange code");

        let (ex_st, ex_body) = send_json(
            &app,
            Method::POST,
            "/api/auth/oidc/exchange",
            None,
            None,
            Some(json!({ "code": ex_code })),
        )
        .await;
        assert_eq!(ex_st, StatusCode::OK, "oidc exchange: {ex_body}");
        ex_body
    };

    // First OIDC login provisions the user.
    let first_oidc = run_oidc_login().await;
    let oidc_user_id = first_oidc["user"]["id"].as_str().expect("oidc user id");

    // Remove the OIDC user from Default Workspace and grant `approver` only in ws-isolated.
    let (st, del_body) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/workspaces/{DEFAULT_WORKSPACE_ID}/members/{oidc_user_id}"),
        Some(&admin_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "remove default member: {del_body}");

    let (st, bind_oidc) = send_json(
        &app,
        Method::PUT,
        &format!("/api/workspaces/{ws_id}/members/{oidc_user_id}"),
        Some(&admin_tok),
        None,
        Some(json!({ "roles": ["approver"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bind oidc member: {bind_oidc}");

    // Second OIDC login must resolve ws-isolated with approver role & policies:approve permission.
    let second_oidc = run_oidc_login().await;
    assert_eq!(
        second_oidc["user"]["active_workspace_id"].as_str(),
        Some(ws_id.as_str())
    );
    let oidc_roles: Vec<&str> = second_oidc["user"]["roles"]
        .as_array()
        .expect("oidc roles")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(oidc_roles, vec!["approver"]);
    let oidc_perms: Vec<&str> = second_oidc["user"]["permissions"]
        .as_array()
        .expect("oidc perms")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(oidc_perms.contains(&"policies:approve"));
}

#[tokio::test]
async fn list_workspaces_and_logout_succeed_with_revoked_or_archived_workspace_header() {
    let fx = setup_fixture().await;

    // Create two non-default workspaces: ws-revoked and ws-backup.
    let (st, ws_revoked) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "ws-revoked",
            "display_name": "Revoked Workspace",
            "description": "Will revoke alice"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let ws_revoked_id = ws_revoked["id"].as_str().expect("id").to_owned();

    let (st, ws_backup) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "ws-backup",
            "display_name": "Backup Workspace",
            "description": "Fallback workspace"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let ws_backup_id = ws_backup["id"].as_str().expect("id").to_owned();

    // Remove alice from default workspace and add her to ws-revoked and ws-backup.
    let (st, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!(
            "/api/workspaces/{DEFAULT_WORKSPACE_ID}/members/{}",
            fx.alice_id
        ),
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    for ws_id in [&ws_revoked_id, &ws_backup_id] {
        let (st, body) = send_json(
            &fx.app,
            Method::PUT,
            &format!("/api/workspaces/{ws_id}/members/{}", fx.alice_id),
            Some(&fx.admin_token),
            None,
            Some(json!({ "roles": ["viewer"] })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "add alice to {ws_id}: {body}");
    }

    // Revoke alice's membership in ws-revoked.
    let (st, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/workspaces/{ws_revoked_id}/members/{}", fx.alice_id),
        Some(&fx.admin_token),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Tenant-scoped endpoint with revoked X-Unbak-Workspace must still fail closed with 403.
    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&fx.alice_token),
        Some(&ws_revoked_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // GET /api/workspaces with revoked X-Unbak-Workspace must succeed with 200 and list ws-backup.
    let (st, list_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/workspaces",
        Some(&fx.alice_token),
        Some(&ws_revoked_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "list_workspaces failed: {list_body}");
    let ws_ids: Vec<&str> = list_body
        .as_array()
        .expect("array")
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    assert_eq!(ws_ids, vec![ws_backup_id.as_str()]);

    // Archive ws-backup so alice now has zero accessible workspaces.
    let (st, archive_body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/workspaces/{ws_backup_id}"),
        Some(&fx.admin_token),
        None,
        Some(json!({ "status": "archived" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "archive failed: {archive_body}");

    // GET /api/workspaces with archived X-Unbak-Workspace returns 200 with empty list.
    let (st, empty_list) = send_json(
        &fx.app,
        Method::GET,
        "/api/workspaces",
        Some(&fx.alice_token),
        Some(&ws_backup_id),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "list_workspaces archived: {empty_list}");
    assert!(empty_list.as_array().expect("array").is_empty());

    // POST /api/auth/logout with archived X-Unbak-Workspace returns 200 and revokes the token.
    let (st, logout_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/auth/logout",
        Some(&fx.alice_token),
        Some(&ws_backup_id),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "logout with archived header: {logout_body}"
    );

    // Token is now revoked.
    let (st, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/workspaces",
        Some(&fx.alice_token),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn group_only_oidc_user_retains_explicit_default_workspace_membership() {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("Pw-{}!", Uuid::new_v4());
    store
        .create_user(NewUser {
            username: "oidc_group_admin".to_owned(),
            display_name: "OIDC Group Admin".to_owned(),
            password_hash: hash_password(&secret_string(&admin_pw)).expect("hash"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("insert admin");
    let store_dyn: Arc<dyn MetadataStore> = Arc::clone(&store) as Arc<dyn MetadataStore>;
    let app = build_router(AppState::new(store_dyn).with_events(EventHub::new()));
    let admin_token = login(&app, "oidc_group_admin", &admin_pw).await;

    // Create a local group mapped to an IdP external_claim (no direct OIDC role mappings).
    let (st, group_body) = send_json(
        &app,
        Method::POST,
        "/api/groups",
        Some(&admin_token),
        None,
        Some(json!({
            "slug": "oidc-group-only",
            "display_name": "OIDC Group Only",
            "description": "Mapped via external_claim",
            "roles": ["viewer"],
            "external_claim": "idp-group-only"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create group: {group_body}");

    let oidc_input = unbak_server::models::OidcUserUpsert {
        issuer: "https://idp.example.invalid".to_owned(),
        subject: "group-only-sub-1".to_owned(),
        preferred_username: Some("group.only.oidc".to_owned()),
        display_name: "Group Only OIDC".to_owned(),
        email: Some("group.only@example.invalid".to_owned()),
        roles: vec![],
        idp_groups: vec!["idp-group-only".to_owned()],
    };

    // Provision the group-only OIDC user (u_roles is empty).
    let provisioned = store
        .upsert_oidc_user(oidc_input.clone())
        .await
        .expect("provision group-only OIDC user");

    // Admin explicitly adds this group-only OIDC user to DEFAULT_WORKSPACE_ID with `operator` role.
    let (st, add_body) = send_json(
        &app,
        Method::PUT,
        &format!(
            "/api/workspaces/{DEFAULT_WORKSPACE_ID}/members/{}",
            provisioned.id
        ),
        Some(&admin_token),
        None,
        Some(json!({ "roles": ["operator"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "add default member: {add_body}");

    // Subsequent OIDC login with empty direct roles must NOT strip the explicit DEFAULT_WORKSPACE_ID membership.
    let re_synced = store
        .upsert_oidc_user(oidc_input)
        .await
        .expect("re-sync group-only OIDC user");
    let resolved = store
        .resolve_workspace_context(&unbak_server::AuthUser::interactive(re_synced), None)
        .await
        .expect("explicit default workspace membership must remain accessible");
    assert_eq!(
        resolved.profile.active_workspace_id,
        Some(DEFAULT_WORKSPACE_ID)
    );
    assert!(
        resolved.profile.roles.iter().any(|r| r == "operator"),
        "explicit default workspace role should be preserved, got {:?}",
        resolved.profile.roles
    );
}

#[tokio::test]
async fn workspace_scoped_admin_omits_platform_only_permissions_while_platform_admin_retains_all() {
    let fx = setup_fixture().await;

    // Platform admin creates Tenant B and assigns Alice (global viewer, is_platform_admin=false)
    // the built-in `admin` role in Tenant B.
    let (status, ws_b) = send_json(
        &fx.app,
        Method::POST,
        "/api/workspaces",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "slug": "tenant-perm-proj",
            "display_name": "Tenant Permission Projection"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create workspace: {ws_b}");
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
        "assign alice workspace admin: {body}"
    );

    // Workspace-scoped admin querying /api/auth/me in Tenant B must have is_platform_admin == false,
    // retain hybrid workspace permissions (keys:manage, notifications:manage), and omit
    // platform-only permissions (users:manage, roles:manage, system:settings_manage, worker:execute).
    let (status, alice_me) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&fx.alice_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "alice /api/auth/me: {alice_me}");
    assert_eq!(alice_me["is_platform_admin"], json!(false));
    let alice_perms: Vec<&str> = alice_me["permissions"]
        .as_array()
        .expect("alice permissions array")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        alice_perms.contains(&"keys:manage"),
        "workspace admin must retain keys:manage: {alice_perms:?}"
    );
    assert!(
        alice_perms.contains(&"notifications:manage"),
        "workspace admin must retain notifications:manage: {alice_perms:?}"
    );
    for forbidden_perm in [
        "users:manage",
        "roles:manage",
        "system:settings_manage",
        "worker:execute",
    ] {
        assert!(
            !alice_perms.contains(&forbidden_perm),
            "workspace-scoped admin must omit platform-only permission `{forbidden_perm}`: {alice_perms:?}"
        );
    }

    // Global platform administrator must retain is_platform_admin == true and all built-in Role::Admin permissions.
    let (status, admin_me) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&fx.admin_token),
        Some(&ws_b_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "admin /api/auth/me: {admin_me}");
    assert_eq!(admin_me["is_platform_admin"], json!(true));
    let admin_perms: Vec<&str> = admin_me["permissions"]
        .as_array()
        .expect("admin permissions array")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    for perm in Role::Admin.default_permissions() {
        assert!(
            admin_perms.contains(&perm.as_str()),
            "global platform admin must retain `{}`: {admin_perms:?}",
            perm.as_str()
        );
    }
}

#[tokio::test]
async fn globally_delegated_user_and_role_managers_retain_global_grants_but_omit_platform_admin_only_permissions()
 {
    let fx = setup_fixture().await;

    // Create a custom role with delegated users:manage + roles:manage + system:settings_manage.
    let (status, role_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/roles",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "name": "delegated_iam_mgr",
            "display_name": "Delegated IAM Manager",
            "description": "Global delegated user and role manager",
            "permissions": ["users:manage", "roles:manage", "system:settings_manage", "catalog:read"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create role: {role_body}");

    let mgr_pw = format!("pw-{}", Uuid::new_v4());
    let (status, user_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/users",
        Some(&fx.admin_token),
        None,
        Some(json!({
            "username": "dana.iam",
            "display_name": "Dana IAM",
            "password": mgr_pw,
            "roles": ["delegated_iam_mgr"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create user: {user_body}");

    let dana_token = login(&fx.app, "dana.iam", &mgr_pw).await;
    let (status, dana_me) = send_json(
        &fx.app,
        Method::GET,
        "/api/auth/me",
        Some(&dana_token),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "dana /api/auth/me: {dana_me}");
    assert_eq!(dana_me["is_platform_admin"], json!(false));
    let dana_perms: Vec<&str> = dana_me["permissions"]
        .as_array()
        .expect("dana permissions array")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        dana_perms.contains(&"users:manage"),
        "globally delegated user manager must retain users:manage: {dana_perms:?}"
    );
    assert!(
        dana_perms.contains(&"roles:manage"),
        "globally delegated role manager must retain roles:manage: {dana_perms:?}"
    );
    assert!(
        !dana_perms.contains(&"system:settings_manage"),
        "non-platform-admin must omit strictly platform-admin system:settings_manage: {dana_perms:?}"
    );
    assert!(
        !dana_perms.contains(&"worker:execute"),
        "non-platform-admin must omit worker:execute: {dana_perms:?}"
    );
}
