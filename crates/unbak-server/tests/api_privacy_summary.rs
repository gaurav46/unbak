//! API integration tests for Privacy Hub summary and recommended rules:
//! - `GET /api/snapshots/{id}/classifications` exposes `recommended_action` from
//!   `unbak_classify::recommended_v1_action`
//! - `POST /api/policies/{id}/privacy-summary` computes identical At-Risk, Protected, and
//!   Not Sensitive counts for saved policy versions and equivalent unsaved `PolicyDefinition` drafts
//! - Unsaved draft edits immediately update coverage counts and grouped recommendations
//! - Read-only `Viewer` (`catalog:read`) callers can read the Privacy Hub summary without
//!   receiving any raw or masked sample values
//! - Unauthenticated callers are rejected with HTTP 401 and unknown policies with HTTP 404

#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::time::Instant;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_classify::recommended_v1_action;
use unbak_core::{Sensitive, Zeroizing};
use unbak_server::models::{
    CatalogColumnDto, CatalogTableDto, ClassificationLabel, ColumnAction, LoginResponse,
    PolicyColumnRule, PolicyDefinition, PolicyEnvironment, PolicyPrivacySummaryRequest,
    PolicyPrivacySummaryResponse, PolicyTableRule, Role, SuggestionStatus, TableMode,
};
use unbak_server::privacy::compute_policy_privacy_summary;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewClassificationSuggestion, NewUser, build_router,
    hash_password_async, secret_string,
};
use uuid::Uuid;

struct PrivacyHarness {
    app: Router,
    viewer_tok: String,
    steward_tok: String,
    policy_id: Uuid,
    snapshot_id: Uuid,
    saved_definition: PolicyDefinition,
    secret_sample_sentinel: String,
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
    let password = format!("ph-{}", Uuid::new_v4());
    let pw = secret_string(&password);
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
    let parsed: LoginResponse = serde_json::from_value(body).expect("parse login response");
    parsed.access_token
}

async fn setup_harness() -> PrivacyHarness {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let viewer_tok = create_and_login(&app, &store, "ph_viewer", vec![Role::Viewer]).await;
    let steward_tok = create_and_login(&app, &store, "ph_steward", vec![Role::DataSteward]).await;
    let admin_tok = create_and_login(&app, &store, "ph_admin", vec![Role::Admin]).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "privacy-hub-source",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "synth" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create connection: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "privacy-hub-sink",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "synth" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let col_id = Uuid::new_v4();
    let col_email = Uuid::new_v4();
    let col_phone = Uuid::new_v4();
    let col_dob = Uuid::new_v4();
    let col_zip = Uuid::new_v4();
    let col_mrn = Uuid::new_v4();
    let col_secret = Uuid::new_v4();

    let snapshot = store
        .register_snapshot(
            conn_id,
            "snap-privacy-v1".to_owned(),
            None,
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec!["id".to_owned()],
                estimated_rows: Some(250),
                estimated_bytes: Some(16384),
                columns: vec![
                    CatalogColumnDto {
                        id: col_id,
                        ordinal: 0,
                        name: "id".to_owned(),
                        native_type: "bigint".to_owned(),
                        logical_type: "int64".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_email,
                        ordinal: 1,
                        name: "email".to_owned(),
                        native_type: "nvarchar(255)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("pii".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_phone,
                        ordinal: 2,
                        name: "phone".to_owned(),
                        native_type: "nvarchar(32)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("pii".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_dob,
                        ordinal: 3,
                        name: "date_of_birth".to_owned(),
                        native_type: "date".to_owned(),
                        logical_type: "date32".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_zip,
                        ordinal: 4,
                        name: "zip_code".to_owned(),
                        native_type: "varchar(16)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.quasi".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_mrn,
                        ordinal: 5,
                        name: "mrn".to_owned(),
                        native_type: "varchar(64)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.direct".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_secret,
                        ordinal: 6,
                        name: "api_secret".to_owned(),
                        native_type: "varchar(128)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("secret".to_owned()),
                        description: None,
                    },
                ],
                foreign_keys: Vec::new(),
                description: None,
            }],
        )
        .await
        .expect("register snapshot");

    let secret_sample_sentinel = format!("SYNTH-RAW-{}", Uuid::new_v4());
    for (col_uuid, col_name, label, detector, score) in [
        (
            col_email,
            "email",
            ClassificationLabel::Pii,
            "name.email",
            0.96,
        ),
        (
            col_phone,
            "phone",
            ClassificationLabel::Pii,
            "name.phone",
            0.92,
        ),
        (
            col_dob,
            "date_of_birth",
            ClassificationLabel::PhiQuasi,
            "hipaa-18.dob",
            0.94,
        ),
        (
            col_zip,
            "zip_code",
            ClassificationLabel::PhiQuasi,
            "hipaa-18.zip",
            0.89,
        ),
        (
            col_secret,
            "api_secret",
            ClassificationLabel::Secret,
            "secrets.api_key",
            0.99,
        ),
    ] {
        store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: snapshot.id,
                column_id: col_uuid,
                table_ref: "dbo.patients".to_owned(),
                column_name: col_name.to_owned(),
                suggested_label: label,
                detector: detector.to_owned(),
                score,
                match_rate: Some(0.95),
                masked_samples: vec!["***-masked-***".to_owned()],
                unmasked_samples: Sensitive::new(Zeroizing::new(vec![
                    secret_sample_sentinel.clone(),
                ])),
            })
            .await
            .expect("register suggestion");
    }

    let (st, policy) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "patient-staging-deid",
            "description": "Synthetic lower-env privacy hub policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {policy}");
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    let saved_definition_json = json!({
        "tables": [{
            "schema_name": "dbo",
            "table_name": "patients",
            "entity_type": "patient",
            "entity_key_column": "id",
            "columns": [
                { "column": "id", "classification": "public", "action": "keep", "entity_type": null, "key_name": null },
                { "column": "email", "classification": "pii", "action": "keep", "entity_type": null, "key_name": null },
                { "column": "phone", "classification": "pii", "action": "keep", "entity_type": null, "key_name": null },
                { "column": "mrn", "classification": "phi.direct", "action": "tokenize", "entity_type": "patient", "key_name": "patient-hmac-v1" }
            ],
            "rows": []
        }]
    });

    let (st, ver) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": saved_definition_json })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create version: {ver}");

    let saved_definition: PolicyDefinition =
        serde_json::from_value(saved_definition_json).expect("parse definition");

    PrivacyHarness {
        app,
        viewer_tok,
        steward_tok,
        policy_id,
        snapshot_id: snapshot.id,
        saved_definition,
        secret_sample_sentinel,
    }
}

