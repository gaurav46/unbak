//! API integration tests for parent-child policy inheritance:
//! - `POST /api/policies/{id}/clone` with `inheritance_mode: "linked_child"`
//! - Depth-1 limit (no grandchild linked_child policies)
//! - Parent-locked sensitivity rules (`locked_for_children: true`) enforced on child versions
//! - Lower-environment guardrails enforced on effective merged child definitions
//! - `GET /api/policies/{id}/inheritance` status, column origins, and delta counts
//! - `POST /api/policies/{id}/sync-parent` staging a new child draft with conflict reporting
//!   and four-eyes approval enforcement while keeping prior approved versions immutable
//! - `POST /api/policies/{id}/detach` preserving resolved definition & version history
//! - Archive guard blocking parent archival while active linked children exist
//! - `POST /api/pipelines/{id}/clone` with `link_to_parent: true` and `parent_policy_update_available`.

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    CatalogColumnDto, CatalogTableDto, LoginResponse, Pipeline, Policy, PolicyColumnOriginKind,
    PolicyInheritanceConflictKind, PolicyInheritanceStatusResponse, PolicyVersion,
    PolicyVersionState, Role, SyncPolicyWithParentResponse,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

struct InheritanceHarness {
    app: Router,
    admin_tok: String,
    steward_tok: String,
    approver_tok: String,
    operator_tok: String,
    conn_id: Uuid,
    sink_id: Uuid,
}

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

