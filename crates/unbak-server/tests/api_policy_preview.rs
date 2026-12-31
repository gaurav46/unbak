//! API integration tests for `POST /api/policies/{id}/preview`:
//! - RBAC enforcement (`samples:view_masked`, `policies:author`/`policies:approve`, `samples:unmask`)
//! - Real `unbak-deid` transform parity across all 9 `ColumnAction` modes
//! - Deterministic synthetic fallback when a column has no cached suggestion
//! - `PolicyCompiler` validation warnings (e.g. forbidden `keep` on `phi.direct` in `lower-env`)
//! - Audited `sample.preview_unmasked` logging with zero raw PHI in audit metadata
//! - Statelessness (no `PolicyVersion` mutation)

#![expect(clippy::expect_used)]

use std::sync::Arc;

use arrow_array::StringArray;
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_core::{Sensitive, Zeroizing};
use unbak_deid::tokenize_array;
use unbak_policy::EntityType;
use unbak_server::models::{
    AuditListResponse, CatalogColumnDto, CatalogTableDto, ClassificationLabel, ColumnAction,
    LoginResponse, PolicyPreviewResponse, PreviewSampleSource, Role,
};
use unbak_server::preview::derive_ephemeral_preview_key;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewClassificationSuggestion, NewUser, build_router,
    hash_password_async, secret_string,
};
use unbak_types::LogicalType;
use uuid::Uuid;

struct PreviewHarness {
    app: Router,
    store: Arc<InMemoryStore>,
    viewer_tok: String,
    steward_tok: String,
    approver_tok: String,
    operator_tok: String,
    policy_id: Uuid,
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
    let is_worker = roles.contains(&Role::Operator);
    let user = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");
    if is_worker {
        store
            .mark_service_account(user.id)
            .await
            .expect("mark worker service account");
    }

    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    let parsed: LoginResponse = serde_json::from_value(body).expect("parse login response");
    parsed.access_token
}

async fn setup_harness() -> PreviewHarness {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let viewer_tok = create_and_login(
        &app,
        &store,
        "pv_viewer",
        "ViewerPass!123",
        vec![Role::Viewer],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "pv_steward",
        "StewardPass!123",
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "pv_approver",
        "ApproverPass!123",
        vec![Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "pv_operator",
        "OperatorPass!123",
        vec![Role::Operator],
    )
    .await;

    // Create source connection and target sink as operator.
    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "clinical-bak",
            "kind": "mssql_bak",
            "config": { "path": "/data/clinical.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create conn: {conn_val}");
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");

    let (status, sink_val) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "clickhouse-dev",
            "kind": "clickhouse",
            "config": { "url": "https://clickhouse.example.com:8443", "database": "clinical_dev" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create sink: {sink_val}");
    let sink_id: Uuid = serde_json::from_value(sink_val["id"].clone()).expect("sink id");

    // Register a snapshot with dbo.Patients catalog columns.
    let mrn_col_id = Uuid::new_v4();
    let dob_col_id = Uuid::new_v4();
    let zip_col_id = Uuid::new_v4();
    let pid_col_id = Uuid::new_v4();
    let snapshot = store
        .register_snapshot(
            conn_id,
            "clinical_20261214.bak".to_owned(),
            Some("ClinicalDW".to_owned()),
            Some("00000010:00000020:0001".to_owned()),
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                estimated_rows: Some(1_000),
                estimated_bytes: Some(128_000),
                description: Some("Synthetic patients".to_owned()),
                columns: vec![
                    CatalogColumnDto {
                        id: pid_col_id,
                        ordinal: 0,
                        name: "patient_id".to_owned(),
                        native_type: "bigint".to_owned(),
                        logical_type: "int64".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: mrn_col_id,
                        ordinal: 1,
                        name: "mrn".to_owned(),
                        native_type: "varchar(20)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.direct".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: dob_col_id,
                        ordinal: 2,
                        name: "date_of_birth".to_owned(),
                        native_type: "date".to_owned(),
                        logical_type: "date32".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.quasi".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: zip_col_id,
                        ordinal: 3,
                        name: "zip_code".to_owned(),
                        native_type: "char(5)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.quasi".to_owned()),
                        description: None,
                    },
                ],
                foreign_keys: Vec::new(),
            }],
        )
        .await
        .expect("register snapshot");

    // Register cached masked + unmasked samples ONLY for `mrn` (leaving `date_of_birth`, `zip_code`,
    // and `patient_id` without suggestions to exercise synthetic fallback).
    store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snapshot.id,
            column_id: mrn_col_id,
            table_ref: "dbo.Patients".to_owned(),
            column_name: "mrn".to_owned(),
            suggested_label: ClassificationLabel::PhiDirect,
            detector: "mrn_pattern".to_owned(),
            score: 0.96,
            match_rate: Some(0.99),
            masked_samples: vec![
                "MRN-****-4821".to_owned(),
                "MRN-****-1094".to_owned(),
                "MRN-****-7732".to_owned(),
            ],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec![
                "MRN-8820-4821".to_owned(),
                "MRN-4190-1094".to_owned(),
                "MRN-6631-7732".to_owned(),
            ])),
        })
        .await
        .expect("register mrn suggestion");

    // Create a lower-env policy as steward.
    let (status, pol_val) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "Lower-Env Clinical Preview Policy",
            "description": "Synthetic lower-env policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create policy: {pol_val}");
    let policy_id: Uuid = serde_json::from_value(pol_val["id"].clone()).expect("policy id");

    PreviewHarness {
        app,
        store,
        viewer_tok,
        steward_tok,
        approver_tok,
        operator_tok,
        policy_id,
        snapshot_id: snapshot.id,
    }
}

