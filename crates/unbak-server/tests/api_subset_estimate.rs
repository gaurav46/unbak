//! API integration tests for server-side subset estimation and catalog-aware pipeline dry-runs:
//! - `POST /api/policies/{id}/subset-estimate` enforces `Permission::CatalogRead`, stays stateless,
//!   and computes catalog-heuristic and run-calibrated row/byte estimates across all roles.
//! - Active `root_predicate` and missing catalog stats emit explicit caveats and exclude unknown
//!   tables from false zero totals.
//! - `POST /api/pipelines/{id}/dry-run` returns catalog-derived `estimated_rows`, `estimated_bytes`,
//!   `provenance`, and `caveats` matching `POST /api/policies/{id}/subset-estimate` for policies
//!   with and without subsetting enabled.

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    CatalogColumnDto, CatalogFkDto, CatalogTableDto, DryRunResponse, LoginResponse,
    PolicySubsetEstimateResponse, Role, SubsetEstimateProvenance, SubsetEstimateRole,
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
    roles: Vec<Role>,
) -> String {
    let password = format!("se-{}", Uuid::new_v4());
    let pw = secret_string(&password);
    let hash = hash_password_async(pw).await.expect("hash password");
    let is_worker = roles.contains(&Role::Operator);
    let user = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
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
    let (st, val) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "login failed: {val}");
    let login: LoginResponse = serde_json::from_value(val).expect("login response");
    login.access_token
}

fn col(name: &str, logical_type: &str, is_pk: bool, ordinal: u32) -> CatalogColumnDto {
    CatalogColumnDto {
        id: Uuid::new_v4(),
        name: name.to_owned(),
        logical_type: logical_type.to_owned(),
        native_type: logical_type.to_owned(),
        nullable: !is_pk,
        is_primary_key: is_pk,
        ordinal,
        unsupported_reason: None,
        description: None,
        classification_label: None,
    }
}

fn catalog_tables(
    encounters_rows: Option<u64>,
    encounters_bytes: Option<u64>,
) -> Vec<CatalogTableDto> {
    vec![
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            primary_key: vec!["patient_id".to_owned()],
            estimated_rows: Some(500_000),
            estimated_bytes: Some(380_000_000),
            description: None,
            columns: vec![
                col("patient_id", "int64", true, 1),
                col("region_code", "string", false, 2),
            ],
            foreign_keys: vec![CatalogFkDto {
                constraint_name: "FK_Patients_Regions".to_owned(),
                columns: vec!["region_code".to_owned()],
                referenced_schema: "dbo".to_owned(),
                referenced_table: "Regions".to_owned(),
                referenced_columns: vec!["region_code".to_owned()],
            }],
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Encounters".to_owned(),
            primary_key: vec!["encounter_id".to_owned()],
            estimated_rows: encounters_rows,
            estimated_bytes: encounters_bytes,
            description: None,
            columns: vec![
                col("encounter_id", "int64", true, 1),
                col("patient_id", "int64", false, 2),
            ],
            foreign_keys: vec![CatalogFkDto {
                constraint_name: "FK_Encounters_Patients".to_owned(),
                columns: vec!["patient_id".to_owned()],
                referenced_schema: "dbo".to_owned(),
                referenced_table: "Patients".to_owned(),
                referenced_columns: vec!["patient_id".to_owned()],
            }],
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Regions".to_owned(),
            primary_key: vec!["region_code".to_owned()],
            estimated_rows: Some(100),
            estimated_bytes: Some(10_000),
            description: None,
            columns: vec![col("region_code", "string", true, 1)],
            foreign_keys: Vec::new(),
        },
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "FeatureKeys".to_owned(),
            primary_key: vec!["key_id".to_owned()],
            estimated_rows: Some(100_000),
            estimated_bytes: Some(80_000_000),
            description: None,
            columns: vec![col("key_id", "int64", true, 1)],
            foreign_keys: Vec::new(),
        },
    ]
}

