//! Integration tests for `GET /api/sinks/{id}/policy-tables`:
//! - Returns HTTP 200 with deduplicated `(policy_id, policy_version)` entries containing only
//!   `policy_id`, `policy_version`, `state`, and `tables` (`schema_name`, `table_name`).
//! - Returns an empty array for a sink with no pipelines and HTTP 404 for unknown sink IDs.
//! - Enforces `Permission::CatalogRead` (401 unauthenticated, 403 when denied, 200 for viewer).
//! - Payload & request-count comparison against `U` calls to `GET /api/policies/{id}/export`
//!   for a shared sink with multi-column policies.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    LoginResponse, Permission, PermissionEffect, PermissionOverride, PolicyExport, PolicyTableRef,
    PolicyVersionState, Role, SinkPolicyTablesEntry,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

async fn send_raw(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Vec<u8>) {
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
    let bytes = axum::body::to_bytes(resp.into_body(), 8 * 1024 * 1024)
        .await
        .expect("read body");
    (status, bytes.to_vec())
}

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, bytes) = send_raw(app, method, uri, token, body).await;
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, json_val)
}

async fn create_and_login(
    app: &Router,
    store: &InMemoryStore,
    username: &str,
    password: &str,
    roles: Vec<Role>,
) -> (Uuid, String) {
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash password");
    let user = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");

    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    (user.id, login.access_token)
}