#[tokio::test]
async fn preview_rbac_and_audited_unmasked_flow() {
    let h = setup_harness().await;
    let uri = format!("/api/policies/{}/preview", h.policy_id);
    let masked_payload = json!({
        "snapshot_id": h.snapshot_id,
        "table_rule": {
            "schema_name": "dbo",
            "table_name": "Patients",
            "entity_type": "patient",
            "entity_key_column": "patient_id",
            "columns": [{
                "column": "mrn",
                "classification": "phi.direct",
                "action": "tokenize",
                "key_name": "patient-mrn-key"
            }]
        },
        "column": "mrn"
    });

    // Unauthenticated -> 401
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &uri,
        None,
        Some(masked_payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Viewer lacks samples:view_masked & policies:author -> 403
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.viewer_tok),
        Some(masked_payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Operator lacks samples:view_masked & policies:author -> 403
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.operator_tok),
        Some(masked_payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // DataSteward standard masked preview -> 200 OK, never contains unmasked sample values
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(masked_payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "steward preview failed: {body}");
    let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse preview resp");
    assert_eq!(resp.columns.len(), 1);
    assert_eq!(
        resp.columns[0].sample_source,
        PreviewSampleSource::CatalogMasked
    );
    assert!(resp.audit_entry_id.is_none());
    assert_eq!(resp.columns[0].samples[0].input, "MRN-****-4821");
    assert!(
        resp.columns[0]
            .samples
            .iter()
            .all(|s| !s.input.contains("8820")),
        "raw unmasked PHI must never appear in masked preview"
    );

    // DataSteward requesting unmasked preview -> 403 Forbidden
    let mut unmasked_payload = masked_payload.clone();
    unmasked_payload["use_unmasked"] = json!(true);
    unmasked_payload["reason"] = json!("Steward attempting unmasked preview");
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(unmasked_payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Approver requesting unmasked preview without reason -> 422 Validation
    let mut missing_reason_payload = masked_payload.clone();
    missing_reason_payload["use_unmasked"] = json!(true);
    missing_reason_payload["reason"] = json!("   ");
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(missing_reason_payload),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Approver requesting unmasked preview with mandatory reason -> 200 OK + audit log entry
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(unmasked_payload),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "approver unmasked preview failed: {body}"
    );
    let unmasked_resp: PolicyPreviewResponse =
        serde_json::from_value(body).expect("parse unmasked resp");
    assert_eq!(
        unmasked_resp.columns[0].sample_source,
        PreviewSampleSource::CatalogUnmasked
    );
    assert_eq!(unmasked_resp.columns[0].samples[0].input, "MRN-8820-4821");
    let audit_id = unmasked_resp
        .audit_entry_id
        .expect("unmasked preview must record audit entry");

    // Verify `sample.preview_unmasked` audit entry exists and contains ZERO sample values.
    let (status, audit_val) = send_json(
        &h.app,
        Method::GET,
        "/api/audit",
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit_list: AuditListResponse = serde_json::from_value(audit_val).expect("parse audit");
    let entry = audit_list
        .entries
        .iter()
        .find(|e| e.id == audit_id)
        .expect("audit entry present");
    assert_eq!(entry.action, "sample.preview_unmasked");
    let meta_str = entry.metadata.to_string();
    assert!(!meta_str.contains("MRN-8820-4821"));
    assert!(!meta_str.contains("tok_"));

    // Verify statelessness: zero policy versions were created.
    let versions = h
        .store
        .list_policy_versions(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            h.policy_id,
            None,
            false,
        )
        .await
        .expect("list versions");
    assert!(
        versions.is_empty(),
        "preview must not create policy versions"
    );
}

#[tokio::test]
async fn preview_all_actions_parity_synthetic_fallback_and_compiler_warnings() {
    let h = setup_harness().await;
    let uri = format!("/api/policies/{}/preview", h.policy_id);

    // Preview all 9 ColumnAction modes across catalog + synthetic columns.
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "entity_type": "patient",
                "entity_key_column": "patient_id",
                "columns": [
                    { "column": "mrn", "classification": "phi.direct", "action": "tokenize", "key_name": "patient-mrn-key" },
                    { "column": "date_of_birth", "classification": "phi.quasi", "action": "date_shift", "key_name": "dob-shift-key" },
                    { "column": "zip_code", "classification": "phi.quasi", "action": "generalize" },
                    { "column": "patient_id", "classification": "public", "action": "keep" }
                ]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "multi-column preview: {body}");
    let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse resp");
    assert_eq!(resp.snapshot_id, Some(h.snapshot_id));
    assert_eq!(resp.columns.len(), 4);

    // Verify exact transform parity with unbak-deid for `mrn`.
    let mrn = &resp.columns[0];
    assert_eq!(mrn.action, ColumnAction::Tokenize);
    assert_eq!(mrn.sample_source, PreviewSampleSource::CatalogMasked);
    let key = derive_ephemeral_preview_key(h.policy_id, "dbo.Patients", "mrn", "patient-mrn-key")
        .expect("key");
    let expected = tokenize_array(
        "mrn",
        &StringArray::from(vec!["MRN-****-4821", "MRN-****-1094", "MRN-****-7732"]),
        &LogicalType::Utf8,
        &EntityType::Patient,
        &key,
        false,
    )
    .expect("tokenize_array");
    let expected_str = expected
        .as_any()
        .downcast_ref::<StringArray>()
        .expect("utf8");
    assert_eq!(
        mrn.samples[0].output.as_deref(),
        Some(expected_str.value(0))
    );

    // Verify synthetic fallback on `date_of_birth` and `zip_code`.
    assert_eq!(
        resp.columns[1].sample_source,
        PreviewSampleSource::Synthetic
    );
    assert_eq!(
        resp.columns[1].samples[4].output.as_deref(),
        Some("1936-01-01")
    );
    assert_eq!(
        resp.columns[2].sample_source,
        PreviewSampleSource::Synthetic
    );
    assert_eq!(resp.columns[2].samples[0].output.as_deref(), Some("021"));

    // Verify PolicyCompiler warning when `keep` is chosen for `phi.direct` in `lower-env`.
    let (status, warn_body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "entity_type": "patient",
                "entity_key_column": "patient_id",
                "columns": [
                    { "column": "mrn", "classification": "phi.direct", "action": "keep" }
                ]
            },
            "column": "mrn"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "warning preview: {warn_body}");
    let warn_resp: PolicyPreviewResponse = serde_json::from_value(warn_body).expect("parse warn");
    assert!(
        warn_resp.columns[0]
            .warnings
            .iter()
            .any(|w| w.contains("lower-env") && w.contains("phi.direct")),
        "expected PolicyCompiler lower-env warning, got {:?}",
        warn_resp.columns[0].warnings
    );
}

#[tokio::test]
async fn preview_rejects_cross_connection_snapshot_idor_without_audit_entry() {
    let h = setup_harness().await;

    // Create a second connection + snapshot with sensitive samples.
    let (status, conn2_val) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "other-tenant-bak",
            "kind": "mssql_bak",
            "config": { "path": "/data/other-tenant.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create conn2: {conn2_val}");
    let conn2_id: Uuid = serde_json::from_value(conn2_val["id"].clone()).expect("conn2 id");

    let other_mrn_col_id = Uuid::new_v4();
    let other_snap = h
        .store
        .register_snapshot(
            conn2_id,
            "other_20261214.bak".to_owned(),
            Some("OtherDW".to_owned()),
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                primary_key: Vec::new(),
                estimated_rows: Some(10),
                estimated_bytes: Some(1024),
                description: None,
                columns: vec![CatalogColumnDto {
                    id: other_mrn_col_id,
                    ordinal: 0,
                    name: "mrn".to_owned(),
                    native_type: "varchar(20)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: false,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("phi.direct".to_owned()),
                    description: None,
                }],
                foreign_keys: Vec::new(),
            }],
        )
        .await
        .expect("register other snapshot");
    h.store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: other_snap.id,
            column_id: other_mrn_col_id,
            table_ref: "dbo.Patients".to_owned(),
            column_name: "mrn".to_owned(),
            suggested_label: ClassificationLabel::PhiDirect,
            detector: "mrn_pattern".to_owned(),
            score: 0.99,
            match_rate: Some(1.0),
            masked_samples: vec!["OTHER-****-9999".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec!["OTHER-RAW-9999".to_owned()])),
        })
        .await
        .expect("add other suggestion");

    let uri = format!("/api/policies/{}/preview", h.policy_id);
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(json!({
            "snapshot_id": other_snap.id,
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [
                    { "column": "mrn", "classification": "phi.direct", "action": "keep" }
                ]
            },
            "column": "mrn",
            "use_unmasked": true,
            "reason": "Attempting cross-connection snapshot access"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "IDOR must return 422: {body}"
    );

    // Ensure no `sample.preview_unmasked` audit event was appended for the rejected IDOR request.
    let (audit_status, audit_body) = send_json(
        &h.app,
        Method::GET,
        "/api/audit",
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(audit_status, StatusCode::OK);
    let audit_resp: AuditListResponse = serde_json::from_value(audit_body).expect("parse audit");
    assert!(
        !audit_resp
            .entries
            .iter()
            .any(|e| e.action == "sample.preview_unmasked"),
        "rejected IDOR request must not pollute audit log"
    );
}

#[tokio::test]
async fn preview_invalid_request_does_not_pollute_audit_log_and_enforces_bounds() {
    let h = setup_harness().await;
    let uri = format!("/api/policies/{}/preview", h.policy_id);

    // Invalid column filter with `use_unmasked: true` must return 422 and write zero audit entries.
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [
                    { "column": "mrn", "classification": "phi.direct", "action": "tokenize", "key_name": "k1" }
                ]
            },
            "column": "nonexistent_column",
            "use_unmasked": true,
            "reason": "Invalid column should not be audited"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "unknown col: {body}"
    );

    // Duplicate columns must return 422.
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [
                    { "column": "mrn", "classification": "phi.direct", "action": "redact" },
                    { "column": "mrn", "classification": "phi.direct", "action": "redact" }
                ]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "dup col: {body}");

    // > MAX_PREVIEW_COLUMNS must return 422.
    let many_cols: Vec<Value> = (0..=unbak_server::models::MAX_PREVIEW_COLUMNS)
        .map(|i| json!({ "column": format!("col_{i}"), "classification": "public", "action": "keep" }))
        .collect();
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": many_cols
            }
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "too many cols: {body}"
    );

    // Oversized HTTP body (> PREVIEW_MAX_BODY_BYTES) must return 413 Payload Too Large.
    let oversized_body = format!(
        r#"{{"table_rule":{{"schema_name":"dbo","table_name":"Patients","columns":[{{"column":"mrn","action":"redact"}}]}},"reason":"{}"}}"#,
        "x".repeat(unbak_server::api::PREVIEW_MAX_BODY_BYTES + 1024)
    );
    let req = Request::builder()
        .method(Method::POST)
        .uri(&uri)
        .header(header::AUTHORIZATION, format!("Bearer {}", h.steward_tok))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(oversized_body))
        .expect("oversized req");
    let resp = h.app.clone().oneshot(req).await.expect("oneshot");
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // Audit log must still have zero `sample.preview_unmasked` entries.
    let (audit_status, audit_body) = send_json(
        &h.app,
        Method::GET,
        "/api/audit",
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(audit_status, StatusCode::OK);
    let audit_resp: AuditListResponse = serde_json::from_value(audit_body).expect("parse audit");
    assert!(
        !audit_resp
            .entries
            .iter()
            .any(|e| e.action == "sample.preview_unmasked"),
        "invalid preview requests must not pollute audit log"
    );
}

