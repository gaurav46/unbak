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

#[tokio::test]
async fn put_watermark_override_permissions_validation_canonicalization_and_audit() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>));

    let viewer_tok = create_and_login(&app, &store, "wm_put_viewer", Role::Viewer).await;
    let steward_tok = create_and_login(&app, &store, "wm_put_steward", Role::DataSteward).await;
    let approver_tok = create_and_login(&app, &store, "wm_put_approver", Role::Approver).await;
    let operator_tok = create_and_login(&app, &store, "wm_put_operator", Role::Operator).await;
    let admin_tok = create_and_login(&app, &store, "wm_put_admin", Role::Admin).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "encounters-src",
            "kind": "postgres",
            "config": { "host": "db.internal", "port": 5432, "database": "clinical" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let _snapshot = store
        .register_snapshot(
            conn_id,
            "snap-encounters-v1".to_owned(),
            None,
            None,
            vec![
                CatalogTableDto {
                    id: Uuid::new_v4(),
                    schema_name: "dbo".to_owned(),
                    table_name: "Encounters".to_owned(),
                    estimated_rows: Some(1000),
                    estimated_bytes: Some(65536),
                    primary_key: vec!["encounter_id".to_owned()],
                    foreign_keys: vec![],
                    description: None,
                    columns: vec![
                        CatalogColumnDto {
                            id: Uuid::new_v4(),
                            ordinal: 0,
                            name: "encounter_id".to_owned(),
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
                            name: "admit_date".to_owned(),
                            logical_type: "timestamp_microsecond".to_owned(),
                            native_type: "datetime2".to_owned(),
                            nullable: false,
                            is_primary_key: false,
                            unsupported_reason: None,
                            classification_label: Some("phi.quasi".to_owned()),
                            description: None,
                        },
                    ],
                },
                CatalogTableDto {
                    id: Uuid::new_v4(),
                    schema_name: "dbo".to_owned(),
                    table_name: "SequenceLog".to_owned(),
                    estimated_rows: Some(500),
                    estimated_bytes: Some(16384),
                    primary_key: vec!["seq_id".to_owned()],
                    foreign_keys: vec![],
                    description: None,
                    columns: vec![CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 0,
                        name: "seq_id".to_owned(),
                        logical_type: "int64".to_owned(),
                        native_type: "bigint".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    }],
                },
                CatalogTableDto {
                    id: Uuid::new_v4(),
                    schema_name: "dbo".to_owned(),
                    table_name: "DailyRollups".to_owned(),
                    estimated_rows: Some(365),
                    estimated_bytes: Some(8192),
                    primary_key: vec!["rollup_date".to_owned()],
                    foreign_keys: vec![],
                    description: None,
                    columns: vec![CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 0,
                        name: "rollup_date".to_owned(),
                        logical_type: "date32".to_owned(),
                        native_type: "date".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    }],
                },
                CatalogTableDto {
                    id: Uuid::new_v4(),
                    schema_name: "dbo".to_owned(),
                    table_name: "StaticLookup".to_owned(),
                    estimated_rows: Some(25),
                    estimated_bytes: Some(2048),
                    primary_key: vec!["code_id".to_owned()],
                    foreign_keys: vec![],
                    description: None,
                    columns: vec![CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 0,
                        name: "code_id".to_owned(),
                        logical_type: "int64".to_owned(),
                        native_type: "bigint".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    }],
                },
            ],
        )
        .await
        .expect("register snapshot");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "encounters-ch",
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
            "name": "encounters-incremental-policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": PolicyEnvironment::ProdAnalytics,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    let keep_col = |name: &str, label: ClassificationLabel| PolicyColumnRule {
        column: name.to_owned(),
        output_name: None,
        action: ColumnAction::Keep,
        classification: Some(label),
        key_name: None,
        transform_params: None,
        comment: None,
        preset_id: None,
        entity_type: None,
        fk_override: false,
        locked_for_children: false,
    };

    let def = PolicyDefinition {
        tables: vec![
            PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Encounters".to_owned(),
                mode: TableMode::Incremental,
                incremental: Some(PolicyIncrementalConfig {
                    replication_method: Default::default(),
                    watermark_column: "admit_date".to_owned(),
                    write_strategy: IncrementalWriteStrategy::Upsert,
                    lookback_seconds: Some(300),
                    delete_mode: Default::default(),
                }),
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    keep_col("encounter_id", ClassificationLabel::Public),
                    keep_col("admit_date", ClassificationLabel::PhiQuasi),
                ],
                rows: vec![],
                where_filter: None,
            },
            PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "SequenceLog".to_owned(),
                mode: TableMode::Incremental,
                incremental: Some(PolicyIncrementalConfig {
                    replication_method: Default::default(),
                    watermark_column: "seq_id".to_owned(),
                    write_strategy: IncrementalWriteStrategy::Upsert,
                    lookback_seconds: Some(0),
                    delete_mode: Default::default(),
                }),
                entity_type: None,
                entity_key_column: None,
                columns: vec![keep_col("seq_id", ClassificationLabel::Public)],
                rows: vec![],
                where_filter: None,
            },
            PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "DailyRollups".to_owned(),
                mode: TableMode::Incremental,
                incremental: Some(PolicyIncrementalConfig {
                    replication_method: Default::default(),
                    watermark_column: "rollup_date".to_owned(),
                    write_strategy: IncrementalWriteStrategy::Upsert,
                    lookback_seconds: Some(0),
                    delete_mode: Default::default(),
                }),
                entity_type: None,
                entity_key_column: None,
                columns: vec![keep_col("rollup_date", ClassificationLabel::Public)],
                rows: vec![],
                where_filter: None,
            },
            PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "StaticLookup".to_owned(),
                mode: TableMode::default(),
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![keep_col("code_id", ClassificationLabel::Public)],
                rows: vec![],
                where_filter: None,
            },
        ],
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
    };

    let (st, ver) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": def })),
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
        Some(json!({ "comment": "approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&operator_tok),
        Some(json!({
            "name": "encounters-inc-pipeline",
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

    // 1. Viewer lacks pipelines:manage -> 403 Forbidden.
    let (st, _) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Encounters"),
        Some(&viewer_tok),
        Some(json!({ "watermark_value": "2026-12-25T00:00:00Z" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Operator can set an initial cursor when no prior TableWatermark row exists.
    let (st, created) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Encounters"),
        Some(&operator_tok),
        Some(json!({
            "watermark_value": "2026-12-26 18:40:00",
            "reason": "Seed initial watermark"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    assert_eq!(created["watermark_column"], "admit_date");
    assert_eq!(created["watermark_type"], "timestamp_microsecond");
    assert_eq!(created["watermark_value"], "2026-12-26T18:40:00Z");
    assert_eq!(created["last_delta_rows"], 0);

    // 3. Operator can rewind an existing cursor and canonicalize offset timestamp to UTC.
    let (st, rewound) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Encounters"),
        Some(&operator_tok),
        Some(json!({
            "watermark_value": "2026-12-25T05:00:00+05:00",
            "reason": "Backfill corrected encounter records from Dec 25"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rewound}");
    assert_eq!(rewound["watermark_value"], "2026-12-25T00:00:00Z");

    // 4. Integer and date32 watermarks parse & canonicalize; malformed values return HTTP 400.
    let (st, seq_wm) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/SequenceLog"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "  0042  " })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{seq_wm}");
    assert_eq!(seq_wm["watermark_value"], "42");
    assert_eq!(seq_wm["watermark_type"], "int64");

    let (st, bad_int) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/SequenceLog"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "not-an-integer" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{bad_int}");

    let (st, date_wm) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/DailyRollups"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "2026-12-25" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{date_wm}");
    assert_eq!(date_wm["watermark_value"], "2026-12-25");

    let (st, bad_date) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/DailyRollups"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "2026-13-45" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{bad_date}");

    let (st, bad_ts) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Encounters"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "yesterday" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{bad_ts}");

    let (st, empty_val) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Encounters"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "   " })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{empty_val}");

    // 5. Reject non-incremental table mode with HTTP 400.
    let (st, non_inc) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/StaticLookup"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "10" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{non_inc}");

    // 6. Reject unknown JSON fields (deny_unknown_fields).
    let (st, unknown_field) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/dbo/Encounters"),
        Some(&operator_tok),
        Some(json!({
            "watermark_value": "2026-12-25T00:00:00Z",
            "unexpected": true
        })),
    )
    .await;
    assert!(
        st == StatusCode::BAD_REQUEST || st == StatusCode::UNPROCESSABLE_ENTITY,
        "expected 400/422 for unknown field, got {st}: {unknown_field}"
    );

    // 7. Verify audit log records `pipeline.watermark_updated` with previous, new, and reason.
    let (st, audit_resp) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=pipeline.watermark_updated",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{audit_resp}");
    let entries = audit_resp["entries"].as_array().expect("audit entries");
    let rewind_entry = entries
        .iter()
        .find(|e| {
            e["metadata"]["schema_name"] == "dbo"
                && e["metadata"]["table_name"] == "Encounters"
                && e["metadata"]["new_watermark"] == "2026-12-25T00:00:00Z"
        })
        .expect("rewind audit entry");
    assert_eq!(
        rewind_entry["metadata"]["previous_watermark"],
        "2026-12-26T18:40:00Z"
    );
    assert_eq!(
        rewind_entry["metadata"]["reason"],
        "Backfill corrected encounter records from Dec 25"
    );
}

#[tokio::test]
async fn postgres_wal_watermark_preserves_connection_slot_and_publication() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>));

    let viewer_tok = create_and_login(&app, &store, "wal_viewer", Role::Viewer).await;
    let steward_tok = create_and_login(&app, &store, "wal_steward", Role::DataSteward).await;
    let approver_tok = create_and_login(&app, &store, "wal_approver", Role::Approver).await;
    let operator_tok = create_and_login(&app, &store, "wal_operator", Role::Operator).await;

    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "orders-pg-wal",
            "kind": "postgres",
            "config": {
                "host": "pg.synthetic.example",
                "port": 5432,
                "database": "orders",
                "replication_slot": "prod_orders_slot",
                "publication_name": "unbak_orders_pub"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    store
        .register_snapshot(
            conn_id,
            "snap-orders-v1".to_owned(),
            None,
            None,
            vec![CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "public".to_owned(),
                table_name: "orders".to_owned(),
                estimated_rows: Some(1000),
                estimated_bytes: Some(65536),
                primary_key: vec!["order_id".to_owned()],
                foreign_keys: vec![],
                description: None,
                columns: vec![
                    CatalogColumnDto {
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
                    },
                    CatalogColumnDto {
                        id: Uuid::new_v4(),
                        ordinal: 1,
                        name: "updated_at".to_owned(),
                        logical_type: "timestamp_microsecond".to_owned(),
                        native_type: "timestamptz".to_owned(),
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
            "name": "orders-ch",
            "kind": "clickhouse",
            "config": { "endpoint": "http://clickhouse.synthetic.example:8123", "database": "analytics" }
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
            "name": "orders-wal-policy",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": PolicyEnvironment::ProdAnalytics,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    let def = PolicyDefinition {
        tables: vec![PolicyTableRule {
            schema_name: "public".to_owned(),
            table_name: "orders".to_owned(),
            mode: TableMode::Incremental,
            incremental: Some(PolicyIncrementalConfig {
                replication_method: Default::default(),
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: Some(300),
                delete_mode: Default::default(),
            }),
            entity_type: None,
            entity_key_column: None,
            columns: vec![
                PolicyColumnRule {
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

    let (st, ver) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": def })),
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
        Some(json!({ "comment": "approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipe) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&operator_tok),
        Some(json!({
            "name": "orders-wal-pipe",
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

    let upserted = store
        .upsert_pipeline_table_watermark(
            pipeline_id,
            "public",
            "orders",
            "_lsn",
            "0/1A4F820",
            "pg_wal_lsn",
            None,
            420,
        )
        .await
        .expect("upsert wal watermark");
    assert_eq!(
        upserted.replication_slot.as_deref(),
        Some("prod_orders_slot")
    );
    assert_eq!(
        upserted.publication_name.as_deref(),
        Some("unbak_orders_pub")
    );
    assert_eq!(upserted.committed_lsn.as_deref(), Some("0/1A4F820"));

    let (st, fetched) = send_json(
        &app,
        Method::GET,
        &format!("/api/pipelines/{pipeline_id}/watermarks/public/orders"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{fetched}");
    assert_eq!(fetched["replication_slot"], "prod_orders_slot");
    assert_eq!(fetched["publication_name"], "unbak_orders_pub");

    // Manual PUT watermark update also preserves the connection's slot and publication.
    let (st, updated) = send_json(
        &app,
        Method::PUT,
        &format!("/api/pipelines/{pipeline_id}/watermarks/public/orders"),
        Some(&operator_tok),
        Some(json!({ "watermark_value": "2026-12-26T18:40:00Z" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{updated}");
    assert_eq!(updated["replication_slot"], "prod_orders_slot");
    assert_eq!(updated["publication_name"], "unbak_orders_pub");
}