async fn create_approved_policy_version(
    app: &Router,
    steward_tok: &str,
    approver_tok: &str,
    connection_id: Uuid,
    sink_id: Uuid,
    name: &str,
    tables: Value,
) -> (Uuid, u32) {
    let (st, pol) = send_json(
        app,
        Method::POST,
        "/api/policies",
        Some(steward_tok),
        Some(json!({
            "name": name,
            "description": format!("Synthetic policy {name}"),
            "connection_id": connection_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy {name}: {pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy_id");

    let (st, ver) = send_json(
        app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(steward_tok),
        Some(json!({ "definition": { "tables": tables } })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create version {name}: {ver}");

    let (st, _) = send_json(
        app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(approver_tok),
        Some(json!({ "comment": format!("Approved synthetic policy {name}") })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    (policy_id, 1)
}

async fn create_pipeline(
    app: &Router,
    operator_tok: &str,
    name: &str,
    connection_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
    policy_version: u32,
) -> Uuid {
    let table_prefix = format!("{}_", name.to_ascii_lowercase().replace('-', "_"));
    let (st, pipe) = send_json(
        app,
        Method::POST,
        "/api/pipelines",
        Some(operator_tok),
        Some(json!({
            "name": name,
            "connection_id": connection_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": policy_version,
            "target_mode": "raw",
            "destination_table_prefix": table_prefix
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipeline {name}: {pipe}");
    serde_json::from_value(pipe["id"].clone()).expect("pipeline_id")
}

#[tokio::test]
async fn sink_policy_tables_deduplicates_projects_minimal_fields_and_enforces_rbac() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let op_pw = format!("synth-op-{}!Aa1", Uuid::new_v4());
    let ap_pw = format!("synth-ap-{}!Aa1", Uuid::new_v4());
    let vw_pw = format!("synth-vw-{}!Aa1", Uuid::new_v4());
    let denied_pw = format!("synth-dn-{}!Aa1", Uuid::new_v4());

    let (_, operator_tok) = create_and_login(
        &app,
        &store,
        "operator.spt",
        &op_pw,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let (_, approver_tok) = create_and_login(
        &app,
        &store,
        "approver.spt",
        &ap_pw,
        vec![Role::Approver, Role::Admin],
    )
    .await;
    let (_, viewer_tok) =
        create_and_login(&app, &store, "viewer.spt", &vw_pw, vec![Role::Viewer]).await;
    let (denied_user_id, _) =
        create_and_login(&app, &store, "denied.spt", &denied_pw, vec![Role::Viewer]).await;

    // Deny `catalog:read` on `denied.spt` via admin override to verify RBAC enforcement.
    let (st, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{denied_user_id}"),
        Some(&approver_tok),
        Some(json!({
            "permission_overrides": [
                PermissionOverride {
                    permission: Permission::CatalogRead,
                    effect: PermissionEffect::Deny,
                    reason: "Deny catalog read for RBAC test".to_owned(),
                }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, login_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": "denied.spt", "password": denied_pw })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let denied_tok = serde_json::from_value::<LoginResponse>(login_body)
        .expect("denied login")
        .access_token;

    // Create connection and two sinks.
    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-mssql-spt",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic-spt.bak" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let connection_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("connection_id");

    let (st, sink_a) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-ch-shared",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_shared" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_a_id: Uuid = serde_json::from_value(sink_a["id"].clone()).expect("sink_a_id");

    let (st, sink_b) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-ch-empty",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_empty" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_b_id: Uuid = serde_json::from_value(sink_b["id"].clone()).expect("sink_b_id");

    // Empty sink returns 200 with [].
    let (st, empty_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/sinks/{sink_b_id}/policy-tables"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(empty_val, json!([]));

    // Unknown sink returns 404.
    let missing_sink = Uuid::new_v4();
    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/sinks/{missing_sink}/policy-tables"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Unauthenticated returns 401; user without CatalogRead returns 403.
    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/sinks/{sink_a_id}/policy-tables"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/sinks/{sink_a_id}/policy-tables"),
        Some(&denied_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Create two policies on sink_a and bind 3 pipelines (2 sharing policy_1:v1, 1 on policy_2:v1).
    let (pol1_id, pol1_v1) = create_approved_policy_version(
        &app,
        &operator_tok,
        &approver_tok,
        connection_id,
        sink_a_id,
        "synth-spt-pol-1",
        json!([
            {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [
                    { "column": "PatientId", "action": "keep", "classification": "public" },
                    { "column": "Mrn", "action": "drop", "classification": "phi.direct" }
                ],
                "rows": [
                    { "action": "exclude", "predicate": "Status = 'deleted'" }
                ]
            },
            {
                "schema_name": "billing",
                "table_name": "Claims",
                "columns": [
                    { "column": "ClaimId", "action": "keep", "classification": "public" }
                ],
                "rows": []
            }
        ]),
    )
    .await;

    let (pol2_id, pol2_v1) = create_approved_policy_version(
        &app,
        &operator_tok,
        &approver_tok,
        connection_id,
        sink_a_id,
        "synth-spt-pol-2",
        json!([
            {
                "schema_name": "dbo",
                "table_name": "Encounters",
                "columns": [
                    { "column": "EncounterId", "action": "keep", "classification": "public" }
                ],
                "rows": []
            }
        ]),
    )
    .await;

    // Two pipelines bound to the same (pol1_id, v1) must deduplicate to a single entry.
    create_pipeline(
        &app,
        &operator_tok,
        "pipe-a-1",
        connection_id,
        sink_a_id,
        pol1_id,
        pol1_v1,
    )
    .await;
    create_pipeline(
        &app,
        &operator_tok,
        "pipe-a-2",
        connection_id,
        sink_a_id,
        pol1_id,
        pol1_v1,
    )
    .await;
    create_pipeline(
        &app,
        &operator_tok,
        "pipe-b-1",
        connection_id,
        sink_a_id,
        pol2_id,
        pol2_v1,
    )
    .await;

    let (st, raw_bytes) = send_raw(
        &app,
        Method::GET,
        &format!("/api/sinks/{sink_a_id}/policy-tables"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let raw_json: Value = serde_json::from_slice(&raw_bytes).expect("parse raw json");
    let arr = raw_json.as_array().expect("json array");
    assert_eq!(arr.len(), 2, "must deduplicate shared (policy_id, version)");

    // Verify wire JSON keys strictly contain only the projected fields (no columns, rows, subsetting, approvals).
    for item in arr {
        let obj = item.as_object().expect("entry object");
        let keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        assert_eq!(keys, vec!["policy_id", "policy_version", "state", "tables"]);
        for table in obj["tables"].as_array().expect("tables array") {
            let tobj = table.as_object().expect("table object");
            let tkeys: Vec<&str> = tobj.keys().map(String::as_str).collect();
            assert_eq!(tkeys, vec!["schema_name", "table_name"]);
        }
    }

    let entries: Vec<SinkPolicyTablesEntry> =
        serde_json::from_slice(&raw_bytes).expect("deserialize entries");
    let by_key: BTreeMap<(Uuid, u32), SinkPolicyTablesEntry> = entries
        .into_iter()
        .map(|e| ((e.policy_id, e.policy_version), e))
        .collect();

    assert_eq!(by_key[&(pol1_id, 1)].state, PolicyVersionState::Approved);
    assert_eq!(
        by_key[&(pol1_id, 1)].tables,
        vec![
            PolicyTableRef {
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
            },
            PolicyTableRef {
                schema_name: "billing".to_owned(),
                table_name: "Claims".to_owned(),
            },
        ]
    );
    assert_eq!(by_key[&(pol2_id, 1)].state, PolicyVersionState::Approved);
    assert_eq!(
        by_key[&(pol2_id, 1)].tables,
        vec![PolicyTableRef {
            schema_name: "dbo".to_owned(),
            table_name: "Encounters".to_owned(),
        }]
    );
}

#[tokio::test]
async fn sink_policy_tables_reduces_request_count_and_payload_bytes_vs_policy_exports() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let op_pw = format!("synth-bench-op-{}!Aa1", Uuid::new_v4());
    let ap_pw = format!("synth-bench-ap-{}!Aa1", Uuid::new_v4());
    let (_, operator_tok) = create_and_login(
        &app,
        &store,
        "operator.bench",
        &op_pw,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let (_, approver_tok) = create_and_login(
        &app,
        &store,
        "approver.bench",
        &ap_pw,
        vec![Role::Approver, Role::Admin],
    )
    .await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-mssql-bench",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic-bench.bak" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let connection_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("connection_id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-ch-bench",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_bench" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink_id");

    // Seed U = 6 unique policies on the shared sink, each with T = 4 tables and C = 25 columns.
    const UNIQUE_POLICIES: usize = 6;
    const TABLES_PER_POLICY: usize = 4;
    const COLUMNS_PER_TABLE: usize = 25;

    let mut policy_pairs = Vec::with_capacity(UNIQUE_POLICIES);
    for p_idx in 0..UNIQUE_POLICIES {
        let mut tables_json = Vec::with_capacity(TABLES_PER_POLICY);
        for t_idx in 0..TABLES_PER_POLICY {
            let mut cols_json = Vec::with_capacity(COLUMNS_PER_TABLE);
            for c_idx in 0..COLUMNS_PER_TABLE {
                let (action, classification) = if c_idx.is_multiple_of(3) {
                    ("drop", "phi.direct")
                } else {
                    ("keep", "public")
                };
                cols_json.push(json!({
                    "column": format!("col_{p_idx}_{t_idx}_{c_idx}"),
                    "action": action,
                    "classification": classification
                }));
            }
            tables_json.push(json!({
                "schema_name": format!("schema_{p_idx}"),
                "table_name": format!("table_{t_idx}"),
                "columns": cols_json,
                "rows": [
                    { "action": "exclude", "predicate": "is_deleted = 1" }
                ]
            }));
        }
        let (policy_id, version) = create_approved_policy_version(
            &app,
            &operator_tok,
            &approver_tok,
            connection_id,
            sink_id,
            &format!("synth-bench-pol-{p_idx}"),
            Value::Array(tables_json),
        )
        .await;
        create_pipeline(
            &app,
            &operator_tok,
            &format!("synth-bench-pipe-{p_idx}"),
            connection_id,
            sink_id,
            policy_id,
            version,
        )
        .await;
        policy_pairs.push((policy_id, version));
    }

    // Before: U calls to GET /api/policies/{id}/export?version={v}.
    let mut export_requests = 0usize;
    let mut export_total_bytes = 0usize;
    let mut expected_tables: BTreeMap<(Uuid, u32), Vec<PolicyTableRef>> = BTreeMap::new();
    for &(policy_id, version) in &policy_pairs {
        let (st, bytes) = send_raw(
            &app,
            Method::GET,
            &format!("/api/policies/{policy_id}/export?version={version}"),
            Some(&operator_tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        export_requests += 1;
        export_total_bytes += bytes.len();
        let export: PolicyExport = serde_json::from_slice(&bytes).expect("policy export");
        expected_tables.insert(
            (policy_id, version),
            export
                .version
                .definition
                .tables
                .into_iter()
                .map(|t| PolicyTableRef {
                    schema_name: t.schema_name,
                    table_name: t.table_name,
                })
                .collect(),
        );
    }

    // After: 1 call to GET /api/sinks/{id}/policy-tables.
    let (st, projection_bytes) = send_raw(
        &app,
        Method::GET,
        &format!("/api/sinks/{sink_id}/policy-tables"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let projection_requests = 1usize;
    let projection_total_bytes = projection_bytes.len();

    let entries: Vec<SinkPolicyTablesEntry> =
        serde_json::from_slice(&projection_bytes).expect("projection entries");
    let actual_tables: BTreeMap<(Uuid, u32), Vec<PolicyTableRef>> = entries
        .into_iter()
        .map(|e| ((e.policy_id, e.policy_version), e.tables))
        .collect();

    // Exact functional parity of table lists.
    assert_eq!(actual_tables, expected_tables);

    // Request count drops from U (6) to 1; payload shrinks by >10x.
    eprintln!(
        "sink policy-tables benchmark: before={export_requests} requests / {export_total_bytes} bytes, after={projection_requests} request / {projection_total_bytes} bytes ({:.1}x smaller)",
        export_total_bytes as f64 / projection_total_bytes as f64
    );
    assert_eq!(export_requests, UNIQUE_POLICIES);
    assert_eq!(projection_requests, 1);
    assert!(
        projection_total_bytes * 10 < export_total_bytes,
        "expected >10x payload reduction: projection={projection_total_bytes}B vs exports={export_total_bytes}B ({export_requests} requests -> {projection_requests} request)"
    );
}