#[tokio::test]
async fn store_load_policy_preview_context_enforces_rbac_and_deterministic_suggestions() {
    let h = setup_harness().await;

    // Defense-in-depth: direct call to store.load_policy_preview_context with a viewer
    // must fail with Forbidden.
    let (me_status, me_body) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(me_status, StatusCode::OK);
    let viewer_profile: unbak_server::models::UserProfile =
        serde_json::from_value(me_body).expect("parse viewer profile");
    let viewer_auth = unbak_server::AuthUser::interactive(viewer_profile);
    let req = unbak_server::models::PolicyPreviewRequest {
        snapshot_id: Some(h.snapshot_id),
        table_rule: unbak_server::models::PolicyTableRule {
            mode: unbak_server::models::TableMode::DeIdentify,
            incremental: None,
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            entity_type: None,
            entity_key_column: None,
            columns: vec![unbak_server::models::PolicyColumnRule {
                column: "mrn".to_owned(),
                output_name: None,
                classification: Some(ClassificationLabel::PhiDirect),
                action: ColumnAction::Redact,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            }],
            rows: Vec::new(),
            where_filter: None,
        },
        column: Some("mrn".to_owned()),
        row_rule_index: None,
        row_filter: None,
        use_unmasked: false,
        reason: None,
    };
    let err = h
        .store
        .load_policy_preview_context(&viewer_auth, h.policy_id, &req)
        .await
        .expect_err("viewer must be forbidden at store boundary");
    assert!(matches!(err, unbak_server::ServerError::Forbidden(_)));

    // Add a higher-score suggestion for `mrn` and verify deterministic selection picks it.
    let high_score_col_id = Uuid::new_v4();
    h.store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: h.snapshot_id,
            column_id: high_score_col_id,
            table_ref: "dbo.Patients".to_owned(),
            column_name: "mrn".to_owned(),
            suggested_label: ClassificationLabel::PhiDirect,
            detector: "mrn_high_conf".to_owned(),
            score: 0.999,
            match_rate: Some(1.0),
            masked_samples: vec!["MRN-HIGH-0001".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec!["MRN-HIGH-RAW-0001".to_owned()])),
        })
        .await
        .expect("add high-score suggestion");

    let uri = format!("/api/policies/{}/preview", h.policy_id);
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [
                    { "column": "mrn", "classification": "phi.direct", "action": "keep" }
                ]
            },
            "column": "mrn"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "deterministic suggestion preview: {body}"
    );
    let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse resp");
    assert_eq!(resp.columns[0].samples[0].input, "MRN-HIGH-0001");
}