#[tokio::test]
async fn list_classifications_returns_recommended_action_for_every_suggestion() {
    let h = setup_harness().await;

    let (status, body) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", h.snapshot_id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "list classifications: {body}");

    let page: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(body).expect("parse suggestions");
    let suggestions = page.items;
    assert_eq!(suggestions.len(), 5);
    for s in &suggestions {
        assert_eq!(
            s.recommended_action,
            recommended_v1_action(s.suggested_label),
            "column {} expected v1 action for {:?}",
            s.column_name,
            s.suggested_label
        );
    }
}

#[tokio::test]
async fn privacy_summary_matches_between_saved_version_and_unsaved_draft_and_updates_on_edit() {
    let h = setup_harness().await;

    // 1. Saved policy version summary (empty request body evaluates latest saved version).
    let (status, saved_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/privacy-summary", h.policy_id),
        Some(&h.steward_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "saved summary: {saved_body}");
    let saved_summary: PolicyPrivacySummaryResponse =
        serde_json::from_value(saved_body).expect("parse saved summary");

    // 2. Identical unsaved draft payload must produce identical counts and recommendations.
    let (status, draft_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/privacy-summary", h.policy_id),
        Some(&h.steward_tok),
        Some(json!({ "definition": h.saved_definition })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "draft summary: {draft_body}");
    let draft_summary: PolicyPrivacySummaryResponse =
        serde_json::from_value(draft_body).expect("parse draft summary");

    assert_eq!(saved_summary, draft_summary);
    // 7 columns: id (Not Sensitive), mrn (Protected),
    // At-Risk: email (keep), phone (keep), date_of_birth (missing), zip_code (missing), api_secret (missing)
    assert_eq!(saved_summary.total_columns, 7);
    assert_eq!(saved_summary.columns.len(), 7);
    assert_eq!(saved_summary.at_risk_columns, 5);
    assert_eq!(saved_summary.protected_columns, 1);
    assert_eq!(saved_summary.not_sensitive_columns, 1);
    assert_eq!(saved_summary.total_recommendations, 5);
    assert_eq!(saved_summary.tables.len(), 1);
    assert_eq!(saved_summary.tables[0].at_risk_columns, 5);

    // Check concrete action proposals per column.
    let rec_by_col: std::collections::BTreeMap<&str, ColumnAction> = saved_summary
        .recommendation_groups
        .iter()
        .flat_map(|g| g.items.iter())
        .map(|i| (i.column_name.as_str(), i.recommended_action))
        .collect();
    assert_eq!(rec_by_col.get("email"), Some(&ColumnAction::Fake));
    assert_eq!(rec_by_col.get("phone"), Some(&ColumnAction::Tokenize));
    assert_eq!(
        rec_by_col.get("date_of_birth"),
        Some(&ColumnAction::DateShift)
    );
    assert_eq!(rec_by_col.get("zip_code"), Some(&ColumnAction::Generalize));
    assert_eq!(rec_by_col.get("api_secret"), Some(&ColumnAction::Drop));

    // 3. Apply recommendations to a draft definition and verify counts update immediately.
    let mut updated_draft = h.saved_definition.clone();
    let tbl = &mut updated_draft.tables[0];
    for col in &mut tbl.columns {
        if col.column == "email" {
            col.action = ColumnAction::Fake;
        }
        if col.column == "phone" {
            col.action = ColumnAction::Tokenize;
        }
    }
    tbl.columns.push(unbak_server::models::PolicyColumnRule {
        column: "date_of_birth".to_owned(),
        output_name: None,
        classification: Some(ClassificationLabel::PhiQuasi),
        action: ColumnAction::DateShift,
        entity_type: None,
        key_name: None,
        transform_params: None,
        preset_id: None,
        comment: None,
        fk_override: false,
        locked_for_children: false,
    });
    tbl.columns.push(unbak_server::models::PolicyColumnRule {
        column: "zip_code".to_owned(),
        output_name: None,
        classification: Some(ClassificationLabel::PhiQuasi),
        action: ColumnAction::Generalize,
        entity_type: None,
        key_name: None,
        transform_params: None,
        preset_id: None,
        comment: None,
        fk_override: false,
        locked_for_children: false,
    });
    tbl.columns.push(unbak_server::models::PolicyColumnRule {
        column: "api_secret".to_owned(),
        output_name: None,
        classification: Some(ClassificationLabel::Secret),
        action: ColumnAction::Drop,
        entity_type: None,
        key_name: None,
        transform_params: None,
        preset_id: None,
        comment: None,
        fk_override: false,
        locked_for_children: false,
    });

    let (status, after_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/privacy-summary", h.policy_id),
        Some(&h.steward_tok),
        Some(json!({ "definition": updated_draft })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "updated draft summary: {after_body}"
    );
    let after_summary: PolicyPrivacySummaryResponse =
        serde_json::from_value(after_body).expect("parse updated summary");
    assert_eq!(after_summary.at_risk_columns, 0);
    assert_eq!(after_summary.protected_columns, 6);
    assert_eq!(after_summary.not_sensitive_columns, 1);
    assert_eq!(after_summary.total_recommendations, 0);
    assert!(after_summary.recommendation_groups.is_empty());
}

#[tokio::test]
async fn viewer_can_read_privacy_summary_and_response_never_contains_samples() {
    let h = setup_harness().await;

    let (status, body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/privacy-summary", h.policy_id),
        Some(&h.viewer_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "viewer privacy summary: {body}");

    let serialized = body.to_string();
    assert!(
        !serialized.contains(&h.secret_sample_sentinel),
        "privacy-summary must never leak raw sample values"
    );
    assert!(
        !serialized.contains("***-masked-***"),
        "privacy-summary must never return sample values"
    );

    // Unauthenticated requests must be rejected with 401.
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/privacy-summary", h.policy_id),
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Unknown policy returns 404.
    let (status, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{}/privacy-summary", Uuid::new_v4()),
        Some(&h.viewer_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn load_policy_privacy_summary_context_filters_rejected_suggestions_and_strips_samples() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin_tok = create_and_login(&app, &store, "ph_filter_admin", vec![Role::Admin]).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-filter-conn",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "synth_db" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create conn: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-filter-sink",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "synth_db" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let col_active = Uuid::new_v4();
    let col_rejected = Uuid::new_v4();
    let snap = store
        .register_snapshot(
            conn_id,
            "synth-filter.bak".to_owned(),
            None,
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Members".to_owned(),
                primary_key: vec![],
                estimated_rows: Some(100),
                estimated_bytes: Some(4096),
                description: None,
                columns: vec![
                    CatalogColumnDto {
                        id: col_active,
                        ordinal: 0,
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
                        id: col_rejected,
                        ordinal: 1,
                        name: "notes".to_owned(),
                        native_type: "nvarchar(255)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                ],
                foreign_keys: vec![],
            }],
        )
        .await
        .expect("register snapshot");

    store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snap.id,
            column_id: col_active,
            table_ref: "dbo.Members".to_owned(),
            column_name: "email".to_owned(),
            suggested_label: ClassificationLabel::Pii,
            detector: "email_regex".to_owned(),
            score: 0.95,
            match_rate: Some(0.9),
            masked_samples: vec!["a***@example.test".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec![
                "SYNTH-RAW-ACTIVE-SENTINEL".to_owned(),
            ])),
        })
        .await
        .expect("register active suggestion");

    store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snap.id,
            column_id: col_rejected,
            table_ref: "dbo.Members".to_owned(),
            column_name: "notes".to_owned(),
            suggested_label: ClassificationLabel::FreeTextPossiblePhi,
            detector: "phi_ner".to_owned(),
            score: 0.88,
            match_rate: Some(0.7),
            masked_samples: vec!["***-rejected-***".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec![
                "SYNTH-RAW-REJECTED-SENTINEL".to_owned(),
            ])),
        })
        .await
        .expect("register rejected suggestion");

    // Reject the second suggestion via the classification review endpoint.
    let (st, cls_body) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", snap.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(cls_body).expect("parse suggestions");
    let suggestions = page.items;
    let rejected_sug = suggestions
        .iter()
        .find(|s| s.column_id == col_rejected)
        .expect("rejected suggestion");

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/classifications/{}/review", rejected_sug.id),
        Some(&admin_tok),
        Some(json!({ "decision": "reject", "rationale": "synthetic false positive" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-filter-policy",
            "description": "Synthetic policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    let req = PolicyPrivacySummaryRequest {
        snapshot_id: Some(snap.id),
        definition: Some(PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Members".to_owned(),
                mode: TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![],
                rows: vec![],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        }),
        version: None,
    };

    let ctx = store
        .load_policy_privacy_summary_context(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            policy_id,
            &req,
        )
        .await
        .expect("load context");

    // Rejected suggestion must be filtered out before cloning into the owned context.
    assert_eq!(ctx.suggestions.len(), 1);
    assert_eq!(ctx.suggestions[0].column_id, col_active);
    assert_ne!(ctx.suggestions[0].status, SuggestionStatus::Rejected);
    assert!(
        ctx.suggestions[0].masked_samples.is_empty(),
        "masked samples must never be loaded into privacy summary context"
    );

    // Direct computation from context must match HTTP endpoint response identically.
    let direct_summary = compute_policy_privacy_summary(&ctx.as_input());
    let (st, api_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/privacy-summary"),
        Some(&admin_tok),
        Some(serde_json::to_value(&req).expect("serialize req")),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let api_summary: PolicyPrivacySummaryResponse =
        serde_json::from_value(api_body).expect("parse api summary");
    assert_eq!(direct_summary, api_summary);
    assert_eq!(api_summary.at_risk_columns, 1);
    assert_eq!(api_summary.not_sensitive_columns, 1);
}

#[tokio::test]
async fn wide_catalog_privacy_summary_offloads_compute_and_supports_concurrent_writes() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin_tok = create_and_login(&app, &store, "ph_wide_admin", vec![Role::Admin]).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-wide-conn",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "synth_wide" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create conn: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-wide-sink",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "synth_wide" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    // Seed a wide synthetic catalog: 80 tables x 25 columns = 2,000 columns + 400 suggestions.
    const TABLE_COUNT: usize = 80;
    const COLS_PER_TABLE: usize = 25;
    let mut catalog_tables = Vec::with_capacity(TABLE_COUNT);
    let mut pending_suggestions = Vec::new();
    let mut policy_tables = Vec::with_capacity(TABLE_COUNT);

    for t in 0..TABLE_COUNT {
        let table_name = format!("Table_{t:03}");
        let mut columns = Vec::with_capacity(COLS_PER_TABLE);
        let mut rule_cols = Vec::new();
        for c in 0..COLS_PER_TABLE {
            let col_id = Uuid::new_v4();
            let col_name = format!("col_{c:02}");
            columns.push(CatalogColumnDto {
                id: col_id,
                ordinal: u32::try_from(c).expect("ordinal"),
                name: col_name.clone(),
                native_type: "nvarchar(100)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: c == 0,
                unsupported_reason: None,
                classification_label: None,
                description: None,
            });
            if c < 5 {
                pending_suggestions.push((col_id, format!("dbo.{table_name}"), col_name.clone()));
                if c < 2 {
                    rule_cols.push(PolicyColumnRule {
                        column: col_name,
                        output_name: None,
                        classification: Some(ClassificationLabel::Pii),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    });
                }
            }
        }
        catalog_tables.push(CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: table_name.clone(),
            primary_key: vec!["col_00".to_owned()],
            estimated_rows: Some(1_000),
            estimated_bytes: Some(65_536),
            description: None,
            columns,
            foreign_keys: vec![],
        });
        policy_tables.push(PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name,
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: rule_cols,
            rows: vec![],
            where_filter: None,
        });
    }

    let snap = store
        .register_snapshot(
            conn_id,
            "synth-wide.bak".to_owned(),
            None,
            None,
            catalog_tables,
        )
        .await
        .expect("register wide snapshot");

    for (col_id, table_ref, column_name) in pending_suggestions {
        store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: snap.id,
                column_id: col_id,
                table_ref,
                column_name,
                suggested_label: ClassificationLabel::Pii,
                detector: "synth_detector".to_owned(),
                score: 0.9,
                match_rate: Some(0.8),
                masked_samples: vec!["***".to_owned()],
                unmasked_samples: Sensitive::new(Zeroizing::new(vec![])),
            })
            .await
            .expect("register wide suggestion");
    }

    let (st, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-wide-policy",
            "description": "Wide synthetic policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": PolicyEnvironment::LowerEnv,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    let req = PolicyPrivacySummaryRequest {
        snapshot_id: Some(snap.id),
        definition: Some(PolicyDefinition {
            tables: policy_tables,
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        }),
        version: None,
    };

    // Measure read-lock context load time vs offloaded compute time.
    let t_load = Instant::now();
    let ctx = store
        .load_policy_privacy_summary_context(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            policy_id,
            &req,
        )
        .await
        .expect("load wide context");
    let load_elapsed = t_load.elapsed();

    let t_compute = Instant::now();
    let summary = compute_policy_privacy_summary(&ctx.as_input());
    let compute_elapsed = t_compute.elapsed();

    assert_eq!(summary.total_columns, 2_000);
    assert_eq!(summary.protected_columns, 160);
    assert_eq!(summary.at_risk_columns, 240);
    assert_eq!(summary.not_sensitive_columns, 1_600);
    eprintln!(
        "WIDE PRIVACY SUMMARY BENCH (80 tables, 2000 cols, 400 suggestions): read_lock_load={:?}, offloaded_compute={:?}, total_before_offload={:?}",
        load_elapsed,
        compute_elapsed,
        load_elapsed + compute_elapsed
    );

    // Run concurrent privacy-summary POSTs alongside concurrent write requests to verify
    // offloaded computation never stalls writers.
    let req_json = serde_json::to_value(&req).expect("req json");
    let summary_uri = format!("/api/policies/{policy_id}/privacy-summary");
    let (r1, r2, w1) = tokio::join!(
        send_json(
            &app,
            Method::POST,
            &summary_uri,
            Some(&admin_tok),
            Some(req_json.clone()),
        ),
        send_json(
            &app,
            Method::POST,
            &summary_uri,
            Some(&admin_tok),
            Some(req_json),
        ),
        send_json(
            &app,
            Method::POST,
            "/api/policies",
            Some(&admin_tok),
            Some(json!({
                "name": "synth-concurrent-writer-policy",
                "description": "Created concurrently with privacy summary",
                "connection_id": conn_id,
                "sink_id": sink_id,
                "environment": "lower-env",
                "target_mode": "lake"
            })),
        ),
    );
    assert_eq!(r1.0, StatusCode::OK);
    assert_eq!(r2.0, StatusCode::OK);
    assert_eq!(w1.0, StatusCode::CREATED);
    let parsed_r1: PolicyPrivacySummaryResponse = serde_json::from_value(r1.1).expect("r1");
    let parsed_r2: PolicyPrivacySummaryResponse = serde_json::from_value(r2.1).expect("r2");
    assert_eq!(parsed_r1, summary);
    assert_eq!(parsed_r2, summary);
}