async fn create_and_login(
    app: &Router,
    store: &InMemoryStore,
    username: &str,
    roles: Vec<Role>,
) -> String {
    let ephemeral_pass = format!("ephemeral-{}", Uuid::new_v4());
    let pw = secret_string(&ephemeral_pass);
    let hash = hash_password_async(pw).await.expect("hash password");
    store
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
        Some(json!({ "username": username, "password": ephemeral_pass })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    let parsed: LoginResponse = serde_json::from_value(body).expect("LoginResponse");
    parsed.access_token
}

async fn setup_harness() -> InheritanceHarness {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let app = build_router(state);

    let admin_tok = create_and_login(&app, &store, "admin", vec![Role::Admin]).await;
    let steward_tok = create_and_login(&app, &store, "steward", vec![Role::DataSteward]).await;
    let approver_tok = create_and_login(&app, &store, "approver", vec![Role::Approver]).await;
    let operator_tok = create_and_login(&app, &store, "operator", vec![Role::Operator]).await;

    let (status, conn_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "synthetic-clinical-src",
            "kind": "mssql_bak",
            "config": { "path": "/tmp/synthetic.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create conn: {conn_body}");
    let conn_id: Uuid = serde_json::from_value(conn_body["id"].clone()).expect("conn id");

    let (status, sink_body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "lower-env-clickhouse",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "raw" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink: {sink_body}");
    let sink_id: Uuid = serde_json::from_value(sink_body["id"].clone()).expect("sink id");

    store
        .register_snapshot(
            conn_id,
            "synthetic_20261214.bak".to_owned(),
            Some("ClinicalDW".to_owned()),
            Some("00000010:00000020:0001".to_owned()),
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                foreign_keys: Vec::new(),
                estimated_rows: Some(100),
                estimated_bytes: Some(16_384),
                description: None,
                columns: vec![
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 0,
                        name: "patient_id".to_owned(),
                        native_type: "bigint".to_owned(),
                        logical_type: "int64".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 1,
                        name: "ssn".to_owned(),
                        native_type: "nvarchar(16)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 2,
                        name: "email".to_owned(),
                        native_type: "nvarchar(255)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 3,
                        name: "phone_number".to_owned(),
                        native_type: "nvarchar(32)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                ],
            }],
        )
        .await
        .expect("register snapshot");

    InheritanceHarness {
        app,
        admin_tok,
        steward_tok,
        approver_tok,
        operator_tok,
        conn_id,
        sink_id,
    }
}

async fn create_and_approve_parent(h: &InheritanceHarness) -> Policy {
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "Clinical Lakehouse Baseline",
            "description": "Parent baseline policy",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create parent: {body}");
    let parent: Policy = serde_json::from_value(body).expect("parent policy");

    let (status, v1_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        {
                            "column": "patient_id",
                            "classification": "public",
                            "action": "keep"
                        },
                        {
                            "column": "ssn",
                            "classification": "phi.direct",
                            "action": "redact",
                            "locked_for_children": true
                        },
                        {
                            "column": "email",
                            "classification": "phi.direct",
                            "action": "tokenize"
                        }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create parent v1: {v1_body}");

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", parent.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", parent.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved parent v1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    parent
}

#[tokio::test]
async fn linked_child_lifecycle_sync_conflicts_guardrails_and_detach() {
    let h = setup_harness().await;
    let parent = create_and_approve_parent(&h).await;

    // 1. Clone parent as linked_child
    let (status, child_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/clone", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "Clinical Lakehouse - QA Regional",
            "inheritance_mode": "linked_child",
            "copy_rules": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "clone child: {child_body}");
    let child: Policy = serde_json::from_value(child_body).expect("child policy");
    assert_eq!(child.parent_policy_id, Some(parent.id));
    assert_eq!(child.inherited_parent_version, Some(1));
    assert_eq!(
        child.parent_policy_name.as_deref(),
        Some("Clinical Lakehouse Baseline")
    );
    assert_eq!(child.parent_latest_approved_version, Some(1));
    assert_eq!(child.parent_update_available, Some(false));

    // 2. Depth-1 limit: cloning a child as linked_child must fail with 400
    let (status, grandchild_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/clone", child.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "Grandchild Attempt",
            "inheritance_mode": "linked_child",
            "copy_rules": true
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "grandchild must be rejected: {grandchild_err}"
    );

    // 3. Locked parent rule enforcement: overriding locked `ssn` column must fail
    let (status, locked_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", child.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "tokenize" },
                        { "column": "email", "classification": "phi.direct", "action": "tokenize" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "locked parent column override must fail: {locked_err}"
    );

    // 4. Lower-env guardrail enforcement: overriding phi_direct `email` to `keep` must fail
    let (status, guardrail_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", child.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact", "locked_for_children": true },
                        { "column": "email", "classification": "phi.direct", "action": "keep" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "lower_env guardrail must reject keep on phi_direct: {guardrail_err}"
    );

    // 5. Valid child override on unlocked `email` (`hmac_token` -> `redact`)
    let (status, child_v2_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", child.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact", "locked_for_children": true },
                        { "column": "email", "classification": "phi.direct", "action": "redact" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "child v2: {child_v2_body}");
    let child_v2: PolicyVersion = serde_json::from_value(child_v2_body).expect("child v2");
    assert_eq!(child_v2.version, 2);
    assert_eq!(child_v2.inherited_parent_version, Some(1));
    assert_eq!(
        child_v2
            .override_patch
            .as_ref()
            .expect("override_patch")
            .column_overrides
            .len(),
        1
    );
    let original_v2_hash = child_v2.definition_hash.clone();

    // Submit & approve child v2 (four-eyes)
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/submit", child.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/approve", child.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved child v2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 6. Parent creates & approves v2 adding `phone_number` and keeping `email` unlocked
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact", "locked_for_children": true },
                        { "column": "email", "classification": "phi.direct", "action": "tokenize" },
                        { "column": "phone_number", "classification": "phi.direct", "action": "tokenize" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/submit", parent.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/approve", parent.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved parent v2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 7. Check GET /api/policies/{child}/inheritance flags pending update
    let (status, inh_body) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{}/inheritance", child.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get inheritance: {inh_body}");
    let inh: PolicyInheritanceStatusResponse =
        serde_json::from_value(inh_body).expect("inheritance status");
    assert!(inh.parent_update_available);
    assert_eq!(inh.inherited_parent_version, Some(1));
    assert_eq!(inh.parent_latest_approved_version, Some(2));
    assert_eq!(inh.local_override_count, 1);
    assert_eq!(inh.pending_new_parent_rules, 1);

    let ssn_origin = inh
        .column_origins
        .iter()
        .find(|o| o.column == "ssn")
        .expect("ssn origin");
    assert_eq!(ssn_origin.origin, PolicyColumnOriginKind::LockedByParent);

    let email_origin = inh
        .column_origins
        .iter()
        .find(|o| o.column == "email")
        .expect("email origin");
    assert_eq!(email_origin.origin, PolicyColumnOriginKind::Overridden);

    // 8. Sync child with parent v2 -> stages new Draft v3 keeping `email` override & adding `phone_number`
    let (status, sync_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/sync-parent", child.id),
        Some(&h.steward_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "sync parent: {sync_body}");
    let sync_resp: SyncPolicyWithParentResponse =
        serde_json::from_value(sync_body).expect("sync response");
    assert_eq!(sync_resp.from_parent_version, Some(1));
    assert_eq!(sync_resp.to_parent_version, 2);
    assert_eq!(sync_resp.kept_overrides, 1);
    assert_eq!(sync_resp.added_parent_rules, 1);
    assert!(sync_resp.conflicts.is_empty());
    assert_eq!(sync_resp.version.version, 3);
    assert_eq!(sync_resp.version.state, PolicyVersionState::Draft);
    assert_eq!(sync_resp.version.inherited_parent_version, Some(2));
    // While synced v3 is still a Draft, policy.inherited_parent_version stays at 1 and
    // parent_update_available remains true until v3 is approved.
    assert_eq!(sync_resp.policy.inherited_parent_version, Some(1));
    assert_eq!(sync_resp.policy.parent_update_available, Some(true));
    let synced_cols = &sync_resp.version.definition.tables[0].columns;
    assert_eq!(synced_cols.len(), 4);
    assert!(synced_cols.iter().any(|c| c.column == "phone_number"));

    // Prior approved child v2 remains immutable with original definition_hash
    let (status, versions_body) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{}/versions", child.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let versions: Vec<PolicyVersion> = serde_json::from_value(versions_body).expect("versions");
    let old_v2 = versions
        .iter()
        .find(|v| v.version == 2)
        .expect("old v2 in versions list");
    assert_eq!(old_v2.definition_hash, original_v2_hash);
    assert_eq!(old_v2.definition.tables[0].columns.len(), 3);

    // Four-eyes check: steward (author of synced v3) cannot approve own synced draft
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/3/submit", child.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, self_approve_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/3/approve", child.id),
        Some(&h.steward_tok),
        Some(json!({ "comment": "self approve attempt" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "four-eyes must block self-approval: {self_approve_err}"
    );
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/3/approve", child.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved synced child v3" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Once approved, policy.inherited_parent_version advances to 2 and parent_update_available clears.
    let (status, list_body) = send_json(
        &h.app,
        Method::GET,
        "/api/policies",
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let policies: Vec<Policy> = serde_json::from_value(list_body).expect("policies list");
    let approved_child = policies
        .iter()
        .find(|p| p.id == child.id)
        .expect("child in policies list");
    assert_eq!(approved_child.inherited_parent_version, Some(2));
    assert_eq!(approved_child.parent_update_available, Some(false));

    // 9. Conflict detection: parent v3 locks `email` which child overrode -> sync reports LockedByParent conflict
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact", "locked_for_children": true },
                        { "column": "email", "classification": "phi.direct", "action": "tokenize", "locked_for_children": true },
                        { "column": "phone_number", "classification": "phi.direct", "action": "tokenize" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/3/submit", parent.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/3/approve", parent.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Parent v3 locks email" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, sync_conflict_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/sync-parent", child.id),
        Some(&h.steward_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "sync with conflict: {sync_conflict_body}"
    );
    let sync_conflict: SyncPolicyWithParentResponse =
        serde_json::from_value(sync_conflict_body).expect("sync conflict response");
    assert_eq!(sync_conflict.conflicts.len(), 1);
    assert_eq!(
        sync_conflict.conflicts[0].kind,
        PolicyInheritanceConflictKind::LockedByParent
    );
    assert_eq!(sync_conflict.conflicts[0].column.as_deref(), Some("email"));

    // 10. Archiving parent while active child exists must be rejected (409)
    let (status, archive_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/archive", parent.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "archiving parent with active linked child must fail: {archive_err}"
    );

    // 11. Detach child -> standalone policy retains version history, parent can now be archived
    let (status, detached_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/detach", child.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "detach child: {detached_body}");
    let detached: Policy = serde_json::from_value(detached_body).expect("detached policy");
    assert_eq!(detached.parent_policy_id, None);
    assert_eq!(detached.inherited_parent_version, None);
    assert_eq!(detached.latest_version, 4);

    let (status, archived_parent_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/archive", parent.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "archiving parent after child detached should succeed: {archived_parent_body}"
    );
}

#[tokio::test]
async fn clone_pipeline_with_link_to_parent_surfaces_parent_policy_update() {
    let h = setup_harness().await;
    let parent = create_and_approve_parent(&h).await;

    // Create linked child policy and approve v1
    let (status, child_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/clone", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "Regional Child Policy",
            "inheritance_mode": "linked_child",
            "copy_rules": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let child: Policy = serde_json::from_value(child_body).expect("child policy");

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", child.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", child.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved child v1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Create parent pipeline bound to parent policy v1
    let (status, pipe_body) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "Parent Clinical Pipeline",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "policy_id": parent.id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create parent pipeline: {pipe_body}"
    );
    let parent_pipe: Pipeline = serde_json::from_value(pipe_body).expect("parent pipeline");

    // Clone pipeline with link_to_parent: true bound to child policy v1
    let (status, child_pipe_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", parent_pipe.id),
        Some(&h.operator_tok),
        Some(json!({
            "name": "Regional Child Pipeline",
            "policy_id": child.id,
            "policy_version": 1,
            "destination_table_prefix": "regional_",
            "link_to_parent": true
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "clone pipeline: {child_pipe_body}"
    );
    let child_pipe: Pipeline = serde_json::from_value(child_pipe_body).expect("child pipeline");
    assert_eq!(child_pipe.parent_pipeline_id, Some(parent_pipe.id));

    // Parent approves v2 -> list pipelines should show parent_policy_update_available = true on child pipeline
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact", "locked_for_children": true },
                        { "column": "email", "classification": "phi.direct", "action": "tokenize" },
                        { "column": "phone_number", "classification": "phi.direct", "action": "tokenize" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/submit", parent.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/2/approve", parent.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Parent v2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, list_body) = send_json(
        &h.app,
        Method::GET,
        "/api/pipelines",
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let pipelines: Vec<Pipeline> = serde_json::from_value(list_body).expect("pipelines list");
    let listed_child = pipelines
        .iter()
        .find(|p| p.id == child_pipe.id)
        .expect("child pipeline in list");
    assert_eq!(listed_child.parent_pipeline_id, Some(parent_pipe.id));
    assert_eq!(listed_child.parent_policy_update_available, Some(true));
}

#[tokio::test]
async fn linked_child_rejects_locked_row_override_and_table_mode_change() {
    let h = setup_harness().await;
    let parent = create_and_approve_parent(&h).await;

    let (status, child_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/clone", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "child-lock-guards",
            "environment": "prod-analytics",
            "inheritance_mode": "linked_child"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "clone child: {child_body}");
    let child: Policy = serde_json::from_value(child_body).expect("child policy");

    // Attempt 1: bypass locked `ssn` via row_overrides -> must be rejected.
    let (status, err_row) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", child.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact" },
                        { "column": "email", "classification": "phi.direct", "action": "tokenize" }
                    ],
                    "rows": [{
                        "when": "patient_id > 0",
                        "column_overrides": { "ssn": "keep" }
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "row_overrides bypass on locked column must be rejected: {err_row}"
    );

    // Attempt 2: change table mode on a table with locked columns -> must be rejected.
    let (status, err_mode) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", child.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "truncate",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact" },
                        { "column": "email", "classification": "phi.direct", "action": "tokenize" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "table_overrides.mode change on table with locked columns must be rejected: {err_mode}"
    );
}

#[tokio::test]
async fn propagate_transform_preset_respects_parent_locks_and_updates_override_patch() {
    let h = setup_harness().await;

    // Create a custom transform preset used by both a locked column (`ssn`) and an unlocked column (`email`).
    let (status, preset_body) = send_json(
        &h.app,
        Method::POST,
        "/api/transform-presets",
        Some(&h.steward_tok),
        Some(json!({
            "name": "synth-pii-mask",
            "description": "Initial mask preset",
            "action": "redact"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create preset: {preset_body}");
    let preset_id: Uuid = serde_json::from_value(preset_body["id"].clone()).expect("preset id");

    // Create and approve parent policy referencing the preset on both `ssn` (locked) and `email` (unlocked).
    let (status, parent_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "parent-preset-lock",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let parent: Policy = serde_json::from_value(parent_body).expect("parent policy");

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "mode": "de_identify",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" },
                        { "column": "ssn", "classification": "phi.direct", "action": "redact", "preset_id": preset_id, "locked_for_children": true },
                        { "column": "email", "classification": "phi.direct", "action": "redact", "preset_id": preset_id }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", parent.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", parent.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approve parent" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Clone linked child.
    let (status, child_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/clone", parent.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "child-preset-lock",
            "environment": "prod-analytics",
            "inheritance_mode": "linked_child"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let child: Policy = serde_json::from_value(child_body).expect("child policy");

    // Update the preset to `null`, then propagate to the linked child.
    let (status, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/transform-presets/{preset_id}"),
        Some(&h.steward_tok),
        Some(json!({
            "name": "synth-pii-mask",
            "description": "Updated to null",
            "action": "null"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, prop_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/transform-presets/{preset_id}/propagate"),
        Some(&h.steward_tok),
        Some(json!({
            "policy_ids": [child.id],
            "include_overrides": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "propagate preset: {prop_body}");

    // Inspect child's latest version: `ssn` must stay `redact` (locked), `email` becomes `null`,
    // and `override_patch` must reflect the `email` override (not be stale/empty).
    let (status, versions_body) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{}/versions", child.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let versions: Vec<PolicyVersion> = serde_json::from_value(versions_body).expect("versions");
    let latest = versions.last().expect("latest child version");
    let ssn_col = latest.definition.tables[0]
        .columns
        .iter()
        .find(|c| c.column == "ssn")
        .expect("ssn col");
    let email_col = latest.definition.tables[0]
        .columns
        .iter()
        .find(|c| c.column == "email")
        .expect("email col");
    assert_eq!(ssn_col.action, unbak_server::models::ColumnAction::Redact);
    assert_eq!(email_col.action, unbak_server::models::ColumnAction::Null);
    let patch = latest
        .override_patch
        .as_ref()
        .expect("override_patch must be present");
    assert_eq!(patch.column_overrides.len(), 1);
    assert_eq!(patch.column_overrides[0].column, "email");
}