#[tokio::test]
async fn lower_env_semi_structured_cast_and_generalize_rejected_on_version_and_warned_on_preview() {
    let h = setup_harness().await;

    // Fetch connection_id and sink_id from the lower-env policy to create a prod-analytics policy.
    let (pol_status, pol_list) = send_json(
        &h.app,
        Method::GET,
        "/api/policies",
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(pol_status, StatusCode::OK, "list policies: {pol_list}");
    let pol_body = pol_list
        .as_array()
        .expect("policies array")
        .iter()
        .find(|p| p["id"] == json!(h.policy_id))
        .expect("lower-env policy in list");
    let conn_id: Uuid = serde_json::from_value(pol_body["connection_id"].clone()).expect("conn_id");
    let sink_id: Uuid = serde_json::from_value(pol_body["sink_id"].clone()).expect("sink_id");

    let (prod_status, prod_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "Prod-Analytics Semi-Structured Policy",
            "description": "Synthetic prod-analytics policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(
        prod_status,
        StatusCode::CREATED,
        "create prod policy: {prod_body}"
    );
    let prod_policy_id: Uuid =
        serde_json::from_value(prod_body["id"].clone()).expect("prod_policy_id");

    let lower_versions_uri = format!("/api/policies/{}/versions", h.policy_id);
    let lower_preview_uri = format!("/api/policies/{}/preview", h.policy_id);
    let prod_versions_uri = format!("/api/policies/{prod_policy_id}/versions");

    let cases = [
        (
            "json_mask",
            "$.patient.ssn",
            "cast",
            json!({ "target_type": "utf8" }),
        ),
        (
            "json_mask",
            "$.patient.dob",
            "generalize",
            json!({ "mode": "year_only" }),
        ),
        (
            "xml_mask",
            "/record/patient/ssn",
            "cast",
            json!({ "target_type": "utf8" }),
        ),
        (
            "xml_mask",
            "/record/patient/dob",
            "generalize",
            json!({ "mode": "year_only" }),
        ),
    ];

    for (parent_action, path, sub_action, sub_params) in cases {
        for classification in ["phi.direct", "free_text_possible_phi"] {
            let table_rule = json!({
                "schema_name": "dbo",
                "table_name": "patients",
                "entity_type": null,
                "entity_key_column": null,
                "columns": [{
                    "column": "payload",
                    "classification": classification,
                    "action": parent_action,
                    "entity_type": null,
                    "key_name": null,
                    "transform_params": {
                        "path_rules": [{
                            "path": path,
                            "action": sub_action,
                            "transform_params": sub_params
                        }],
                        "on_parse_error": "null"
                    }
                }]
            });

            // Lower-env version creation must fail with HTTP 422.
            let (ver_status, ver_body) = send_json(
                &h.app,
                Method::POST,
                &lower_versions_uri,
                Some(&h.steward_tok),
                Some(json!({ "definition": { "tables": [table_rule.clone()] } })),
            )
            .await;
            assert_eq!(
                ver_status,
                StatusCode::UNPROCESSABLE_ENTITY,
                "expected 422 for {parent_action}/{sub_action} on {classification}, got {ver_body}"
            );
            let err_text = ver_body.to_string();
            assert!(
                err_text.contains(sub_action)
                    && err_text.contains(parent_action)
                    && err_text.contains(classification)
                    && err_text.contains("path_rules[0]"),
                "unexpected 422 body: {err_text}"
            );

            // Lower-env preview must surface PolicyCompiler LowerEnvKeepForbidden warning.
            let (prev_status, prev_body) = send_json(
                &h.app,
                Method::POST,
                &lower_preview_uri,
                Some(&h.steward_tok),
                Some(json!({ "table_rule": table_rule })),
            )
            .await;
            assert_eq!(
                prev_status,
                StatusCode::OK,
                "preview should succeed with warnings: {prev_body}"
            );
            let resp: PolicyPreviewResponse =
                serde_json::from_value(prev_body).expect("parse preview resp");
            assert!(
                !resp.columns[0].warnings.is_empty(),
                "expected non-empty preview warnings for {parent_action}/{sub_action} on {classification}"
            );
            assert!(
                resp.columns[0]
                    .warnings
                    .iter()
                    .any(|w| w.contains("lower-env")),
                "expected lower-env warning, got {:?}",
                resp.columns[0].warnings
            );
        }

        // phi.quasi in lower-env remains allowed.
        let quasi_table_rule = json!({
            "schema_name": "dbo",
            "table_name": "patients",
            "entity_type": null,
            "entity_key_column": null,
            "columns": [{
                "column": "payload",
                "classification": "phi.quasi",
                "action": parent_action,
                "entity_type": null,
                "key_name": null,
                "transform_params": {
                    "path_rules": [{
                        "path": path,
                        "action": sub_action,
                        "transform_params": sub_params
                    }],
                    "on_parse_error": "null"
                }
            }]
        });
        let (quasi_status, quasi_body) = send_json(
            &h.app,
            Method::POST,
            &lower_versions_uri,
            Some(&h.steward_tok),
            Some(json!({ "definition": { "tables": [quasi_table_rule] } })),
        )
        .await;
        assert_eq!(
            quasi_status,
            StatusCode::CREATED,
            "phi.quasi should be allowed in lower-env for {parent_action}/{sub_action}: {quasi_body}"
        );

        // prod-analytics remains allowed even on phi.direct.
        let prod_table_rule = json!({
            "schema_name": "dbo",
            "table_name": "patients",
            "entity_type": null,
            "entity_key_column": null,
            "columns": [{
                "column": "payload",
                "classification": "phi.direct",
                "action": parent_action,
                "entity_type": null,
                "key_name": null,
                "transform_params": {
                    "path_rules": [{
                        "path": path,
                        "action": sub_action,
                        "transform_params": sub_params
                    }],
                    "on_parse_error": "null"
                }
            }]
        });
        let (prod_ver_status, prod_ver_body) = send_json(
            &h.app,
            Method::POST,
            &prod_versions_uri,
            Some(&h.steward_tok),
            Some(json!({ "definition": { "tables": [prod_table_rule] } })),
        )
        .await;
        assert_eq!(
            prod_ver_status,
            StatusCode::CREATED,
            "prod-analytics should allow {parent_action}/{sub_action} on phi.direct: {prod_ver_body}"
        );
    }
}

#[tokio::test]
async fn preview_rejects_excessive_recursive_descent_and_bounds_deep_traversal() {
    let h = setup_harness().await;

    let nested_json_26 = format!(r#"{}"MARKER_JSON_26"{}"#, "[".repeat(26), "]".repeat(26));
    let nested_xml_24 = format!("{}MARKER_XML_24{}", "<a>".repeat(24), "</a>".repeat(24));
    let deep_json_90 = format!(
        r#"{}"MARKER_JSON_90"{}"#,
        r#"{"a":"#.repeat(90),
        "}".repeat(90)
    );
    let deep_xml_90 = format!("{}MARKER_XML_90{}", "<a>".repeat(90), "</a>".repeat(90));
    let legit_json = r#"{"outer":{"inner":{"ssn":"123-45-6789"}}}"#.to_owned();
    let legit_xml =
        "<root><patient><nested><mrn>84920194</mrn></nested></patient></root>".to_owned();

    for (col_name, samples) in [
        ("payload_json_26", vec![nested_json_26]),
        ("payload_xml_24", vec![nested_xml_24]),
        ("payload_json_90", vec![deep_json_90]),
        ("payload_xml_90", vec![deep_xml_90]),
        ("payload_json_legit", vec![legit_json]),
        ("payload_xml_legit", vec![legit_xml]),
    ] {
        h.store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: h.snapshot_id,
                column_id: Uuid::new_v4(),
                table_ref: "dbo.Patients".to_owned(),
                column_name: col_name.to_owned(),
                suggested_label: ClassificationLabel::PhiDirect,
                detector: "semi_structured_test".to_owned(),
                score: 0.99,
                match_rate: Some(1.0),
                masked_samples: samples.clone(),
                unmasked_samples: Sensitive::new(Zeroizing::new(samples)),
            })
            .await
            .expect("register semi-structured suggestion");
    }

    let uri = format!("/api/policies/{}/preview", h.policy_id);

    // 1. Repeated `..*` (14x) and repeated `..field` (4x) must be rejected with 422 in bounded time.
    for bad_json_path in [format!("${}", "..*".repeat(14)), "$..a..b..c..d".to_owned()] {
        let start = std::time::Instant::now();
        let (status, body) = send_json(
            &h.app,
            Method::POST,
            &uri,
            Some(&h.steward_tok),
            Some(json!({
                "table_rule": {
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        {
                            "column": "payload_json_26",
                            "classification": "phi.direct",
                            "action": "json_mask",
                            "transform_params": {
                                "on_parse_error": "null",
                                "path_rules": [
                                    {
                                        "path": bad_json_path,
                                        "action": "redact",
                                        "transform_params": { "mask_char": "*", "keep_last": 0 }
                                    }
                                ]
                            }
                        }
                    ]
                },
                "column": "payload_json_26"
            })),
        )
        .await;
        assert!(
            start.elapsed() < std::time::Duration::from_millis(250),
            "rejected JSONPath preview took too long: {:?}",
            start.elapsed()
        );
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for pathological JSONPath: {body}"
        );
        let body_str = body.to_string();
        assert!(
            body_str.contains("invalid JSONPath"),
            "expected JSONPath validation error, got: {body}"
        );
        assert!(
            !body_str.contains("MARKER_JSON_26"),
            "error response must not leak sample values: {body}"
        );
    }

    // 2. Repeated `//*` (13x) and repeated `//elem` (4x) must be rejected with 422 in bounded time.
    for bad_xml_path in ["//*".repeat(13), "//a//b//c//d".to_owned()] {
        let start = std::time::Instant::now();
        let (status, body) = send_json(
            &h.app,
            Method::POST,
            &uri,
            Some(&h.steward_tok),
            Some(json!({
                "table_rule": {
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        {
                            "column": "payload_xml_24",
                            "classification": "phi.direct",
                            "action": "xml_mask",
                            "transform_params": {
                                "on_parse_error": "null",
                                "path_rules": [
                                    {
                                        "path": bad_xml_path,
                                        "action": "redact",
                                        "transform_params": { "mask_char": "*", "keep_last": 0 }
                                    }
                                ]
                            }
                        }
                    ]
                },
                "column": "payload_xml_24"
            })),
        )
        .await;
        assert!(
            start.elapsed() < std::time::Duration::from_millis(250),
            "rejected XPath preview took too long: {:?}",
            start.elapsed()
        );
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for pathological XPath: {body}"
        );
        let body_str = body.to_string();
        assert!(
            body_str.contains("invalid XPath"),
            "expected XPath validation error, got: {body}"
        );
        assert!(
            !body_str.contains("MARKER_XML_24"),
            "error response must not leak sample values: {body}"
        );
    }

    // 3. Legitimate recursive descent paths (`$..ssn`, `//patient//mrn`) succeed with HTTP 200.
    let (status_j, body_j) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [
                    {
                        "column": "payload_json_legit",
                        "classification": "phi.direct",
                        "action": "json_mask",
                        "transform_params": {
                            "on_parse_error": "null",
                            "path_rules": [
                                {
                                    "path": "$..ssn",
                                    "action": "redact",
                                    "transform_params": { "mask_char": "*", "keep_last": 4 }
                                }
                            ]
                        }
                    }
                ]
            },
            "column": "payload_json_legit"
        })),
    )
    .await;
    assert_eq!(status_j, StatusCode::OK, "legit JSONPath preview: {body_j}");
    let resp_j: PolicyPreviewResponse = serde_json::from_value(body_j).expect("parse json resp");
    let out_j = resp_j.columns[0].samples[0]
        .output
        .as_deref()
        .expect("masked json output");
    assert!(out_j.contains("***-**-6789"));
    assert!(!out_j.contains("123-45-6789"));

    let (status_x, body_x) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.steward_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [
                    {
                        "column": "payload_xml_legit",
                        "classification": "phi.direct",
                        "action": "xml_mask",
                        "transform_params": {
                            "on_parse_error": "null",
                            "path_rules": [
                                {
                                    "path": "//patient//mrn",
                                    "action": "redact",
                                    "transform_params": { "mask_char": "*", "keep_last": 4 }
                                }
                            ]
                        }
                    }
                ]
            },
            "column": "payload_xml_legit"
        })),
    )
    .await;
    assert_eq!(status_x, StatusCode::OK, "legit XPath preview: {body_x}");
    let resp_x: PolicyPreviewResponse = serde_json::from_value(body_x).expect("parse xml resp");
    let out_x = resp_x.columns[0].samples[0]
        .output
        .as_deref()
        .expect("masked xml output");
    assert!(out_x.contains("<mrn>****0194</mrn>"));
    assert!(!out_x.contains("84920194"));

    // 4. Valid 3-descendant paths on depth-90 nested samples abort via traversal budget in bounded
    // time and return value-free warnings without leaking sample markers.
    for (col_name, action, path, marker) in [
        (
            "payload_json_90",
            "json_mask",
            "$..a..a..a",
            "MARKER_JSON_90",
        ),
        ("payload_xml_90", "xml_mask", "//a//a//a", "MARKER_XML_90"),
    ] {
        let start = std::time::Instant::now();
        let (status, body) = send_json(
            &h.app,
            Method::POST,
            &uri,
            Some(&h.steward_tok),
            Some(json!({
                "table_rule": {
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        {
                            "column": col_name,
                            "classification": "phi.direct",
                            "action": action,
                            "transform_params": {
                                "on_parse_error": "null",
                                "path_rules": [
                                    {
                                        "path": path,
                                        "action": "redact",
                                        "transform_params": { "mask_char": "*", "keep_last": 0 }
                                    }
                                ]
                            }
                        }
                    ]
                },
                "column": col_name
            })),
        )
        .await;
        assert!(
            start.elapsed() < std::time::Duration::from_millis(250),
            "budget-limited preview for {col_name} took too long: {:?}",
            start.elapsed()
        );
        assert_eq!(status, StatusCode::OK, "budget-limited preview: {body}");
        let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse resp");
        assert!(
            resp.columns[0].samples[0].output.is_none(),
            "budget-exceeded preview must produce null output"
        );
        assert!(
            resp.columns[0]
                .warnings
                .iter()
                .any(|w| w.contains("traversal step budget")),
            "expected traversal budget warning, got {:?}",
            resp.columns[0].warnings
        );
        for warning in &resp.columns[0].warnings {
            assert!(
                !warning.contains(marker),
                "warning must not leak sample values: {warning}"
            );
        }
    }
}