#[tokio::test]
async fn subset_estimate_rbac_stateless_and_dry_run_parity() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone()).with_login_concurrency_limit(4);
    let app = build_router(state);

    let viewer_tok = create_and_login(&app, &store, "se_viewer", vec![Role::Viewer]).await;
    let steward_tok = create_and_login(&app, &store, "se_steward", vec![Role::DataSteward]).await;
    let approver_tok = create_and_login(&app, &store, "se_approver", vec![Role::Approver]).await;
    let operator_tok = create_and_login(&app, &store, "se_operator", vec![Role::Operator]).await;

    // Create connection, snapshot, and sink.
    let (st, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "clinical-bak",
            "kind": "mssql-bak",
            "config": { "path": "clinical.bak" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create conn: {conn}");
    let conn_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let snap = store
        .register_snapshot(
            conn_id,
            "clinical.bak".to_owned(),
            Some("ClinicalDW".to_owned()),
            Some("100:1".to_owned()),
            catalog_tables(Some(1_850_000), Some(1_380_000_000)),
        )
        .await
        .expect("record snapshot");

    let (st, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "staging-ch",
            "kind": "clickhouse",
            "config": { "url": "https://clickhouse.example.com:8443", "database": "staging" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    // Create policy with 10% subsetting on dbo.Patients.
    let (st, policy) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&steward_tok),
        Some(json!({
            "name": "clinical-lower-env",
            "description": "10% staging subset",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create policy: {policy}");
    let policy_id: Uuid = serde_json::from_value(policy["id"].clone()).expect("policy id");

    let subset_definition = json!({
        "tables": [
            {
                "schema_name": "dbo",
                "table_name": "Patients",
                "mode": "de_identify",
                "columns": [
                    { "column": "patient_id", "action": "keep", "classification": "public" },
                    { "column": "region_code", "action": "keep", "classification": "public" }
                ],
                "rows": []
            },
            {
                "schema_name": "dbo",
                "table_name": "Encounters",
                "mode": "de_identify",
                "columns": [
                    { "column": "encounter_id", "action": "keep", "classification": "public" },
                    { "column": "patient_id", "action": "keep", "classification": "public" }
                ],
                "rows": []
            },
            {
                "schema_name": "dbo",
                "table_name": "FeatureKeys",
                "mode": "de_identify",
                "columns": [
                    { "column": "key_id", "action": "keep", "classification": "public" }
                ],
                "rows": []
            }
        ],
        "subsetting": {
            "target_schema": "dbo",
            "target_table": "Patients",
            "sample_percent": 10,
            "root_predicate": null,
            "seed_ref": "lower-env-seed-v1",
            "lookup_mode": "full",
            "cycle_break_edges": [],
            "virtual_foreign_keys": []
        }
    });

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&steward_tok),
        Some(json!({ "definition": subset_definition })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Unauthenticated -> 401.
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/subset-estimate"),
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Viewer (`catalog:read`) succeeds and stays stateless.
    let (st, est_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/subset-estimate"),
        Some(&viewer_tok),
        Some(json!({ "snapshot_id": snap.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "subset-estimate failed: {est_val}");
    let est: PolicySubsetEstimateResponse = serde_json::from_value(est_val).expect("parse est");
    assert_eq!(est.provenance, SubsetEstimateProvenance::CatalogHeuristic);
    assert!(est.subsetting_enabled);
    assert_eq!(est.total_source_rows, Some(2_450_000));
    assert_eq!(est.total_estimated_output_rows, Some(335_000));
    assert_eq!(est.total_source_bytes, Some(1_840_000_000));
    assert_eq!(est.total_estimated_output_bytes, Some(256_000_000));
    assert_eq!(est.wave_count, 2);

    // Draft subsetting override with root_predicate emits caveat and does NOT mutate policy versions.
    let (st, draft_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/subset-estimate"),
        Some(&steward_tok),
        Some(json!({
            "snapshot_id": snap.id,
            "subsetting": {
                "target_schema": "dbo",
                "target_table": "Patients",
                "sample_percent": 20,
                "root_predicate": "region_code = 'US'",
                "seed_ref": "lower-env-seed-v1",
                "lookup_mode": "full",
                "cycle_break_edges": [],
                "virtual_foreign_keys": []
            }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "draft subset-estimate failed: {draft_val}"
    );
    let draft_est: PolicySubsetEstimateResponse =
        serde_json::from_value(draft_val).expect("parse draft est");
    assert!(
        draft_est
            .caveats
            .iter()
            .any(|c| c.contains("Root filter predicate")),
        "expected root_predicate caveat: {:?}",
        draft_est.caveats
    );
    assert_eq!(draft_est.total_estimated_output_rows, Some(570_000));

    // Draft subsetting override with out_of_subset_mode = "truncate" zeroes unconnected tables.
    let (st, trunc_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/subset-estimate"),
        Some(&steward_tok),
        Some(json!({
            "snapshot_id": snap.id,
            "subsetting": {
                "targets": [{
                    "target_schema": "dbo",
                    "target_table": "Patients",
                    "sample_percent": 10
                }],
                "seed_ref": "lower-env-seed-v1",
                "lookup_mode": "full",
                "out_of_subset_mode": "truncate",
                "cycle_break_edges": [],
                "virtual_foreign_keys": []
            }
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "truncate out-of-subset estimate failed: {trunc_val}"
    );
    let trunc_est: PolicySubsetEstimateResponse =
        serde_json::from_value(trunc_val).expect("parse trunc est");
    let feature_keys = trunc_est
        .tables
        .iter()
        .find(|t| t.table_ref == "dbo.FeatureKeys")
        .expect("FeatureKeys table");
    assert_eq!(
        feature_keys.role,
        unbak_server::models::SubsetEstimateRole::Truncate
    );
    assert_eq!(feature_keys.estimated_output_rows, Some(0));
    assert_eq!(feature_keys.estimated_output_bytes, Some(0));

    // Verify policy still has only version 1 (stateless guarantee).
    let (st, versions_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(versions_after.as_array().expect("versions").len(), 1);

    // Submit & approve v1, create pipeline, and verify dry-run matches subset-estimate.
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
            "name": "staging-subset-pipe",
            "connection_id": conn_id,
            "sink_id": sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "lake"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create pipeline: {pipe}");
    let pipe_id: Uuid = serde_json::from_value(pipe["id"].clone()).expect("pipe id");

    let (st, dry_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/dry-run"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "dry-run failed: {dry_val}");
    let dry: DryRunResponse = serde_json::from_value(dry_val).expect("parse dry-run");
    assert_eq!(Some(dry.estimated_rows), est.total_estimated_output_rows);
    assert_eq!(Some(dry.estimated_bytes), est.total_estimated_output_bytes);
    assert_eq!(dry.provenance, SubsetEstimateProvenance::CatalogHeuristic);

    // Execute and commit a run with calibrated downstream retention (20% on Encounters).
    let (st, run_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/runs"),
        Some(&operator_tok),
        Some(json!({ "snapshot_id": snap.id, "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "start run: {run_val}");
    let run_id: Uuid = serde_json::from_value(run_val["id"].clone()).expect("run id");
    let parts = run_val["partitions"].as_array().expect("partitions");
    for _ in 0..parts.len() {
        let (st, leased) = send_json(
            &app,
            Method::POST,
            "/api/worker/lease",
            Some(&operator_tok),
            Some(json!({ "worker_id": "worker-1", "lease_secs": 60 })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "lease: {leased}");
        let pid = leased["partition"]["id"].as_str().expect("part id");
        let part_hex = leased["partition"]["partition_id"]
            .as_str()
            .expect("part hex");
        let tbl_name = leased["partition"]["table_name"]
            .as_str()
            .expect("table name");
        let (rows_in, rows_out, bytes_written) = match tbl_name {
            "Encounters" => (1_850_000_u64, 370_000_u64, 276_000_000_u64), // 20% observed
            "Patients" => (500_000_u64, 50_000_u64, 38_000_000_u64),
            _ => (100_000_u64, 100_000_u64, 80_000_000_u64),
        };
        let (st, _) = send_json(
            &app,
            Method::POST,
            &format!("/api/worker/partitions/{pid}/complete"),
            Some(&operator_tok),
            Some(json!({
                "worker_id": "worker-1",
                "write_manifest": {
                    "partition_id": part_hex,
                    "rows_in": rows_in,
                    "rows_out": rows_out,
                    "bytes_written": bytes_written,
                    "artifact_ids": ["art-1"]
                }
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/runs/{run_id}/commit"),
        Some(&operator_tok),
        Some(json!({ "commit_id": "commit-cal-1", "leak_scan_passed": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Now both subset-estimate AND dry-run must be run_calibrated and match each other!
    let (st, cal_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/subset-estimate"),
        Some(&viewer_tok),
        Some(json!({ "snapshot_id": snap.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cal_est: PolicySubsetEstimateResponse = serde_json::from_value(cal_val).expect("cal est");
    assert_eq!(cal_est.provenance, SubsetEstimateProvenance::RunCalibrated);
    assert_eq!(cal_est.calibrated_run_id, Some(run_id));
    let enc = cal_est
        .tables
        .iter()
        .find(|t| t.table_ref == "dbo.Encounters")
        .expect("encounters");
    assert_eq!(enc.role, SubsetEstimateRole::Downstream);
    assert!(enc.calibrated);
    assert_eq!(enc.estimated_output_rows, Some(370_000));

    let (st, cal_dry_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipe_id}/dry-run"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cal_dry: DryRunResponse = serde_json::from_value(cal_dry_val).expect("cal dry");
    assert_eq!(cal_dry.provenance, SubsetEstimateProvenance::RunCalibrated);
    assert_eq!(
        Some(cal_dry.estimated_rows),
        cal_est.total_estimated_output_rows
    );
    assert_eq!(
        Some(cal_dry.estimated_bytes),
        cal_est.total_estimated_output_bytes
    );

    // Record a newer snapshot with missing stats on Encounters -> partial coverage warning,
    // and Encounters must be excluded rather than counted as 0.
    let snap2 = store
        .register_snapshot(
            conn_id,
            "clinical_partial.bak".to_owned(),
            Some("ClinicalDW".to_owned()),
            Some("101:1".to_owned()),
            catalog_tables(None, None),
        )
        .await
        .expect("record partial snapshot");
    let (st, partial_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/subset-estimate"),
        Some(&viewer_tok),
        Some(json!({ "snapshot_id": snap2.id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let partial: PolicySubsetEstimateResponse =
        serde_json::from_value(partial_val).expect("partial est");
    assert_eq!(partial.tables_with_missing_stats, 1);
    assert_eq!(partial.total_source_rows, Some(600_000));
    assert!(
        partial
            .caveats
            .iter()
            .any(|c| c.contains("Partial catalog coverage"))
    );
}
