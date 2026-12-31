//! Per-endpoint RBAC matrix, four-eyes approval, audited sample unmasking, hash-chained audit
//! verification, worker lease API, and OpenAPI 3.1 contract integration tests.

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderValue, Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_core::{Sensitive, Zeroizing};
use unbak_server::models::{
    AuditListResponse, CatalogColumnDto, CatalogTableDto, ClassificationLabel, LoginResponse, Role,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewClassificationSuggestion, NewUser, build_router,
    hash_password_async, openapi_json_pretty, secret_string, verify_chain,
};
use uuid::Uuid;

struct TestHarness {
    app: Router,
    store: Arc<InMemoryStore>,
    viewer_tok: String,
    steward_tok: String,
    approver_tok: String,
    dual_tok: String,
    operator_tok: String,
    worker_tok: String,
    admin_tok: String,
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
    assert_eq!(
        status,
        StatusCode::OK,
        "login failed for {username}: {body}"
    );
    let parsed: LoginResponse = serde_json::from_value(body).expect("parse login response");
    assert_eq!(parsed.token_type, "Bearer");
    parsed.access_token
}

async fn create_and_login_worker(
    app: &Router,
    store: &InMemoryStore,
    username: &str,
    password: &str,
) -> String {
    let pw = secret_string(password);
    let hash = hash_password_async(pw).await.expect("hash password");
    let user = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles: vec![Role::Operator],
        })
        .await
        .expect("create worker user");
    store
        .mark_service_account(user.id)
        .await
        .expect("mark worker service account");

    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "worker login failed");
    let parsed: LoginResponse = serde_json::from_value(body).expect("parse login response");
    assert_eq!(parsed.token_type, "Bearer");
    parsed.access_token
}

