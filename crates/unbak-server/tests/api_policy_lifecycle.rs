//! API integration tests for policy lifecycle endpoints:
//! - `PATCH /api/policies/{id}` (metadata updates, binding guards when versions/pipelines exist, archive guard)
//! - `POST /api/policies/{id}/clone` (atomic clone with/without rules as draft v1, no copied approvals)
//! - `POST /api/policies/{id}/archive` & `POST /api/policies/{id}/restore`
//! - `GET /api/policies?include_archived=true|false`
//! - RBAC (`Permission::PoliciesAuthor` enforcement), audit entries, and realtime events.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::events::RealtimeEventKind;
use unbak_server::models::{
    AuditListResponse, CatalogColumnDto, CatalogTableDto, LoginResponse, Policy, PolicyExport,
    PolicyVersionState, Role,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

struct LifecycleHarness {
    app: Router,
    state: AppState,
    admin_tok: String,
    viewer_tok: String,
    steward_tok: String,
    approver_tok: String,
    operator_tok: String,
    conn_id: Uuid,
    sink_id: Uuid,
    sink2_id: Uuid,
    snapshot_id: Uuid,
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
    password: &str,
    roles: Vec<Role>,
) -> String {
    let pw = secret_string(password);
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
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    let parsed: LoginResponse = serde_json::from_value(body).expect("LoginResponse");
    parsed.access_token
}

async fn setup_harness() -> LifecycleHarness {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let app = build_router(state.clone());

    let admin_tok =
        create_and_login(&app, &store, "admin", "Admin-Pass-2026!", vec![Role::Admin]).await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer",
        "Viewer-Pass-2026!",
        vec![Role::Viewer],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward",
        "Steward-Pass-2026!",
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver",
        "Approver-Pass-2026!",
        vec![Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator",
        "Operator-Pass-2026!",
        vec![Role::Operator],
    )
    .await;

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

    let (status, sink2_body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "staging-clickhouse",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "staging" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink2: {sink2_body}");
    let sink2_id: Uuid = serde_json::from_value(sink2_body["id"].clone()).expect("sink2 id");

    let snapshot = store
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
                        native_type: "int".to_owned(),
                        logical_type: "int64".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 1,
                        name: "full_name".to_owned(),
                        native_type: "nvarchar(100)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.direct".to_owned()),
                        description: None,
                    },
                ],
            }],
        )
        .await
        .expect("register snapshot");
    let snapshot_id = snapshot.id;

    LifecycleHarness {
        app,
        state,
        admin_tok,
        viewer_tok,
        steward_tok,
        approver_tok,
        operator_tok,
        conn_id,
        sink_id,
        sink2_id,
        snapshot_id,
    }
}

fn sample_policy_definition() -> Value {
    json!({
        "tables": [{
            "schema_name": "dbo",
            "table_name": "Patients",
            "entity_type": "patient",
            "entity_key_column": "patient_id",
            "columns": [
                { "column": "patient_id", "action": "keep", "classification": "public" },
                { "column": "full_name", "action": "redact", "classification": "phi.direct" }
            ],
            "rows": []
        }]
    })
}

