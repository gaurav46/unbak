//! Integration tests for typed column `transform_params`, policy version validation,
//! preview parameter parity, and workspace-scoped transform preset CRUD + RBAC + audit trail.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, Connection, DeleteTransformPresetResponse,
    ImportTransformPresetStatus, ImportTransformPresetsResponse, LoginResponse, Policy,
    PolicyPreviewResponse, PolicyVersion, PolicyVersionState, PropagatePolicyDraftOutcome,
    PropagateTransformPresetResponse, Role, SinkRecord, TransformPresetExportBundle,
    TransformPresetRecord, TransformPresetUsage,
};
use unbak_server::store::{BUILTIN_PRESET_HIPAA_DOB_SHIFT_ID, BUILTIN_PRESET_LAST4_REDACT_ID};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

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
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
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
    let resp: LoginResponse = serde_json::from_value(body).expect("login response");
    resp.access_token
}

#[tokio::test]
async fn transform_presets_crud_rbac_immutability_and_audit() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let viewer_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let steward_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let auditor_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let viewer_tok = create_and_login(
        &app,
        &store,
        "preset-viewer",
        &viewer_pw,
        vec![Role::Viewer],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "preset-steward",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;
    let auditor_tok = create_and_login(
        &app,
        &store,
        "preset-auditor",
        &auditor_pw,
        vec![Role::Admin],
    )
    .await;

    // 1. Viewer can list built-in presets (catalog:read)
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "list failed: {body}");
    let builtins: Vec<TransformPresetRecord> = serde_json::from_value(body).expect("presets");
    assert!(builtins.len() >= 7);
    assert!(builtins.iter().all(|p| p.built_in));
    assert!(
        builtins
            .iter()
            .any(|p| p.id == BUILTIN_PRESET_HIPAA_DOB_SHIFT_ID
                && p.name == "HIPAA Safe Harbor DOB Shift")
    );

    // 2. Viewer cannot create custom preset (requires policies:author)
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&viewer_tok),
        Some(json!({
            "name": "Viewer Attempt",
            "action": "redact",
            "transform_params": { "mask_char": "#", "keep_last": 2 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 3. Built-in presets are read-only (403 on PATCH and DELETE)
    let (status, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{BUILTIN_PRESET_HIPAA_DOB_SHIFT_ID}"),
        Some(&steward_tok),
        Some(json!({ "description": "mutated" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/transform-presets/{BUILTIN_PRESET_LAST4_REDACT_ID}"),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 4. Colliding with a built-in name returns 409 Conflict
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "last-4 ssn redact",
            "action": "redact",
            "transform_params": { "mask_char": "*", "keep_last": 4 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 5. Invalid params or unsupported key_name return 422
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Bad Key Preset",
            "action": "redact",
            "key_name": "not-allowed-on-redact",
            "transform_params": { "mask_char": "*", "keep_last": 4 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Bad Days Preset",
            "action": "date_shift",
            "transform_params": { "max_days": 0 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 6. Steward creates, updates, and deletes a custom preset
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Clinical DOB 45d",
            "description": "45-day shift with Safe Harbor over-89",
            "action": "date_shift",
            "key_name": "patient-date-key",
            "transform_params": { "max_days": 45, "generalize_over_89": true }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create failed: {body}");
    let created: TransformPresetRecord = serde_json::from_value(body).expect("created preset");
    assert!(!created.built_in);
    assert_eq!(created.key_name.as_deref(), Some("patient-date-key"));
    assert_eq!(
        created.transform_params.as_ref().and_then(|p| p.max_days),
        Some(45)
    );

    // Duplicate custom name (case-insensitive) -> 409
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "clinical dob 45d",
            "action": "date_shift",
            "transform_params": { "max_days": 30 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // PATCH update
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{}", created.id),
        Some(&steward_tok),
        Some(json!({
            "description": "Updated 60-day shift",
            "transform_params": { "max_days": 60, "generalize_over_89": false }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "update failed: {body}");
    let updated: TransformPresetRecord = serde_json::from_value(body).expect("updated preset");
    assert_eq!(updated.description, "Updated 60-day shift");
    assert_eq!(
        updated.transform_params.as_ref().and_then(|p| p.max_days),
        Some(60)
    );
    assert_eq!(
        updated
            .transform_params
            .as_ref()
            .and_then(|p| p.generalize_over_89),
        Some(false)
    );

    // DELETE custom preset
    let (status, body) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/transform-presets/{}", created.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "delete failed: {body}");
    let deleted: DeleteTransformPresetResponse =
        serde_json::from_value(body).expect("delete response");
    assert!(deleted.deleted);
    assert_eq!(deleted.id, created.id);

    // Verify audit chain and entries
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/audit?resource_kind=transform_preset",
        Some(&auditor_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit_list: AuditListResponse = serde_json::from_value(body).expect("audit list");
    let actions: Vec<&str> = audit_list
        .entries
        .iter()
        .map(|e| e.action.as_str())
        .collect();
    assert!(actions.contains(&"transform_preset.create"));
    assert!(actions.contains(&"transform_preset.update"));
    assert!(actions.contains(&"transform_preset.delete"));

    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&auditor_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(body).expect("audit verify");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
}

#[tokio::test]
async fn policy_validation_and_preview_use_explicit_transform_params_and_snapshot_presets() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let admin_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let steward_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let admin_tok =
        create_and_login(&app, &store, "params-admin", &admin_pw, vec![Role::Admin]).await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "params-steward",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;

    // Create connection, sink, and lower-env policy
    let (status, conn_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "clinical-pg",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "clinical" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "conn failed: {conn_body}");
    let conn: Connection = serde_json::from_value(conn_body).expect("conn");

    let (status, sink_body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "analytics-ch",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "sink failed: {sink_body}");
    let sink: SinkRecord = serde_json::from_value(sink_body).expect("sink");

    let (status, pol_body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "patients-lower-env",
            "description": "Lower env patient policy",
            "connection_id": conn.id,
            "sink_id": sink.id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "policy failed: {pol_body}");
    let policy: Policy = serde_json::from_value(pol_body).expect("policy");

    // 1. Reject keep_last > 4 on phi.direct in lower-env (HTTP 422)
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [{
                        "column": "ssn",
                        "classification": "phi.direct",
                        "action": "redact",
                        "transform_params": { "mask_char": "*", "keep_last": 8 }
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422: {body}"
    );

    // 2. Reject max_days == 0 (HTTP 422)
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [{
                        "column": "date_of_birth",
                        "classification": "phi.quasi",
                        "action": "date_shift",
                        "transform_params": { "max_days": 0 }
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422: {body}"
    );

    // 3. Reject bucket < 2 (HTTP 422)
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [{
                        "column": "age",
                        "classification": "phi.quasi",
                        "action": "generalize",
                        "transform_params": { "mode": { "bucket": 1 } }
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422: {body}"
    );

    // 4. Reject mismatched action/params (HTTP 422)
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [{
                        "column": "mrn",
                        "classification": "phi.direct",
                        "action": "tokenize",
                        "transform_params": { "max_days": 90 }
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422: {body}"
    );

    // 5. Create custom preset, save policy version with snapshotted params + preset_id,
    // then update & delete preset and verify policy version remains immutable.
    let (status, preset_body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Temp Mask 3",
            "action": "redact",
            "transform_params": { "mask_char": "#", "keep_last": 3 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let preset: TransformPresetRecord = serde_json::from_value(preset_body).expect("preset");

    let (status, ver_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "entity_type": "patient",
                    "entity_key_column": "patient_id",
                    "columns": [
                        {
                            "column": "ssn",
                            "classification": "phi.direct",
                            "action": "redact",
                            "transform_params": { "mask_char": "#", "keep_last": 3 },
                            "preset_id": preset.id
                        },
                        {
                            "column": "date_of_birth",
                            "classification": "phi.quasi",
                            "action": "date_shift",
                            "key_name": "patient-date-key",
                            "transform_params": { "max_days": 90, "generalize_over_89": true },
                            "preset_id": BUILTIN_PRESET_HIPAA_DOB_SHIFT_ID
                        }
                    ]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "version create failed: {ver_body}"
    );
    let v1: PolicyVersion = serde_json::from_value(ver_body).expect("v1");

    // Mutate and delete the custom preset
    let (status, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{}", preset.id),
        Some(&steward_tok),
        Some(json!({ "transform_params": { "mask_char": "X", "keep_last": 1 } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/transform-presets/{}", preset.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Policy version v1 still holds the snapshotted params (`#`, keep_last=3)
    let (status, versions_body) = send_json(
        &app,
        Method::GET,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let versions: Vec<PolicyVersion> = serde_json::from_value(versions_body).expect("versions");
    assert_eq!(versions.len(), 1);
    let ssn_col = &versions[0].definition.tables[0].columns[0];
    assert_eq!(ssn_col.column, "ssn");
    assert_eq!(
        ssn_col
            .transform_params
            .as_ref()
            .and_then(|p| p.mask_char.as_deref()),
        Some("#")
    );
    assert_eq!(
        ssn_col.transform_params.as_ref().and_then(|p| p.keep_last),
        Some(3)
    );
    assert_eq!(v1.definition, versions[0].definition);

    // 6. Preview honors explicit transform_params instead of heuristics
    let (status, preview_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/preview", policy.id),
        Some(&steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "entity_type": "patient",
                "entity_key_column": "patient_id",
                "columns": [
                    {
                        "column": "ssn",
                        "classification": "phi.direct",
                        "action": "redact",
                        "transform_params": { "mask_char": "#", "keep_last": 2 }
                    },
                    {
                        "column": "full_name",
                        "classification": "phi.direct",
                        "action": "fake",
                        "transform_params": { "kind": "email" }
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "preview failed: {preview_body}");
    let preview: PolicyPreviewResponse = serde_json::from_value(preview_body).expect("preview");
    assert_eq!(preview.columns.len(), 2);

    // Redact should use '#' and keep_last=2
    let ssn_preview = &preview.columns[0];
    assert!(!ssn_preview.samples.is_empty());
    for pair in &ssn_preview.samples {
        let out = pair.output.as_deref().expect("redacted output");
        assert!(out.contains('#'), "expected '#' mask char in {out}");
    }

    // Fake with explicit kind=email on column named `full_name` must produce @synthetic.invalid
    let name_preview = &preview.columns[1];
    assert!(!name_preview.samples.is_empty());
    for pair in &name_preview.samples {
        let out = pair.output.as_deref().expect("fake email output");
        assert!(
            out.ends_with("@synthetic.invalid"),
            "expected explicit FakeKind::Email output, got {out}"
        );
    }

    // Preview rejects invalid transform_params with 422
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/preview", policy.id),
        Some(&steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [{
                    "column": "ssn",
                    "classification": "phi.direct",
                    "action": "redact",
                    "transform_params": { "mask_char": "too-long", "keep_last": 2 }
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // TransformParams rejects unknown JSON fields (deny_unknown_fields), e.g., camelCase keepLast.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Reject Unknown Field",
            "action": "redact",
            "transform_params": { "keepLast": 0 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/preview", policy.id),
        Some(&steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [{
                    "column": "ssn",
                    "classification": "phi.direct",
                    "action": "redact",
                    "transform_params": { "keepLast": 0 }
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn transform_presets_usage_audit_propagation_and_import_export() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let steward_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let approver_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let viewer_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let admin_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let steward_tok = create_and_login(
        &app,
        &store,
        "prop-steward",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "prop-approver",
        &approver_pw,
        vec![Role::Approver],
    )
    .await;
    let viewer_tok =
        create_and_login(&app, &store, "prop-viewer", &viewer_pw, vec![Role::Viewer]).await;
    let admin_tok =
        create_and_login(&app, &store, "prop-admin", &admin_pw, vec![Role::Admin]).await;

    // Seed connection + sink for policies
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "PresetAuditSource",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "clinical" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create conn failed: {body}");
    let conn: Connection = serde_json::from_value(body).expect("connection");

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "PresetAuditSink",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink failed: {body}");
    let sink: SinkRecord = serde_json::from_value(body).expect("sink");

    // 1. Create a custom preset
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Email Deterministic Token",
            "description": "HMAC email tokenization",
            "action": "tokenize",
            "key_name": "pii-email-v1",
            "transform_params": { "format_preserving": false }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create preset failed: {body}");
    let preset: TransformPresetRecord = serde_json::from_value(body).expect("preset");

    // 2. Create Policy A (approved v1 with 1 baseline column + 1 baseline row override)
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "Policy A Approved",
            "description": "Approved policy using preset",
            "connection_id": conn.id,
            "sink_id": sink.id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create policy A failed: {body}"
    );
    let policy_a: Policy = serde_json::from_value(body).expect("policy A");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy_a.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "public",
                    "table_name": "customers",
                    "columns": [
                        {
                            "column": "email",
                            "classification": "phi.direct",
                            "action": "tokenize",
                            "key_name": "pii-email-v1",
                            "transform_params": { "format_preserving": false },
                            "preset_id": preset.id
                        },
                        {
                            "column": "secondary_email",
                            "classification": "phi.direct",
                            "action": "tokenize",
                            "key_name": "custom-override-key",
                            "transform_params": { "format_preserving": true },
                            "preset_id": preset.id
                        }
                    ],
                    "rows": [{
                        "when": "region = 'EU'",
                        "column_overrides": {
                            "email": {
                                "action": "tokenize",
                                "key_name": "pii-email-v1",
                                "transform_params": { "format_preserving": false },
                                "preset_id": preset.id
                            }
                        }
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create v1 failed: {body}");
    let pv_a1: PolicyVersion = serde_json::from_value(body).expect("pv A v1");

    // Submit and approve Policy A v1 (four-eyes)
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/submit", policy_a.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions/1/approve", policy_a.id),
        Some(&approver_tok),
        Some(json!({ "comment": "Approved v1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 3. Create Policy B (open Draft v1 with 1 baseline column)
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "Policy B Open Draft",
            "description": "Draft policy using preset",
            "connection_id": conn.id,
            "sink_id": sink.id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy_b: Policy = serde_json::from_value(body).expect("policy B");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy_b.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "crm",
                    "table_name": "leads",
                    "columns": [{
                        "column": "contact_email",
                        "classification": "phi.direct",
                        "action": "tokenize",
                        "key_name": "pii-email-v1",
                        "transform_params": { "format_preserving": false },
                        "preset_id": preset.id
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create policy B v1 failed: {body}"
    );

    // 4. Usage audit endpoint reports accurate baseline (3) and override (1) counts across both policies
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets/usage",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "usage failed: {body}");
    let usage_list: Vec<TransformPresetUsage> = serde_json::from_value(body).expect("usage list");
    let preset_usage = usage_list
        .iter()
        .find(|u| u.preset_id == preset.id)
        .expect("usage entry for custom preset");
    assert_eq!(preset_usage.baseline_count, 3);
    assert_eq!(preset_usage.override_count, 1);
    assert_eq!(preset_usage.affected_policy_count, 2);
    assert_eq!(preset_usage.occurrences.len(), 4);
    assert!(
        preset_usage
            .occurrences
            .iter()
            .any(|o| o.is_row_override && !o.is_override && o.column == "email")
    );
    assert!(
        preset_usage
            .occurrences
            .iter()
            .any(|o| !o.is_row_override && o.is_override && o.column == "secondary_email")
    );

    // 5. Edit custom preset to key_name = "pii-email-v2", format_preserving = true
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{}", preset.id),
        Some(&steward_tok),
        Some(json!({
            "key_name": "pii-email-v2",
            "transform_params": { "format_preserving": true }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch preset failed: {body}");

    // Viewer cannot propagate (requires policies:author)
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/transform-presets/{}/propagate", preset.id),
        Some(&viewer_tok),
        Some(json!({ "policy_ids": [policy_a.id], "include_overrides": false })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 6. Propagate baseline-only to Policy A (approved -> creates Draft v2) and Policy B (open draft -> updates Draft v1 in place)
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/transform-presets/{}/propagate", preset.id),
        Some(&steward_tok),
        Some(json!({
            "policy_ids": [policy_a.id, policy_b.id],
            "include_overrides": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "propagate failed: {body}");
    let prop_resp: PropagateTransformPresetResponse =
        serde_json::from_value(body).expect("propagate response");
    assert_eq!(prop_resp.drafts_created, 1);
    assert_eq!(prop_resp.drafts_updated, 1);
    assert_eq!(prop_resp.total_columns_updated, 3); // 2 baseline in A (col + row override) + 1 baseline in B

    let res_a = prop_resp
        .policies
        .iter()
        .find(|p| p.policy_id == policy_a.id)
        .expect("result A");
    assert_eq!(res_a.outcome, PropagatePolicyDraftOutcome::CreatedDraft);
    assert_eq!(res_a.version, Some(2));
    assert_eq!(res_a.updated_columns, 2);

    let res_b = prop_resp
        .policies
        .iter()
        .find(|p| p.policy_id == policy_b.id)
        .expect("result B");
    assert_eq!(res_b.outcome, PropagatePolicyDraftOutcome::UpdatedDraft);
    assert_eq!(res_b.version, Some(1));
    assert_eq!(res_b.updated_columns, 1);

    // Verify Policy A v1 (Approved) is completely untouched and v2 (Draft) kept secondary_email's override intact
    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/policies/{}/versions", policy_a.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let versions_a: Vec<PolicyVersion> = serde_json::from_value(body).expect("versions A");
    let v1_after = versions_a.iter().find(|v| v.version == 1).expect("v1");
    assert_eq!(v1_after.state, PolicyVersionState::Approved);
    assert_eq!(v1_after.definition_hash, pv_a1.definition_hash);
    assert_eq!(
        v1_after.definition.tables[0].columns[0].key_name.as_deref(),
        Some("pii-email-v1")
    );

    let v2 = versions_a.iter().find(|v| v.version == 2).expect("v2");
    assert_eq!(v2.state, PolicyVersionState::Draft);
    assert_ne!(v2.definition_hash, pv_a1.definition_hash);
    assert_eq!(
        v2.definition.tables[0].columns[0].key_name.as_deref(),
        Some("pii-email-v2")
    );
    // Overridden column was NOT touched when include_overrides = false
    assert_eq!(
        v2.definition.tables[0].columns[1].key_name.as_deref(),
        Some("custom-override-key")
    );

    // Now propagate with include_overrides = true on Policy A -> updates existing Draft v2 in place
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/transform-presets/{}/propagate", preset.id),
        Some(&steward_tok),
        Some(json!({
            "policy_ids": [policy_a.id],
            "include_overrides": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "propagate overrides failed: {body}");
    let prop_override: PropagateTransformPresetResponse =
        serde_json::from_value(body).expect("propagate override response");
    assert_eq!(prop_override.drafts_created, 0);
    assert_eq!(prop_override.drafts_updated, 1);
    assert_eq!(prop_override.total_columns_updated, 1);

    // 7. Export custom presets as JSON (no built-ins, no raw key bytes)
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets/export",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "export failed: {body}");
    let bundle: TransformPresetExportBundle = serde_json::from_value(body).expect("export bundle");
    assert_eq!(bundle.schema_version, 1);
    assert_eq!(bundle.presets.len(), 1);
    assert_eq!(bundle.presets[0].name, "Email Deterministic Token");
    assert_eq!(bundle.presets[0].key_name.as_deref(), Some("pii-email-v2"));

    // 8. Import rejects unknown fields (strict schema)
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets/import",
        Some(&steward_tok),
        Some(json!({
            "schema_version": 1,
            "on_conflict": "skip",
            "presets": [{
                "name": "Bad Raw Key",
                "action": "tokenize",
                "raw_key_bytes": "deadbeef"
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 9. Import into same workspace with conflict handling (skip & rename) + per-preset error reporting
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets/import",
        Some(&steward_tok),
        Some(json!({
            "schema_version": 1,
            "on_conflict": "skip",
            "presets": [
                {
                    "name": "Email Deterministic Token",
                    "description": "Duplicate",
                    "action": "tokenize",
                    "key_name": "pii-email-v2",
                    "transform_params": { "format_preserving": true }
                },
                {
                    "name": "Invalid Date Shift",
                    "description": "Bad max_days",
                    "action": "date_shift",
                    "transform_params": { "max_days": 0 }
                },
                {
                    "name": "Fresh Imported Redact",
                    "description": "Valid imported preset",
                    "action": "redact",
                    "transform_params": { "mask_char": "#", "keep_last": 2 }
                }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "import skip failed: {body}");
    let import_resp: ImportTransformPresetsResponse =
        serde_json::from_value(body).expect("import resp");
    assert_eq!(import_resp.created_count, 1);
    assert_eq!(import_resp.skipped_count, 1);
    assert_eq!(import_resp.error_count, 1);
    assert_eq!(
        import_resp.results[0].status,
        ImportTransformPresetStatus::Skipped
    );
    assert_eq!(
        import_resp.results[1].status,
        ImportTransformPresetStatus::Error
    );
    assert!(import_resp.results[1].error.is_some());
    assert_eq!(
        import_resp.results[2].status,
        ImportTransformPresetStatus::Created
    );

    // Import colliding preset with on_conflict = "rename"
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets/import",
        Some(&steward_tok),
        Some(json!({
            "schema_version": 1,
            "on_conflict": "rename",
            "presets": [bundle.presets[0]]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "import rename failed: {body}");
    let rename_resp: ImportTransformPresetsResponse =
        serde_json::from_value(body).expect("rename resp");
    assert_eq!(rename_resp.renamed_count, 1);
    assert_eq!(
        rename_resp.results[0].final_name.as_deref(),
        Some("Email Deterministic Token (imported)")
    );

    // 10. Verify audit trail contains propagate and import events
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(body).expect("audit list");
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "transform_preset.propagate")
    );
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "transform_preset.import")
    );
}

#[tokio::test]
async fn transform_presets_reject_consistent_with_and_preserve_target_bindings_on_propagation() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let steward_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let admin_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let steward_tok = create_and_login(
        &app,
        &store,
        "cw-steward",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;
    let admin_tok = create_and_login(&app, &store, "cw-admin", &admin_pw, vec![Role::Admin]).await;

    // 1. Create preset with consistent_with is rejected with 422 / 400 validation error.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "DOB Shift With Binding",
            "description": "Should be rejected",
            "action": "date_shift",
            "transform_params": { "max_days": 60, "consistent_with": "account_id" }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422, got: {body}"
    );
    assert!(
        body.to_string().contains("consistent_with"),
        "expected consistent_with error, got: {body}"
    );

    // 2. Create a valid table-agnostic date_shift preset.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Clinical DOB Shift",
            "description": "60-day shift",
            "action": "date_shift",
            "transform_params": { "max_days": 60 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create preset failed: {body}");
    let preset: TransformPresetRecord = serde_json::from_value(body).expect("preset");

    // 3. Updating preset to add consistent_with is rejected.
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{}", preset.id),
        Some(&steward_tok),
        Some(json!({
            "transform_params": { "max_days": 90, "consistent_with": "account_id" }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422, got: {body}"
    );
    assert!(body.to_string().contains("consistent_with"));

    // 4. Importing a preset with consistent_with records an item error.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets/import",
        Some(&steward_tok),
        Some(json!({
            "schema_version": 1,
            "on_conflict": "skip",
            "presets": [{
                "name": "Imported With Binding",
                "description": "Invalid",
                "action": "date_shift",
                "transform_params": { "max_days": 30, "consistent_with": "account_id" }
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "import failed: {body}");
    let import_resp: ImportTransformPresetsResponse =
        serde_json::from_value(body).expect("import resp");
    assert_eq!(import_resp.created_count, 0);
    assert_eq!(import_resp.error_count, 1);
    assert_eq!(
        import_resp.results[0].status,
        ImportTransformPresetStatus::Error
    );
    assert!(
        import_resp.results[0]
            .error
            .as_deref()
            .unwrap_or("")
            .contains("consistent_with")
    );

    // 5. Propagating preset updates preserves compatible target consistent_with bindings
    //    and clears them when the preset switches to an incompatible action.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "CwSource",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "clinical" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn: Connection = serde_json::from_value(body).expect("connection");

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "CwSink",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sink: SinkRecord = serde_json::from_value(body).expect("sink");

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "Clinical Policy",
            "description": "Uses preset with local consistent_with",
            "connection_id": conn.id,
            "sink_id": sink.id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let policy: Policy = serde_json::from_value(body).expect("policy");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{}/versions", policy.id),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "clinical",
                    "table_name": "patients",
                    "columns": [{
                        "column": "birth_date",
                        "action": "date_shift",
                        "classification": "phi.direct",
                        "preset_id": preset.id,
                        "transform_params": {
                            "max_days": 60,
                            "consistent_with": "account_id"
                        }
                    }],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create version failed: {body}");

    // Update preset max_days from 60 -> 90 and propagate.
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{}", preset.id),
        Some(&steward_tok),
        Some(json!({
            "transform_params": { "max_days": 90 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "update preset failed: {body}");

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/transform-presets/{}/propagate", preset.id),
        Some(&steward_tok),
        Some(json!({
            "policy_ids": [policy.id],
            "include_overrides": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "propagate failed: {body}");
    let prop_resp: PropagateTransformPresetResponse =
        serde_json::from_value(body).expect("propagate resp");
    assert_eq!(prop_resp.total_columns_updated, 1);

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/policies/{}/versions?include_definition=true",
            policy.id
        ),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let versions = body.as_array().expect("versions array");
    let birth_date = &versions[0]["definition"]["tables"][0]["columns"][0];
    assert_eq!(birth_date["action"], "date_shift");
    assert_eq!(birth_date["transform_params"]["max_days"], 90);
    assert_eq!(
        birth_date["transform_params"]["consistent_with"], "account_id",
        "compatible consistent_with binding must be preserved during propagation"
    );

    // Update preset to an incompatible action (redact) and propagate: consistent_with must be cleared.
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{}", preset.id),
        Some(&steward_tok),
        Some(json!({
            "action": "redact",
            "transform_params": { "mask_char": "*", "keep_last": 4 }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "update preset to redact failed: {body}"
    );

    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/transform-presets/{}/propagate", preset.id),
        Some(&steward_tok),
        Some(json!({
            "policy_ids": [policy.id],
            "include_overrides": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "propagate redact failed: {body}");

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/policies/{}/versions?include_definition=true",
            policy.id
        ),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let versions = body.as_array().expect("versions array");
    let birth_date = &versions[0]["definition"]["tables"][0]["columns"][0];
    assert_eq!(birth_date["action"], "redact");
    assert!(
        birth_date["transform_params"]
            .get("consistent_with")
            .is_none()
            || birth_date["transform_params"]["consistent_with"].is_null(),
        "incompatible consistent_with must be cleared when propagating redact"
    );
}

#[tokio::test]
async fn transform_preset_usage_supports_summary_mode_and_preset_id_filter() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let admin_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let steward_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let viewer_pw = format!("pw-{}!Aa1", Uuid::new_v4());
    let admin_tok = create_and_login(
        &app,
        &store,
        "preset-filter-admin",
        &admin_pw,
        vec![Role::Admin],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "preset-filter-steward",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "preset-filter-viewer",
        &viewer_pw,
        vec![Role::Viewer],
    )
    .await;

    // Create two custom presets so we can verify filtering returns only the requested preset.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Alpha Mask Preset",
            "description": "Primary mask preset",
            "action": "redact",
            "transform_params": { "mask_char": "*", "keep_last": 2 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create preset A: {body}");
    let preset_a: TransformPresetRecord = serde_json::from_value(body).expect("preset A");

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/transform-presets",
        Some(&steward_tok),
        Some(json!({
            "name": "Beta Mask Preset",
            "description": "Secondary mask preset",
            "action": "redact",
            "transform_params": { "mask_char": "#", "keep_last": 4 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create preset B: {body}");
    let preset_b: TransformPresetRecord = serde_json::from_value(body).expect("preset B");

    // Create connection and sink
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "usage-filter-src",
            "kind": "mssql-bak",
            "config": { "path": "synthetic-usage-filter.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create conn: {body}");
    let conn_id = body["id"].as_str().expect("conn id").to_owned();

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "usage-filter-dst",
            "kind": "clickhouse",
            "config": { "host": "localhost", "port": 8123, "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink: {body}");
    let sink_id = body["id"].as_str().expect("sink id").to_owned();

    // Create two policies with mixed-case names to test ASCII case-insensitive occurrence sorting.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "zeta-policy",
            "description": "Zeta policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create zeta policy: {body}");
    let policy_z_id = body["id"].as_str().expect("policy z id").to_owned();

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "Alpha-Policy",
            "description": "Alpha policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create alpha policy: {body}");
    let policy_a_id = body["id"].as_str().expect("policy a id").to_owned();

    // Policy Z uses preset A (1 baseline + 1 row override) and preset B (1 baseline)
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_z_id}/versions"),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "customers",
                    "mode": "de_identify",
                    "columns": [
                        {
                            "column": "phone",
                            "classification": "public",
                            "action": "redact",
                            "transform_params": { "mask_char": "*", "keep_last": 2 },
                            "preset_id": preset_a.id
                        },
                        {
                            "column": "alt_phone",
                            "classification": "public",
                            "action": "redact",
                            "transform_params": { "mask_char": "#", "keep_last": 4 },
                            "preset_id": preset_b.id
                        }
                    ],
                    "rows": [{
                        "when": "region = 'eu'",
                        "column_overrides": {
                            "phone": {
                                "action": "redact",
                                "transform_params": { "mask_char": "*", "keep_last": 2 },
                                "preset_id": preset_a.id
                            }
                        }
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "policy Z v1: {body}");

    // Policy A uses preset A (1 override)
    let (status, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_a_id}/versions"),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "accounts",
                    "mode": "de_identify",
                    "columns": [
                        {
                            "column": "contact",
                            "classification": "public",
                            "action": "redact",
                            "transform_params": { "mask_char": "X", "keep_last": 1 },
                            "preset_id": preset_a.id
                        }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "policy A v1: {body}");

    // 1. Default full response (no query params)
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets/usage",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "default usage: {body}");
    let full_list: Vec<TransformPresetUsage> = serde_json::from_value(body).expect("full list");

    // 2. Summary-only response (include_occurrences=false)
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/transform-presets/usage?include_occurrences=false",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "summary usage: {body}");
    let summary_list: Vec<TransformPresetUsage> =
        serde_json::from_value(body).expect("summary list");

    assert_eq!(summary_list.len(), full_list.len());
    for (summary, full) in summary_list.iter().zip(full_list.iter()) {
        assert_eq!(summary.preset_id, full.preset_id);
        assert_eq!(summary.baseline_count, full.baseline_count);
        assert_eq!(summary.override_count, full.override_count);
        assert_eq!(summary.affected_policy_count, full.affected_policy_count);
        assert!(
            summary.occurrences.is_empty(),
            "include_occurrences=false must return empty occurrences"
        );
    }

    let summary_a = summary_list
        .iter()
        .find(|u| u.preset_id == preset_a.id)
        .expect("summary preset A");
    assert_eq!(summary_a.baseline_count, 2);
    assert_eq!(summary_a.override_count, 1);
    assert_eq!(summary_a.affected_policy_count, 2);

    // 3. Per-preset detail response (preset_id=<uuid>)
    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/transform-presets/usage?preset_id={}", preset_a.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "filtered usage: {body}");
    let filtered_list: Vec<TransformPresetUsage> =
        serde_json::from_value(body).expect("filtered list");
    assert_eq!(filtered_list.len(), 1);
    let full_a = full_list
        .iter()
        .find(|u| u.preset_id == preset_a.id)
        .expect("full preset A");
    assert_eq!(&filtered_list[0], full_a);
    assert_eq!(filtered_list[0].occurrences.len(), 3);
    // Verify ASCII case-insensitive policy_name sort: Alpha-Policy before zeta-policy,
    // and non-row-override before row-override on the same column.
    assert_eq!(filtered_list[0].occurrences[0].policy_name, "Alpha-Policy");
    assert_eq!(filtered_list[0].occurrences[1].policy_name, "zeta-policy");
    assert!(!filtered_list[0].occurrences[1].is_row_override);
    assert_eq!(filtered_list[0].occurrences[2].policy_name, "zeta-policy");
    assert!(filtered_list[0].occurrences[2].is_row_override);

    // 4. Combined preset_id + include_occurrences=false
    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/transform-presets/usage?preset_id={}&include_occurrences=false",
            preset_b.id
        ),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "filtered summary: {body}");
    let filtered_summary: Vec<TransformPresetUsage> =
        serde_json::from_value(body).expect("filtered summary");
    assert_eq!(filtered_summary.len(), 1);
    assert_eq!(filtered_summary[0].preset_id, preset_b.id);
    assert_eq!(filtered_summary[0].baseline_count, 1);
    assert_eq!(filtered_summary[0].override_count, 0);
    assert_eq!(filtered_summary[0].affected_policy_count, 1);
    assert!(filtered_summary[0].occurrences.is_empty());

    // 5. Unknown preset_id returns empty array
    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/transform-presets/usage?preset_id={}", Uuid::new_v4()),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "unknown preset_id: {body}");
    let empty_list: Vec<TransformPresetUsage> = serde_json::from_value(body).expect("empty list");
    assert!(empty_list.is_empty());

    // 6. Editing preset A immediately updates baseline/override counts without stale caching
    let (status, body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/transform-presets/{}", preset_a.id),
        Some(&steward_tok),
        Some(json!({
            "transform_params": { "mask_char": "X", "keep_last": 1 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch preset A: {body}");

    let (status, body) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/transform-presets/usage?preset_id={}&include_occurrences=false",
            preset_a.id
        ),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "summary after edit: {body}");
    let edited_summary: Vec<TransformPresetUsage> =
        serde_json::from_value(body).expect("edited summary");
    assert_eq!(edited_summary.len(), 1);
    assert_eq!(edited_summary[0].baseline_count, 1);
    assert_eq!(edited_summary[0].override_count, 2);
    assert_eq!(edited_summary[0].affected_policy_count, 2);
    assert!(edited_summary[0].occurrences.is_empty());
}
