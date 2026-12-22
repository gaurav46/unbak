//! Integration tests for typed column `transform_params`, policy version validation,
//! preview parameter parity, and workspace-scoped transform preset CRUD + RBAC + audit trail.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, Connection, DeleteTransformPresetResponse,
    LoginResponse, Policy, PolicyPreviewResponse, PolicyVersion, Role, SinkRecord,
    TransformPresetRecord,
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