#[tokio::test]
async fn policy_clone_copies_rules_as_draft_v1_without_approvals() {
    let h = setup_harness().await;
    let mut events_rx = h.state.events.subscribe();

    // Create, version, submit, and approve source policy.
    let (status, pol_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "Clinical Source Policy",
            "description": "Original description",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy: {pol_body}");
    let source: Policy = serde_json::from_value(pol_body).expect("Policy");

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", source.id),
        Some(&h.steward_tok),
        Some(json!({ "definition": sample_policy_definition() })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", source.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", source.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved for lower-env" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Clone with copy_rules = true into a different sink and environment.
    let (status, clone_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/clone", source.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "Staging Clinical Clone",
            "description": "Cloned for staging QA",
            "sink_id": h.sink2_id,
            "environment": "prod-analytics",
            "copy_rules": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "clone failed: {clone_body}");
    let cloned: Policy = serde_json::from_value(clone_body).expect("cloned Policy");
    assert_eq!(cloned.name, "Staging Clinical Clone");
    assert_eq!(cloned.description, "Cloned for staging QA");
    assert_eq!(cloned.sink_id, h.sink2_id);
    assert_eq!(cloned.latest_version, 1);
    assert_eq!(cloned.latest_version_state, Some(PolicyVersionState::Draft));
    assert!(cloned.archived_at.is_none());

    // Export v1 of cloned policy: rules copied, state is Draft, zero approval records!
    let (status, export_body) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{}/export?version=1", cloned.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "export clone: {export_body}");
    let export: PolicyExport = serde_json::from_value(export_body).expect("PolicyExport");
    assert_eq!(export.version.version, 1);
    assert_eq!(export.version.state, PolicyVersionState::Draft);
    assert!(export.version.submitted_at.is_none());
    assert!(export.version.finalized_at.is_none());
    assert!(
        export.approvals.is_empty(),
        "cloned policy must not copy prior approvals"
    );
    assert_eq!(export.version.definition.tables.len(), 1);
    assert_eq!(export.version.definition.tables[0].table_name, "Patients");

    // Clone with copy_rules = false creates header with latest_version == 0.
    let (status, empty_clone_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/clone", source.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "Header Only Clone",
            "copy_rules": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let empty_clone: Policy = serde_json::from_value(empty_clone_body).expect("empty clone");
    assert_eq!(empty_clone.latest_version, 0);
    assert_eq!(empty_clone.latest_version_state, None);

    // Audit log contains policy.clone entries.
    let (status, audit_body) = send_json(
        &h.app,
        Method::GET,
        "/api/audit?action=policy.clone",
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("AuditListResponse");
    assert_eq!(audit.entries.len(), 2);

    // Realtime events include PolicyCreated for the clones.
    let mut saw_clone_event = false;
    while let Ok(ev) = events_rx.try_recv() {
        if ev.event.kind == RealtimeEventKind::PolicyCreated
            && ev.event.resource_id == cloned.id.to_string()
        {
            saw_clone_event = true;
        }
    }
    assert!(saw_clone_event, "expected PolicyCreated event for clone");
}

#[tokio::test]
async fn policy_update_allows_metadata_and_guards_bindings_after_versions() {
    let h = setup_harness().await;
    let mut events_rx = h.state.events.subscribe();

    let (status, pol_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "Initial Name",
            "description": "Initial desc",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(pol_body).expect("Policy");

    // When latest_version == 0 and unbound, updating bindings + metadata succeeds.
    let (status, updated_body) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/policies/{}", policy.id),
        Some(&h.steward_tok),
        Some(json!({
            "name": "Renamed Policy",
            "description": "Updated desc",
            "sink_id": h.sink2_id,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch failed: {updated_body}");
    let updated: Policy = serde_json::from_value(updated_body).expect("updated Policy");
    assert_eq!(updated.name, "Renamed Policy");
    assert_eq!(updated.description, "Updated desc");
    assert_eq!(updated.sink_id, h.sink2_id);

    // Create v1 -> binding changes now fail with 409 Conflict, while name/description edits still succeed.
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&h.steward_tok),
        Some(json!({ "definition": sample_policy_definition() })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, err_body) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/policies/{}", policy.id),
        Some(&h.steward_tok),
        Some(json!({ "sink_id": h.sink_id })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "expected 409: {err_body}");

    let (status, meta_body) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/policies/{}", policy.id),
        Some(&h.steward_tok),
        Some(json!({ "name": "Renamed After V1", "description": "Clarified purpose" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "metadata patch failed: {meta_body}");
    let meta: Policy = serde_json::from_value(meta_body).expect("meta Policy");
    assert_eq!(meta.name, "Renamed After V1");
    assert_eq!(meta.description, "Clarified purpose");

    // Verify PolicyUpdated event and policy.update audit log.
    let mut saw_updated_event = false;
    while let Ok(ev) = events_rx.try_recv() {
        if ev.event.kind == RealtimeEventKind::PolicyUpdated
            && ev.event.resource_id == policy.id.to_string()
        {
            saw_updated_event = true;
        }
    }
    assert!(saw_updated_event, "expected PolicyUpdated realtime event");

    let (status, audit_body) = send_json(
        &h.app,
        Method::GET,
        "/api/audit?action=policy.update",
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("AuditListResponse");
    assert_eq!(audit.entries.len(), 2);
}

#[tokio::test]
async fn policy_archive_blocks_bound_pipelines_and_active_runs_and_preserves_history() {
    let h = setup_harness().await;
    let mut events_rx = h.state.events.subscribe();

    // Create, version, submit, approve policy.
    let (status, pol_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "Archivable Policy",
            "description": "To be retired",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(pol_body).expect("Policy");

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&h.steward_tok),
        Some(json!({ "definition": sample_policy_definition() })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", policy.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", policy.id),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Bind to a pipeline -> archive must return 409 naming the pipeline.
    let (status, pipe_body) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "blocking-clinical-pipeline",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "policy_id": policy.id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create pipeline: {pipe_body}");
    let pipeline_id: Uuid = serde_json::from_value(pipe_body["id"].clone()).expect("pipeline id");

    let (status, err_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/archive", policy.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(
        err_body.to_string().contains("blocking-clinical-pipeline"),
        "expected blocking pipeline name in error: {err_body}"
    );

    // Start a run, abort it so it becomes historical, then delete the pipeline.
    let (status, run_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipeline_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "snapshot_id": h.snapshot_id })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "start run: {run_body}");
    let run_id: Uuid = serde_json::from_value(run_body["id"].clone()).expect("run id");

    // While the run is active and pipeline is bound, archive returns 409 Conflict.
    let (status, active_err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/archive", policy.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "active pipeline/run should block archive: {active_err}"
    );

    // Abort the run so it becomes historical, then delete the pipeline.
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{run_id}/abort"),
        Some(&h.operator_tok),
        Some(json!({ "reason": "Finished test run" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/pipelines/{pipeline_id}"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Now archive succeeds even though historical version, approval, and aborted run exist.
    let (status, archived_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/archive", policy.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "archive failed: {archived_body}");
    let archived: Policy = serde_json::from_value(archived_body).expect("archived Policy");
    assert!(archived.archived_at.is_some());
    assert!(archived.archived_by.is_some());

    // Default GET /api/policies hides archived policy; include_archived=true reveals it.
    let (status, default_list) = send_json(
        &h.app,
        Method::GET,
        "/api/policies",
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let active_policies: Vec<Policy> = serde_json::from_value(default_list).expect("active list");
    assert!(active_policies.iter().all(|p| p.id != policy.id));

    let (status, all_list) = send_json(
        &h.app,
        Method::GET,
        "/api/policies?include_archived=true",
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let all_policies: Vec<Policy> = serde_json::from_value(all_list).expect("all list");
    assert!(
        all_policies
            .iter()
            .any(|p| p.id == policy.id && p.archived_at.is_some())
    );

    // Historical export (version + approvals) remains intact.
    let (status, export_body) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{}/export?version=1", policy.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let export: PolicyExport = serde_json::from_value(export_body).expect("PolicyExport");
    assert_eq!(export.approvals.len(), 1);

    // Archived policy cannot be modified or bound to a new pipeline.
    let (status, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/policies/{}", policy.id),
        Some(&h.steward_tok),
        Some(json!({ "description": "Nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "cannot-bind-archived",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "policy_id": policy.id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Name reuse: creating a new active policy with the same name succeeds, and blocks restore!
    let (status, replacement_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "Archivable Policy",
            "description": "Replacement active policy",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let replacement: Policy = serde_json::from_value(replacement_body).expect("replacement");

    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/restore", policy.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Rename replacement, then restore succeeds.
    let (status, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/policies/{}", replacement.id),
        Some(&h.steward_tok),
        Some(json!({ "name": "Replacement Policy" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, restored_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/restore", policy.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "restore failed: {restored_body}");
    let restored: Policy = serde_json::from_value(restored_body).expect("restored Policy");
    assert!(restored.archived_at.is_none());
    assert!(restored.archived_by.is_none());

    // Verify realtime events PolicyArchived and PolicyRestored.
    let mut saw_archived = false;
    let mut saw_restored = false;
    while let Ok(ev) = events_rx.try_recv() {
        if ev.event.kind == RealtimeEventKind::PolicyArchived
            && ev.event.resource_id == policy.id.to_string()
        {
            saw_archived = true;
        }
        if ev.event.kind == RealtimeEventKind::PolicyRestored
            && ev.event.resource_id == policy.id.to_string()
        {
            saw_restored = true;
        }
    }
    assert!(saw_archived, "expected PolicyArchived realtime event");
    assert!(saw_restored, "expected PolicyRestored realtime event");
}

#[tokio::test]
async fn policy_lifecycle_endpoints_enforce_policies_author_rbac() {
    let h = setup_harness().await;

    let (status, pol_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "RBAC Checked Policy",
            "description": "",
            "connection_id": h.conn_id,
            "sink_id": h.sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(pol_body).expect("Policy");

    // Viewer lacks Permission::PoliciesAuthor -> 403 on PATCH, clone, archive, restore.
    for (method, uri, body) in [
        (
            Method::PATCH,
            format!("/api/policies/{}", policy.id),
            Some(json!({ "name": "Viewer Rename" })),
        ),
        (
            Method::POST,
            format!("/api/policies/{}/clone", policy.id),
            Some(json!({ "name": "Viewer Clone" })),
        ),
        (
            Method::POST,
            format!("/api/policies/{}/archive", policy.id),
            None,
        ),
        (
            Method::POST,
            format!("/api/policies/{}/restore", policy.id),
            None,
        ),
    ] {
        let (status, _) = send_json(&h.app, method, &uri, Some(&h.viewer_tok), body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "viewer should be forbidden on {uri}"
        );
    }
}