#[tokio::test]
async fn preview_xml_mask_drop_enforces_text_and_root_paths() {
    let h = setup_harness().await;
    let uri = format!("/api/policies/{}/preview", h.policy_id);

    for xpath in ["/record/patient/ssn/text()", "//ssn/text()", "/record"] {
        let (status, body) = send_json(
            &h.app,
            Method::POST,
            &uri,
            Some(&h.steward_tok),
            Some(json!({
                "table_rule": {
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "entity_type": "patient",
                    "entity_key_column": "patient_id",
                    "columns": [
                        {
                            "column": "clinical_xml",
                            "action": "xml_mask",
                            "classification": "phi.direct",
                            "transform_params": {
                                "path_rules": [
                                    { "path": xpath, "action": "drop" }
                                ],
                                "on_parse_error": "null"
                            }
                        }
                    ]
                }
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "preview failed for {xpath}: {body}");
        let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse resp");
        let col = &resp.columns[0];
        assert!(
            col.warnings.is_empty(),
            "unexpected warnings for {xpath}: {:?}",
            col.warnings
        );
        assert!(
            !col.samples.is_empty(),
            "expected synthetic XML samples for {xpath}"
        );
        for sample in &col.samples {
            if xpath == "/record" {
                assert!(
                    sample.output.is_none(),
                    "root drop must emit null for {xpath}, got: {:?}",
                    sample.output
                );
            } else {
                let rendered = sample
                    .output
                    .as_deref()
                    .expect("text() drop should preserve XML structure");
                assert!(
                    !rendered.contains("123-45-6789"),
                    "raw SSN leaked for {xpath}: {rendered}"
                );
                assert!(
                    rendered.contains("<ssn></ssn>"),
                    "expected empty <ssn></ssn> after text() drop for {xpath}: {rendered}"
                );
            }
        }
    }
}

#[tokio::test]
async fn unmasked_preview_audits_and_projects_all_accessed_columns() {
    let h = setup_harness().await;
    let uri = format!("/api/policies/{}/preview", h.policy_id);

    // Seed row-aligned masked & unmasked table samples including columns outside `table_rule.columns`.
    let table_cols = vec![
        "patient_id".to_owned(),
        "mrn".to_owned(),
        "ssn".to_owned(),
        "status".to_owned(),
        "tier".to_owned(),
        "secret_note".to_owned(),
    ];
    let masked_rows = vec![
        vec![
            Some("1001".to_owned()),
            Some("MRN-****-4821".to_owned()),
            Some("***-**-0001".to_owned()),
            Some("active".to_owned()),
            Some("vip".to_owned()),
            Some("***".to_owned()),
        ],
        vec![
            Some("1002".to_owned()),
            Some("MRN-****-1094".to_owned()),
            Some("***-**-0002".to_owned()),
            Some("closed".to_owned()),
            Some("std".to_owned()),
            Some("***".to_owned()),
        ],
    ];
    let unmasked_rows = vec![
        vec![
            Some("1001".to_owned()),
            Some("MRN-8820-4821".to_owned()),
            Some("100-10-0001".to_owned()),
            Some("active".to_owned()),
            Some("vip".to_owned()),
            Some("PRIVATE-NOTE-1".to_owned()),
        ],
        vec![
            Some("1002".to_owned()),
            Some("MRN-9911-1094".to_owned()),
            Some("200-20-0002".to_owned()),
            Some("closed".to_owned()),
            Some("std".to_owned()),
            Some("PRIVATE-NOTE-2".to_owned()),
        ],
    ];
    h.store
        .register_table_samples(
            h.snapshot_id,
            "dbo.Patients".to_owned(),
            table_cols,
            masked_rows,
            Some(Sensitive::new(Zeroizing::new(unmasked_rows))),
        )
        .await
        .expect("register table samples");

    let fetch_audit_columns = |audit_id: Uuid| {
        let app = h.app.clone();
        let tok = h.approver_tok.clone();
        async move {
            let (status, audit_val) =
                send_json(&app, Method::GET, "/api/audit", Some(&tok), None).await;
            assert_eq!(status, StatusCode::OK);
            let audit_list: AuditListResponse =
                serde_json::from_value(audit_val).expect("parse audit");
            let entry = audit_list
                .entries
                .into_iter()
                .find(|e| e.id == audit_id)
                .expect("audit entry present");
            assert_eq!(entry.action, "sample.preview_unmasked");
            let cols: Vec<String> = serde_json::from_value(entry.metadata["columns"].clone())
                .expect("parse metadata.columns");
            cols
        }
    };

    // 1. `row_filter` referencing `ssn` while targeting only `patient_id` must audit `ssn`.
    let row_filter_payload = json!({
        "table_rule": {
            "schema_name": "dbo",
            "table_name": "Patients",
            "columns": [{ "column": "patient_id", "action": "keep" }]
        },
        "row_filter": "ssn RLIKE '^100-10-'",
        "use_unmasked": true,
        "reason": "verify patient_id formatting"
    });
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(row_filter_payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "row_filter preview: {body}");
    let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse resp");
    assert_eq!(resp.matched_rows, 1);
    let audit_id = resp.audit_entry_id.expect("audit entry id");
    assert_eq!(
        fetch_audit_columns(audit_id).await,
        vec!["patient_id".to_owned(), "ssn".to_owned()]
    );

    // Direct store boundary check: `ctx.table_rows` must be projected strictly to accessed columns.
    let (me_status, me_body) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(me_status, StatusCode::OK);
    let approver_profile: unbak_server::models::UserProfile =
        serde_json::from_value(me_body).expect("parse approver profile");
    let approver_auth = unbak_server::AuthUser::interactive(approver_profile);
    let parsed_req: unbak_server::models::PolicyPreviewRequest =
        serde_json::from_value(row_filter_payload).expect("parse preview req");
    let ctx = h
        .store
        .load_policy_preview_context(&approver_auth, h.policy_id, &parsed_req)
        .await
        .expect("load preview context");
    let loaded_rows = ctx.table_rows.expect("table_rows loaded");
    assert_eq!(
        loaded_rows.columns(),
        &["patient_id".to_owned(), "ssn".to_owned()]
    );
    assert!(
        loaded_rows.rows().iter().all(|r| r.len() == 2),
        "projected rows must contain only the 2 audited columns"
    );

    // 2. `exclude_when`, `when`, and `entity_key_column` must all be audited and deduplicated
    // (`mrn` appears in both `column_samples` and `table_rows`), while unreferenced `ssn` and
    // `secret_note` are omitted from both audit metadata and `ctx.table_rows`.
    let rules_payload = json!({
        "table_rule": {
            "schema_name": "dbo",
            "table_name": "Patients",
            "entity_type": "patient",
            "entity_key_column": "patient_id",
            "columns": [
                { "column": "mrn", "classification": "phi.direct", "action": "tokenize", "key_name": "patient-mrn-key" }
            ],
            "rows": [
                { "exclude_when": "status = 'closed'" },
                {
                    "when": "tier = 'vip'",
                    "column_overrides": {
                        "mrn": { "action": "null" }
                    }
                }
            ]
        },
        "use_unmasked": true,
        "reason": "verify conditional row rules"
    });
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(rules_payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "row rules preview: {body}");
    let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse resp");
    assert_eq!(resp.matched_rows, 2);
    assert!(resp.rows[1].excluded);
    assert!(resp.rows[0].cells["mrn"].overridden);
    let audit_id = resp.audit_entry_id.expect("audit entry id");
    assert_eq!(
        fetch_audit_columns(audit_id).await,
        vec![
            "mrn".to_owned(),
            "patient_id".to_owned(),
            "status".to_owned(),
            "tier".to_owned(),
        ]
    );
    let rules_req: unbak_server::models::PolicyPreviewRequest =
        serde_json::from_value(rules_payload).expect("parse rules req");
    let rules_ctx = h
        .store
        .load_policy_preview_context(&approver_auth, h.policy_id, &rules_req)
        .await
        .expect("load rules preview context");
    let rules_table = rules_ctx.table_rows.expect("rules table_rows loaded");
    assert!(
        !rules_table
            .columns()
            .iter()
            .any(|c| c == "ssn" || c == "secret_note")
    );
    assert_eq!(
        rules_table.columns(),
        &[
            "patient_id".to_owned(),
            "mrn".to_owned(),
            "status".to_owned(),
            "tier".to_owned(),
        ]
    );

    // 3. Bypassing a row rule's `when` via `row_rule_index` omits its column from audit & projection.
    let bypass_payload = json!({
        "table_rule": {
            "schema_name": "dbo",
            "table_name": "Patients",
            "columns": [{ "column": "patient_id", "action": "keep" }],
            "rows": [
                {
                    "when": "tier = 'vip'",
                    "column_overrides": {
                        "patient_id": { "action": "null" }
                    }
                }
            ]
        },
        "row_rule_index": 0,
        "use_unmasked": true,
        "reason": "preview explicit row rule override"
    });
    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(bypass_payload),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "bypass preview: {body}");
    let resp: PolicyPreviewResponse = serde_json::from_value(body).expect("parse resp");
    let audit_id = resp.audit_entry_id.expect("audit entry id");
    assert_eq!(
        fetch_audit_columns(audit_id).await,
        vec!["patient_id".to_owned()]
    );

    // 4. Invalid `row_filter` with `use_unmasked: true` must fail with 400 and append no audit entry.
    let (status_before, audit_before_val) = send_json(
        &h.app,
        Method::GET,
        "/api/audit",
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(status_before, StatusCode::OK);
    let count_before = serde_json::from_value::<AuditListResponse>(audit_before_val)
        .expect("parse audit before")
        .entries
        .into_iter()
        .filter(|e| e.action == "sample.preview_unmasked")
        .count();

    let (bad_status, _bad_body) = send_json(
        &h.app,
        Method::POST,
        &uri,
        Some(&h.approver_tok),
        Some(json!({
            "table_rule": {
                "schema_name": "dbo",
                "table_name": "Patients",
                "columns": [{ "column": "patient_id", "action": "keep" }]
            },
            "row_filter": "ssn === invalid_syntax",
            "use_unmasked": true,
            "reason": "should reject before audit"
        })),
    )
    .await;
    assert_eq!(bad_status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status_after, audit_after_val) = send_json(
        &h.app,
        Method::GET,
        "/api/audit",
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(status_after, StatusCode::OK);
    let count_after = serde_json::from_value::<AuditListResponse>(audit_after_val)
        .expect("parse audit after")
        .entries
        .into_iter()
        .filter(|e| e.action == "sample.preview_unmasked")
        .count();
    assert_eq!(
        count_before, count_after,
        "invalid row_filter must not append sample.preview_unmasked audit entry"
    );
}

#[tokio::test]
async fn preview_enforces_fail_closed_masking_across_discovery_review_and_preview() {
    let h = setup_harness().await;

    // Fetch connection_id from the harness policy.
    let (pol_status, pol_list) = send_json(
        &h.app,
        Method::GET,
        "/api/policies",
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(pol_status, StatusCode::OK, "list policies: {pol_list}");
    let pol_body = pol_list
        .as_array()
        .expect("policies array")
        .iter()
        .find(|p| p["id"] == json!(h.policy_id))
        .expect("policy in list");
    let conn_id: Uuid = serde_json::from_value(pol_body["connection_id"].clone()).expect("conn_id");

    // 1. Enqueue and lease a discovery job.
    let (enq_status, enq_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&h.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(enq_status, StatusCode::ACCEPTED, "enqueue: {enq_body}");
    let job_id: Uuid = serde_json::from_value(enq_body["id"].clone()).expect("job_id");

    let (lease_status, lease_body) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&h.operator_tok),
        Some(json!({ "worker_id": "worker-preview-mask-test", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(lease_status, StatusCode::OK, "lease: {lease_body}");

    // 2. Complete the discovery job with raw table_samples where `custom_note` is suggested
    // `public`, `approved_code` is suggested `public`, and `unflagged_note` has no suggestion.
    let id_col_id = Uuid::new_v4();
    let custom_note_col_id = Uuid::new_v4();
    let unflagged_note_col_id = Uuid::new_v4();
    let approved_code_col_id = Uuid::new_v4();

    let complete_payload = json!({
        "worker_id": "worker-preview-mask-test",
        "snapshot_key": "snap-fail-closed-preview.bak",
        "database_name": "SyntheticClinic",
        "tables": [{
            "id": Uuid::new_v4(),
            "schema_name": "dbo",
            "table_name": "patients",
            "primary_key": ["id"],
            "columns": [
                {
                    "id": id_col_id,
                    "ordinal": 0,
                    "name": "id",
                    "native_type": "bigint",
                    "logical_type": "int64",
                    "nullable": false,
                    "is_primary_key": true
                },
                {
                    "id": custom_note_col_id,
                    "ordinal": 1,
                    "name": "custom_note",
                    "native_type": "nvarchar(256)",
                    "logical_type": "utf8",
                    "nullable": true,
                    "is_primary_key": false
                },
                {
                    "id": unflagged_note_col_id,
                    "ordinal": 2,
                    "name": "unflagged_note",
                    "native_type": "nvarchar(256)",
                    "logical_type": "utf8",
                    "nullable": true,
                    "is_primary_key": false
                },
                {
                    "id": approved_code_col_id,
                    "ordinal": 3,
                    "name": "approved_code",
                    "native_type": "varchar(32)",
                    "logical_type": "utf8",
                    "nullable": true,
                    "is_primary_key": false
                }
            ],
            "foreign_keys": []
        }],
        "suggestions": [
            {
                "table_ref": "dbo.patients",
                "column_name": "custom_note",
                "suggested_label": "public",
                "detector": "synthetic_detector",
                "score": 0.90,
                "masked_samples": []
            },
            {
                "table_ref": "dbo.patients",
                "column_name": "approved_code",
                "suggested_label": "public",
                "detector": "synthetic_detector",
                "score": 0.95,
                "masked_samples": []
            }
        ],
        "table_samples": [{
            "table_ref": "dbo.patients",
            "columns": ["id", "custom_note", "unflagged_note", "approved_code"],
            "masked_rows": [
                ["1001", "SYNTH-PHI-001", "SYNTH-UNCLASSIFIED-002", "SYNTH-CODE-A"]
            ]
        }]
    });

    let (comp_status, comp_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/discovery/{job_id}/complete"),
        Some(&h.operator_tok),
        Some(complete_payload),
    )
    .await;
    assert_eq!(comp_status, StatusCode::OK, "complete: {comp_body}");
    let new_snapshot_id: Uuid =
        serde_json::from_value(comp_body["snapshot"]["id"].clone()).expect("snapshot id");

    // Find suggestion IDs for `custom_note` and `approved_code`.
    let (cls_status, cls_body) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/snapshots/{new_snapshot_id}/classifications"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(
        cls_status,
        StatusCode::OK,
        "list classifications: {cls_body}"
    );
    let suggestions = cls_body["items"].as_array().expect("suggestions array");
    let custom_note_sug_id: Uuid = serde_json::from_value(
        suggestions
            .iter()
            .find(|s| s["column_name"] == "custom_note")
            .expect("custom_note suggestion")["id"]
            .clone(),
    )
    .expect("custom_note suggestion id");
    let approved_code_sug_id: Uuid = serde_json::from_value(
        suggestions
            .iter()
            .find(|s| s["column_name"] == "approved_code")
            .expect("approved_code suggestion")["id"]
            .clone(),
    )
    .expect("approved_code suggestion id");

    // 3. Override `custom_note` to `phi.direct` (and verify other sensitive labels too).
    let (rev_status, rev_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/classifications/{custom_note_sug_id}/review"),
        Some(&h.steward_tok),
        Some(json!({
            "decision": "override",
            "label": "phi.direct",
            "rationale": "Contains patient clinical notes"
        })),
    )
    .await;
    assert_eq!(rev_status, StatusCode::OK, "override review: {rev_body}");

    // 4. Call POST /api/policies/{id}/preview as data_steward with use_unmasked: false.
    let preview_uri = format!("/api/policies/{}/preview", h.policy_id);
    let preview_payload = json!({
        "snapshot_id": new_snapshot_id,
        "table_rule": {
            "schema_name": "dbo",
            "table_name": "patients",
            "columns": [
                { "column": "id", "action": "keep" },
                { "column": "custom_note", "action": "redact" },
                { "column": "unflagged_note", "action": "keep" },
                { "column": "approved_code", "action": "keep" }
            ]
        },
        "use_unmasked": false
    });

    let (pv_status, pv_body) = send_json(
        &h.app,
        Method::POST,
        &preview_uri,
        Some(&h.steward_tok),
        Some(preview_payload.clone()),
    )
    .await;
    assert_eq!(pv_status, StatusCode::OK, "preview failed: {pv_body}");
    let pv_resp: PolicyPreviewResponse =
        serde_json::from_value(pv_body).expect("parse preview resp");
    assert!(pv_resp.audit_entry_id.is_none());
    assert_eq!(pv_resp.sample_source, PreviewSampleSource::CatalogMasked);

    let row0 = &pv_resp.rows[0].cells;
    assert_ne!(
        row0["custom_note"].input.as_deref(),
        Some("SYNTH-PHI-001"),
        "overridden phi.direct column must never return raw value"
    );
    assert_eq!(
        row0["custom_note"].input.as_deref(),
        Some("<redacted:13 chars>")
    );
    assert_ne!(
        row0["unflagged_note"].input.as_deref(),
        Some("SYNTH-UNCLASSIFIED-002"),
        "unflagged column must never return raw value"
    );
    assert_eq!(
        row0["unflagged_note"].input.as_deref(),
        Some("<redacted:22 chars>")
    );
    // Unreviewed `public` suggestion is still masked fail-closed.
    assert_ne!(row0["approved_code"].input.as_deref(), Some("SYNTH-CODE-A"));
    for col in &pv_resp.columns {
        assert!(
            col.samples.iter().all(|s| {
                s.input != "SYNTH-PHI-001"
                    && s.input != "SYNTH-UNCLASSIFIED-002"
                    && s.input != "SYNTH-CODE-A"
            }),
            "raw sample leaked in column `{}`: {:?}",
            col.column,
            col.samples
        );
    }

    // 5. Verify review_classification atomically re-masks any pre-existing unmasked cells in
    // `table_masked_samples` when overridden to each sensitive label, while approved `public`
    // columns can still display usable samples.
    let (acc_status, acc_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/classifications/{approved_code_sug_id}/review"),
        Some(&h.steward_tok),
        Some(json!({
            "decision": "accept",
            "rationale": "Confirmed public lookup code"
        })),
    )
    .await;
    assert_eq!(acc_status, StatusCode::OK, "accept public: {acc_body}");

    for label in [
        "phi.quasi",
        "pii",
        "secret",
        "confidential",
        "free_text_possible_phi",
    ] {
        h.store
            .register_table_samples(
                new_snapshot_id,
                "dbo.patients".to_owned(),
                vec![
                    "id".to_owned(),
                    "custom_note".to_owned(),
                    "unflagged_note".to_owned(),
                    "approved_code".to_owned(),
                ],
                vec![vec![
                    Some("1001".to_owned()),
                    Some("SYNTH-PHI-001".to_owned()),
                    Some("SYNTH-UNCLASSIFIED-002".to_owned()),
                    Some("SYNTH-CODE-A".to_owned()),
                ]],
                None,
            )
            .await
            .expect("seed raw cached table samples");

        let (ov_status, ov_body) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/classifications/{custom_note_sug_id}/review"),
            Some(&h.steward_tok),
            Some(json!({
                "decision": "override",
                "label": label,
                "rationale": format!("Override to {label}")
            })),
        )
        .await;
        assert_eq!(ov_status, StatusCode::OK, "override {label}: {ov_body}");

        let (p_status, p_body) = send_json(
            &h.app,
            Method::POST,
            &preview_uri,
            Some(&h.steward_tok),
            Some(preview_payload.clone()),
        )
        .await;
        assert_eq!(p_status, StatusCode::OK, "preview {label}: {p_body}");
        let p_resp: PolicyPreviewResponse = serde_json::from_value(p_body).expect("parse resp");
        let cells = &p_resp.rows[0].cells;
        assert_ne!(
            cells["custom_note"].input.as_deref(),
            Some("SYNTH-PHI-001"),
            "label `{label}` leaked raw value"
        );
        assert_ne!(
            cells["unflagged_note"].input.as_deref(),
            Some("SYNTH-UNCLASSIFIED-002"),
            "unflagged column leaked raw value under `{label}`"
        );
        assert_eq!(
            cells["approved_code"].input.as_deref(),
            Some("SYNTH-CODE-A"),
            "approved public column should display usable preview sample"
        );
    }
}

#[tokio::test]
async fn lower_env_forbids_noise_across_column_row_and_mask_rules() {
    let h = setup_harness().await;

    let (pol_status, pol_list) = send_json(
        &h.app,
        Method::GET,
        "/api/policies",
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(pol_status, StatusCode::OK, "list policies: {pol_list}");
    let pol_body = pol_list
        .as_array()
        .expect("policies array")
        .iter()
        .find(|p| p["id"] == json!(h.policy_id))
        .expect("lower-env policy in list");
    let conn_id: Uuid = serde_json::from_value(pol_body["connection_id"].clone()).expect("conn_id");
    let sink_id: Uuid = serde_json::from_value(pol_body["sink_id"].clone()).expect("sink_id");

    let (prod_status, prod_body) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "Prod-Analytics Noise Policy",
            "description": "Synthetic prod-analytics noise policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(
        prod_status,
        StatusCode::CREATED,
        "create prod policy: {prod_body}"
    );
    let prod_policy_id: Uuid =
        serde_json::from_value(prod_body["id"].clone()).expect("prod_policy_id");

    let lower_versions_uri = format!("/api/policies/{}/versions", h.policy_id);
    let lower_preview_uri = format!("/api/policies/{}/preview", h.policy_id);
    let prod_versions_uri = format!("/api/policies/{prod_policy_id}/versions");

    // Register a snapshot with Int64 `patient_id` and Utf8 `payload`/`status` on `dbo.patients`
    // (unclassified in catalog so each test iteration supplies the target classification).
    let noise_snapshot = h
        .store
        .register_snapshot(
            conn_id,
            "noise_guardrail.bak".to_owned(),
            Some("ClinicalDW".to_owned()),
            Some("00000020:00000030:0001".to_owned()),
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                estimated_rows: Some(100),
                estimated_bytes: Some(8_192),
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
                        name: "payload".to_owned(),
                        native_type: "nvarchar(max)".to_owned(),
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
                        name: "status".to_owned(),
                        native_type: "nvarchar(32)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                ],
                foreign_keys: Vec::new(),
            }],
        )
        .await
        .expect("register noise snapshot");

    let tiny_mult = json!({ "noise_mode": "multiplicative", "scale": 1e-20 });
    let small_add = json!({ "noise_mode": "additive", "scale": 0.01 });

    // 1. Top-level column rules & conditional row overrides on sensitive labels in lower-env -> 422.
    for classification in ["phi.direct", "free_text_possible_phi", "secret"] {
        for noise_params in [&tiny_mult, &small_add] {
            let top_table_rule = json!({
                "schema_name": "dbo",
                "table_name": "patients",
                "entity_type": null,
                "entity_key_column": null,
                "columns": [{
                    "column": "patient_id",
                    "classification": classification,
                    "action": "noise",
                    "entity_type": null,
                    "key_name": null,
                    "transform_params": noise_params
                }],
                "rows": []
            });
            let (ver_status, ver_body) = send_json(
                &h.app,
                Method::POST,
                &lower_versions_uri,
                Some(&h.steward_tok),
                Some(json!({ "definition": { "tables": [top_table_rule.clone()] } })),
            )
            .await;
            assert_eq!(
                ver_status,
                StatusCode::UNPROCESSABLE_ENTITY,
                "expected 422 for top-level noise on {classification}, got {ver_body}"
            );

            let (prev_status, prev_body) = send_json(
                &h.app,
                Method::POST,
                &lower_preview_uri,
                Some(&h.steward_tok),
                Some(json!({
                    "snapshot_id": noise_snapshot.id,
                    "table_rule": top_table_rule
                })),
            )
            .await;
            assert_eq!(prev_status, StatusCode::OK, "preview: {prev_body}");
            let resp: PolicyPreviewResponse =
                serde_json::from_value(prev_body).expect("parse preview resp");
            assert!(
                resp.columns[0]
                    .warnings
                    .iter()
                    .any(|w| w.contains("lower-env")),
                "expected lower-env preview warning for {classification}, got {:?}",
                resp.columns[0].warnings
            );

            let row_override_table = json!({
                "schema_name": "dbo",
                "table_name": "patients",
                "entity_type": null,
                "entity_key_column": null,
                "columns": [
                    {
                        "column": "patient_id",
                        "classification": classification,
                        "action": "null",
                        "entity_type": null,
                        "key_name": null
                    },
                    {
                        "column": "status",
                        "classification": "public",
                        "action": "keep",
                        "entity_type": null,
                        "key_name": null
                    }
                ],
                "rows": [{
                    "predicate": "status = 'VIP'",
                    "action": "override_columns",
                    "column_overrides": {
                        "patient_id": {
                            "action": "noise",
                            "transform_params": noise_params
                        }
                    }
                }]
            });
            let (ov_status, ov_body) = send_json(
                &h.app,
                Method::POST,
                &lower_versions_uri,
                Some(&h.steward_tok),
                Some(json!({ "definition": { "tables": [row_override_table] } })),
            )
            .await;
            assert_eq!(
                ov_status,
                StatusCode::UNPROCESSABLE_ENTITY,
                "expected 422 for row override noise on {classification}, got {ov_body}"
            );
        }

        // 2. json_mask, xml_mask, and regex_mask leaf noise sub-rules in lower-env -> 422 + warning.
        let mask_cases = [
            (
                "json_mask",
                json!({
                    "path_rules": [{
                        "path": "$.patient.id",
                        "action": "noise",
                        "transform_params": tiny_mult
                    }],
                    "on_parse_error": "null"
                }),
            ),
            (
                "xml_mask",
                json!({
                    "path_rules": [{
                        "path": "/record/patient/id",
                        "action": "noise",
                        "transform_params": tiny_mult
                    }],
                    "on_parse_error": "null"
                }),
            ),
            (
                "regex_mask",
                json!({
                    "regex_rules": [{
                        "pattern": "ID-([0-9]+)",
                        "groups": [{
                            "action": "noise",
                            "transform_params": small_add
                        }]
                    }],
                    "replace_all": true,
                    "on_no_match": "null"
                }),
            ),
        ];

        for (mask_action, mask_params) in mask_cases {
            let mask_table_rule = json!({
                "schema_name": "dbo",
                "table_name": "patients",
                "entity_type": null,
                "entity_key_column": null,
                "columns": [{
                    "column": "payload",
                    "classification": classification,
                    "action": mask_action,
                    "entity_type": null,
                    "key_name": null,
                    "transform_params": mask_params
                }],
                "rows": []
            });
            let (ver_status, ver_body) = send_json(
                &h.app,
                Method::POST,
                &lower_versions_uri,
                Some(&h.steward_tok),
                Some(json!({ "definition": { "tables": [mask_table_rule.clone()] } })),
            )
            .await;
            assert_eq!(
                ver_status,
                StatusCode::UNPROCESSABLE_ENTITY,
                "expected 422 for {mask_action}/noise on {classification}, got {ver_body}"
            );

            let (prev_status, prev_body) = send_json(
                &h.app,
                Method::POST,
                &lower_preview_uri,
                Some(&h.steward_tok),
                Some(json!({ "table_rule": mask_table_rule })),
            )
            .await;
            assert_eq!(prev_status, StatusCode::OK, "mask preview: {prev_body}");
            let resp: PolicyPreviewResponse =
                serde_json::from_value(prev_body).expect("parse mask preview resp");
            assert!(
                resp.columns[0]
                    .warnings
                    .iter()
                    .any(|w| w.contains("lower-env")),
                "expected lower-env warning for {mask_action}/noise on {classification}, got {:?}",
                resp.columns[0].warnings
            );
        }
    }

    // 3. Allowed: non-sensitive labels in lower-env and sensitive labels in prod-analytics -> 201.
    for (uri, classification) in [
        (&lower_versions_uri, "phi.quasi"),
        (&lower_versions_uri, "public"),
        (&prod_versions_uri, "phi.direct"),
        (&prod_versions_uri, "secret"),
    ] {
        let allowed_table = json!({
            "schema_name": "dbo",
            "table_name": "patients",
            "entity_type": null,
            "entity_key_column": null,
            "columns": [{
                "column": "patient_id",
                "classification": classification,
                "action": "noise",
                "entity_type": null,
                "key_name": null,
                "transform_params": small_add
            }],
            "rows": []
        });
        let (ok_status, ok_body) = send_json(
            &h.app,
            Method::POST,
            uri,
            Some(&h.steward_tok),
            Some(json!({ "definition": { "tables": [allowed_table] } })),
        )
        .await;
        assert_eq!(
            ok_status,
            StatusCode::CREATED,
            "expected 201 for noise on {classification} at {uri}, got {ok_body}"
        );
    }
}

#[tokio::test]
async fn preview_generalize_temporal_granularities() {
    let h = setup_harness().await;
    let preview_uri = format!("/api/policies/{}/preview", h.policy_id);

    let (c_status, c_body) = send_json(
        &h.app,
        Method::GET,
        "/api/connections",
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(c_status, StatusCode::OK, "list connections: {c_body}");
    let conn_id: Uuid = serde_json::from_value(c_body[0]["id"].clone()).expect("connection id");

    let snapshot = h
        .store
        .register_snapshot(
            conn_id,
            "events_temporal.bak".to_owned(),
            Some("AnalyticsDW".to_owned()),
            Some("00000010:00000020:0002".to_owned()),
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Events".to_owned(),
                primary_key: vec!["event_id".to_owned()],
                estimated_rows: Some(100),
                estimated_bytes: Some(8_192),
                description: Some("Synthetic temporal events".to_owned()),
                columns: vec![
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 0,
                        name: "event_id".to_owned(),
                        native_type: "bigint".to_owned(),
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
                        name: "created_at".to_owned(),
                        native_type: "datetime2".to_owned(),
                        logical_type: unbak_types::LogicalType::TimestampMicrosecond.to_string(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.quasi".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 2,
                        name: "event_date".to_owned(),
                        native_type: "date".to_owned(),
                        logical_type: "date32".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.quasi".to_owned()),
                        description: None,
                    },
                ],
                foreign_keys: Vec::new(),
            }],
        )
        .await
        .expect("register temporal snapshot");

    // 1. All six temporal granularities succeed on timestamp_us with zero warnings.
    for (mode, expected_suffix) in [
        ("year_only", "-01-01T00:00:00Z"),
        ("month_only", "-01T00:00:00Z"),
        ("day_only", "T00:00:00Z"),
        ("hour_only", ":00:00Z"),
        ("minute_only", ":00Z"),
        ("second_only", "Z"),
    ] {
        let table_rule = json!({
            "schema_name": "dbo",
            "table_name": "Events",
            "entity_type": null,
            "entity_key_column": null,
            "columns": [{
                "column": "created_at",
                "classification": "phi.quasi",
                "action": "generalize",
                "entity_type": null,
                "key_name": null,
                "transform_params": { "mode": mode }
            }],
            "rows": []
        });

        let (status, body) = send_json(
            &h.app,
            Method::POST,
            &preview_uri,
            Some(&h.steward_tok),
            Some(json!({
                "snapshot_id": snapshot.id,
                "table_rule": table_rule,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "preview {mode} failed: {body}");
        let resp: PolicyPreviewResponse =
            serde_json::from_value(body).expect("parse preview response");
        assert_eq!(resp.columns.len(), 1);
        assert!(
            resp.columns[0].warnings.is_empty(),
            "unexpected warnings for {mode}: {:?}",
            resp.columns[0].warnings
        );
        assert!(!resp.columns[0].samples.is_empty());
        for sample in &resp.columns[0].samples {
            let out = sample.output.as_deref().expect("output value");
            assert!(
                out.ends_with(expected_suffix),
                "mode={mode}: expected output ending with `{expected_suffix}`, got `{out}`"
            );
            assert!(
                !out.contains('.'),
                "mode={mode}: expected no fractional seconds in `{out}`"
            );
        }
    }

    // 2. Date-level modes succeed on Date32 with zero warnings.
    for (mode, expected_suffix) in [
        ("year_only", "-01-01"),
        ("month_only", "-01"),
        ("day_only", ""),
    ] {
        let table_rule = json!({
            "schema_name": "dbo",
            "table_name": "Events",
            "entity_type": null,
            "entity_key_column": null,
            "columns": [{
                "column": "event_date",
                "classification": "phi.quasi",
                "action": "generalize",
                "entity_type": null,
                "key_name": null,
                "transform_params": { "mode": mode }
            }],
            "rows": []
        });
        let (status, body) = send_json(
            &h.app,
            Method::POST,
            &preview_uri,
            Some(&h.steward_tok),
            Some(json!({
                "snapshot_id": snapshot.id,
                "table_rule": table_rule,
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "date32 preview {mode} failed: {body}"
        );
        let resp: PolicyPreviewResponse =
            serde_json::from_value(body).expect("parse preview response");
        assert!(
            resp.columns[0].warnings.is_empty(),
            "unexpected date32 warnings for {mode}: {:?}",
            resp.columns[0].warnings
        );
        let out = resp.columns[0].samples[0]
            .output
            .as_deref()
            .expect("date32 output");
        assert!(
            out.ends_with(expected_suffix),
            "date32 mode={mode}: expected `{out}` to end with `{expected_suffix}`"
        );
    }

    // 3. Sub-day modes on Date32 surface the compiler validation warning.
    for mode in ["hour_only", "minute_only", "second_only"] {
        let table_rule = json!({
            "schema_name": "dbo",
            "table_name": "Events",
            "entity_type": null,
            "entity_key_column": null,
            "columns": [{
                "column": "event_date",
                "classification": "phi.quasi",
                "action": "generalize",
                "entity_type": null,
                "key_name": null,
                "transform_params": { "mode": mode }
            }],
            "rows": []
        });
        let (status, body) = send_json(
            &h.app,
            Method::POST,
            &preview_uri,
            Some(&h.steward_tok),
            Some(json!({
                "snapshot_id": snapshot.id,
                "table_rule": table_rule,
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "date32 subday preview {mode} failed: {body}"
        );
        let resp: PolicyPreviewResponse =
            serde_json::from_value(body).expect("parse preview response");
        assert!(
            resp.columns[0]
                .warnings
                .iter()
                .any(|w| w.contains("TimestampMicrosecond or TimestampNanosecond")),
            "expected timestamp requirement warning for {mode} on Date32, got {:?}",
            resp.columns[0].warnings
        );
    }
}