#[tokio::test]
async fn privacy_summary_returns_cross_table_similar_column_groups_without_raw_values() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin_tok = create_and_login(&app, &store, "sim_admin", vec![Role::Admin]).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "sim-source",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "synth" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "sim-sink",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "synth" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let col_email = Uuid::new_v4();
    let col_contact_mail = Uuid::new_v4();
    let col_dob = Uuid::new_v4();
    let col_birth_date = Uuid::new_v4();

    let snapshot = store
        .register_snapshot(
            conn_id,
            "snap-sim-v1".to_owned(),
            None,
            None,
            vec![
                CatalogTableDto {
                    id: Uuid::new_v4(),
                    schema_name: "public".to_owned(),
                    table_name: "patients".to_owned(),
                    primary_key: vec![],
                    estimated_rows: Some(100),
                    estimated_bytes: Some(4096),
                    columns: vec![
                        CatalogColumnDto {
                            id: col_email,
                            ordinal: 0,
                            name: "email".to_owned(),
                            native_type: "varchar(255)".to_owned(),
                            logical_type: "utf8".to_owned(),
                            nullable: true,
                            is_primary_key: false,
                            unsupported_reason: None,
                            classification_label: Some("pii".to_owned()),
                            description: None,
                        },
                        CatalogColumnDto {
                            id: col_dob,
                            ordinal: 1,
                            name: "dob".to_owned(),
                            native_type: "date".to_owned(),
                            logical_type: "date32".to_owned(),
                            nullable: true,
                            is_primary_key: false,
                            unsupported_reason: None,
                            classification_label: Some("phi.quasi".to_owned()),
                            description: None,
                        },
                    ],
                    foreign_keys: vec![],
                    description: None,
                },
                CatalogTableDto {
                    id: Uuid::new_v4(),
                    schema_name: "public".to_owned(),
                    table_name: "contacts".to_owned(),
                    primary_key: vec![],
                    estimated_rows: Some(80),
                    estimated_bytes: Some(2048),
                    columns: vec![CatalogColumnDto {
                        id: col_contact_mail,
                        ordinal: 0,
                        name: "contact_mail".to_owned(),
                        native_type: "varchar(255)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("pii".to_owned()),
                        description: None,
                    }],
                    foreign_keys: vec![],
                    description: None,
                },
                CatalogTableDto {
                    id: Uuid::new_v4(),
                    schema_name: "public".to_owned(),
                    table_name: "claims".to_owned(),
                    primary_key: vec![],
                    estimated_rows: Some(60),
                    estimated_bytes: Some(2048),
                    columns: vec![CatalogColumnDto {
                        id: col_birth_date,
                        ordinal: 0,
                        name: "birth_date".to_owned(),
                        native_type: "date".to_owned(),
                        logical_type: "date32".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.quasi".to_owned()),
                        description: None,
                    }],
                    foreign_keys: vec![],
                    description: None,
                },
            ],
        )
        .await
        .expect("register snapshot");

    let (st, policy) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "sim-policy",
            "description": "Tests cross-table similar column groups",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    let (st, body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/privacy-summary"),
        Some(&admin_tok),
        Some(json!({ "snapshot_id": snapshot.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "privacy summary failed: {body}");
    let summary: PolicyPrivacySummaryResponse =
        serde_json::from_value(body).expect("parse privacy summary");

    assert_eq!(summary.similar_column_groups.len(), 2);
    assert!(summary.similar_column_groups.iter().any(|g| {
        let names: Vec<&str> = g.members.iter().map(|m| m.column_name.as_str()).collect();
        names == vec!["contact_mail", "email"]
    }));
    assert!(summary.similar_column_groups.iter().any(|g| {
        let names: Vec<&str> = g.members.iter().map(|m| m.column_name.as_str()).collect();
        names == vec!["birth_date", "dob"]
    }));
}

#[tokio::test]
async fn list_classifications_http_pagination_clamping_and_filters() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin_tok = create_and_login(&app, &store, "cls_api_admin", vec![Role::Admin]).await;
    let viewer_tok = create_and_login(&app, &store, "cls_api_viewer", vec![Role::Viewer]).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "cls-api-conn",
            "kind": "postgres",
            "config": { "host": "localhost", "port": 5432, "database": "synth" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let mut columns = Vec::new();
    for i in 0..520usize {
        columns.push(CatalogColumnDto {
            id: Uuid::new_v4(),
            name: format!("col_{i:04}"),
            native_type: "varchar(64)".to_owned(),
            logical_type: "utf8".to_owned(),
            nullable: true,
            ordinal: i as u32,
            is_primary_key: i == 0,
            description: None,
            classification_label: None,
            unsupported_reason: None,
        });
    }
    let snapshot = store
        .register_snapshot(
            conn_id,
            "cls-api.bak".to_owned(),
            Some("synth".to_owned()),
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                estimated_rows: Some(500),
                estimated_bytes: None,
                primary_key: vec!["col_0000".to_owned()],
                description: None,
                columns: columns.clone(),
                foreign_keys: Vec::new(),
            }],
        )
        .await
        .expect("register snapshot");

    let mut first_sug_id = None;
    for (i, col) in columns.iter().enumerate() {
        let sug = store
            .register_classification_suggestion(NewClassificationSuggestion {
                snapshot_id: snapshot.id,
                column_id: col.id,
                table_ref: if i.is_multiple_of(2) {
                    "dbo.patients".to_owned()
                } else {
                    "dbo.claims".to_owned()
                },
                column_name: col.name.clone(),
                suggested_label: if i.is_multiple_of(2) {
                    ClassificationLabel::PhiDirect
                } else {
                    ClassificationLabel::Pii
                },
                detector: "regex".to_owned(),
                score: if i == 0 { 0.95 } else { 0.70 },
                match_rate: Some(0.9),
                masked_samples: vec!["***-**-4821".to_owned()],
                unmasked_samples: Sensitive::new(Zeroizing::new(Vec::new())),
            })
            .await
            .expect("register suggestion");
        if i == 0 {
            first_sug_id = Some(sug.id);
        }
    }

    // Default page returns 100 items, exact totals, has_more=true, and sorted tables.
    let (st, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", snapshot.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(body).expect("parse default page");
    assert_eq!(page.items.len(), 100);
    assert_eq!(page.total, 520);
    assert_eq!(page.snapshot_total, 520);
    assert_eq!(page.limit, 100);
    assert_eq!(page.offset, 0);
    assert!(page.has_more);
    assert!(!page.has_reviewed);
    assert_eq!(page.tables, vec!["dbo.claims", "dbo.patients"]);
    assert_eq!(page.items[0].masked_samples, vec!["***-**-4821"]);

    // Limit > 500 clamps to 500; Viewer receives empty masked_samples.
    let (st, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications?limit=9999", snapshot.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let clamped_max: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(body).expect("parse clamped max");
    assert_eq!(clamped_max.items.len(), 500);
    assert_eq!(clamped_max.limit, 500);
    assert!(clamped_max.has_more);
    assert!(
        clamped_max
            .items
            .iter()
            .all(|item| item.masked_samples.is_empty())
    );

    // Limit = 0 clamps to 1.
    let (st, body) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications?limit=0", snapshot.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let clamped_min: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(body).expect("parse clamped min");
    assert_eq!(clamped_min.items.len(), 1);
    assert_eq!(clamped_min.limit, 1);

    // Review suggestion 0 and verify query filters work end-to-end.
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/classifications/{}/review",
            first_sug_id.expect("first sug id")
        ),
        Some(&admin_tok),
        Some(json!({ "decision": "accept" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, body) = send_json(
        &app,
        Method::GET,
        &format!(
            "/api/snapshots/{}/classifications?status=accepted&table_ref=dbo.patients&label=phi.direct&min_score=90&search=COL_0000",
            snapshot.id
        ),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let filtered: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(body).expect("parse filtered page");
    assert_eq!(filtered.items.len(), 1);
    assert_eq!(filtered.total, 1);
    assert_eq!(filtered.snapshot_total, 520);
    assert!(filtered.has_reviewed);
    assert!(!filtered.has_more);
}

#[tokio::test]
async fn privacy_summary_treats_incremental_tables_as_row_emitting_and_resolves_fk_inheritance() {
    use unbak_server::models::{
        CatalogFkDto, FkInheritanceStatus, IncrementalWriteStrategy, PolicyIncrementalConfig,
        PrivacyStatus,
    };

    assert!(TableMode::DeIdentify.emits_source_rows());
    assert!(TableMode::Incremental.emits_source_rows());
    assert!(!TableMode::Truncate.emits_source_rows());
    assert!(!TableMode::PreserveDestination.emits_source_rows());

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin_tok = create_and_login(&app, &store, "inc_ph_admin", vec![Role::Admin]).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "inc-privacy-source",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "synth" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create connection: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "inc-privacy-sink",
            "kind": "clickhouse",
            "config": { "url": "https://ch.example.com:8443", "database": "synth" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let patients_table = CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["patient_id".to_owned()],
        estimated_rows: Some(100),
        estimated_bytes: Some(8192),
        description: None,
        foreign_keys: Vec::new(),
        columns: vec![
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 0,
                name: "patient_id".to_owned(),
                native_type: "varchar(64)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: false,
                is_primary_key: true,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 1,
                name: "ssn".to_owned(),
                native_type: "varchar(16)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 2,
                name: "email".to_owned(),
                native_type: "varchar(255)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("pii".to_owned()),
                description: None,
            },
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 3,
                name: "updated_at".to_owned(),
                native_type: "bigint".to_owned(),
                logical_type: "int64".to_owned(),
                nullable: false,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("public".to_owned()),
                description: None,
            },
        ],
    };

    let encounters_table = CatalogTableDto {
        id: Uuid::new_v4(),
        schema_name: "dbo".to_owned(),
        table_name: "encounters".to_owned(),
        primary_key: vec!["encounter_id".to_owned()],
        estimated_rows: Some(500),
        estimated_bytes: Some(16384),
        description: None,
        foreign_keys: vec![CatalogFkDto {
            constraint_name: "fk_encounters_patients".to_owned(),
            columns: vec!["patient_id".to_owned()],
            referenced_schema: "dbo".to_owned(),
            referenced_table: "patients".to_owned(),
            referenced_columns: vec!["patient_id".to_owned()],
        }],
        columns: vec![
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 0,
                name: "encounter_id".to_owned(),
                native_type: "varchar(64)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: false,
                is_primary_key: true,
                unsupported_reason: None,
                classification_label: Some("public".to_owned()),
                description: None,
            },
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 1,
                name: "patient_id".to_owned(),
                native_type: "varchar(64)".to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: false,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("phi.direct".to_owned()),
                description: None,
            },
            CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 2,
                name: "updated_at".to_owned(),
                native_type: "bigint".to_owned(),
                logical_type: "int64".to_owned(),
                nullable: false,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some("public".to_owned()),
                description: None,
            },
        ],
    };

    let snapshot = store
        .register_snapshot(
            conn_id,
            "snap-inc-privacy-v1".to_owned(),
            Some("synth".to_owned()),
            None,
            vec![patients_table, encounters_table],
        )
        .await
        .expect("register snapshot");

    let build_definition = |parent_mode: TableMode, child_mode: TableMode| PolicyDefinition {
        tables: vec![
            PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                mode: parent_mode,
                incremental: (parent_mode == TableMode::Incremental).then(|| {
                    PolicyIncrementalConfig {
                        replication_method: Default::default(),
                        watermark_column: "updated_at".to_owned(),
                        write_strategy: IncrementalWriteStrategy::Upsert,
                        lookback_seconds: None,
                        delete_mode: Default::default(),
                    }
                }),
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        action: ColumnAction::Tokenize,
                        key_name: Some("patient_key".to_owned()),
                        entity_type: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        comment: None,
                        transform_params: None,
                        preset_id: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "ssn".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        key_name: None,
                        entity_type: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        comment: None,
                        transform_params: None,
                        preset_id: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "email".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        key_name: None,
                        entity_type: None,
                        classification: Some(ClassificationLabel::Pii),
                        comment: None,
                        transform_params: None,
                        preset_id: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "updated_at".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        key_name: None,
                        entity_type: None,
                        classification: Some(ClassificationLabel::Public),
                        comment: None,
                        transform_params: None,
                        preset_id: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
            PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "encounters".to_owned(),
                mode: child_mode,
                incremental: (child_mode == TableMode::Incremental).then(|| {
                    PolicyIncrementalConfig {
                        replication_method: Default::default(),
                        watermark_column: "updated_at".to_owned(),
                        write_strategy: IncrementalWriteStrategy::Upsert,
                        lookback_seconds: None,
                        delete_mode: Default::default(),
                    }
                }),
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "encounter_id".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        key_name: None,
                        entity_type: None,
                        classification: Some(ClassificationLabel::Public),
                        comment: None,
                        transform_params: None,
                        preset_id: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        key_name: None,
                        entity_type: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        comment: None,
                        transform_params: None,
                        preset_id: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "updated_at".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        key_name: None,
                        entity_type: None,
                        classification: Some(ClassificationLabel::Public),
                        comment: None,
                        transform_params: None,
                        preset_id: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };

    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "incremental-privacy-policy",
            "description": "Tests incremental privacy summary and FK inheritance",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {created}");
    let policy_id: Uuid = serde_json::from_value(created["id"].clone()).expect("policy id");

    // 1. All row-emitting pairs involving Incremental report AtRisk for Keep sensitive columns
    //    and resolve fk_inheritance for encounters.patient_id.
    for (parent_mode, child_mode) in [
        (TableMode::Incremental, TableMode::Incremental),
        (TableMode::DeIdentify, TableMode::Incremental),
        (TableMode::Incremental, TableMode::DeIdentify),
    ] {
        let def = build_definition(parent_mode, child_mode);
        let req = PolicyPrivacySummaryRequest {
            snapshot_id: Some(snapshot.id),
            definition: Some(def),
            version: None,
        };
        let (st, body) = send_json(
            &app,
            Method::POST,
            &format!("/api/policies/{policy_id}/privacy-summary"),
            Some(&admin_tok),
            Some(serde_json::to_value(&req).expect("serialize request")),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "privacy summary failed: {body}");
        let resp: PolicyPrivacySummaryResponse =
            serde_json::from_value(body).expect("parse privacy summary");

        assert_eq!(
            resp.at_risk_columns, 2,
            "expected ssn and email at risk for parent={parent_mode:?}, child={child_mode:?}"
        );
        let find_col = |table_ref: &str, col_name: &str| {
            resp.columns
                .iter()
                .find(|c| c.table_ref == table_ref && c.column_name == col_name)
                .expect("column status")
        };

        assert_eq!(
            find_col("dbo.patients", "ssn").status,
            PrivacyStatus::AtRisk
        );
        assert_eq!(
            find_col("dbo.patients", "email").status,
            PrivacyStatus::AtRisk
        );
        let fk_col = find_col("dbo.encounters", "patient_id");
        assert_eq!(fk_col.status, PrivacyStatus::Protected);
        let inh = fk_col
            .fk_inheritance
            .as_ref()
            .expect("fk_inheritance should be resolved for incremental tables");
        assert_eq!(inh.status, FkInheritanceStatus::Inherited);
        assert_eq!(inh.inherited_action, ColumnAction::Tokenize);
        assert_eq!(inh.source_table_ref, "dbo.patients");
        assert_eq!(inh.source_column, "patient_id");
    }

    // 2. Non-emitting modes (Truncate, PreserveDestination) remain excluded from risk and FK inheritance.
    for non_emitting_mode in [TableMode::Truncate, TableMode::PreserveDestination] {
        let def = build_definition(non_emitting_mode, non_emitting_mode);
        let req = PolicyPrivacySummaryRequest {
            snapshot_id: Some(snapshot.id),
            definition: Some(def),
            version: None,
        };
        let (st, body) = send_json(
            &app,
            Method::POST,
            &format!("/api/policies/{policy_id}/privacy-summary"),
            Some(&admin_tok),
            Some(serde_json::to_value(&req).expect("serialize request")),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "privacy summary failed: {body}");
        let resp: PolicyPrivacySummaryResponse =
            serde_json::from_value(body).expect("parse privacy summary");

        assert_eq!(
            resp.at_risk_columns, 0,
            "non-emitting mode {non_emitting_mode:?} should report 0 at-risk columns"
        );
        let fk_col = resp
            .columns
            .iter()
            .find(|c| c.table_ref == "dbo.encounters" && c.column_name == "patient_id")
            .expect("encounters.patient_id");
        assert!(
            fk_col.fk_inheritance.is_none(),
            "non-emitting mode {non_emitting_mode:?} should not resolve fk_inheritance"
        );
    }
}
