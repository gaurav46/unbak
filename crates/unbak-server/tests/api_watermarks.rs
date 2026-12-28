//! API integration tests for incremental table mode validation and per-pipeline
//! table watermark endpoints (`GET /api/pipelines/{id}/watermarks`,
//! `GET /api/pipelines/{id}/watermarks/{schema}/{table}`,
//! `DELETE /api/pipelines/{id}/watermarks/{schema}/{table}`).

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    CatalogColumnDto, CatalogTableDto, ClassificationLabel, ColumnAction, IncrementalWriteStrategy,
    LoginResponse, PolicyColumnRule, PolicyDefinition, PolicyEnvironment, PolicyIncrementalConfig,
    PolicySubsetTarget, PolicySubsettingConfig, PolicyTableRule, Role, TableMode,
};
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
    role: Role,
) -> String {
    let pw = format!("Unbak-Test-{username}-2026!");
    let hash = hash_password_async(secret_string(&pw)).await.expect("hash");
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
            password_hash: hash,
            roles: vec![role],
        })
        .await
        .expect("create user");
    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": pw })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    serde_json::from_value::<LoginResponse>(body)
        .expect("LoginResponse")
        .access_token
}

#[tokio::test]
async fn incremental_policy_validation_and_pipeline_watermark_api_lifecycle() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>));

    let viewer_tok = create_and_login(&app, &store, "wm_viewer", Role::Viewer).await;
    let steward_tok = create_and_login(&app, &store, "wm_steward", Role::DataSteward).await;
    let approver_tok = create_and_login(&app, &store, "wm_approver", Role::Approver).await;
    let operator_tok = create_and_login(&app, &store, "wm_operator", Role::Operator).await;

    // 1. Register connection, snapshot, sink, and policy.
    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "claims-src",
            "kind": "postgres",
            "config": { "host": "db.internal", "port": 5432, "database": "claims" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let _snapshot = store
        .register_snapshot(
            conn_id,
            "snap-claims-v1".to_owned(),
            None,
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Claims".to_owned(),
                estimated_rows: Some(1000),
                estimated_bytes: Some(65536),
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

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "claims-ch",
            "kind": "clickhouse",
            "config": { "endpoint": "http://clickhouse.internal:8123", "database": "analytics" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (st, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "claims-incremental-policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": PolicyEnvironment::ProdAnalytics,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    // 2. Reject Incremental table missing incremental config.
    let missing_inc_def = PolicyDefinition {
        tables: vec![PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: "Claims".to_owned(),
            mode: TableMode::Incremental,
            incremental: None,
            entity_type: None,
            entity_key_column: None,
            columns: vec![
                PolicyColumnRule {
                    column: "claim_id".to_owned(),
                    action: ColumnAction::Keep,
                    classification: Some(ClassificationLabel::Public),
                    key_name: None,
                    transform_params: None,
                    comment: None,
                    preset_id: None,
                    entity_type: None,
                    fk_override: false,
                },
                PolicyColumnRule {
                    column: "updated_at".to_owned(),
                    action: ColumnAction::Keep,
                    classification: Some(ClassificationLabel::Public),
                    key_name: None,
                    transform_params: None,
                    comment: None,
                    preset_id: None,
                    entity_type: None,
                    fk_override: false,
                },
            ],
            rows: vec![],
        }],
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };
    let (st, err_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": missing_inc_def })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{err_body}");

    // 3. Reject Incremental table as FK subsetting target.
    let mut sub_inc_def = missing_inc_def.clone();
    sub_inc_def.tables[0].incremental = Some(PolicyIncrementalConfig {
        replication_method: Default::default(),
        watermark_column: "updated_at".to_owned(),
        write_strategy: IncrementalWriteStrategy::Upsert,
        lookback_seconds: Some(300),
        delete_mode: Default::default(),
    });
    sub_inc_def.subsetting = Some(PolicySubsettingConfig {
        targets: vec![PolicySubsetTarget {
            target_schema: "dbo".to_owned(),
            target_table: "Claims".to_owned(),
            sample_percent: 10.0,
            root_predicate: None,
        }],
        seed_ref: "seed-1".to_owned(),
        lookup_mode: Default::default(),
        out_of_subset_mode: Default::default(),
        cycle_break_edges: vec![],
        virtual_foreign_keys: vec![],
    });
    let (st, err_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": sub_inc_def })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{err_body}");

    // 4. Create valid Incremental policy version, submit, approve, and bind pipeline.
    let mut valid_def = sub_inc_def;
    valid_def.subsetting = None;
    let (st, ver) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": valid_def })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{ver}");
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "approved incremental claims" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&operator_tok),
        Some(json!({
            "name": "claims-inc-pipeline",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{pipe}");
    let pipeline_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("pipeline id");

    // 5. Initially empty watermark list, and 404 on specific table.
    let (st, list_empty) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}/watermarks"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_empty["items"].as_array().unwrap().len(), 0);

    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 6. Persist a committed watermark via store, then verify GET endpoints.
    store
        .upsert_pipeline_table_watermark(
            pipeline_id,
            "dbo",
            "Claims",
            "updated_at",
            "2026-04-12T18:40:12Z",
            "timestamp_microsecond",
            None,
            4281,
        )
        .await
        .expect("upsert watermark");

    let (st, list_one) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}/watermarks"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_one["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        list_one["items"][0]["watermark_value"],
        "2026-04-12T18:40:12Z"
    );
    assert_eq!(list_one["items"][0]["last_delta_rows"], 4281);

    let (st, one) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(one["watermark_column"], "updated_at");

    // 7. Viewer cannot reset watermark (403); Operator can reset without re-approving policy.
    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, reset_resp) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reset_resp}");
    assert_eq!(reset_resp["cleared"], true);

    // Subsequent GET returns 404.
    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Claims"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}