async fn setup_harness() -> TestHarness {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let viewer_tok =
        create_and_login(&app, &store, "viewer", "pw-viewer-1", vec![Role::Viewer]).await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward",
        "pw-steward-2",
        vec![Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver",
        "pw-approver-3",
        vec![Role::Approver],
    )
    .await;
    let dual_tok = create_and_login(
        &app,
        &store,
        "steward_approver",
        "pw-dual-4",
        vec![Role::DataSteward, Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator",
        "pw-operator-5",
        vec![Role::Operator],
    )
    .await;
    let worker_pw = format!("Pw-{}!", Uuid::new_v4());
    let worker_tok = create_and_login_worker(&app, &store, "worker", &worker_pw).await;
    let admin_tok = create_and_login(&app, &store, "admin", "pw-admin-6", vec![Role::Admin]).await;

    TestHarness {
        app,
        store,
        viewer_tok,
        steward_tok,
        approver_tok,
        dual_tok,
        operator_tok,
        worker_tok,
        admin_tok,
    }
}

#[tokio::test]
async fn healthz_and_openapi_are_public_and_match_exported_spec() {
    let h = setup_harness().await;

    let (status, body) = send_json(&h.app, Method::GET, "/healthz", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["storage_mode"], "in_memory");
    assert!(body.get("ignored_database_url").is_none());

    let openapi_resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/openapi.json")
                .body(Body::empty())
                .expect("openapi request"),
        )
        .await
        .expect("openapi oneshot");
    assert_eq!(openapi_resp.status(), StatusCode::OK);
    assert_eq!(
        openapi_resp.headers().get(header::CONTENT_TYPE),
        Some(&HeaderValue::from_static("application/json"))
    );
    let openapi_body = axum::body::to_bytes(openapi_resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read openapi body");
    let spec: Value = serde_json::from_slice(&openapi_body).expect("parse openapi json");
    assert_eq!(spec["openapi"], "3.1.0");
    assert!(spec["paths"]["/api/system/status"].is_object());
    assert!(spec["paths"]["/api/policies/{id}/versions/{v}/approve"].is_object());
    assert!(spec["paths"]["/api/samples/{id}/unmask"].is_object());
    assert!(spec["paths"]["/api/worker/lease"].is_object());

    // Verify docs/api/openapi.json stays synchronized with build_openapi_spec().
    let workspace_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root");
    let exported_path = workspace_root.join("docs/api/openapi.json");
    let exported = std::fs::read_to_string(&exported_path)
        .expect("docs/api/openapi.json must exist for ui/ TypeScript generation");
    assert_eq!(
        exported,
        openapi_json_pretty().expect("pretty openapi"),
        "docs/api/openapi.json is out of sync; regenerate via `unbak openapi --output docs/api/openapi.json`"
    );

    // Unauthenticated calls to protected routes are rejected with 401.
    let (status, _) = send_json(&h.app, Method::GET, "/api/auth/me", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = send_json(&h.app, Method::GET, "/api/system/status", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Any authenticated user (including viewer) can inspect runtime storage status.
    let (status, sys_status) = send_json(
        &h.app,
        Method::GET,
        "/api/system/status",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sys_status["storage_mode"], "in_memory");
    assert_eq!(sys_status["ephemeral"], true);
    assert_eq!(sys_status["ignored_database_url"], false);
}

#[tokio::test]
async fn full_rbac_matrix_four_eyes_unmask_worker_lease_and_audit_chain() {
    let h = setup_harness().await;

    // 1. /api/auth/me works for any authenticated user.
    let (st, me) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["username"], "viewer");

    // 2. Connections & Sinks: Viewer/Steward/Approver -> 403, Operator -> 201.
    for denied in [&h.viewer_tok, &h.steward_tok, &h.approver_tok] {
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            "/api/connections",
            Some(denied),
            Some(json!({ "name": "denied-conn", "kind": "mssql-bak" })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }
    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({ "name": "clinic-bak", "kind": "mssql-bak", "config": { "bucket": "synthetic-baks" } })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.viewer_tok),
        Some(json!({ "name": "denied-sink", "kind": "clickhouse" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "lake-iceberg",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-lake/warehouse"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    // 3. Register synthetic snapshot + catalog + classification suggestion with SSA-invalid synthetic SSN.
    let col_ssn_id = Uuid::new_v4();
    let col_status_id = Uuid::new_v4();
    let snapshot = h
        .store
        .register_snapshot(
            conn_id,
            "bak-2026-12-06-full".to_owned(),
            Some("SyntheticClinic".to_owned()),
            Some("00000042:00000010:0001".to_owned()),
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                estimated_rows: Some(1000),
                estimated_bytes: Some(256_000),
                description: None,
                columns: vec![
                    CatalogColumnDto {
                        id: col_ssn_id,
                        ordinal: 0,
                        name: "ssn".to_owned(),
                        native_type: "char(11)".to_owned(),
                        logical_type: "string".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_status_id,
                        ordinal: 1,
                        name: "status".to_owned(),
                        native_type: "varchar(32)".to_owned(),
                        logical_type: "string".to_owned(),
                        nullable: false,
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

    let synthetic_canary_ssn = "900-42-1234";
    let suggestion = h
        .store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snapshot.id,
            column_id: col_ssn_id,
            table_ref: "dbo.patients".to_owned(),
            column_name: "ssn".to_owned(),
            suggested_label: ClassificationLabel::PhiDirect,
            detector: "hipaa18.ssn_regex".to_owned(),
            score: 0.99,
            match_rate: Some(0.98),
            masked_samples: vec!["***-**-1234".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec![synthetic_canary_ssn.to_owned()])),
        })
        .await
        .expect("register suggestion");

    // Viewer can browse snapshots & catalog, but CANNOT update docs or see sample values!
    let (st, snaps) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/connections/{conn_id}/snapshots"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(snaps.as_array().expect("snaps").len(), 1);

    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/snapshots/{}/catalog", snapshot.id),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&h.viewer_tok),
        Some(json!({ "object_kind": "table", "object_ref": "dbo.patients", "description": "no" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&h.steward_tok),
        Some(json!({
            "object_kind": "table",
            "object_ref": "dbo.patients",
            "description": "Synthetic patient registry",
            "owner": "governance-team",
            "tags": ["hipaa", "synthetic"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Viewer gets empty masked_samples on /classifications; DataSteward gets masked_samples.
    let (st, viewer_cls) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", snapshot.id),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let viewer_page: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(viewer_cls).expect("parse viewer classifications");
    assert!(viewer_page.items[0].masked_samples.is_empty());

    let (st, steward_cls) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", snapshot.id),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let steward_page: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(steward_cls).expect("parse steward classifications");
    assert_eq!(steward_page.items[0].masked_samples, vec!["***-**-1234"]);

    // Classification review: Viewer -> 403; DataSteward -> 200.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/classifications/{}/review", suggestion.id),
        Some(&h.viewer_tok),
        Some(json!({ "decision": "accept" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/classifications/{}/review", suggestion.id),
        Some(&h.steward_tok),
        Some(json!({ "decision": "accept", "rationale": "Verified SSN format" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 4. Sample unmask: ONLY Approver succeeds; Viewer/Steward/Operator/Admin -> 403!
    for denied in [&h.viewer_tok, &h.steward_tok, &h.operator_tok, &h.admin_tok] {
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/samples/{}/unmask", suggestion.id),
            Some(denied),
            Some(json!({ "reason": "trying to peek" })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }
    // Empty reason rejected with 422.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/samples/{}/unmask", suggestion.id),
        Some(&h.approver_tok),
        Some(json!({ "reason": "   " })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Approver with valid reason succeeds and is audited.
    let (st, unmasked) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/samples/{}/unmask", suggestion.id),
        Some(&h.approver_tok),
        Some(json!({ "reason": "Privacy review ticket #42" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(unmasked["unmasked_samples"], json!([synthetic_canary_ssn]));

    // 5. Policies & Four-Eyes Enforcement:
    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.dual_tok),
        Some(json!({
            "name": "patients-lower-env",
            "description": "De-identified lower-env extract",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    // Lower-env policy with `keep` on `phi.direct` MUST be rejected (422)!
    let (st, err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.dual_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{
                        "column": "ssn",
                        "classification": "phi.direct",
                        "action": "keep"
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422, got {err}"
    );

    // Lower-env policy parity with PolicyCompiler and catalog classifications: all MUST return 422.
    let invalid_lower_env_defs = [
        (
            "cast on phi.direct",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "ssn",
                            "classification": "phi.direct",
                            "action": "cast"
                        }]
                    }]
                }
            }),
        ),
        (
            "redact on secret",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "api_secret",
                            "classification": "secret",
                            "action": "redact"
                        }]
                    }]
                }
            }),
        ),
        (
            "cast on free_text_possible_phi",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "clinical_note",
                            "classification": "free_text_possible_phi",
                            "action": "cast"
                        }]
                    }]
                }
            }),
        ),
        (
            "column_overrides on unlisted column",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "status",
                            "classification": "public",
                            "action": "keep"
                        }],
                        "rows": [{
                            "when": "status == 'active'",
                            "column_overrides": {
                                "unlisted_ssn": "keep"
                            }
                        }]
                    }]
                }
            }),
        ),
        (
            "column_overrides on dropped column",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "status",
                            "classification": "public",
                            "action": "drop"
                        }],
                        "rows": [{
                            "when": "status == 'active'",
                            "column_overrides": {
                                "status": "null"
                            }
                        }]
                    }]
                }
            }),
        ),
        (
            "generalize on phi.direct",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "ssn",
                            "classification": "phi.direct",
                            "action": "generalize"
                        }]
                    }]
                }
            }),
        ),
        (
            "generalize on secret",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "api_secret",
                            "classification": "secret",
                            "action": "generalize"
                        }]
                    }]
                }
            }),
        ),
        (
            "generalize on free_text_possible_phi",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "clinical_note",
                            "classification": "free_text_possible_phi",
                            "action": "generalize"
                        }]
                    }]
                }
            }),
        ),
        (
            "column_overrides using drop action",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "status",
                            "classification": "public",
                            "action": "keep"
                        }],
                        "rows": [{
                            "when": "status == 'active'",
                            "column_overrides": {
                                "status": "drop"
                            }
                        }]
                    }]
                }
            }),
        ),
        (
            "mismatched catalog classification downgrade on reviewed phi.direct column",
            json!({
                "definition": {
                    "tables": [{
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [{
                            "column": "ssn",
                            "classification": "public",
                            "action": "keep"
                        }]
                    }]
                }
            }),
        ),
    ];

    for (label, payload) in invalid_lower_env_defs {
        let (st, err) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/policies/{policy_id}/versions"),
            Some(&h.dual_tok),
            Some(payload),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for `{label}`, got {err}"
        );
    }

    // Valid lower-env policy version drafted by `steward_approver` (holds BOTH DataSteward + Approver!).
    let (st, pv) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.dual_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "entity_type": "patient",
                    "entity_key_column": "ssn",
                    "columns": [
                        {
                            "column": "ssn",
                            "classification": "phi.direct",
                            "action": "tokenize",
                            "entity_type": "patient",
                            "key_name": "lowerenv-tok-2026"
                        },
                        {
                            "column": "status",
                            "classification": "public",
                            "action": "keep"
                        }
                    ]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(pv["version"], 1);

    // Submit v1 for review.
    let (st, submitted) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.dual_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(submitted["state"], "in_review");

    // Steward without Approver cannot approve (403).
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.steward_tok),
        Some(json!({ "comment": "steward attempt" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // FOUR-EYES: Author `steward_approver` CANNOT approve their own policy even with Approver role!
    let (st, err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.dual_tok),
        Some(json!({ "comment": "self-approve attempt" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err["error"]["code"], "four_eyes_violation");

    // Distinct Approver CAN approve v1!
    let (st, approved) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Verified Safe Harbor tokenization" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(approved["policy_version"]["state"], "approved");

    // Export policy works for Viewer.
    let (st, exported) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/export"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exported["version"]["version"], 1);

    // Also test reject flow on v2.
    let (st, pv2) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{ "column": "status", "classification": "public", "action": "keep" }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(pv2["version"], 2);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/2/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, rej) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/2/reject"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Missing patient key column" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rej["policy_version"]["state"], "rejected");

    // 6. Keys (ADR 0008): Admin creates and rotates (Approver/Viewer/Operator denied), no plaintext!
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.operator_tok),
        Some(json!({ "name": "lowerenv-tok-2026", "purpose": "tokenization", "kek_id": "kek-v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, key_ref) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_tok),
        Some(json!({ "name": "lowerenv-tok-2026", "purpose": "tokenization", "kek_id": "kek-v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert!(key_ref.get("ciphertext").is_none());
    assert!(key_ref.get("plaintext").is_none());
    let key_id: Uuid = serde_json::from_value(key_ref["id"].clone()).expect("key id");

    // Separation of duties: Approver CANNOT rotate keys (Admin-only).
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/keys/{key_id}/rotate"),
        Some(&h.approver_tok),
        Some(json!({ "kek_id": "kek-v2", "reason": "unauthorized approver rotation" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, rotated) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/keys/{key_id}/rotate"),
        Some(&h.admin_tok),
        Some(json!({ "kek_id": "kek-v2", "reason": "scheduled quarterly KEK rotation" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rotated["version"], 2);
    assert_eq!(rotated["kek_id"], "kek-v2");

    // Inline credential keys in connection/sink config are rejected (enforcing ADR 0008 secret_id).
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "bad-cred-conn",
            "kind": "mssql-bak",
            "config": { "password": "never-put-plaintext-here" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Missing user login returns uniform "invalid credentials" error.
    let (st, missing_err) = send_json(
        &h.app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": "nonexistent-user", "password": "wrong" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(
        missing_err["error"]["message"],
        "authentication failed: invalid credentials"
    );

    // 7. Pipelines, Dry-Run, Runs, Worker Lease API, Commit, Compliance Report, Lineage:
    let (st, pipe) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "patients-to-lake",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("pipe id");

    let (st, dry) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/dry-run"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dry["partition_count"], 4);

    // Viewer & Steward cannot trigger runs; Operator can!
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.steward_tok),
        Some(json!({ "snapshot_id": snapshot.id, "partition_count": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, run) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "snapshot_id": snapshot.id, "partition_count": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_id: Uuid = serde_json::from_value(run["id"].clone()).expect("run id");
    assert_eq!(run["partitions"].as_array().expect("parts").len(), 2);

    // Worker lease API: Viewer and non-worker Operator -> 403; Worker service account -> leases, heartbeats, completes both partitions!
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.viewer_tok),
        Some(json!({ "worker_id": "w-rogue", "run_id": run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.operator_tok),
        Some(json!({ "worker_id": "w-rogue-op", "run_id": run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    for idx in 0..2 {
        let (st, lease_resp) = send_json(
            &h.app,
            Method::POST,
            "/api/worker/lease",
            Some(&h.worker_tok),
            Some(json!({ "worker_id": format!("worker-{idx}"), "run_id": run_id, "lease_ttl_secs": 30 })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let part_row_id: Uuid =
            serde_json::from_value(lease_resp["partition"]["id"].clone()).expect("part row id");
        let part_hex = lease_resp["partition"]["partition_id"]
            .as_str()
            .expect("part hex")
            .to_owned();

        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/worker/partitions/{part_row_id}/heartbeat"),
            Some(&h.worker_tok),
            Some(json!({ "worker_id": format!("worker-{idx}"), "checkpoint": { "batch": 1 } })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/worker/partitions/{part_row_id}/complete"),
            Some(&h.worker_tok),
            Some(json!({
                "worker_id": format!("worker-{idx}"),
                "write_manifest": {
                    "partition_id": part_hex,
                    "rows_in": 500,
                    "rows_out": 500,
                    "bytes_written": 16384,
                    "artifact_ids": [format!("part-{idx}.parquet")]
                }
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Failed leak scan must block commit (422), leave run non-committed, and create no report.
    let (st, err_body) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{run_id}/commit"),
        Some(&h.operator_tok),
        Some(json!({ "commit_id": "snap-leak-fail", "leak_scan_passed": false, "fuzzy_pages_measured": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err_body["error"]["code"], "validation_error");

    let (st, run_after_fail) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_ne!(run_after_fail["status"], "committed");
    assert_eq!(run_after_fail["status"], "running");

    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/compliance-report"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Privacy report is also 404 before commit_run.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/privacy-report"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Omitting leak_scan_passed must fail closed (422) and leave run non-committed.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{run_id}/commit"),
        Some(&h.operator_tok),
        Some(json!({ "commit_id": "snap-missing-scan" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, run_after_omit) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(run_after_omit["status"], "running");

    // Commit run -> produces compliance report + lineage.
    let (st, committed) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{run_id}/commit"),
        Some(&h.operator_tok),
        Some(json!({ "commit_id": "snap-0001", "leak_scan_passed": true, "fuzzy_pages_measured": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(committed["status"], "committed");
    assert_eq!(committed["rows_out"], 1000);

    let (st, report) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/compliance-report"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(report["leak_scan_passed"], true);
    assert_eq!(report["rows_out"], 1000);
    assert_eq!(report["key_versions"]["lowerenv-tok-2026"], 2);

    // Privacy report returns immutable JSON with SHA-256 hash and 1-6 rankings.
    let (st, privacy_report) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/privacy-report"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(privacy_report["run_id"], run_id.to_string());
    let initial_hash = privacy_report["report_hash"]
        .as_str()
        .expect("report_hash string")
        .to_owned();
    assert_eq!(initial_hash.len(), 64);
    assert_eq!(privacy_report["total_columns"], 2);
    assert_eq!(
        privacy_report["columns"].as_array().expect("columns").len(),
        2
    );

    // CSV export returns 200 text/csv with header and column rows.
    let csv_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/runs/{run_id}/privacy-report?format=csv"))
        .header(header::AUTHORIZATION, format!("Bearer {}", h.viewer_tok))
        .body(Body::empty())
        .expect("csv request");
    let csv_resp = h.app.clone().oneshot(csv_req).await.expect("csv oneshot");
    assert_eq!(csv_resp.status(), StatusCode::OK);
    assert_eq!(
        csv_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/csv; charset=utf-8")
    );
    let csv_bytes = axum::body::to_bytes(csv_resp.into_body(), 1024 * 1024)
        .await
        .expect("csv bytes");
    let csv_text = String::from_utf8(csv_bytes.to_vec()).expect("utf8 csv");
    assert!(csv_text.starts_with(
        "table,column,classification,privacy_status,action,privacy_rank,rationale,report_hash,policy_version,run_id\r\n"
    ));
    assert!(csv_text.contains(&initial_hash));

    // Invalid format returns 400.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/privacy-report?format=xml"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Creating a newer policy version after commit must NOT alter the stored privacy report or hash.
    let policy_id_str = privacy_report["policy_id"]
        .as_str()
        .expect("policy_id")
        .to_owned();
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id_str}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [
                        { "column": "patient_id", "action": "keep", "classification": "public" }
                    ]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, privacy_report_after) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/privacy-report"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(privacy_report_after["report_hash"], initial_hash);
    assert_eq!(privacy_report_after, privacy_report);

    let (st, lineage) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/lineage"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(lineage.as_array().expect("lineage").len(), 2);

    // DuckDB lake views endpoint works for Viewer.
    let (st, views_sql) = send_json(
        &h.app,
        Method::GET,
        "/api/lake/lake-iceberg/duckdb.sql",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(views_sql.as_str().expect("sql").contains("iceberg_scan"));

    // 8. Audit log: Viewer/Steward/Operator -> 403; Admin & Approver -> 200 with valid hash chain!
    for denied in [&h.viewer_tok, &h.steward_tok, &h.operator_tok] {
        let (st, _) = send_json(&h.app, Method::GET, "/api/audit", Some(denied), None).await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    let (st, audit_val) =
        send_json(&h.app, Method::GET, "/api/audit", Some(&h.admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_val.clone()).expect("audit list");
    assert!(audit.chain_valid, "audit hash chain must be valid");
    verify_chain(&audit.entries).expect("verify_chain must succeed");

    // Verify all critical actions are present in the audit log.
    let actions: Vec<&str> = audit.entries.iter().map(|e| e.action.as_str()).collect();
    for expected in [
        "auth.login",
        "connection.create",
        "sink.create",
        "catalog.doc.upsert",
        "classification.review",
        "sample.unmask",
        "policy.create",
        "policy.version.draft",
        "policy.version.submit",
        "policy.version.approve",
        "policy.version.reject",
        "key.create",
        "key.rotate",
        "pipeline.create",
        "run.start",
        "run.commit",
    ] {
        assert!(
            actions.contains(&expected),
            "expected audited action `{expected}` in {actions:?}"
        );
    }

    // Canary leak check: audit log must NEVER contain passwords, bearer tokens, or unmasked samples!
    let audit_serialized = audit_val.to_string();
    assert!(!audit_serialized.contains(synthetic_canary_ssn));
    assert!(!audit_serialized.contains("pw-admin-6"));
    assert!(!audit_serialized.contains(&h.approver_tok));
}

#[tokio::test]
async fn uncovered_handlers_cors_auth_errors_abort_fail_and_store_edge_cases() {
    // 1. InMemoryStore::default() & entity_types(), plus CORS allow-list filtering (`*` ignored).
    let store = Arc::new(InMemoryStore::default());
    let entities = store.entity_types().expect("entity types");
    assert_eq!(entities.len(), 2);

    let state = AppState::new(store.clone()).with_allowed_origins(vec![
        "*".to_owned(),
        "   ".to_owned(),
        "javascript://evil".to_owned(),
        "http://127.0.0.1:5173".to_owned(),
        "https://app.unbak.invalid".to_owned(),
    ]);
    assert_eq!(state.allowed_origins.len(), 2);
    let app = build_router(state);

    // 2. Auth header error branches: non-Bearer scheme, empty token, invalid token.
    for raw_header in [
        "Basic dXNlcjpwYXNz",
        "Bearer ",
        "Bearer synthetic_nonexistent_token",
    ] {
        let req = Request::builder()
            .method(Method::GET)
            .uri("/api/auth/me")
            .header(header::AUTHORIZATION, raw_header)
            .body(Body::empty())
            .expect("req");
        let resp = app.clone().oneshot(req).await.expect("oneshot");
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    // Create users + duplicate user conflict + store_token missing user 404.
    let viewer_tok = create_and_login(&app, &store, "v_edge", "pw-v-1", vec![Role::Viewer]).await;
    let steward_tok =
        create_and_login(&app, &store, "s_edge", "pw-s-1", vec![Role::DataSteward]).await;
    let approver_tok =
        create_and_login(&app, &store, "ap_edge", "pw-ap-1", vec![Role::Approver]).await;
    let op_tok = create_and_login(&app, &store, "op_edge", "pw-op-1", vec![Role::Operator]).await;
    let worker_pw = format!("Pw-{}!", Uuid::new_v4());
    let worker_tok = create_and_login_worker(&app, &store, "worker_edge", &worker_pw).await;
    let admin_tok = create_and_login(&app, &store, "ad_edge", "pw-ad-1", vec![Role::Admin]).await;

    assert!(
        store
            .store_token(Uuid::new_v4(), [0u8; 32], jiff::Timestamp::now())
            .await
            .is_err()
    );

    // 3. List endpoints + duplicate name conflicts for connections, sinks, secrets, policies, pipelines.
    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&op_tok),
        Some(json!({ "name": "dup-conn", "kind": "mssql-bak" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&op_tok),
        Some(json!({ "name": "dup-conn", "kind": "mssql-bak" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, conns) = send_json(
        &app,
        Method::GET,
        "/api/connections",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(conns.as_array().expect("conns").len(), 1);

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&op_tok),
        Some(json!({ "name": "dup-sink", "kind": "iceberg", "object_store_url": "s3://lake/wh" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&op_tok),
        Some(json!({ "name": "dup-sink", "kind": "iceberg", "object_store_url": "s3://lake/wh" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, sinks) = send_json(&app, Method::GET, "/api/sinks", Some(&viewer_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sinks.as_array().expect("sinks").len(), 1);

    // 4. Keys: GET /api/keys RBAC (Viewer/Operator 403; Admin/Approver 200), hex validation, duplicate conflict.
    let (st, _) = send_json(&app, Method::GET, "/api/keys", Some(&viewer_tok), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(&app, Method::GET, "/api/keys", Some(&op_tok), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({
            "name": "bad-hex-ct",
            "purpose": "connection_credential",
            "kek_id": "kek-1",
            "ciphertext_hex": "not-hex!"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({
            "name": "bad-hex-dek",
            "purpose": "connection_credential",
            "kek_id": "kek-1",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "zz"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({
            "name": "valid-hex-key",
            "purpose": "connection_credential",
            "kek_id": "kek-1",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/keys",
        Some(&admin_tok),
        Some(json!({ "name": "valid-hex-key", "purpose": "tokenization", "kek_id": "kek-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, keys) = send_json(&app, Method::GET, "/api/keys", Some(&approver_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(keys.as_array().expect("keys").len(), 1);

    // 5. Docs update (preserving id) & classification sorting + reject/override + version bump.
    let col_a = Uuid::new_v4();
    let col_b = Uuid::new_v4();
    let snap = store
        .register_snapshot(
            conn_id,
            "snap-edge".to_owned(),
            Some("SynthDb".to_owned()),
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec!["id".to_owned()],
                estimated_rows: Some(10),
                estimated_bytes: Some(100),
                description: None,
                columns: vec![
                    CatalogColumnDto {
                        id: col_a,
                        ordinal: 0,
                        name: "zip".to_owned(),
                        native_type: "varchar(10)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_b,
                        ordinal: 1,
                        name: "email".to_owned(),
                        native_type: "varchar(64)".to_owned(),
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
        .expect("snap");

    // Upsert column doc twice (second call reuses existing doc id) and glossary doc.
    let (st, d1) = send_json(
        &app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&steward_tok),
        Some(json!({ "object_kind": "column", "object_ref": "dbo.patients.zip", "description": "v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, d2) = send_json(
        &app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&steward_tok),
        Some(json!({ "object_kind": "column", "object_ref": "dbo.patients.zip", "description": "v2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(d1["id"], d2["id"]);

    let (st, _) = send_json(
        &app,
        Method::PUT,
        "/api/catalog/docs",
        Some(&steward_tok),
        Some(json!({ "object_kind": "glossary", "object_ref": "phi", "description": "Protected health info" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let s1 = store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snap.id,
            column_id: col_a,
            table_ref: "dbo.patients".to_owned(),
            column_name: "zip".to_owned(),
            suggested_label: ClassificationLabel::PhiQuasi,
            detector: "zip_rule".to_owned(),
            score: 0.9,
            match_rate: Some(0.9),
            masked_samples: vec!["001**".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec!["00123".to_owned()])),
        })
        .await
        .expect("s1");
    let s2 = store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snap.id,
            column_id: col_b,
            table_ref: "dbo.patients".to_owned(),
            column_name: "email".to_owned(),
            suggested_label: ClassificationLabel::Pii,
            detector: "email_rule".to_owned(),
            score: 0.95,
            match_rate: Some(0.95),
            masked_samples: vec!["p***@synthetic.invalid".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec![
                "p1@synthetic.invalid".to_owned(),
            ])),
        })
        .await
        .expect("s2");

    // Listing >=2 suggestions sorts deterministically by (table_ref, column_name).
    let (st, list_cls) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", snap.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_cls["items"][0]["column_name"], "email");
    assert_eq!(list_cls["items"][1]["column_name"], "zip");

    // Override without explicit label -> 422; override with label -> 200; second review -> version 2.
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/classifications/{}/review", s1.id),
        Some(&steward_tok),
        Some(json!({ "decision": "override" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, r1) = send_json(
        &app,
        Method::POST,
        &format!("/api/classifications/{}/review", s1.id),
        Some(&steward_tok),
        Some(json!({ "decision": "override", "label": "phi.quasi" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r1["version"], 1);

    let (st, r2) = send_json(
        &app,
        Method::POST,
        &format!("/api/classifications/{}/review", s1.id),
        Some(&steward_tok),
        Some(json!({ "decision": "reject" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r2["version"], 2);
    let _ = s2;

    // Hydrated catalog includes updated column doc and latest classification label.
    let (st, cat) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/catalog", snap.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cat["tables"][0]["columns"][0]["description"], "v2");
    assert_eq!(
        cat["tables"][0]["columns"][0]["classification_label"],
        "public"
    );

    // 6. Policies & Pipelines: list endpoints, duplicate conflicts, streaming (>3 tables), all-drop table error,
    //    run GET/abort, partition fail (retryable + terminal), and commit without snapshot_id.
    let (st, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "edge-pol",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pol_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("pol id");

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "edge-pol",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, pols) = send_json(&app, Method::GET, "/api/policies", Some(&viewer_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pols.as_array().expect("pols").len(), 1);

    // Policy v1 with 4 tables triggers PlannedReadMode::Streaming, and an unclassified column.
    let four_tables: Vec<Value> = (1..=4)
        .map(|i| {
            json!({
                "schema_name": "dbo",
                "table_name": format!("t{i}"),
                "columns": [{ "column": "id", "action": "keep" }]
            })
        })
        .collect();
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": { "tables": four_tables } })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/submit"),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "ok" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Policy v2 with all columns dropped succeeds on creation/approval, then fails dry-run validation.
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions"),
        Some(&steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "dropped_all",
                    "columns": [{ "column": "secret_col", "action": "drop" }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/2/submit"),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/2/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "retires v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Create pipeline on v2 (all-dropped) -> dry-run returns 422 Validation.
    let (st, drop_pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&op_tok),
        Some(json!({
            "name": "drop-pipe",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": pol_id,
            "policy_version": 2,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let drop_pipe_id: Uuid = serde_json::from_value(drop_pipe["id"].clone()).expect("id");
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{drop_pipe_id}/dry-run"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Duplicate pipeline name -> 409.
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&op_tok),
        Some(json!({
            "name": "drop-pipe",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": pol_id,
            "policy_version": 2,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, pipes) = send_json(&app, Method::GET, "/api/pipelines", Some(&viewer_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pipes.as_array().expect("pipes").len(), 1);

    // Create v3 with 4 tables again so we can start runs & test Streaming, GET /runs/{id}, abort, fail, and commit without snapshot_id.
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": { "tables": four_tables } })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/3/submit"),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{pol_id}/versions/3/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "approved v3" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&op_tok),
        Some(json!({
            "name": "stream-pipe",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": pol_id,
            "policy_version": 3,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("id");

    // Run A: test GET /api/runs/{id}, POST /api/runs/{id}/abort (RBAC + validation + ok).
    let (st, run_a) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&op_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(run_a["read_mode"], "streaming");
    let run_a_id: Uuid = serde_json::from_value(run_a["id"].clone()).expect("run a id");

    let (st, fetched_run) = send_json(
        &app,
        Method::GET,
        &format!("/api/runs/{run_a_id}"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fetched_run["id"], run_a["id"]);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_a_id}/abort"),
        Some(&viewer_tok),
        Some(json!({ "reason": "viewer denied" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_a_id}/abort"),
        Some(&op_tok),
        Some(json!({ "reason": "  " })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, aborted) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_a_id}/abort"),
        Some(&op_tok),
        Some(json!({ "reason": "operator cancelled run" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(aborted["status"], "aborted");

    // Run B: test POST /api/worker/partitions/{id}/fail (RBAC, wrong owner, retryable -> pending, terminal -> failed).
    let (st, run_b) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&op_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_b_id: Uuid = serde_json::from_value(run_b["id"].clone()).expect("run b id");

    let (st, leased) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&worker_tok),
        Some(json!({ "worker_id": "w-fail", "run_id": run_b_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let part_id: Uuid = serde_json::from_value(leased["partition"]["id"].clone()).expect("part id");

    // Viewer cannot fail a partition (403).
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/partitions/{part_id}/fail"),
        Some(&viewer_tok),
        Some(json!({ "worker_id": "w-fail", "error_kind": "transient", "error_detail": "io", "retryable": true })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Wrong worker cannot fail (409).
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/partitions/{part_id}/fail"),
        Some(&worker_tok),
        Some(json!({ "worker_id": "wrong-worker", "error_kind": "transient", "error_detail": "io", "retryable": true })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Retryable failure returns partition to pending with exponential backoff next_attempt_at.
    let (st, retry_part) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/partitions/{part_id}/fail"),
        Some(&worker_tok),
        Some(json!({ "worker_id": "w-fail", "error_kind": "transient", "error_detail": "net", "retryable": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(retry_part["status"], "pending");
    assert!(retry_part["next_attempt_at"].is_string());

    // While backed off, an immediate worker lease poll must skip part_id (either returning another
    // pending partition from run_b, or null if no other partitions remain).
    loop {
        let (st, next_lease) = send_json(
            &app,
            Method::POST,
            "/api/worker/lease",
            Some(&worker_tok),
            Some(json!({ "worker_id": "w-other", "run_id": run_b_id })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        if next_lease["partition"].is_null() {
            break;
        }
        assert_ne!(
            next_lease["partition"]["id"],
            part_id.to_string(),
            "backed-off partition must not be leased before next_attempt_at"
        );
    }

    // Operator triggers immediate Retry Now on the backed-off partition to clear next_attempt_at.
    let part_logical_id = retry_part["partition_id"]
        .as_str()
        .expect("partition_id string");
    let (st, retry_now_run) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_b_id}/retry-failed"),
        Some(&op_tok),
        Some(json!({ "partition_ids": [part_logical_id] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(retry_now_run["partitions"][0]["next_attempt_at"].is_null());

    // Re-lease and report non-retryable failure -> partition & run become failed.
    let (st, re_leased) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&worker_tok),
        Some(json!({ "worker_id": "w-fail-2", "run_id": run_b_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(re_leased["partition"]["id"], part_id.to_string());
    let (st, term_part) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/partitions/{part_id}/fail"),
        Some(&worker_tok),
        Some(json!({ "worker_id": "w-fail-2", "error_kind": "data", "error_detail": "corrupt", "retryable": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(term_part["status"], "failed");
    assert!(term_part["next_attempt_at"].is_null());

    let (st, failed_run) = send_json(
        &app,
        Method::GET,
        &format!("/api/runs/{run_b_id}"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(failed_run["status"], "failed");

    // Viewer cannot retry failed partitions (403).
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_b_id}/retry-failed"),
        Some(&viewer_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Retrying an aborted run returns 409 Conflict.
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_a_id}/retry-failed"),
        Some(&op_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Viewer cannot reset a partition checkpoint (403).
    let p0_row_id = failed_run["partitions"][0]["id"]
        .as_str()
        .expect("partition row id");
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_b_id}/partitions/{p0_row_id}/reset-checkpoint"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Operator can reset a failed partition's checkpoint (200) -> checkpoint is null.
    let (st, reset_b) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_b_id}/partitions/{p0_row_id}/reset-checkpoint"),
        Some(&op_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(reset_b["partitions"][0]["checkpoint"].is_null());

    // Operator retries failed partitions on Run B -> transitions back to running.
    let (st, retried_b) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_b_id}/retry-failed"),
        Some(&op_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(retried_b["status"], "running");
    assert!(retried_b["finished_at"].is_null());
    assert_eq!(retried_b["partitions"][0]["status"], "pending");
    assert!(retried_b["partitions"][0]["next_attempt_at"].is_null());
    assert_eq!(retried_b["partitions"][0]["attempts"], 2);
    assert_eq!(retried_b["partitions"][0]["max_attempts"], 10);
    assert!(retried_b["partitions"][0]["error_kind"].is_null());
    assert!(retried_b["partitions"][0]["error_detail"].is_null());

    // Run C: commit without snapshot_id (falls back to definition_hash & "unclassified" in compliance report),
    // then verify aborting an already-committed run returns 409 Conflict.
    let (st, run_c) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&op_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_c_id: Uuid = serde_json::from_value(run_c["id"].clone()).expect("run c id");
    for _ in 0..4 {
        let (st, l) = send_json(
            &app,
            Method::POST,
            "/api/worker/lease",
            Some(&worker_tok),
            Some(json!({ "worker_id": "w-c", "run_id": run_c_id })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let pid: Uuid = serde_json::from_value(l["partition"]["id"].clone()).expect("pid");
        let phex = l["partition"]["partition_id"]
            .as_str()
            .expect("hex")
            .to_owned();
        let (st, _) = send_json(
            &app,
            Method::POST,
            &format!("/api/worker/partitions/{pid}/complete"),
            Some(&worker_tok),
            Some(json!({
                "worker_id": "w-c",
                "write_manifest": {
                    "partition_id": phex,
                    "rows_in": 1,
                    "rows_out": 1,
                    "bytes_written": 8,
                    "artifact_ids": ["a"]
                }
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_c_id}/commit"),
        Some(&op_tok),
        Some(json!({ "commit_id": "c-nosnap", "leak_scan_passed": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_c_id}/abort"),
        Some(&op_tok),
        Some(json!({ "reason": "too late" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
}

#[tokio::test]
async fn pipeline_creation_enforces_parent_policy_bindings() {
    let h = setup_harness().await;

    // 1. Operator registers two connections and two sinks (prod vs lower-env).
    let (st, prod_conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({ "name": "prod-clinic-bak", "kind": "mssql-bak" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_conn_id: Uuid = serde_json::from_value(prod_conn["id"].clone()).expect("prod conn id");

    let (st, other_conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({ "name": "other-clinic-bak", "kind": "mssql-bak" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let other_conn_id: Uuid =
        serde_json::from_value(other_conn["id"].clone()).expect("other conn id");

    let (st, prod_sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({ "name": "prod-clickhouse", "kind": "clickhouse" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_sink_id: Uuid = serde_json::from_value(prod_sink["id"].clone()).expect("prod sink id");

    let (st, dev_sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "dev-iceberg",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-dev-lake/warehouse"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let dev_sink_id: Uuid = serde_json::from_value(dev_sink["id"].clone()).expect("dev sink id");

    // 2. Steward creates and submits a prod-analytics policy bound to (prod_conn, prod_sink, "raw")
    //    with a phi.direct column using action "keep", and Approver approves v1.
    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "prod-analytics-raw",
            "description": "Prod analytics raw extraction",
            "connection_id": prod_conn_id,
            "sink_id": prod_sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{
                        "column": "mrn",
                        "classification": "phi.direct",
                        "action": "keep"
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "approved for prod analytics" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 3. Mismatched connection_id, sink_id, and target_mode (all three and each individually) -> 422.
    let mismatch_cases = [
        (
            "mismatched-all",
            other_conn_id,
            dev_sink_id,
            "lake",
            "connection_id",
        ),
        (
            "mismatched-conn",
            other_conn_id,
            prod_sink_id,
            "raw",
            "connection_id",
        ),
        (
            "mismatched-sink",
            prod_conn_id,
            dev_sink_id,
            "raw",
            "sink_id",
        ),
        (
            "mismatched-mode",
            prod_conn_id,
            prod_sink_id,
            "lake",
            "target_mode",
        ),
    ];

    for (name, conn_id, sink_id, target_mode, expected_field) in mismatch_cases {
        let (st, body) = send_json(
            &h.app,
            Method::POST,
            "/api/pipelines",
            Some(&h.operator_tok),
            Some(json!({
                "name": name,
                "connection_id": conn_id,
                "sink_id": sink_id,
                "policy_id": policy_id,
                "policy_version": 1,
                "target_mode": target_mode
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {name}, got {st}: {body}"
        );
        assert_eq!(body["error"]["code"], "validation_error");
        let msg = body["error"]["message"].as_str().expect("error message");
        assert!(
            msg.contains(expected_field),
            "expected error message for {name} to mention `{expected_field}`, got `{msg}`"
        );
    }

    // 4. Matching (prod_conn_id, prod_sink_id, "raw") succeeds with HTTP 201 and allows dry-run + run.
    let (st, created) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "matched-prod-pipeline",
            "connection_id": prod_conn_id,
            "sink_id": prod_sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "expected 201, got {st}: {created}");
    let pipe_id: Uuid = serde_json::from_value(created["id"].clone()).expect("pipe id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/dry-run"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
}

#[tokio::test]
async fn approve_policy_version_rejects_catalog_classification_drift() {
    let h = setup_harness().await;

    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "drift-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "synthetic-baks" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "drift-sink",
            "kind": "iceberg",
            "object_store_url": "s3://synthetic-lake/warehouse"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let col_notes_id = Uuid::new_v4();
    let snapshot = h
        .store
        .register_snapshot(
            conn_id,
            "s3://synthetic-baks/drift.bak".to_owned(),
            Some("SyntheticDB".to_owned()),
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec![],
                estimated_rows: Some(10),
                estimated_bytes: Some(1024),
                description: None,
                columns: vec![CatalogColumnDto {
                    id: col_notes_id,
                    ordinal: 0,
                    name: "notes".to_owned(),
                    native_type: "nvarchar(200)".to_owned(),
                    logical_type: "Utf8".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: None,
                    description: None,
                }],
                foreign_keys: vec![],
            }],
        )
        .await
        .expect("register snapshot");

    let suggestion = h
        .store
        .register_classification_suggestion(NewClassificationSuggestion {
            snapshot_id: snapshot.id,
            column_id: col_notes_id,
            table_ref: "dbo.patients".to_owned(),
            column_name: "notes".to_owned(),
            suggested_label: ClassificationLabel::FreeTextPossiblePhi,
            detector: "hipaa18.free_text".to_owned(),
            score: 0.91,
            match_rate: None,
            masked_samples: vec!["***".to_owned()],
            unmasked_samples: Sensitive::new(Zeroizing::new(vec!["synthetic note".to_owned()])),
        })
        .await
        .expect("register suggestion");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "drift-lower-env",
            "description": "Tests approval-time catalog re-validation",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    // Draft and submit while `notes` has not yet been reviewed in the catalog.
    let (st, pv) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{
                        "column": "notes",
                        "classification": "public",
                        "action": "keep"
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(pv["version"], 1);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Now review `notes` in the catalog as `free_text_possible_phi`.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/classifications/{}/review", suggestion.id),
        Some(&h.steward_tok),
        Some(json!({ "decision": "accept", "rationale": "Contains free-text clinical notes" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Approving v1 MUST now fail with 422 because `notes` conflicts with the reviewed catalog label.
    let (st, err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "attempt approve after reclassification" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422 on catalog classification drift at approval, got {err}"
    );

    // Registering a newer unreviewed snapshot MUST NOT erase the reviewed classification from the
    // prior snapshot; drafting a downgraded lower-env policy MUST still fail with 422.
    h.store
        .register_snapshot(
            conn_id,
            "s3://synthetic-baks/drift-v2.bak".to_owned(),
            Some("SyntheticDB".to_owned()),
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec![],
                estimated_rows: Some(12),
                estimated_bytes: Some(2048),
                description: None,
                columns: vec![CatalogColumnDto {
                    id: Uuid::new_v4(),
                    ordinal: 0,
                    name: "notes".to_owned(),
                    native_type: "nvarchar(200)".to_owned(),
                    logical_type: "Utf8".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: None,
                    description: None,
                }],
                foreign_keys: vec![],
            }],
        )
        .await
        .expect("register newer unreviewed snapshot");

    let (st, err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{
                        "column": "notes",
                        "classification": "public",
                        "action": "keep"
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422 when newer unreviewed snapshot follows reviewed snapshot, got {err}"
    );
}

#[tokio::test]
async fn create_sink_rejects_embedded_url_credentials_queries_and_fragments() {
    let h = setup_harness().await;

    let credential_url =
        "https://svc_user:canary_marker_123@lake.example.invalid/warehouse?sig=canary_sig_456";
    for (name, object_store_url, config, leak_markers) in [
        (
            "lake-userinfo-query",
            Some(credential_url),
            json!({}),
            vec!["canary_marker_123", "canary_sig_456", "svc_user"],
        ),
        (
            "lake-query-only",
            Some("https://lake.example.invalid/warehouse?sig=canary_sig_789"),
            json!({}),
            vec!["canary_sig_789"],
        ),
        (
            "lake-fragment",
            Some("https://lake.example.invalid/warehouse#canary_frag_101"),
            json!({}),
            vec!["canary_frag_101"],
        ),
        (
            "lake-s3-userinfo",
            Some("s3://ak_canary:sk_canary@bucket/warehouse"),
            json!({}),
            vec!["ak_canary", "sk_canary"],
        ),
        (
            "lake-config-url-userinfo",
            Some("s3://bucket/warehouse"),
            json!({ "catalog_uri": "https://user:canary_cfg_secret@catalog.example.invalid/v1" }),
            vec!["canary_cfg_secret"],
        ),
    ] {
        let (status, body) = send_json(
            &h.app,
            Method::POST,
            "/api/sinks",
            Some(&h.admin_tok),
            Some(json!({
                "name": name,
                "kind": "iceberg",
                "object_store_url": object_store_url,
                "config": config,
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for sink `{name}`, got {status}: {body}"
        );
        let serialized = body.to_string();
        for marker in leak_markers {
            assert!(
                !serialized.contains(marker),
                "error response leaked `{marker}`: {serialized}"
            );
        }
    }

    // None of the rejected sinks should be stored or visible to Viewer users.
    let (status, sinks) =
        send_json(&h.app, Method::GET, "/api/sinks", Some(&h.viewer_tok), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sinks.as_array().map(Vec::len), Some(0));

    // Clean Azure ABFSS URL with container@account (no password, query, or fragment) is accepted.
    let (status, created) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_tok),
        Some(json!({
            "name": "lake-abfs-clean",
            "kind": "iceberg",
            "object_store_url": "abfss://warehouse@account.dfs.core.windows.net/iceberg",
            "config": {},
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "unexpected response: {created}"
    );
}

#[tokio::test]
async fn get_run_lineage_deduplicates_multi_partition_edges_with_stable_schema() {
    let h = setup_harness().await;

    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({"name": "lin-src", "kind": "mssql-bak", "config": {}})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "lin-lake",
            "kind": "iceberg",
            "object_store_url": "s3://bucket/lin-lake",
            "config": {}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, pol) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "lin-policy",
            "description": "multi-partition lineage",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = pol["id"].as_str().expect("policy id");

    let (st, pv) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [
                        {"column": "patient_id", "classification": "phi.direct", "action": "tokenize", "entity_type": "patient", "key_name": "tok-key"},
                        {"column": "zip3", "classification": "public", "action": "keep"},
                        {"column": "status", "classification": "public", "action": "keep"}
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let version = pv["version"].as_u64().expect("version");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/{version}/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/{version}/approve"),
        Some(&h.approver_tok),
        Some(json!({"comment": "approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "lin-pipe",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": version,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_id = pipe["id"].as_str().expect("pipe id");

    let (st, run) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({"partition_count": 4})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_id = run["id"].as_str().expect("run id");

    let reported_edges = vec![
        json!({
            "source_table": "dbo.patients",
            "source_column": "zip3",
            "rule": "keep",
            "dest_table": "dbo.patients",
            "dest_column": "zip3"
        }),
        json!({
            "source_table": "dbo.patients",
            "source_column": "patient_id",
            "rule": "tokenize",
            "dest_table": "dbo.patients",
            "dest_column": "patient_id"
        }),
        json!({
            "source_table": "dbo.patients",
            "source_column": "status",
            "rule": "keep",
            "dest_table": "dbo.patients",
            "dest_column": "status"
        }),
    ];

    for idx in 0..4usize {
        let (st, lease_resp) = send_json(
            &h.app,
            Method::POST,
            "/api/worker/lease",
            Some(&h.worker_tok),
            Some(json!({
                "worker_id": format!("worker-{idx}"),
                "run_id": run_id,
                "lease_ttl_secs": 60
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let part = &lease_resp["partition"];
        let part_id = part["id"].as_str().expect("part id");
        let partition_id = part["partition_id"].as_str().expect("partition_id");

        let mut rotated = reported_edges.clone();
        rotated.rotate_left(idx % reported_edges.len());

        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/worker/partitions/{part_id}/complete"),
            Some(&h.worker_tok),
            Some(json!({
                "worker_id": format!("worker-{idx}"),
                "write_manifest": {
                    "partition_id": partition_id,
                    "rows_in": 25,
                    "rows_out": 25,
                    "bytes_written": 512,
                    "artifact_ids": [format!("part-{idx}.parquet")]
                },
                "lineage_edges": rotated
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    let (st, lineage) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/lineage"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let arr = lineage.as_array().expect("lineage array");
    assert_eq!(
        arr.len(),
        3,
        "expected 3 deduplicated lineage edges: {lineage}"
    );

    let cols: Vec<&str> = arr
        .iter()
        .map(|item| item["source_column"].as_str().expect("source_column"))
        .collect();
    assert_eq!(cols, vec!["patient_id", "status", "zip3"]);

    for item in arr {
        let obj = item.as_object().expect("edge object");
        for field in [
            "id",
            "run_id",
            "policy_version_id",
            "source_table",
            "source_column",
            "rule",
            "dest_table",
            "dest_column",
            "created_at",
        ] {
            assert!(obj.contains_key(field), "missing expected field `{field}`");
        }
        assert_eq!(obj.len(), 9, "unexpected extra fields in LineageEdge JSON");
        assert_eq!(item["run_id"].as_str(), Some(run_id));
    }
}

#[tokio::test]
async fn policy_list_exposes_latest_version_state_across_lifecycle() {
    let h = setup_harness().await;

    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "state-test-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "synthetic-baks" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({ "name": "state-test-sink", "kind": "clickhouse" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (st, created) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "lifecycle-state-policy",
            "description": "Tracks latest_version_state transitions",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(created["latest_version"], 0);
    assert_eq!(created["latest_version_state"], Value::Null);
    let policy_id: Uuid = serde_json::from_value(created["id"].clone()).expect("policy id");

    let fetch_policy = || async {
        let (st, list) = send_json(
            &h.app,
            Method::GET,
            "/api/policies",
            Some(&h.viewer_tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        list.as_array()
            .expect("policies array")
            .iter()
            .find(|p| p["id"] == created["id"])
            .cloned()
            .expect("created policy present in GET /api/policies")
    };

    // Unversioned policy: latest_version == 0, latest_version_state == null.
    let listed = fetch_policy().await;
    assert_eq!(listed["latest_version"], 0);
    assert_eq!(listed["latest_version_state"], Value::Null);

    let valid_def = json!({
        "definition": {
            "tables": [{
                "schema_name": "dbo",
                "table_name": "patients",
                "columns": [{
                    "column": "status",
                    "classification": "public",
                    "action": "keep"
                }]
            }]
        }
    });

    // Draft v1 -> latest_version_state == "draft".
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(valid_def.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let listed = fetch_policy().await;
    assert_eq!(listed["latest_version"], 1);
    assert_eq!(listed["latest_version_state"], "draft");

    // Submit v1 -> latest_version_state == "in_review".
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let listed = fetch_policy().await;
    assert_eq!(listed["latest_version"], 1);
    assert_eq!(listed["latest_version_state"], "in_review");

    // Approve v1 -> latest_version_state == "approved".
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let listed = fetch_policy().await;
    assert_eq!(listed["latest_version"], 1);
    assert_eq!(listed["latest_version_state"], "approved");

    // Draft v2 -> latest_version_state == "draft", then submit -> "in_review", then reject -> "rejected".
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(valid_def),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let listed = fetch_policy().await;
    assert_eq!(listed["latest_version"], 2);
    assert_eq!(listed["latest_version_state"], "draft");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/2/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let listed = fetch_policy().await;
    assert_eq!(listed["latest_version"], 2);
    assert_eq!(listed["latest_version_state"], "in_review");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/2/reject"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Rejected v2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let listed = fetch_policy().await;
    assert_eq!(listed["latest_version"], 2);
    assert_eq!(listed["latest_version_state"], "rejected");
}

#[tokio::test]
async fn list_runs_filters_paginates_enforces_rbac_and_preserves_immutable_rerun_history() {
    let h = setup_harness().await;

    // Unauthenticated callers are rejected.
    let (st, _) = send_json(&h.app, Method::GET, "/api/runs", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Create connection, sink, approved policy, and two pipelines.
    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "runs-list-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "synthetic-baks" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "runs-list-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://ch.local:8123", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "runs-list-policy",
            "description": "Policy for run list test",
            "environment": "lower-env",
            "target_mode": "raw",
            "connection_id": conn_id,
            "sink_id": sink_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = policy["id"].as_str().expect("policy id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [
                        { "column": "patient_id", "classification": "public", "action": "keep" }
                    ],
                    "rows": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved for run list test" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe_a) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "pipe-alpha",
            "connection_id": conn_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "sink_id": sink_id,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_a_id = pipe_a["id"].as_str().expect("pipe_a id");

    let (st, pipe_b) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "pipe-beta",
            "connection_id": conn_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "sink_id": sink_id,
            "target_mode": "raw",
            "destination_table_prefix": "beta_"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_b_id = pipe_b["id"].as_str().expect("pipe_b id");

    // Start run 1 on pipe_a and abort it.
    let (st, run_1) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_a_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 2 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_1_id = run_1["id"].as_str().expect("run_1 id").to_owned();

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{run_1_id}/abort"),
        Some(&h.operator_tok),
        Some(json!({ "reason": "maintenance window" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Start run 2 on pipe_b and fail one partition permanently with a value-free error_detail.
    let (st, run_2) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_b_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_2_id = run_2["id"].as_str().expect("run_2 id").to_owned();

    let (st, leased) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.worker_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run_2_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let part_row_id = leased["partition"]["id"].as_str().expect("partition id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/partitions/{part_row_id}/fail"),
        Some(&h.worker_tok),
        Some(json!({
            "worker_id": "worker-1",
            "retryable": false,
            "error_kind": "transient",
            "error_detail": "sink write timeout after 30s"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Viewer (`catalog:read`) can list runs and inspect partition error details.
    let (st, all_runs) =
        send_json(&h.app, Method::GET, "/api/runs", Some(&h.viewer_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(all_runs["total"].as_u64(), Some(2));
    assert_eq!(all_runs["limit"].as_u64(), Some(50));
    assert_eq!(all_runs["offset"].as_u64(), Some(0));
    assert_eq!(all_runs["has_more"].as_bool(), Some(false));
    let runs_arr = all_runs["runs"].as_array().expect("runs array");
    assert_eq!(runs_arr.len(), 2);
    // Newest first (run_2 was started after run_1).
    let ids: Vec<&str> = runs_arr
        .iter()
        .map(|r| r["id"].as_str().expect("run id"))
        .collect();
    assert!(ids.contains(&run_1_id.as_str()));
    assert!(ids.contains(&run_2_id.as_str()));
    let started_0 = runs_arr[0]["started_at"].as_str().expect("started_at 0");
    let started_1 = runs_arr[1]["started_at"].as_str().expect("started_at 1");
    assert!(
        started_0 >= started_1,
        "runs must be sorted started_at DESC"
    );

    // Filter by pipeline_id.
    let (st, pipe_a_runs) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs?pipeline_id={pipe_a_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pipe_a_runs["total"].as_u64(), Some(1));
    assert_eq!(pipe_a_runs["has_more"].as_bool(), Some(false));
    let pipe_a_arr = pipe_a_runs["runs"].as_array().expect("pipe_a runs");
    assert_eq!(pipe_a_arr.len(), 1);
    assert_eq!(pipe_a_arr[0]["id"].as_str(), Some(run_1_id.as_str()));

    // Filter by status=failed and verify error_kind + error_detail are returned.
    let (st, failed_runs) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?status=failed",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(failed_runs["total"].as_u64(), Some(1));
    assert_eq!(failed_runs["has_more"].as_bool(), Some(false));
    let failed_arr = failed_runs["runs"].as_array().expect("failed runs");
    assert_eq!(failed_arr.len(), 1);
    assert_eq!(failed_arr[0]["id"].as_str(), Some(run_2_id.as_str()));
    assert_eq!(
        failed_arr[0]["partitions"][0]["error_kind"].as_str(),
        Some("transient")
    );
    assert_eq!(
        failed_arr[0]["partitions"][0]["error_detail"].as_str(),
        Some("sink write timeout after 30s")
    );

    // Pagination: limit=1 & offset=0 reports has_more=true; offset=1 reports has_more=false;
    // out-of-range offset returns empty runs with has_more=false and accurate total.
    let (st, page_1) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?limit=1&offset=0",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st2, page_2) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?limit=1&offset=1",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(page_1["total"].as_u64(), Some(2));
    assert_eq!(page_1["limit"].as_u64(), Some(1));
    assert_eq!(page_1["offset"].as_u64(), Some(0));
    assert_eq!(page_1["has_more"].as_bool(), Some(true));
    assert_eq!(page_1["runs"].as_array().expect("page 1").len(), 1);

    assert_eq!(page_2["total"].as_u64(), Some(2));
    assert_eq!(page_2["limit"].as_u64(), Some(1));
    assert_eq!(page_2["offset"].as_u64(), Some(1));
    assert_eq!(page_2["has_more"].as_bool(), Some(false));
    assert_eq!(page_2["runs"].as_array().expect("page 2").len(), 1);
    assert_ne!(
        page_1["runs"][0]["id"].as_str(),
        page_2["runs"][0]["id"].as_str(),
        "offset=1 must return the next run"
    );

    let (st_oob, page_oob) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?limit=1&offset=99",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st_oob, StatusCode::OK);
    assert_eq!(page_oob["total"].as_u64(), Some(2));
    assert_eq!(page_oob["offset"].as_u64(), Some(99));
    assert_eq!(page_oob["has_more"].as_bool(), Some(false));
    assert_eq!(page_oob["runs"].as_array().expect("oob runs").len(), 0);

    // Inclusive UTC date-range filters (`from` / `to`) on `started_at`.
    let (st, inclusive_all) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs?from={started_1}&to={started_0}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inclusive_all["total"].as_u64(), Some(2));
    assert_eq!(inclusive_all["runs"].as_array().map(Vec::len), Some(2));

    let (st, future_only) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?from=2099-01-01T00:00:00Z",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(future_only["total"].as_u64(), Some(0));
    assert_eq!(future_only["has_more"].as_bool(), Some(false));
    assert_eq!(future_only["runs"].as_array().map(Vec::len), Some(0));

    let (st, past_only) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?to=2000-01-01T00:00:00Z",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(past_only["total"].as_u64(), Some(0));
    assert_eq!(past_only["runs"].as_array().map(Vec::len), Some(0));

    // Inverted date range (`from > to`) must fail with 400 Bad Request, even for an unknown pipeline.
    let (st, bad_range) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?from=2026-12-15T00:00:00Z&to=2026-12-01T00:00:00Z",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert!(
        bad_range["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("from")),
        "400 error should mention from/to constraint: {bad_range}"
    );
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!(
            "/api/runs?pipeline_id={}&from=2026-12-15T00:00:00Z&to=2026-12-01T00:00:00Z",
            Uuid::new_v4()
        ),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Malformed RFC 3339 timestamp must fail with 422 Unprocessable Entity.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?from=not-a-timestamp",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Viewer cannot re-run a failed pipeline (403); operator can re-run and original run stays immutable.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_b_id}/runs"),
        Some(&h.viewer_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, rerun) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_b_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let rerun_id = rerun["id"].as_str().expect("rerun id");
    assert_ne!(rerun_id, run_2_id);

    // Original failed run remains immutable.
    let (st, orig_failed) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_2_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(orig_failed["status"].as_str(), Some("failed"));

    // Failing a partition with embedded credentials, tokens, control characters, and an oversized
    // detail string must persist a sanitized, length-bounded error_detail in GET /api/runs.
    let (st, leased_rerun) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.worker_tok),
        Some(json!({ "worker_id": "worker-2", "run_id": rerun_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let rerun_part_id = leased_rerun["partition"]["id"]
        .as_str()
        .expect("rerun partition id");

    let hostile_detail = format!(
        "sink error\r\n\x00postgres://svc_acct:canary_uri_pw@db.example.invalid:5432/app Authorization: Bearer canary_bearer_tok unbak_pqt_canary_sig.part password=canary_kv_pw api_key=\"canary_api_key\" {}",
        "x".repeat(600)
    );
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/partitions/{rerun_part_id}/fail"),
        Some(&h.worker_tok),
        Some(json!({
            "worker_id": "worker-2",
            "retryable": false,
            "error_kind": "transient",
            "error_detail": hostile_detail
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, runs_after_hostile) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs?pipeline_id={pipe_b_id}&status=failed"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let rerun_entry = runs_after_hostile["runs"]
        .as_array()
        .expect("failed runs array")
        .iter()
        .find(|r| r["id"].as_str() == Some(rerun_id))
        .expect("rerun present in GET /api/runs");
    let sanitized_detail = rerun_entry["partitions"][0]["error_detail"]
        .as_str()
        .expect("sanitized error_detail");
    assert!(
        sanitized_detail.chars().count() <= unbak_server::MAX_ERROR_DETAIL_CHARS,
        "error_detail must be bounded to MAX_ERROR_DETAIL_CHARS"
    );
    assert!(
        !sanitized_detail.chars().any(char::is_control),
        "error_detail must not contain control characters"
    );
    for canary in [
        "svc_acct",
        "canary_uri_pw",
        "canary_bearer_tok",
        "unbak_pqt_canary_sig",
        "canary_kv_pw",
        "canary_api_key",
    ] {
        assert!(
            !sanitized_detail.contains(canary),
            "GET /api/runs must redact `{canary}` from error_detail: {sanitized_detail}"
        );
    }
    assert!(sanitized_detail.contains("postgres://<redacted>@db.example.invalid:5432/app"));
    assert!(sanitized_detail.contains("Bearer <redacted>"));
    assert!(sanitized_detail.contains("password=<redacted>"));

    // include_partitions=false omits full partition rows while preserving accurate summary counts.
    let (st, slim_runs) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?include_partitions=false",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let slim_arr = slim_runs["runs"].as_array().expect("slim runs array");
    assert!(!slim_arr.is_empty());
    assert_eq!(slim_runs["total"].as_u64(), Some(slim_arr.len() as u64));

    // Server-side `q` run ID search matches full UUID, 8-char prefix, and `run-<8-char>` label.
    let prefix_8 = &rerun_id[..8];
    for q_param in [
        rerun_id.to_owned(),
        prefix_8.to_uppercase(),
        format!("run-{prefix_8}"),
    ] {
        let (st, q_resp) = send_json(
            &h.app,
            Method::GET,
            &format!("/api/runs?q={q_param}&limit=1&offset=0"),
            Some(&h.viewer_tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let matches = q_resp["runs"].as_array().expect("q runs array");
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["id"].as_str(), Some(rerun_id));
        assert_eq!(q_resp["total"].as_u64(), Some(1));
        assert_eq!(q_resp["has_more"].as_bool(), Some(false));
    }

    // Non-matching `q` returns empty array and total=0.
    let (st, no_match_resp) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?q=run-00000000-0000-0000-0000-000000000000",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(no_match_resp["runs"].as_array().map(Vec::len), Some(0));
    assert_eq!(no_match_resp["total"].as_u64(), Some(0));
    assert_eq!(no_match_resp["has_more"].as_bool(), Some(false));
    for run in slim_arr {
        assert_eq!(
            run["partitions"].as_array().map(Vec::len),
            Some(0),
            "include_partitions=false must return empty partitions array"
        );
        assert!(
            run["partitions_total"].as_u64().unwrap_or(0) >= 1,
            "include_partitions=false must report partitions_total"
        );
        assert!(
            run["partitions_completed"].is_u64(),
            "include_partitions=false must report partitions_completed"
        );
    }

    // Explicit include_partitions=true hydrates partitions alongside accurate summary counts.
    let (st, full_runs) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?include_partitions=true",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let full_arr = full_runs["runs"].as_array().expect("full runs array");
    assert_eq!(full_arr.len(), slim_arr.len());
    for run in full_arr {
        let total = run["partitions_total"].as_u64().expect("partitions_total");
        assert_eq!(
            run["partitions"].as_array().map(|p| p.len() as u64),
            Some(total),
            "include_partitions=true must hydrate all partitions"
        );
    }

    // Invalid boolean query value must fail via ApiQuery with 422 Unprocessable Entity.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/runs?include_partitions=notabool",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn create_secret_with_pqc_envelope_unwraps_wraps_under_kek_and_enforces_aad() {
    use base64::Engine as _;
    use unbak_keys::encapsulate_seal;
    use unbak_server::RealtimeEventKind;

    let h = setup_harness().await;

    // 1. Fetch active ML-KEM-768 public key from GET /api/crypto/pqc-keys.
    let (st, pqc_keys) = send_json(&h.app, Method::GET, "/api/crypto/pqc-keys", None, None).await;
    assert_eq!(st, StatusCode::OK);
    let kem_key_id = pqc_keys["credential_kem"]["key_id"]
        .as_str()
        .expect("kem key_id");
    let kem_pk_b64 = pqc_keys["credential_kem"]["public_key_b64"]
        .as_str()
        .expect("kem public_key_b64");
    let kem_pk_bytes = base64::engine::general_purpose::STANDARD
        .decode(kem_pk_b64)
        .expect("decode kem pk");

    let secret_plaintext = "synthetic-s3-credential-canary-9981";
    let (st, ch1) = send_json(
        &h.app,
        Method::POST,
        "/api/crypto/pqc-challenge",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let challenge_1 = ch1["challenge"].as_str().expect("challenge 1");
    let mut valid_env = encapsulate_seal(
        &kem_pk_bytes,
        kem_key_id,
        format!("keys.create:s3-backup-cred:connection_credential:{challenge_1}").as_bytes(),
        secret_plaintext.as_bytes(),
    )
    .expect("encapsulate secret");
    valid_env.challenge = Some(challenge_1.to_owned());

    // 2. Upload sealed secret via POST /api/keys -> 201 Created, never leaks plaintext.
    let (st, created) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_tok),
        Some(json!({
            "name": "s3-backup-cred",
            "purpose": "connection_credential",
            "kek_id": "kek-primary-2026",
            "pqc_encrypted_secret": valid_env,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "pqc secret create failed: {created}"
    );
    assert_eq!(created["name"], "s3-backup-cred");
    assert_eq!(created["purpose"], "connection_credential");
    assert_eq!(created["algorithm"], "AES-256-GCM");
    assert_eq!(created["version"], 1);
    assert!(!created.to_string().contains(secret_plaintext));

    // 3. Audit log must not contain secret plaintext.
    let (st, audit) = send_json(&h.app, Method::GET, "/api/audit", Some(&h.admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!audit.to_string().contains(secret_plaintext));

    // 4. Reject mismatched AAD (envelope sealed for a different name/purpose).
    let (st, ch2) = send_json(
        &h.app,
        Method::POST,
        "/api/crypto/pqc-challenge",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let challenge_2 = ch2["challenge"].as_str().expect("challenge 2");
    let mut wrong_aad_env = encapsulate_seal(
        &kem_pk_bytes,
        kem_key_id,
        format!("keys.create:wrong-name:connection_credential:{challenge_2}").as_bytes(),
        b"other-secret",
    )
    .expect("encapsulate wrong aad");
    wrong_aad_env.challenge = Some(challenge_2.to_owned());
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_tok),
        Some(json!({
            "name": "actual-name",
            "purpose": "connection_credential",
            "kek_id": "kek-primary-2026",
            "pqc_encrypted_secret": wrong_aad_env,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 5. Reject mixing pqc_encrypted_secret with ciphertext_hex/wrapped_dek_hex.
    let (st, ch3) = send_json(
        &h.app,
        Method::POST,
        "/api/crypto/pqc-challenge",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let challenge_3 = ch3["challenge"].as_str().expect("challenge 3");
    let mut mix_env = encapsulate_seal(
        &kem_pk_bytes,
        kem_key_id,
        format!("keys.create:mixed-cred:connection_credential:{challenge_3}").as_bytes(),
        b"mixed-secret",
    )
    .expect("encapsulate mixed");
    mix_env.challenge = Some(challenge_3.to_owned());
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_tok),
        Some(json!({
            "name": "mixed-cred",
            "purpose": "connection_credential",
            "kek_id": "kek-primary-2026",
            "ciphertext_hex": "deadbeef",
            "wrapped_dek_hex": "cafebabe",
            "pqc_encrypted_secret": mix_env,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 6. Reject partial pre-wrapped hex (wrapped_dek_hex omitted).
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_tok),
        Some(json!({
            "name": "partial-hex",
            "purpose": "connection_credential",
            "kek_id": "kek-primary-2026",
            "ciphertext_hex": "deadbeef",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 7. Key events route to the `keys` screen.
    assert_eq!(RealtimeEventKind::KeyCreated.default_screen(), "keys");
    assert_eq!(RealtimeEventKind::KeyRotated.default_screen(), "keys");
}

#[tokio::test]
async fn list_policy_versions_filters_by_state_and_sorts_descending() {
    let h = setup_harness().await;

    // Unauthenticated call is rejected.
    let missing_id = Uuid::new_v4();
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{missing_id}/versions"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Unknown policy returns 404.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{missing_id}/versions"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Create connection, sink, and policy.
    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({ "name": "pv-list-conn", "kind": "postgres" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({ "name": "pv-list-sink", "kind": "clickhouse" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "pv-list-policy",
            "description": "Policy for version listing",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    let valid_def = json!({
        "definition": {
            "tables": [{
                "schema_name": "dbo",
                "table_name": "claims",
                "columns": [{
                    "column": "claim_id",
                    "classification": "public",
                    "action": "keep"
                }]
            }]
        }
    });

    // v1: draft -> submit -> approve (will become retired once v2 is approved)
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(valid_def.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // v2: draft -> submit -> approve
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(valid_def.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/2/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/2/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved v2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // v3: draft -> submit (in_review)
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(valid_def),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/3/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Unfiltered list returns v3, v2, v1 in descending version order (CatalogRead allowed for Viewer).
    let (st, all_versions) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let versions = all_versions.as_array().expect("versions array");
    assert_eq!(versions.len(), 3);
    assert_eq!(versions[0]["version"], 3);
    assert_eq!(versions[0]["state"], "in_review");
    assert_eq!(versions[1]["version"], 2);
    assert_eq!(versions[1]["state"], "approved");
    assert_eq!(versions[2]["version"], 1);
    assert_eq!(versions[2]["state"], "retired");
    // Default (omitted include_definition) includes full definitions on every item.
    for v in versions {
        assert!(
            v.get("definition").is_some_and(|d| d.is_object()),
            "expected definition to be present by default"
        );
    }

    // Explicit include_definition=true returns full definitions.
    let (st, explicit_full) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions?include_definition=true"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let explicit_full_arr = explicit_full.as_array().expect("explicit full array");
    assert_eq!(explicit_full_arr.len(), 3);
    for v in explicit_full_arr {
        assert!(v.get("definition").is_some_and(|d| d.is_object()));
    }

    // Summary mode (include_definition=false) returns all metadata fields and omits `definition`.
    let (st, summaries) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions?include_definition=false"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let summaries_arr = summaries.as_array().expect("summaries array");
    assert_eq!(summaries_arr.len(), 3);
    assert_eq!(summaries_arr[0]["version"], 3);
    assert_eq!(summaries_arr[1]["version"], 2);
    assert_eq!(summaries_arr[2]["version"], 1);
    for (summary, full) in summaries_arr.iter().zip(versions.iter()) {
        assert!(
            summary.get("definition").is_none(),
            "expected definition to be omitted when include_definition=false"
        );
        assert_eq!(summary["id"], full["id"]);
        assert_eq!(summary["policy_id"], full["policy_id"]);
        assert_eq!(summary["version"], full["version"]);
        assert_eq!(summary["state"], full["state"]);
        assert_eq!(summary["author_id"], full["author_id"]);
        assert_eq!(summary["author_display_name"], full["author_display_name"]);
        assert_eq!(summary["author_username"], full["author_username"]);
        assert_eq!(summary["definition_hash"], full["definition_hash"]);
        assert_eq!(summary["created_at"], full["created_at"]);
        assert_eq!(summary["submitted_at"], full["submitted_at"]);
        assert_eq!(summary["finalized_at"], full["finalized_at"]);
    }

    // Filtered by state=approved returns only v2 (with definition by default).
    let (st, approved) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions?state=approved"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let approved_arr = approved.as_array().expect("approved array");
    assert_eq!(approved_arr.len(), 1);
    assert_eq!(approved_arr[0]["version"], 2);
    assert_eq!(approved_arr[0]["state"], "approved");
    assert!(
        approved_arr[0]
            .get("definition")
            .is_some_and(|d| d.is_object())
    );

    // Combining state=approved with include_definition=false filters and omits definition.
    let (st, approved_summary) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions?state=approved&include_definition=false"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let approved_summary_arr = approved_summary.as_array().expect("approved summary array");
    assert_eq!(approved_summary_arr.len(), 1);
    assert_eq!(approved_summary_arr[0]["version"], 2);
    assert_eq!(approved_summary_arr[0]["state"], "approved");
    assert!(approved_summary_arr[0].get("definition").is_none());

    // Invalid boolean value for include_definition returns 422.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions?include_definition=maybe"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn policy_versions_and_approvals_resolve_actor_names_for_non_admin_approvers() {
    let h = setup_harness().await;

    // Non-admin Approver remains blocked from enumerating GET /api/users.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/users",
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({ "name": "actor-resolve-conn", "kind": "postgres" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({ "name": "actor-resolve-sink", "kind": "clickhouse" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "actor-resolve-policy",
            "description": "Policy for actor name resolution",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "prod-analytics",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    let valid_def = json!({
        "definition": {
            "tables": [{
                "schema_name": "dbo",
                "table_name": "patients",
                "columns": [{
                    "column": "patient_id",
                    "classification": "public",
                    "action": "keep"
                }]
            }]
        }
    });

    // Create draft -> author_display_name & author_username populated.
    let (st, created) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(valid_def),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(created["author_username"], "steward");
    assert_eq!(created["author_display_name"], "Synthetic steward");

    // Submit -> author fields still populated.
    let (st, submitted) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(submitted["author_username"], "steward");
    assert_eq!(submitted["author_display_name"], "Synthetic steward");

    // Approve as non-admin Approver -> both author and approver fields populated.
    let (st, decision) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Looks clean." })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(decision["policy_version"]["author_username"], "steward");
    assert_eq!(
        decision["policy_version"]["author_display_name"],
        "Synthetic steward"
    );
    assert_eq!(decision["approval"]["approver_username"], "approver");
    assert_eq!(
        decision["approval"]["approver_display_name"],
        "Synthetic approver"
    );

    // Export as non-admin Approver -> resolved names appear without needing /api/users.
    let (st, exported) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/export?version=1"),
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exported["version"]["author_username"], "steward");
    assert_eq!(
        exported["version"]["author_display_name"],
        "Synthetic steward"
    );
    let approvals = exported["approvals"].as_array().expect("approvals array");
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0]["approver_username"], "approver");
    assert_eq!(approvals[0]["approver_display_name"], "Synthetic approver");

    // List versions as non-admin Approver -> resolved author name appears.
    let (st, listed) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let versions = listed.as_array().expect("versions array");
    assert_eq!(versions[0]["author_username"], "steward");
    assert_eq!(versions[0]["author_display_name"], "Synthetic steward");
}

#[tokio::test]
async fn pipeline_patch_rbac_validation_and_upgrade() {
    let h = setup_harness().await;

    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "patch-pipe-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "backups-test", "prefix": "nightly/" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "patch-pipe-sink",
            "kind": "clickhouse",
            "config": { "database": "analytics_lower" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "patch-pipe-policy",
            "environment": "lower-env",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = policy["id"].as_str().expect("policy id");

    let def = json!({
        "definition": {
            "tables": [{
                "schema_name": "dbo",
                "table_name": "patients",
                "columns": [
                    { "column": "patient_id", "action": "keep", "classification": "public" },
                    { "column": "mrn", "action": "tokenize", "key_name": "key-mrn", "classification": "phi.direct" }
                ]
            }]
        }
    });

    // v1 approved, v2 approved, v3 draft.
    for v in [1, 2] {
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/policies/{policy_id}/versions"),
            Some(&h.steward_tok),
            Some(def.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/policies/{policy_id}/versions/{v}/submit"),
            Some(&h.steward_tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/policies/{policy_id}/versions/{v}/approve"),
            Some(&h.approver_tok),
            Some(json!({ "comment": format!("Approved v{v}") })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(def),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, pipe_a) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "pipe-alpha",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 2,
            "target_mode": "raw",
            "schedule_cron": "0 2 * * *"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_a_id = pipe_a["id"].as_str().expect("pipe_a id");

    let (st, _pipe_b) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "pipe-beta",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 2,
            "target_mode": "raw",
            "destination_table_prefix": "beta_",
            "schedule_cron": null
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Viewer lacks pipelines:manage -> 403 on PATCH and DELETE.
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.viewer_tok),
        Some(json!({ "name": "forbidden-rename" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Validation errors: empty name (422), duplicate name (409), unapproved v3 (422), mismatched target_mode (422).
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.operator_tok),
        Some(json!({ "name": "   " })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.operator_tok),
        Some(json!({ "name": "pipe-beta" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.operator_tok),
        Some(json!({ "policy_version": 3 })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.operator_tok),
        Some(json!({ "target_mode": "lake" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Happy-path PATCH: rename + schedule update, then clear schedule with explicit null.
    let (st, updated) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.operator_tok),
        Some(json!({
            "name": "pipe-alpha-v2",
            "policy_version": 2,
            "schedule_cron": "0 3 * * *"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["name"], "pipe-alpha-v2");
    assert_eq!(updated["policy_version"], 2);
    assert_eq!(updated["schedule_cron"], "0 3 * * *");

    let (st, cleared) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_a_id}"),
        Some(&h.operator_tok),
        Some(json!({ "schedule_cron": null })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(cleared["schedule_cron"].is_null());

    // Audit log contains `pipeline.update`.
    let (st, audit) = send_json(
        &h.app,
        Method::GET,
        "/api/audit?action=pipeline.update",
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        audit["entries"]
            .as_array()
            .expect("audit entries")
            .iter()
            .any(|e| e["action"] == "pipeline.update" && e["resource_id"] == pipe_a_id)
    );
}

#[tokio::test]
async fn pipeline_active_run_guards_and_delete_preserves_history() {
    let h = setup_harness().await;

    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "guard-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "backups-test", "prefix": "guard/" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "guard-sink",
            "kind": "clickhouse",
            "config": { "database": "analytics_guard" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "guard-policy",
            "environment": "lower-env",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = policy["id"].as_str().expect("policy id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "claims",
                    "columns": [
                        { "column": "claim_id", "action": "keep", "classification": "public" },
                        { "column": "member_ssn", "action": "redact", "classification": "phi.direct" }
                    ]
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "guard-claims-pipeline",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "schedule_cron": null
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_id = pipe["id"].as_str().expect("pipe id");

    // Start 1-partition run -> status = planned.
    let (st, run) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_id = run["id"].as_str().expect("run id");
    assert_eq!(run["pipeline_name"], "guard-claims-pipeline");

    // Active run in `planned` blocks PATCH and DELETE with 409 Conflict.
    let (st, err) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_id}"),
        Some(&h.operator_tok),
        Some(json!({ "name": "blocked-planned" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(
        err["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("planned"))
    );

    let (st, err) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/pipelines/{pipe_id}"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(
        err["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("planned"))
    );

    // Lease partition -> status = running.
    let (st, lease) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.worker_tok),
        Some(json!({ "worker_id": "worker-guard", "run_id": run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let part_row_id = lease["partition"]["id"].as_str().expect("part row id");
    let part_id = lease["partition"]["partition_id"]
        .as_str()
        .expect("part id");

    let (st, err) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/pipelines/{pipe_id}"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(
        err["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("running"))
    );

    // Complete partition -> status = committing.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/partitions/{part_row_id}/complete"),
        Some(&h.worker_tok),
        Some(json!({
            "worker_id": "worker-guard",
            "write_manifest": {
                "partition_id": part_id,
                "rows_in": 100,
                "rows_out": 100,
                "bytes_written": 4096,
                "artifact_ids": ["block-1"]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Completed partition before commit_run is still active (`running`) and blocks PATCH.
    let (st, err) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_id}"),
        Some(&h.operator_tok),
        Some(json!({ "name": "blocked-before-commit" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(
        err["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("running"))
    );

    // Commit run -> status = committed (idle).
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{run_id}/commit"),
        Some(&h.operator_tok),
        Some(json!({
            "commit_id": "commit-guard-1",
            "leak_scan_passed": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Before deleting pipeline, connection deletion fails specifically citing pipeline(s).
    let (st, conn_del_before) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{conn_id}"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(
        conn_del_before["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("pipeline(s)"))
    );

    // Now DELETE /api/pipelines/{id} succeeds.
    let (st, deleted) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/pipelines/{pipe_id}"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(deleted["pipeline_id"], pipe_id);
    assert_eq!(deleted["deleted"], true);

    // Pipeline is removed from GET /api/pipelines.
    let (st, pipes) = send_json(
        &h.app,
        Method::GET,
        "/api/pipelines",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !pipes
            .as_array()
            .expect("pipelines array")
            .iter()
            .any(|p| p["id"] == pipe_id)
    );

    // Connection deletion is no longer blocked by pipeline(s).
    let (st, conn_del_after) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/connections/{conn_id}"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(
        conn_del_after["error"]["message"]
            .as_str()
            .is_some_and(|m| !m.contains("pipeline(s)") && m.contains("policy(ies)"))
    );

    // Historical run, compliance report, and column lineage remain intact with saved pipeline_name.
    let (st, hist_run) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(hist_run["pipeline_id"].is_null());
    assert_eq!(hist_run["pipeline_name"], "guard-claims-pipeline");

    let (st, report) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/compliance-report"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(report["run_id"], run_id);

    let (st, lineage) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/runs/{run_id}/lineage"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!lineage.as_array().expect("lineage array").is_empty());

    // Audit log records `pipeline.delete`.
    let (st, audit) = send_json(
        &h.app,
        Method::GET,
        "/api/audit?action=pipeline.delete",
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        audit["entries"]
            .as_array()
            .expect("audit entries")
            .iter()
            .any(|e| e["action"] == "pipeline.delete" && e["resource_id"] == pipe_id)
    );
}

#[tokio::test]
async fn keys_metadata_rbac_and_optional_kek_id_defaulting() {
    // 1. RBAC matrix on GET /api/keys/metadata using default harness (EphemeralKekProvider -> "default").
    let h = setup_harness().await;

    // Unauthenticated -> 401.
    let (st, _) = send_json(&h.app, Method::GET, "/api/keys/metadata", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Viewer / DataSteward / Operator lack keys:read and keys:manage -> 403.
    for tok in [&h.viewer_tok, &h.steward_tok, &h.operator_tok] {
        let (st, _) = send_json(&h.app, Method::GET, "/api/keys/metadata", Some(tok), None).await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // Approver (keys:read) and Admin (keys:read + keys:manage) -> 200 with only active_kek_id.
    for tok in [&h.approver_tok, &h.admin_tok] {
        let (st, meta) =
            send_json(&h.app, Method::GET, "/api/keys/metadata", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK);
        let obj = meta.as_object().expect("KeyMetadataResponse object");
        assert_eq!(
            obj.len(),
            2,
            "metadata must expose only active_kek_id and external_backends"
        );
        assert_eq!(
            obj.get("active_kek_id").and_then(Value::as_str),
            Some("default")
        );
        assert!(obj.get("external_backends").is_some_and(Value::is_array));
    }

    // Custom role with ONLY keys:manage (without keys:read) -> 200.
    let (st, _role) = send_json(
        &h.app,
        Method::POST,
        "/api/roles",
        Some(&h.admin_tok),
        Some(json!({
            "name": "keys_manager_only",
            "display_name": "Keys Manager Only",
            "description": "Can manage keys without keys:read",
            "permissions": ["keys:manage"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let km_pw = secret_string("KeysManager#2026!");
    let km_hash = hash_password_async(km_pw).await.expect("hash password");
    let km_user = h
        .store
        .create_user(NewUser {
            username: "keys.manager".to_owned(),
            display_name: "Keys Manager".to_owned(),
            password_hash: km_hash,
            roles: vec![],
        })
        .await
        .expect("create user");
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/users/{}", km_user.id),
        Some(&h.admin_tok),
        Some(json!({ "roles": ["keys_manager_only"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, login_val) = send_json(
        &h.app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": "keys.manager", "password": "KeysManager#2026!" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let km_tok = serde_json::from_value::<LoginResponse>(login_val)
        .expect("login response")
        .access_token;

    let (st, meta) = send_json(
        &h.app,
        Method::GET,
        "/api/keys/metadata",
        Some(&km_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(meta["active_kek_id"], "default");

    // 2. FileKekProvider (UNBAK_KEK_FILE format) with active_kek_id = "dev-kek-01".
    let synthetic_key_hex = "11".repeat(32);
    let tmp_path = std::env::temp_dir().join(format!("unbak-test-kek-{}.json", Uuid::new_v4()));
    std::fs::write(
        &tmp_path,
        format!(
            "{{\"active_kek_id\":\"dev-kek-01\",\"keys\":{{\"dev-kek-01\":\"{synthetic_key_hex}\"}}}}"
        ),
    )
    .expect("write temp kek file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))
            .expect("chmod 0600");
    }

    let provider =
        Arc::new(unbak_keys::FileKekProvider::from_path(&tmp_path, true).expect("load kek file"));
    let _ = std::fs::remove_file(&tmp_path);

    let file_store = Arc::new(InMemoryStore::new().with_kek_provider(provider));
    let file_app = build_router(AppState::new(file_store.clone()));
    let file_admin_tok = create_and_login(
        &file_app,
        &file_store,
        "kek.admin",
        "KekAdmin#2026!",
        vec![Role::Admin],
    )
    .await;

    let (st, meta) = send_json(
        &file_app,
        Method::GET,
        "/api/keys/metadata",
        Some(&file_admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let obj = meta.as_object().expect("KeyMetadataResponse object");
    assert_eq!(
        obj.len(),
        2,
        "metadata must expose only active_kek_id and external_backends"
    );
    assert_eq!(
        obj.get("active_kek_id").and_then(Value::as_str),
        Some("dev-kek-01")
    );
    assert!(obj.get("external_backends").is_some_and(Value::is_array));
    assert!(
        !meta.to_string().contains(&synthetic_key_hex),
        "KEK material must never appear in metadata response"
    );

    // 3. POST /api/keys with omitted, null, and whitespace kek_id resolves to "dev-kek-01".
    for (name, payload) in [
        (
            "omitted-kek-key",
            json!({ "name": "omitted-kek-key", "purpose": "tokenization" }),
        ),
        (
            "null-kek-key",
            json!({ "name": "null-kek-key", "purpose": "tokenization", "kek_id": null }),
        ),
        (
            "blank-kek-key",
            json!({ "name": "blank-kek-key", "purpose": "tokenization", "kek_id": "   " }),
        ),
    ] {
        let (st, created) = send_json(
            &file_app,
            Method::POST,
            "/api/keys",
            Some(&file_admin_tok),
            Some(payload),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "failed for {name}: {created}");
        assert_eq!(created["kek_id"], "dev-kek-01");
    }

    // Explicit unknown kek_id still returns 422 Validation.
    let (st, err) = send_json(
        &file_app,
        Method::POST,
        "/api/keys",
        Some(&file_admin_tok),
        Some(json!({
            "name": "unknown-kek-key",
            "purpose": "tokenization",
            "kek_id": "kek-does-not-exist"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        err["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("kek-does-not-exist"))
    );
}

#[tokio::test]
async fn approvals_queue_enforces_rbac_and_filters_by_query_params() {
    let h = setup_harness().await;

    // 1. Unauthenticated request returns 401.
    let (st, _) = send_json(&h.app, Method::GET, "/api/approvals/queue", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 2. Authenticated user without `catalog:read` returns 403.
    let (st, no_read_user) = send_json(
        &h.app,
        Method::POST,
        "/api/users",
        Some(&h.admin_tok),
        Some(json!({
            "username": "no_catalog_read",
            "display_name": "No Catalog Read",
            "password": "TestPassword!1234",
            "roles": ["viewer"],
            "permission_overrides": [{ "permission": "catalog:read", "effect": "deny" }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create user: {no_read_user}");
    let (st, login_body) = send_json(
        &h.app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": "no_catalog_read", "password": "TestPassword!1234" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "login: {login_body}");
    let no_read_tok = login_body["access_token"]
        .as_str()
        .expect("access_token")
        .to_owned();
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/approvals/queue",
        Some(&no_read_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 3. Malformed query params return 422 Validation with structured JSON.
    for bad_url in [
        "/api/approvals/queue?show_all=maybe",
        "/api/approvals/queue?include_policy_id=not-a-uuid",
        "/api/approvals/queue?version_id=not-a-uuid",
        "/api/approvals/queue?show_all=true&show_all=false",
        "/api/approvals/queue?include_definitions=maybe",
        "/api/approvals/queue?include_definitions=true&include_definitions=false",
        "/api/approvals/queue?limit=0",
        "/api/approvals/queue?limit=-1",
        "/api/approvals/queue?limit=1&limit=2",
        "/api/approvals/queue?offset=abc",
        "/api/approvals/queue?offset=0&offset=1",
    ] {
        let (st, err) = send_json(&h.app, Method::GET, bad_url, Some(&h.viewer_tok), None).await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "url={bad_url}: {err}");
        assert_eq!(err["error"]["code"], "validation_error");
    }

    // 4. Create connection, sink, and 4 policies:
    //    - policy_in_review: v1 approved, v2 in_review (previous = v1)
    //    - policy_draft: v1 draft (previous = null)
    //    - policy_approved: v1 approved (previous = null)
    //    - policy_unversioned: latest_version = 0 (always excluded)
    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({ "name": "aq-conn", "kind": "mssql-bak", "config": { "path": "a.bak" } })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id").to_owned();

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({ "name": "aq-sink", "kind": "clickhouse", "config": {} })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id").to_owned();

    let def = json!({
        "definition": {
            "tables": [{
                "schema_name": "dbo",
                "table_name": "claims",
                "columns": [{
                    "column": "claim_id",
                    "classification": "public",
                    "action": "keep"
                }]
            }]
        }
    });

    let create_policy = |name: &'static str| {
        let app = h.app.clone();
        let tok = h.steward_tok.clone();
        let conn_id = conn_id.clone();
        let sink_id = sink_id.clone();
        async move {
            let (st, p) = send_json(
                &app,
                Method::POST,
                "/api/policies",
                Some(&tok),
                Some(json!({
                    "name": name,
                    "description": "",
                    "environment": "lower-env",
                    "target_mode": "lake",
                    "connection_id": conn_id,
                    "sink_id": sink_id
                })),
            )
            .await;
            assert_eq!(st, StatusCode::CREATED);
            p["id"].as_str().expect("policy id").to_owned()
        }
    };

    let p_review = create_policy("aq-in-review").await;
    let p_draft = create_policy("aq-draft").await;
    let p_approved = create_policy("aq-approved").await;
    let _p_empty = create_policy("aq-unversioned").await;

    // p_review: v1 approved, v2 in_review
    let (st, p_review_v1) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_review}/versions"),
        Some(&h.steward_tok),
        Some(def.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let p_review_v1_id = p_review_v1["id"].as_str().expect("v1 id").to_owned();
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_review}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_review}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approve v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_review}/versions"),
        Some(&h.steward_tok),
        Some(def.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_review}/versions/2/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // p_draft: v1 draft
    let (st, p_draft_v1) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_draft}/versions"),
        Some(&h.steward_tok),
        Some(def.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let p_draft_v1_id = p_draft_v1["id"].as_str().expect("draft v1 id").to_owned();

    // p_approved: v1 approved
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_approved}/versions"),
        Some(&h.steward_tok),
        Some(def),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_approved}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{p_approved}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved solo" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 5. Default query returns only `in_review` policy with current (v2) and previous (v1, enriched).
    let (st, default_q) = send_json(
        &h.app,
        Method::GET,
        "/api/approvals/queue",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let items = default_q.as_array().expect("queue array");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["policy"]["id"], p_review);
    assert_eq!(items[0]["current"]["version"]["version"], 2);
    assert_eq!(items[0]["current"]["version"]["author_username"], "steward");
    assert_eq!(items[0]["previous"]["version"]["version"], 1);
    assert_eq!(
        items[0]["previous"]["approvals"][0]["approver_username"],
        "approver"
    );

    // 6. `show_all=true` returns all 3 versioned policies (excluding unversioned).
    let (st, all_q) = send_json(
        &h.app,
        Method::GET,
        "/api/approvals/queue?show_all=true",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let all_items = all_q.as_array().expect("show_all array");
    assert_eq!(all_items.len(), 3);
    assert!(
        all_items
            .iter()
            .any(|e| e["policy"]["id"] == p_draft && e["previous"].is_null())
    );

    // 7. Repeatable `include_policy_id` includes explicitly requested policies without show_all.
    let (st, inc_q) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/approvals/queue?include_policy_id={p_draft}&include_policy_id={p_approved}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inc_q.as_array().expect("inc array").len(), 3);

    // 8. `version_id` deep-link resolves a draft version without forcing `show_all`.
    let (st, ver_q) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/approvals/queue?version_id={p_draft_v1_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ver_items = ver_q.as_array().expect("version_id array");
    assert_eq!(ver_items.len(), 2);
    assert!(
        ver_items
            .iter()
            .any(|e| e["current"]["version"]["id"] == p_draft_v1_id)
    );
    assert!(!ver_items.iter().any(|e| e["policy"]["id"] == p_approved));

    // 9. `version_id` for a historical version returns that version alongside the in_review latest.
    let (st, hist_q) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/approvals/queue?version_id={p_review_v1_id}"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let hist_items = hist_q.as_array().expect("historical version_id array");
    assert_eq!(hist_items.len(), 2);
    assert!(
        hist_items
            .iter()
            .any(|e| e["current"]["version"]["id"] == p_review_v1_id)
    );

    // 10. `include_definitions=false` omits `definition` on both `current` and `previous`,
    //     populates `table_count`, and preserves `approvals` metadata.
    let (st, summary_q) = send_json(
        &h.app,
        Method::GET,
        "/api/approvals/queue?show_all=true&include_definitions=false",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let summary_items = summary_q.as_array().expect("summary array");
    assert_eq!(summary_items.len(), 3);
    for item in summary_items {
        assert!(
            item["current"]["version"].get("definition").is_none(),
            "include_definitions=false must omit current.version.definition: {item}"
        );
        assert_eq!(item["current"]["table_count"], 1);
        if !item["previous"].is_null() {
            assert!(
                item["previous"]["version"].get("definition").is_none(),
                "include_definitions=false must omit previous.version.definition: {item}"
            );
            assert_eq!(item["previous"]["table_count"], 1);
        }
    }
    let review_summary = summary_items
        .iter()
        .find(|e| e["policy"]["id"] == p_review)
        .expect("review summary entry");
    assert_eq!(
        review_summary["previous"]["approvals"][0]["approver_username"],
        "approver"
    );

    // 11. `limit` and `offset` paginate deterministically across `show_all=true`.
    let (st, page0) = send_json(
        &h.app,
        Method::GET,
        "/api/approvals/queue?show_all=true&include_definitions=false&limit=2&offset=0",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page0_items = page0.as_array().expect("page0 array");
    assert_eq!(page0_items.len(), 2);
    let (st, page1) = send_json(
        &h.app,
        Method::GET,
        "/api/approvals/queue?show_all=true&include_definitions=false&limit=2&offset=2",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page1_items = page1.as_array().expect("page1 array");
    assert_eq!(page1_items.len(), 1);
    assert_eq!(
        page0_items[0]["policy"]["id"],
        summary_items[0]["policy"]["id"]
    );
    assert_eq!(
        page0_items[1]["policy"]["id"],
        summary_items[1]["policy"]["id"]
    );
    assert_eq!(
        page1_items[0]["policy"]["id"],
        summary_items[2]["policy"]["id"]
    );
}

#[tokio::test]
async fn connection_credential_keys_endpoint_enforces_rbac_and_filters_by_purpose() {
    let h = setup_harness().await;

    // Seed secrets with multiple purposes via Admin.
    for (name, purpose) in [
        ("pg-readonly-cred", "connection_credential"),
        ("ch-ingest-cred", "sink_credential"),
        ("tde-backup-cert", "backup_cert"),
        ("legacy-conn-auth", "connection_auth"),
        ("patient-tok-key", "tokenization"),
        ("dob-shift-key", "date_shift"),
        ("synth-fake-seed", "fake_seed"),
        ("siem-webhook-hmac", "webhook_signing"),
    ] {
        let mut payload = json!({
            "name": name,
            "purpose": purpose,
            "kek_id": "kek-primary-2026",
        });
        if !unbak_server::store::is_server_generated_secret_purpose(purpose) {
            payload["ciphertext_hex"] = json!("deadbeef");
            payload["wrapped_dek_hex"] = json!("cafebabe");
        }
        let (st, val) = send_json(
            &h.app,
            Method::POST,
            "/api/keys",
            Some(&h.admin_tok),
            Some(payload),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "seed {name}: {val}");
    }

    // Unauthenticated -> 401.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/connections/credential-keys",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Viewer and DataSteward lack both `connections:manage` and `keys:read` -> 403.
    for (label, tok) in [("viewer", &h.viewer_tok), ("data_steward", &h.steward_tok)] {
        let (st, _) = send_json(
            &h.app,
            Method::GET,
            "/api/connections/credential-keys",
            Some(tok),
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{label} must be forbidden from GET /api/connections/credential-keys"
        );
    }

    // Operator (connections:manage without keys:read), Approver (keys:read), and Admin -> 200
    // with ONLY connector credential metadata entries and zero plaintext/ciphertext fields.
    for (label, tok) in [
        ("operator", &h.operator_tok),
        ("approver", &h.approver_tok),
        ("admin", &h.admin_tok),
    ] {
        let (st, val) = send_json(
            &h.app,
            Method::GET,
            "/api/connections/credential-keys",
            Some(tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {val}");
        let items = val.as_array().expect("credential-keys array");
        assert!(
            items.len() >= 4,
            "{label} should see seeded connector credential keys: {val}"
        );
        assert!(
            items.iter().all(|item| {
                item["purpose"]
                    .as_str()
                    .is_some_and(unbak_server::is_selectable_connector_secret_purpose)
            }),
            "{label} must only receive allowed connector credential entries: {val}"
        );
        for item in items {
            let obj = item.as_object().expect("SecretRef object");
            assert!(!obj.contains_key("ciphertext"));
            assert!(!obj.contains_key("ciphertext_hex"));
            assert!(!obj.contains_key("wrapped_dek"));
            assert!(!obj.contains_key("wrapped_dek_hex"));
            assert!(!obj.contains_key("plaintext"));
        }
        assert!(items.iter().any(|item| item["name"] == "pg-readonly-cred"));
        assert!(items.iter().any(|item| item["name"] == "ch-ingest-cred"));
        assert!(items.iter().any(|item| item["name"] == "tde-backup-cert"));
        assert!(items.iter().any(|item| item["name"] == "legacy-conn-auth"));
        assert!(!items.iter().any(|item| item["name"] == "patient-tok-key"));
        assert!(!items.iter().any(|item| item["name"] == "dob-shift-key"));
        assert!(!items.iter().any(|item| item["name"] == "synth-fake-seed"));
        assert!(!items.iter().any(|item| item["name"] == "siem-webhook-hmac"));
    }

    // Separation of duties (ADR 0012): Operator still cannot call GET /api/keys.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/keys",
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn secrets_usage_refs_in_place_pqc_update_replay_rejection_and_safe_delete() {
    use base64::Engine as _;

    let h = setup_harness().await;

    // Fetch active ML-KEM-768 public key.
    let (st, pqc_keys) = send_json(&h.app, Method::GET, "/api/crypto/pqc-keys", None, None).await;
    assert_eq!(st, StatusCode::OK);
    let kem_key_id = pqc_keys["credential_kem"]["key_id"]
        .as_str()
        .expect("kem key_id");
    let kem_pk_bytes = base64::engine::general_purpose::STANDARD
        .decode(
            pqc_keys["credential_kem"]["public_key_b64"]
                .as_str()
                .expect("kem public_key_b64"),
        )
        .expect("decode kem pk");

    // 1. Create a connection_credential secret and a tokenization key.
    let (st, ch1) = send_json(
        &h.app,
        Method::POST,
        "/api/crypto/pqc-challenge",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let challenge_1 = ch1["challenge"].as_str().expect("ch1");
    let mut create_env = unbak_keys::encapsulate_seal(
        &kem_pk_bytes,
        kem_key_id,
        format!("keys.create:pg-claims-cred:connection_credential:{challenge_1}").as_bytes(),
        b"synthetic-initial-db-secret-01",
    )
    .expect("seal create");
    create_env.challenge = Some(challenge_1.to_owned());

    let (st, cred_secret) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_tok),
        Some(json!({
            "name": "pg-claims-cred",
            "purpose": "connection_credential",
            "kek_id": "kek-primary-2026",
            "pqc_encrypted_secret": create_env,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let cred_id = cred_secret["id"].as_str().expect("cred id");
    assert_eq!(cred_secret["used_by"], json!([]));

    let (st, token_secret) = send_json(
        &h.app,
        Method::POST,
        "/api/keys",
        Some(&h.admin_tok),
        Some(json!({
            "name": "member-token-key",
            "purpose": "tokenization",
            "kek_id": "kek-primary-2026",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let token_id = token_secret["id"].as_str().expect("token id");

    // 2. Attach cred_id to a connection and a sink; verify GET /api/keys returns both in used_by.
    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.admin_tok),
        Some(json!({
            "name": "pg-claims-prod",
            "kind": "postgres",
            "config": { "host": "pg.example.invalid", "port": 5432, "database": "claims" },
            "secret_id": cred_id,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.admin_tok),
        Some(json!({
            "name": "clickhouse-analytics",
            "kind": "clickhouse",
            "config": { "url": "http://clickhouse.example.invalid:8123", "database": "analytics" },
            "secret_id": cred_id,
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, keys_list) =
        send_json(&h.app, Method::GET, "/api/keys", Some(&h.admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let keys_arr = keys_list.as_array().expect("keys array");
    let cred_item = keys_arr
        .iter()
        .find(|k| k["id"] == cred_id)
        .expect("cred in list");
    assert_eq!(
        cred_item["used_by"],
        json!([
            { "resource_kind": "connection", "resource_id": conn_id, "resource_name": "pg-claims-prod" },
            { "resource_kind": "sink", "resource_id": sink_id, "resource_name": "clickhouse-analytics" }
        ])
    );
    let token_item = keys_arr
        .iter()
        .find(|k| k["id"] == token_id)
        .expect("token in list");
    assert_eq!(token_item["used_by"], json!([]));

    // 3. RBAC: Approver (keys:read only) cannot PATCH or DELETE /api/keys/{id}.
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/keys/{cred_id}"),
        Some(&h.approver_tok),
        Some(json!({ "name": "forbidden-rename", "reason": "attempt" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/keys/{token_id}"),
        Some(&h.approver_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 4. PATCH /api/keys/{id} with valid ML-KEM-768 envelope updates value, increments version, sets rotated_at, logs key.update.
    let updated_plaintext = "synthetic-rotated-db-secret-02";
    let (st, ch2) = send_json(
        &h.app,
        Method::POST,
        "/api/crypto/pqc-challenge",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let challenge_2 = ch2["challenge"].as_str().expect("ch2");
    let mut update_env = unbak_keys::encapsulate_seal(
        &kem_pk_bytes,
        kem_key_id,
        format!("keys.update:{cred_id}:connection_credential:{challenge_2}").as_bytes(),
        updated_plaintext.as_bytes(),
    )
    .expect("seal update");
    update_env.challenge = Some(challenge_2.to_owned());

    let (st, updated_cred) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/keys/{cred_id}"),
        Some(&h.admin_tok),
        Some(json!({
            "pqc_encrypted_secret": update_env,
            "reason": "Quarterly password rotation",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "patch failed: {updated_cred}");
    assert_eq!(updated_cred["version"], 2);
    assert!(updated_cred["rotated_at"].is_string());
    assert!(!updated_cred.to_string().contains(updated_plaintext));
    assert_eq!(updated_cred["used_by"].as_array().unwrap().len(), 2);

    // 5. Replaying the exact same single-use PQC challenge must fail (422).
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/keys/{cred_id}"),
        Some(&h.admin_tok),
        Some(json!({
            "pqc_encrypted_secret": update_env,
            "reason": "Replay attempt",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 6. Reject pqc_encrypted_secret on server-generated purpose (tokenization), but allow logical rename.
    let (st, ch3) = send_json(
        &h.app,
        Method::POST,
        "/api/crypto/pqc-challenge",
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let challenge_3 = ch3["challenge"].as_str().expect("ch3");
    let mut forbidden_env = unbak_keys::encapsulate_seal(
        &kem_pk_bytes,
        kem_key_id,
        format!("keys.update:{token_id}:tokenization:{challenge_3}").as_bytes(),
        b"should-be-rejected",
    )
    .expect("seal token");
    forbidden_env.challenge = Some(challenge_3.to_owned());

    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/keys/{token_id}"),
        Some(&h.admin_tok),
        Some(json!({
            "pqc_encrypted_secret": forbidden_env,
            "reason": "Attempt upload on tokenization key",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, renamed_token) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/keys/{token_id}"),
        Some(&h.admin_tok),
        Some(json!({
            "name": "member-token-key-renamed",
            "reason": "Standardize key naming",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(renamed_token["name"], "member-token-key-renamed");
    assert_eq!(renamed_token["version"], 1);

    // 7. DELETE /api/keys/{id} returns 409 Conflict with dependent resource names when referenced.
    let (st, conflict_body) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/keys/{cred_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    let conflict_msg = conflict_body["error"]["message"]
        .as_str()
        .expect("conflict message");
    assert!(conflict_msg.contains("pg-claims-prod"), "{conflict_msg}");
    assert!(
        conflict_msg.contains("clickhouse-analytics"),
        "{conflict_msg}"
    );

    // 8. DELETE /api/keys/{id} succeeds for unreferenced secret and records key.delete audit event.
    let (st, deleted_body) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/keys/{token_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(deleted_body["secret_id"], token_id);
    assert_eq!(deleted_body["deleted"], true);

    // Verify audit log contains signed key.update and key.delete events and zero plaintext.
    let (st, audit) = send_json(&h.app, Method::GET, "/api/audit", Some(&h.admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let audit_str = audit.to_string();
    assert!(!audit_str.contains(updated_plaintext));
    let entries = audit["entries"].as_array().expect("audit entries");
    assert!(entries.iter().any(|e| e["action"] == "key.update"));
    assert!(entries.iter().any(|e| e["action"] == "key.delete"));
}

#[tokio::test]
async fn pipeline_sync_summary_enforces_rbac_computes_trends_and_deduplicates_table_freshness() {
    let h = setup_harness().await;

    let missing_id = Uuid::new_v4();
    // Unauthenticated callers are rejected.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{missing_id}/sync-summary"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Unknown pipeline returns 404.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{missing_id}/sync-summary"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Set up connection, sink, approved two-table policy, and pipeline.
    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "sync-summary-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "synthetic-baks" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "sync-summary-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://ch.local:8123", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "sync-summary-policy",
            "description": "Two-table policy for sync summary tests",
            "environment": "lower-env",
            "target_mode": "raw",
            "connection_id": conn_id,
            "sink_id": sink_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = policy["id"].as_str().expect("policy id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "dbo",
                        "table_name": "orders",
                        "columns": [
                            { "column": "order_id", "classification": "public", "action": "keep" }
                        ],
                        "rows": []
                    },
                    {
                        "schema_name": "dbo",
                        "table_name": "payments",
                        "columns": [
                            { "column": "payment_id", "classification": "public", "action": "keep" }
                        ],
                        "rows": []
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved for sync summary test" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "sync-summary-pipe",
            "connection_id": conn_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "sink_id": sink_id,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_id = pipe["id"].as_str().expect("pipe id");

    // Pipeline with zero runs returns empty runs/tables and default limit 8.
    let (st, empty_summary) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{pipe_id}/sync-summary"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(empty_summary["pipeline_id"], pipe_id);
    assert_eq!(empty_summary["limit"], 8);
    assert!(empty_summary["runs"].as_array().expect("runs").is_empty());
    assert!(
        empty_summary["tables"]
            .as_array()
            .expect("tables")
            .is_empty()
    );

    // Run 1: both tables complete and commit.
    let (st, run1) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run1_id = run1["id"].as_str().expect("run1 id").to_owned();
    let run1_parts = run1["partitions"].as_array().expect("run1 partitions");
    assert_eq!(run1_parts.len(), 2);

    for _ in 0..2 {
        let (st, leased) = send_json(
            &h.app,
            Method::POST,
            "/api/worker/lease",
            Some(&h.worker_tok),
            Some(json!({ "worker_id": "worker-summary-1", "lease_secs": 60 })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let part = &leased["partition"];
        let part_row_id = part["id"].as_str().expect("part row id");
        let part_hex = part["partition_id"].as_str().expect("part hex");
        let rows = if part["table_name"] == "orders" {
            1000
        } else {
            500
        };
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/worker/partitions/{part_row_id}/complete"),
            Some(&h.worker_tok),
            Some(json!({
                "worker_id": "worker-summary-1",
                "write_manifest": {
                    "partition_id": part_hex,
                    "rows_in": rows,
                    "rows_out": rows,
                    "bytes_written": rows * 64,
                    "artifact_ids": [format!("art-{part_hex}")]
                },
                "lineage": []
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{run1_id}/commit"),
        Some(&h.operator_tok),
        Some(json!({
            "commit_id": "commit-summary-1",
            "leak_scan_passed": true,
            "fuzzy_pages": 0
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Run 2: orders succeeds, payments fails with a permanent "data" error.
    let (st, run2) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run2_id = run2["id"].as_str().expect("run2 id").to_owned();

    for _ in 0..2 {
        let (st, leased) = send_json(
            &h.app,
            Method::POST,
            "/api/worker/lease",
            Some(&h.worker_tok),
            Some(json!({ "worker_id": "worker-summary-1", "lease_secs": 60 })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let part = &leased["partition"];
        let part_row_id = part["id"].as_str().expect("part row id");
        let part_hex = part["partition_id"].as_str().expect("part hex");
        if part["table_name"] == "orders" {
            let (st, _) = send_json(
                &h.app,
                Method::POST,
                &format!("/api/worker/partitions/{part_row_id}/complete"),
                Some(&h.worker_tok),
                Some(json!({
                    "worker_id": "worker-summary-1",
                    "write_manifest": {
                        "partition_id": part_hex,
                        "rows_in": 1200,
                        "rows_out": 1200,
                        "bytes_written": 76800,
                        "artifact_ids": [format!("art-{part_hex}")]
                    },
                    "lineage": []
                })),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
        } else {
            let (st, _) = send_json(
                &h.app,
                Method::POST,
                &format!("/api/worker/partitions/{part_row_id}/fail"),
                Some(&h.worker_tok),
                Some(json!({
                    "worker_id": "worker-summary-1",
                    "error_kind": "data",
                    "error_detail": "synthetic schema mismatch",
                    "retryable": false
                })),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
        }
    }

    // Fetch summary as viewer, operator, and admin.
    for tok in [&h.viewer_tok, &h.operator_tok, &h.admin_tok] {
        let (st, summary) = send_json(
            &h.app,
            Method::GET,
            &format!("/api/pipelines/{pipe_id}/sync-summary"),
            Some(tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let runs = summary["runs"].as_array().expect("runs");
        assert_eq!(runs.len(), 2);
        // Chronological order: run1 first, run2 second.
        assert_eq!(runs[0]["run_id"], run1_id);
        assert_eq!(runs[0]["status"], "committed");
        assert_eq!(runs[0]["rows_out"], 1500);
        assert_eq!(runs[0]["tables_total"], 2);
        assert_eq!(runs[0]["tables_synced"], 2);
        assert_eq!(runs[0]["tables_failed"], 0);

        assert_eq!(runs[1]["run_id"], run2_id);
        assert_eq!(runs[1]["status"], "failed");
        assert_eq!(runs[1]["rows_out"], 1200);
        assert_eq!(runs[1]["tables_total"], 2);
        assert_eq!(runs[1]["tables_synced"], 1);
        assert_eq!(runs[1]["tables_failed"], 1);

        let tables = summary["tables"].as_array().expect("tables");
        assert_eq!(tables.len(), 2);
        // Sorted by (table_schema, table_name): dbo.orders, dbo.payments.
        assert_eq!(tables[0]["table_schema"], "dbo");
        assert_eq!(tables[0]["table_name"], "orders");
        assert_eq!(tables[0]["latest_run_id"], run2_id);
        assert_eq!(tables[0]["rows_out"], 1200);
        assert!(tables[0]["last_committed_at"].is_string());

        assert_eq!(tables[1]["table_schema"], "dbo");
        assert_eq!(tables[1]["table_name"], "payments");
        assert_eq!(tables[1]["latest_status"], "failed");
        assert_eq!(tables[1]["error_kind"], "data");
        assert_eq!(tables[1]["latest_run_id"], run2_id);
        assert_eq!(tables[1]["rows_out"], 0);
        // Preserves last_committed_at from run1 even though run2 failed.
        assert!(tables[1]["last_committed_at"].is_string());
    }

    // Verify limit clamping (limit=100 clamps to 30, limit=1 returns only newest run).
    let (st, clamped) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{pipe_id}/sync-summary?limit=100"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(clamped["limit"], 30);

    let (st, single) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{pipe_id}/sync-summary?limit=1"),
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(single["limit"], 1);
    let single_runs = single["runs"].as_array().expect("runs");
    assert_eq!(single_runs.len(), 1);
    assert_eq!(single_runs[0]["run_id"], run2_id);
}

#[tokio::test]
async fn pipeline_clear_endpoint_rbac_validation_audit_and_post_job_guard() {
    let h = setup_harness().await;

    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "clear-test-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "synthetic-baks" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "clear-test-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://ch.local:8123", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "clear-test-policy",
            "description": "Two-table policy for clear endpoint tests",
            "environment": "lower-env",
            "target_mode": "raw",
            "connection_id": conn_id,
            "sink_id": sink_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = policy["id"].as_str().expect("policy id");

    let (st, pv) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "dbo",
                        "table_name": "patients",
                        "columns": [
                            { "column": "patient_id", "classification": "public", "action": "keep" }
                        ],
                        "rows": []
                    },
                    {
                        "schema_name": "dbo",
                        "table_name": "encounters",
                        "columns": [
                            { "column": "encounter_id", "classification": "public", "action": "keep" }
                        ],
                        "rows": []
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_version_id = pv["id"].as_str().expect("pv id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved for clear tests" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "clear-test-pipe",
            "connection_id": conn_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "sink_id": sink_id,
            "target_mode": "raw",
            "drift_policy": "block_breaking"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_id = pipe["id"].as_str().expect("pipe id");

    // Viewer, Steward, and Approver lack runs:execute -> 403 Forbidden.
    for tok in [&h.viewer_tok, &h.steward_tok, &h.approver_tok] {
        let (st, _) = send_json(
            &h.app,
            Method::POST,
            &format!("/api/pipelines/{pipe_id}/clear"),
            Some(tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // Empty body queues a clear_only run for all tables in the approved policy -> 201 Created.
    let (st, full_clear) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/clear"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(full_clear["clear_only"], true);
    assert!(full_clear["snapshot_id"].is_null());
    assert!(full_clear["selected_tables"].is_null());
    assert_eq!(full_clear["policy_tables_total"], 2);
    let full_parts = full_clear["partitions"].as_array().expect("partitions");
    assert_eq!(full_parts.len(), 2);
    assert!(full_parts.iter().all(|p| p["spec"]["kind"] == "clear"));
    let full_targets = full_clear["destination_targets"]
        .as_array()
        .expect("destination_targets");
    assert_eq!(full_targets.len(), 2);

    // Selected tables validates against approved policy -> 201 Created with 1 partition.
    let (st, single_clear) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/clear"),
        Some(&h.operator_tok),
        Some(json!({ "selected_tables": ["dbo.patients"] })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(single_clear["clear_only"], true);
    assert_eq!(single_clear["selected_tables"], json!(["dbo.patients"]));
    let single_parts = single_clear["partitions"].as_array().expect("partitions");
    assert_eq!(single_parts.len(), 1);
    assert_eq!(single_parts[0]["table_schema"], "dbo");
    assert_eq!(single_parts[0]["table_name"], "patients");

    // Unknown table in selected_tables is rejected with HTTP 400.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/clear"),
        Some(&h.operator_tok),
        Some(json!({ "selected_tables": ["dbo.nonexistent"] })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Empty selected_tables array is rejected with HTTP 400.
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/clear"),
        Some(&h.operator_tok),
        Some(json!({ "selected_tables": [] })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Complete the single clear partition and verify post-job stage is rejected for clear_only runs.
    let single_run_id = single_clear["id"].as_str().expect("single run id");
    let (st, leased) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.worker_tok),
        Some(json!({ "worker_id": "worker-clear-1", "run_id": single_run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let part_row_id = leased["partition"]["id"].as_str().expect("part row id");
    let part_hex = leased["partition"]["partition_id"]
        .as_str()
        .expect("part hex");
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/worker/partitions/{part_row_id}/complete"),
        Some(&h.worker_tok),
        Some(json!({
            "worker_id": "worker-clear-1",
            "write_manifest": {
                "partition_id": part_hex,
                "rows_in": 0,
                "rows_out": 0,
                "bytes_written": 0,
                "artifact_ids": []
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/runs/{single_run_id}/post-job"),
        Some(&h.operator_tok),
        Some(json!({ "commit_id": "clear-commit-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Verify pipeline.clear audit entries contain pipeline_id, policy_version_id, destination_targets, selected_tables.
    let (st, audit) = send_json(
        &h.app,
        Method::GET,
        "/api/audit?action=pipeline.clear",
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let entries = audit["entries"].as_array().expect("audit entries");
    assert_eq!(entries.len(), 2);
    for entry in entries {
        assert_eq!(entry["action"], "pipeline.clear");
        assert_eq!(entry["metadata"]["pipeline_id"], pipe_id);
        assert_eq!(entry["metadata"]["policy_version_id"], policy_version_id);
        assert!(entry["metadata"]["destination_targets"].is_array());
        assert!(entry["metadata"].get("selected_tables").is_some());
    }
}

#[tokio::test]
async fn pipeline_timeline_enforces_rbac_merges_sources_filters_and_preserves_auto_pause() {
    let h = setup_harness().await;
    let missing_id = Uuid::new_v4();

    // Unauthenticated callers get 401.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{missing_id}/timeline"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Operator is denied GET /api/audit (403) because Role::Operator lacks Permission::AuditRead.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/audit",
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Unknown pipeline returns 404.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{missing_id}/timeline"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Provision connection, sink, policy v1, and scheduled pipeline with auto-disable threshold = 1.
    let (st, conn) = send_json(
        &h.app,
        Method::POST,
        "/api/connections",
        Some(&h.operator_tok),
        Some(json!({
            "name": "timeline-conn",
            "kind": "mssql-bak",
            "config": { "bucket": "synthetic-baks" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conn_id = conn["id"].as_str().expect("conn id");

    let (st, sink) = send_json(
        &h.app,
        Method::POST,
        "/api/sinks",
        Some(&h.operator_tok),
        Some(json!({
            "name": "timeline-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://ch.local:8123", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sink_id = sink["id"].as_str().expect("sink id");

    let (st, policy) = send_json(
        &h.app,
        Method::POST,
        "/api/policies",
        Some(&h.steward_tok),
        Some(json!({
            "name": "timeline-policy",
            "description": "Policy for timeline test",
            "environment": "lower-env",
            "target_mode": "raw",
            "connection_id": conn_id,
            "sink_id": sink_id
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = policy["id"].as_str().expect("policy id");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&h.steward_tok),
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "dbo",
                        "table_name": "orders",
                        "columns": [
                            { "column": "order_id", "classification": "public", "action": "keep" }
                        ],
                        "rows": []
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&h.approver_tok),
        Some(json!({ "comment": "Approved for timeline test" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Create pipeline with schedule enabled and auto-disable after 1 failure (window 0h).
    let (st, pipe) = send_json(
        &h.app,
        Method::POST,
        "/api/pipelines",
        Some(&h.operator_tok),
        Some(json!({
            "name": "timeline-pipe",
            "connection_id": conn_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "sink_id": sink_id,
            "target_mode": "raw",
            "schedule_cron": "0 */6 * * *",
            "schedule_enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pipe_id = pipe["id"].as_str().expect("pipe id");

    // Update schedule to trigger auto-disable on 2 failures over 1h window.
    let (st, sched_body) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_id}/schedule"),
        Some(&h.operator_tok),
        Some(json!({
            "schedule_cron": "0 */4 * * *",
            "schedule_enabled": true,
            "failure_warning_count": null,
            "failure_auto_disable_count": 2,
            "failure_auto_disable_window_hours": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "schedule update failed: {sched_body}");

    // Start run 1 and fail its partition at t0.
    let (st, run1) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run1_id = run1["id"].as_str().expect("run1 id");

    let (st, leased1) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.worker_tok),
        Some(json!({ "worker_id": "timeline-worker-1", "lease_secs": 120 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let part1_id = Uuid::parse_str(leased1["partition"]["id"].as_str().expect("part1 id")).unwrap();

    let t0 = jiff::Timestamp::now();
    h.store
        .fail_partition_at(
            part1_id,
            unbak_server::models::FailPartitionRequest {
                worker_id: "timeline-worker-1".to_owned(),
                error_kind: "schema_drift".to_owned(),
                error_detail: "column missing".to_owned(),
                retryable: false,
                failure_origin: None,
                error_category: None,
                log_entries: Vec::new(),
                rows_rejected: 0,
                rejection_reasons: Default::default(),
                dead_letter_artifacts: Vec::new(),
            },
            t0,
        )
        .await
        .expect("fail_partition 1");

    // Start run 2 and fail its partition 2 hours later to trigger auto-pause.
    let (st, run) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&h.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let run_id = run["id"].as_str().expect("run id");

    let (st, leased2) = send_json(
        &h.app,
        Method::POST,
        "/api/worker/lease",
        Some(&h.worker_tok),
        Some(json!({ "worker_id": "timeline-worker-1", "lease_secs": 120 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let part2_id = Uuid::parse_str(leased2["partition"]["id"].as_str().expect("part2 id")).unwrap();

    let t2 = t0 + jiff::SignedDuration::from_hours(2);
    let fail_outcome = h
        .store
        .fail_partition_at(
            part2_id,
            unbak_server::models::FailPartitionRequest {
                worker_id: "timeline-worker-1".to_owned(),
                error_kind: "schema_drift".to_owned(),
                error_detail: "column missing".to_owned(),
                retryable: false,
                failure_origin: None,
                error_category: None,
                log_entries: Vec::new(),
                rows_rejected: 0,
                rejection_reasons: Default::default(),
                dead_letter_artifacts: Vec::new(),
            },
            t2,
        )
        .await
        .expect("fail_partition 2");
    assert!(matches!(
        fail_outcome.pipeline_alert,
        Some(unbak_server::models::PipelineFailureAlert::AutoDisabled { .. })
    ));

    // Reset and Resume schedule — pipeline.auto_disabled_at is cleared, but timeline must keep auto_disabled event!
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/pipelines/{pipe_id}/schedule"),
        Some(&h.operator_tok),
        Some(json!({
            "schedule_enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Operator gets HTTP 200 from GET /api/pipelines/{id}/timeline and HTTP 403 from GET /api/audit.
    let (st, tl) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{pipe_id}/timeline"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl["pipeline_id"], pipe_id);
    assert_eq!(tl["limit"], 25);
    assert_eq!(tl["offset"], 0);
    assert_eq!(tl["has_more"], false);

    let items = tl["items"].as_array().expect("items");
    assert_eq!(tl["total"], items.len());
    assert!(
        items.len() >= 5,
        "expected create, schedule updates, run start, run failed, auto_disabled; got {items:#?}"
    );

    // Verify newest-first ordering and absence of raw audit hash-chain / global fields.
    let mut prev_ts: Option<&str> = None;
    let mut saw_auto_pause = false;
    let mut saw_run_failed = false;
    let mut saw_config = false;
    for item in items {
        let obj = item.as_object().expect("item object");
        assert!(!obj.contains_key("prev_hash"));
        assert!(!obj.contains_key("entry_hash"));
        assert!(!obj.contains_key("pqc_signature_b64"));
        let ts = item["occurred_at"].as_str().expect("occurred_at");
        if let Some(prev) = prev_ts {
            assert!(
                prev >= ts,
                "timeline must be sorted newest-first: {prev} < {ts}"
            );
        }
        prev_ts = Some(ts);
        match item["action"].as_str() {
            Some("pipeline.schedule.auto_disabled") => {
                saw_auto_pause = true;
                assert_eq!(item["category"], "auto_pause");
                assert_eq!(item["actor_display"], "System");
            }
            Some("run.failed") => {
                assert_eq!(item["category"], "run");
                let rid = item["run_id"].as_str().expect("run_id");
                assert!(rid == run_id || rid == run1_id, "unexpected run_id {rid}");
                if rid == run_id {
                    saw_run_failed = true;
                }
            }
            Some("pipeline.schedule.update") => {
                saw_config = true;
                assert_eq!(item["category"], "config_schedule");
            }
            _ => {}
        }
    }
    assert!(
        saw_auto_pause,
        "auto_disabled event must persist after Reset & Resume"
    );
    assert!(saw_run_failed, "failed run event must appear in timeline");
    assert!(saw_config, "schedule update event must appear in timeline");

    // Verify category filtering (auto_pause only).
    let (st, only_auto) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{pipe_id}/timeline?event_types=auto_pause"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let auto_items = only_auto["items"].as_array().expect("items");
    assert_eq!(auto_items.len(), 1);
    assert_eq!(auto_items[0]["action"], "pipeline.schedule.auto_disabled");

    // Verify pagination (limit=2, offset=0 -> has_more=true).
    let (st, page1) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{pipe_id}/timeline?limit=2&offset=0"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(page1["items"].as_array().expect("items").len(), 2);
    assert_eq!(page1["has_more"], true);

    // Invalid event_type returns 400.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        &format!("/api/pipelines/{pipe_id}/timeline?event_types=invalid_cat"),
        Some(&h.operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn user_groups_crud_inheritance_deny_precedence_and_role_deletion_guard() {
    let h = setup_harness().await;

    // 1. Viewer cannot list or create groups.
    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/groups",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/groups",
        Some(&h.viewer_tok),
        Some(json!({ "slug": "clinical-eng", "display_name": "Clinical Engineering" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Create a custom role and a group referencing it.
    let (st, custom_role) = send_json(
        &h.app,
        Method::POST,
        "/api/roles",
        Some(&h.admin_tok),
        Some(json!({
            "name": "group_qa_role",
            "display_name": "Group QA Role",
            "description": "Custom QA role bound to a group",
            "permissions": ["catalog:read", "pipelines:dry_run", "pipelines:manage"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create custom role: {custom_role}");
    let custom_role_id = custom_role["id"].as_str().expect("role id").to_owned();

    let (st, group) = send_json(
        &h.app,
        Method::POST,
        "/api/groups",
        Some(&h.admin_tok),
        Some(json!({
            "slug": "clinical-eng",
            "display_name": "Clinical Engineering",
            "description": "Clinical pipelines team",
            "external_claim": "idp-clinical-eng",
            "roles": ["group_qa_role"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create group: {group}");
    let group_id = group["id"].as_str().expect("group id").to_owned();
    assert_eq!(group["slug"], "clinical-eng");
    assert_eq!(group["external_claim"], "idp-clinical-eng");

    // 3. Role bound to an active group cannot be deleted (409 Conflict).
    let (st, del_role_err) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/roles/{custom_role_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "expected 409: {del_role_err}");

    // 4. Add viewer to group; viewer inherits pipelines:manage via group_qa_role.
    let (st, users_json) =
        send_json(&h.app, Method::GET, "/api/users", Some(&h.admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let viewer_id = users_json
        .as_array()
        .expect("users array")
        .iter()
        .find(|u| u["username"] == "viewer")
        .expect("viewer user")["id"]
        .as_str()
        .expect("viewer id")
        .to_owned();

    let (st, updated_group) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/groups/{group_id}/members"),
        Some(&h.admin_tok),
        Some(json!({ "user_id": viewer_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "add member: {updated_group}");
    assert_eq!(updated_group["member_count"], 1);

    let (st, me_before_deny) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let perms: Vec<&str> = me_before_deny["permissions"]
        .as_array()
        .expect("perms")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        perms.contains(&"pipelines:manage"),
        "inherited perm missing: {perms:?}"
    );
    assert_eq!(
        me_before_deny["groups"].as_array().expect("groups").len(),
        1
    );

    // 5. Explicit per-user deny overrides group-inherited pipelines:manage.
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/users/{viewer_id}"),
        Some(&h.admin_tok),
        Some(json!({
            "permission_overrides": [{ "permission": "pipelines:manage", "effect": "deny" }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Re-login viewer after permission override revoked old session.
    let (st, login_json) = send_json(
        &h.app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": "viewer", "password": "pw-viewer-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "re-login viewer: {login_json}");
    let new_viewer_tok = login_json["access_token"].as_str().expect("tok").to_owned();
    let (st, me_after_deny) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&new_viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let perms_after: Vec<&str> = me_after_deny["permissions"]
        .as_array()
        .expect("perms")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        !perms_after.contains(&"pipelines:manage"),
        "deny must override group perm"
    );

    // 6. Unbinding role from group revokes member session immediately and unblocks role deletion.
    let (st, _) = send_json(
        &h.app,
        Method::PUT,
        &format!("/api/groups/{group_id}/roles"),
        Some(&h.admin_tok),
        Some(json!({ "roles": [] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&new_viewer_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "session must be revoked when group role removed"
    );

    let (st, _) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/roles/{custom_role_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn user_groups_sod_guards_session_revocation_and_permission_boundaries() {
    let h = setup_harness().await;

    // Resolve admin user ID.
    let (st, me_admin) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let admin_id = me_admin["id"].as_str().expect("admin id").to_owned();

    // 1. Create a group granting approver role.
    let (st, approver_group) = send_json(
        &h.app,
        Method::POST,
        "/api/groups",
        Some(&h.admin_tok),
        Some(json!({
            "slug": "clinical-approvers",
            "display_name": "Clinical Approvers",
            "roles": ["approver"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let approver_group_id = approver_group["id"].as_str().expect("id").to_owned();

    // 2. SoD: admin cannot add themselves to a group granting approver.
    let (st, err) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/groups/{approver_group_id}/members"),
        Some(&h.admin_tok),
        Some(json!({ "user_id": admin_id })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "expected SoD 403: {err}");

    // 3. SoD: admin cannot attach approver role to a group they already belong to.
    let (st, neutral_group) = send_json(
        &h.app,
        Method::POST,
        "/api/groups",
        Some(&h.admin_tok),
        Some(json!({
            "slug": "platform-ops",
            "display_name": "Platform Ops",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let neutral_group_id = neutral_group["id"].as_str().expect("id").to_owned();

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/groups/{neutral_group_id}/members"),
        Some(&h.admin_tok),
        Some(json!({ "user_id": admin_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, err) = send_json(
        &h.app,
        Method::PUT,
        &format!("/api/groups/{neutral_group_id}/roles"),
        Some(&h.admin_tok),
        Some(json!({ "roles": ["viewer", "approver"] })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "expected SoD 403 on role update: {err}"
    );

    // 4. Member removal and group deletion immediately revoke member sessions.
    let (st, users_json) =
        send_json(&h.app, Method::GET, "/api/users", Some(&h.admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let steward_id = users_json
        .as_array()
        .expect("users")
        .iter()
        .find(|u| u["username"] == "steward")
        .expect("steward")["id"]
        .as_str()
        .expect("steward id")
        .to_owned();

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/groups/{neutral_group_id}/members"),
        Some(&h.admin_tok),
        Some(json!({ "user_id": steward_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/groups/{neutral_group_id}/members/{steward_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&h.steward_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "steward session must be revoked on member removal"
    );

    // Delete group revokes remaining members (re-add viewer then delete group).
    let viewer_id = users_json
        .as_array()
        .expect("users")
        .iter()
        .find(|u| u["username"] == "viewer")
        .expect("viewer")["id"]
        .as_str()
        .expect("viewer id")
        .to_owned();
    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/groups/{approver_group_id}/members"),
        Some(&h.admin_tok),
        Some(json!({ "user_id": viewer_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, del_resp) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/groups/{approver_group_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(del_resp["revoked_sessions"].as_u64().expect("revoked") >= 1);

    let (st, _) = send_json(
        &h.app,
        Method::GET,
        "/api/auth/me",
        Some(&h.viewer_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "viewer session must be revoked on group deletion"
    );

    // 5. Audit log recorded group lifecycle, membership, and role mutations.
    let audit = h.store.list_audit(Default::default()).await.expect("audit");
    let actions: Vec<&str> = audit.entries.iter().map(|e| e.action.as_str()).collect();
    assert!(actions.contains(&"group.create"));
    assert!(actions.contains(&"group.member.add"));
    assert!(actions.contains(&"group.member.remove"));
    assert!(actions.contains(&"group.delete"));
}

#[tokio::test]
async fn user_groups_external_claim_target_dominance_and_high_risk_audit() {
    let h = setup_harness().await;

    // Create a users:manage-only role and user (no roles:manage, no approver/admin perms).
    let (st, um_role) = send_json(
        &h.app,
        Method::POST,
        "/api/roles",
        Some(&h.admin_tok),
        Some(json!({
            "name": "user_directory_mgr",
            "display_name": "User Directory Manager",
            "permissions": ["users:manage", "catalog:read"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create role: {um_role}");

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        "/api/users",
        Some(&h.admin_tok),
        Some(json!({
            "username": "um_actor",
            "display_name": "User Manager",
            "password": "um-actor-password-123",
            "roles": ["user_directory_mgr"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, um_login) = send_json(
        &h.app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "um_actor",
            "password": "um-actor-password-123"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let um_tok = um_login["access_token"]
        .as_str()
        .expect("um token")
        .to_owned();

    // Admin creates a high-risk group (approver) and a low-risk group (viewer).
    let (st, high_group) = send_json(
        &h.app,
        Method::POST,
        "/api/groups",
        Some(&h.admin_tok),
        Some(json!({
            "slug": "sec-approvers",
            "display_name": "Security Approvers",
            "external_claim": "idp-sec-approvers",
            "roles": ["approver"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let high_group_id = high_group["id"].as_str().expect("id").to_owned();

    let (st, low_group) = send_json(
        &h.app,
        Method::POST,
        "/api/groups",
        Some(&h.admin_tok),
        Some(json!({
            "slug": "readonly-viewers",
            "display_name": "Readonly Viewers",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let low_group_id = low_group["id"].as_str().expect("id").to_owned();

    // 1. users:manage-only actor cannot rebind external_claim on a group with assigned roles.
    let (st, err) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/groups/{high_group_id}"),
        Some(&um_tok),
        Some(json!({ "external_claim": "idp-attacker-group" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "users:manage-only must not rebind external_claim on group with roles: {err}"
    );

    // 2. Target dominance: users:manage-only actor cannot delete a higher-privileged group.
    let (st, err) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/groups/{high_group_id}"),
        Some(&um_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "target dominance must block deleting approver group: {err}"
    );

    // 3. Target dominance: users:manage-only actor cannot remove a member from an approver group.
    let (st, users_json) =
        send_json(&h.app, Method::GET, "/api/users", Some(&h.admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let viewer_id = users_json
        .as_array()
        .expect("users")
        .iter()
        .find(|u| u["username"] == "viewer")
        .expect("viewer")["id"]
        .as_str()
        .expect("viewer id")
        .to_owned();

    let (st, _) = send_json(
        &h.app,
        Method::POST,
        &format!("/api/groups/{high_group_id}/members"),
        Some(&h.admin_tok),
        Some(json!({ "user_id": viewer_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, err) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/groups/{high_group_id}/members/{viewer_id}"),
        Some(&um_tok),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "target dominance must block removing member from approver group: {err}"
    );

    // 4. Full admin can update external_claim, remove member, and delete the high-risk group.
    let (st, _) = send_json(
        &h.app,
        Method::PATCH,
        &format!("/api/groups/{high_group_id}"),
        Some(&h.admin_tok),
        Some(json!({ "external_claim": "idp-sec-approvers-v2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/groups/{high_group_id}/members/{viewer_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &h.app,
        Method::DELETE,
        &format!("/api/groups/{high_group_id}"),
        Some(&h.admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 5. Audit log marks high-risk group mutations with high_risk=true and viewer-only with false.
    let audit = h.store.list_audit(Default::default()).await.expect("audit");
    for action in [
        "group.create",
        "group.update",
        "group.member.add",
        "group.member.remove",
        "group.delete",
    ] {
        let entry = audit
            .entries
            .iter()
            .find(|e| e.action == action && e.resource_id == high_group_id)
            .unwrap_or_else(|| panic!("expected audit entry for {action} on {high_group_id}"));
        assert_eq!(
            entry.metadata["high_risk"].as_bool(),
            Some(true),
            "expected high_risk=true on {action} for approver group"
        );
    }
    let low_create = audit
        .entries
        .iter()
        .find(|e| e.action == "group.create" && e.resource_id == low_group_id)
        .expect("low_group create audit");
    assert_eq!(
        low_create.metadata["high_risk"].as_bool(),
        Some(false),
        "expected high_risk=false on viewer-only group.create"
    );
}
