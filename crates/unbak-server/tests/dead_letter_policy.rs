//! Integration tests for pipeline `dead_letter_policy` validation, run/partition rejection
//! aggregation, partial dead-letter preservation on threshold failure, and ComplianceReport output.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    ComplianceReport, DeadLetterMode, DeadLetterPolicy, LoginResponse, Pipeline, Role, Run,
    RunPartition, RunStatus,
};
use unbak_server::store::validate_dead_letter_policy;
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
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
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

struct TestFixture {
    app: Router,
    operator_tok: String,
    worker_tok: String,
    connection_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let app = build_router(AppState::new(store.clone()).with_events(events));

    let op_cred = format!("synth-op-{}!Aa1", Uuid::new_v4());
    let approver_cred = format!("synth-ap-{}!Aa1", Uuid::new_v4());
    let worker_cred = format!("synth-wk-{}!Aa1", Uuid::new_v4());

    let operator_tok = create_and_login(
        &app,
        &store,
        "dlq-operator",
        &op_cred,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "dlq-approver",
        &approver_cred,
        vec![Role::Approver],
    )
    .await;
    let worker_tok = create_and_login(
        &app,
        &store,
        "dlq-worker",
        &worker_cred,
        vec![Role::Operator],
    )
    .await;

    let (status, conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "dlq-src",
            "kind": "mssql-bak",
            "config": { "path": "clinical.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "conn: {conn}");
    let connection_id: Uuid = serde_json::from_value(conn["id"].clone()).expect("conn id");

    let (status, sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&operator_tok),
        Some(json!({
            "name": "dlq-sink",
            "kind": "postgres",
            "config": { "host": "localhost", "port": 5432, "database": "staging" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "sink: {sink}");
    let sink_id: Uuid = serde_json::from_value(sink["id"].clone()).expect("sink id");

    let (status, pol) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&operator_tok),
        Some(json!({
            "name": "clinical-dlq-policy",
            "description": "Policy for dead-letter tests",
            "connection_id": connection_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "policy: {pol}");
    let policy_id: Uuid = serde_json::from_value(pol["id"].clone()).expect("policy id");

    let (status, pv) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&operator_tok),
        Some(json!({
            "definition": {
                "tables": [
                    {
                        "schema_name": "dbo",
                        "table_name": "Encounters",
                        "columns": [
                            { "column": "id", "action": "keep", "classification": "public" }
                        ],
                        "row_rules": []
                    },
                    {
                        "schema_name": "dbo",
                        "table_name": "Patients",
                        "columns": [
                            { "column": "id", "action": "keep", "classification": "public" }
                        ],
                        "row_rules": []
                    }
                ]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pv: {pv}");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "approved for dead-letter tests" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    TestFixture {
        app,
        operator_tok,
        worker_tok,
        connection_id,
        sink_id,
        policy_id,
    }
}

#[test]
fn dead_letter_policy_validation_enforces_encryption_prefix_allowlist_and_bounds() {
    assert!(validate_dead_letter_policy(None).is_ok());
    assert!(validate_dead_letter_policy(Some(DeadLetterPolicy::default())).is_ok());

    let missing_prefix = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(500),
        uri_prefix: None,
        encryption_key_id: Some("dlq-kek".to_owned()),
        encryption_key_version: None,
        allowed_columns: Vec::new(),
    };
    assert!(validate_dead_letter_policy(Some(missing_prefix)).is_err());

    // ADR 0008: quarantine_continue MUST fail closed without encryption_key_id.
    let missing_encryption = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(500),
        uri_prefix: Some("s3://clinical-dlq-prod/unbak/run-8f4a".to_owned()),
        encryption_key_id: None,
        encryption_key_version: None,
        allowed_columns: Vec::new(),
    };
    assert!(validate_dead_letter_policy(Some(missing_encryption)).is_err());

    // Arbitrary file:/// URIs are rejected via the API.
    let file_scheme = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(500),
        uri_prefix: Some("file:///etc/shadow".to_owned()),
        encryption_key_id: Some("dlq-kek".to_owned()),
        encryption_key_version: None,
        allowed_columns: Vec::new(),
    };
    assert!(validate_dead_letter_policy(Some(file_scheme)).is_err());

    let bad_scheme = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(500),
        uri_prefix: Some("http://example.com/dlq".to_owned()),
        encryption_key_id: Some("dlq-kek".to_owned()),
        encryption_key_version: None,
        allowed_columns: Vec::new(),
    };
    assert!(validate_dead_letter_policy(Some(bad_scheme)).is_err());

    let traversal = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(500),
        uri_prefix: Some("s3://clinical-dlq-prod/../escape".to_owned()),
        encryption_key_id: Some("dlq-kek".to_owned()),
        encryption_key_version: None,
        allowed_columns: Vec::new(),
    };
    assert!(validate_dead_letter_policy(Some(traversal)).is_err());

    let reserved_col = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(500),
        uri_prefix: Some("s3://clinical-dlq-prod/unbak/run-8f4a".to_owned()),
        encryption_key_id: Some("dlq-kek".to_owned()),
        encryption_key_version: Some(3),
        allowed_columns: vec!["_unbak_error_reason".to_owned()],
    };
    assert!(validate_dead_letter_policy(Some(reserved_col)).is_err());

    let valid = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(500),
        uri_prefix: Some("s3://clinical-dlq-prod/unbak/run-8f4a".to_owned()),
        encryption_key_id: Some("dlq-kek".to_owned()),
        encryption_key_version: Some(3),
        allowed_columns: vec!["id".to_owned(), "encounter_id".to_owned(), "ID".to_owned()],
    };
    let normalized = validate_dead_letter_policy(Some(valid))
        .expect("valid policy")
        .expect("some");
    assert_eq!(normalized.allowed_columns, vec!["id", "encounter_id"]);
}

#[test]
fn sanitize_rejection_reasons_enforces_closed_codes_and_category_cap() {
    let mut raw = std::collections::BTreeMap::new();
    raw.insert("transform:invalid_type".to_owned(), 5);
    // Free-form error strings with unquoted PII must collapse to the closed fallback code.
    raw.insert(
        "failed for SSN 123-45-6789 email alice@example.invalid MRN-998877".to_owned(),
        3,
    );
    let clean = unbak_server::store::sanitize_rejection_reasons(&raw);
    assert_eq!(clean.get("transform:invalid_type"), Some(&5));
    assert_eq!(clean.get("data:malformed_record"), Some(&3));
    for key in clean.keys() {
        assert!(!key.contains("123-45-6789"));
        assert!(!key.contains("alice@example.invalid"));
        assert!(!key.contains("MRN-998877"));
    }

    // Exceeding MAX_REJECTION_REASON_CATEGORIES must strictly cap map length.
    let mut many = std::collections::BTreeMap::new();
    for i in 0..80 {
        many.insert(format!("stage_{i}:invalid_input"), 1);
    }
    let capped = unbak_server::store::sanitize_rejection_reasons(&many);
    assert!(
        capped.len() <= unbak_server::store::MAX_REJECTION_REASON_CATEGORIES,
        "len {} exceeded cap",
        capped.len()
    );
    assert_eq!(capped.values().sum::<u64>(), 80);

    // sanitize_dead_letter_artifacts must reject invalid/local schemes.
    let artifacts = vec![
        unbak_server::models::DeadLetterArtifact {
            uri: "file:///etc/passwd".to_owned(),
            row_count: 1,
            byte_size: 64,
            key_id: Some("dlq-kek".to_owned()),
            key_version: Some(1),
        },
        unbak_server::models::DeadLetterArtifact {
            uri: "http://evil.invalid/dlq.parquet.enc".to_owned(),
            row_count: 1,
            byte_size: 64,
            key_id: Some("dlq-kek".to_owned()),
            key_version: Some(1),
        },
        unbak_server::models::DeadLetterArtifact {
            uri: "s3://clinical-dlq-prod/unbak/part-01-attempt-1-chunk-0000.dlq.parquet.enc"
                .to_owned(),
            row_count: 2,
            byte_size: 512,
            key_id: Some("dlq-kek".to_owned()),
            key_version: Some(3),
        },
    ];
    let sanitized_artifacts = unbak_server::store::sanitize_dead_letter_artifacts(&artifacts);
    assert_eq!(sanitized_artifacts.len(), 1);
    assert!(sanitized_artifacts[0].uri.starts_with("s3://"));
}

#[tokio::test]
async fn complete_partition_and_commit_run_aggregate_dead_letter_metadata_into_compliance_report() {
    let fx = setup_fixture().await;

    // Creating a pipeline without dead_letter_policy defaults to fail_partition.
    let (status, default_pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "default-fail-partition-pipeline",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {default_pipe_body}");
    let default_pipe: Pipeline = serde_json::from_value(default_pipe_body).expect("pipeline");
    assert!(
        default_pipe
            .dead_letter_policy
            .as_ref()
            .is_none_or(|p| p.mode == DeadLetterMode::FailPartition)
    );

    // Creating a pipeline with quarantine_continue and governed prefix succeeds.
    let (status, pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "clinical-dlq-pipeline",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "destination_table_prefix": "dlq_",
            "dead_letter_policy": {
                "mode": "quarantine_continue",
                "max_rejected_rows_per_partition": 500,
                "uri_prefix": "s3://clinical-dlq-prod/unbak/run-8f4a",
                "encryption_key_id": "dlq-kek",
                "encryption_key_version": 3
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {pipe_body}");
    let pipeline: Pipeline = serde_json::from_value(pipe_body).expect("pipeline");
    assert_eq!(
        pipeline.dead_letter_policy.as_ref().map(|p| p.mode),
        Some(DeadLetterMode::QuarantineContinue)
    );

    let (status, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipeline.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "run: {run_body}");
    let run: Run = serde_json::from_value(run_body).expect("run");
    assert_eq!(
        run.dead_letter_policy.as_ref().map(|p| p.mode),
        Some(DeadLetterMode::QuarantineContinue)
    );
    assert_eq!(run.partitions.len(), 2);

    // Lease and complete partition 1 with 31 rejected rows.
    let (status, lease1) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.worker_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "lease1: {lease1}");
    let part1: RunPartition = serde_json::from_value(lease1["partition"].clone()).expect("part1");
    assert_eq!(
        part1.dead_letter_policy.as_ref().map(|p| p.mode),
        Some(DeadLetterMode::QuarantineContinue)
    );

    let (status, comp1) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/complete", part1.id),
        Some(&fx.worker_tok),
        Some(json!({
            "worker_id": "worker-1",
            "write_manifest": {
                "partition_id": part1.partition_id,
                "rows_in": 1031,
                "rows_out": 1000,
                "bytes_written": 65536,
                "artifact_ids": ["sink-part-1"],
                "rows_rejected": 31,
                "rejection_reasons": { "transform:invalid_date": 31 },
                "dead_letter_artifacts": [{
                    "uri": "s3://clinical-dlq-prod/unbak/run-8f4a/dbo.Encounters/part-02-dlq.parquet.enc",
                    "row_count": 31,
                    "byte_size": 4096,
                    "key_id": "dlq-kek",
                    "key_version": 3
                }]
            },
            "lineage_edges": [],
            "log_entries": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "comp1: {comp1}");

    // Lease and complete partition 2 with 11 rejected rows.
    let (status, lease2) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.worker_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "lease2: {lease2}");
    let part2: RunPartition = serde_json::from_value(lease2["partition"].clone()).expect("part2");

    let (status, comp2) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/complete", part2.id),
        Some(&fx.worker_tok),
        Some(json!({
            "worker_id": "worker-1",
            "write_manifest": {
                "partition_id": part2.partition_id,
                "rows_in": 511,
                "rows_out": 500,
                "bytes_written": 32768,
                "artifact_ids": ["sink-part-2"],
                "rows_rejected": 11,
                "rejection_reasons": { "transform:null_primary_key": 11 },
                "dead_letter_artifacts": [{
                    "uri": "s3://clinical-dlq-prod/unbak/run-8f4a/dbo.Patients/part-04-dlq.parquet.enc",
                    "row_count": 11,
                    "byte_size": 2048,
                    "key_id": "dlq-kek",
                    "key_version": 3
                }]
            },
            "lineage_edges": [],
            "log_entries": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "comp2: {comp2}");

    // Commit run and verify Run + ComplianceReport carry full dead-letter metadata.
    let (status, commit_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/runs/{}/commit", run.id),
        Some(&fx.operator_tok),
        Some(json!({ "commit_id": "commit-dlq-1", "leak_scan_passed": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "commit: {commit_body}");
    let committed: Run = serde_json::from_value(commit_body).expect("committed run");
    assert_eq!(committed.status, RunStatus::Committed);
    assert_eq!(committed.rows_rejected, 42);
    assert_eq!(
        committed.rejection_reasons.get("transform:invalid_date"),
        Some(&31)
    );
    assert_eq!(
        committed
            .rejection_reasons
            .get("transform:null_primary_key"),
        Some(&11)
    );
    let run_dlq_count: usize = committed
        .partitions
        .iter()
        .map(|p| p.dead_letter_artifacts.len())
        .sum();
    assert_eq!(run_dlq_count, 2);

    let (status, report_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}/compliance-report", run.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "report: {report_body}");
    let report: ComplianceReport = serde_json::from_value(report_body).expect("report");
    assert_eq!(report.rows_rejected, 42);
    assert_eq!(
        report.rejection_reasons.get("transform:invalid_date"),
        Some(&31)
    );
    assert_eq!(
        report.rejection_reasons.get("transform:null_primary_key"),
        Some(&11)
    );
    assert_eq!(report.dead_letter_artifacts.len(), 2);
}

#[tokio::test]
async fn fail_partition_preserves_partial_dead_letter_metadata_on_threshold_exceeded() {
    let fx = setup_fixture().await;

    let (status, pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "dlq-threshold-pipeline",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "dead_letter_policy": {
                "mode": "quarantine_continue",
                "max_rejected_rows_per_partition": 5,
                "uri_prefix": "s3://clinical-dlq-prod/unbak/run-threshold",
                "encryption_key_id": "dlq-kek",
                "encryption_key_version": 3
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pipe: {pipe_body}");
    let pipeline: Pipeline = serde_json::from_value(pipe_body).expect("pipeline");

    let (status, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipeline.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "run: {run_body}");
    let run: Run = serde_json::from_value(run_body).expect("run");

    let (status, lease) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.worker_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "lease: {lease}");
    let part: RunPartition = serde_json::from_value(lease["partition"].clone()).expect("part");

    let (status, failed_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", part.id),
        Some(&fx.worker_tok),
        Some(json!({
            "worker_id": "worker-1",
            "error_kind": "data",
            "error_detail": "partition exceeded dead-letter threshold (6 > 5)",
            "retryable": false,
            "failure_origin": "policy",
            "error_category": "data",
            "rows_rejected": 6,
            "rejection_reasons": { "validate_email:invalid_input": 6 },
            "dead_letter_artifacts": [{
                "uri": "s3://clinical-dlq-prod/unbak/run-threshold/part-01-dlq.parquet.enc",
                "row_count": 6,
                "byte_size": 1024,
                "key_id": "dlq-kek",
                "key_version": 3
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "fail: {failed_body}");
    let failed: RunPartition = serde_json::from_value(failed_body).expect("failed part");
    assert_eq!(failed.rows_rejected, 6);
    assert_eq!(failed.dead_letter_artifacts.len(), 1);

    let (status, updated_run_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}", run.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get run: {updated_run_body}");
    let updated_run: Run = serde_json::from_value(updated_run_body).expect("updated run");
    assert_eq!(updated_run.rows_rejected, 6);
    let failed_dlq_count: usize = updated_run
        .partitions
        .iter()
        .map(|p| p.dead_letter_artifacts.len())
        .sum();
    assert_eq!(failed_dlq_count, 1);
    assert_eq!(
        updated_run
            .rejection_reasons
            .get("validate_email:invalid_input"),
        Some(&6)
    );
}

#[tokio::test]
async fn retry_then_complete_reconciles_run_rejection_counts_without_double_counting() {
    let fx = setup_fixture().await;

    let (status, pipe_body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(json!({
            "name": "dlq-retry-reconcile-pipeline",
            "connection_id": fx.connection_id,
            "sink_id": fx.sink_id,
            "policy_id": fx.policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "retry_initial_delay_secs": 1,
            "retry_max_delay_secs": 1,
            "dead_letter_policy": {
                "mode": "quarantine_continue",
                "max_rejected_rows_per_partition": 500,
                "uri_prefix": "s3://clinical-dlq-prod/unbak/run-retry",
                "encryption_key_id": "dlq-kek",
                "encryption_key_version": 3
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pipe: {pipe_body}");
    let pipeline: Pipeline = serde_json::from_value(pipe_body).expect("pipeline");

    let (status, run_body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/runs", pipeline.id),
        Some(&fx.operator_tok),
        Some(json!({ "partition_count": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "run: {run_body}");
    let run: Run = serde_json::from_value(run_body).expect("run");

    // Attempt 1: lease, fail retryably with 4 rejected rows.
    let (status, lease1) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.worker_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "lease1: {lease1}");
    let part: RunPartition = serde_json::from_value(lease1["partition"].clone()).expect("part");

    let (status, fail1) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/fail", part.id),
        Some(&fx.worker_tok),
        Some(json!({
            "worker_id": "worker-1",
            "error_kind": "transient",
            "error_detail": "sink timeout",
            "retryable": true,
            "rows_rejected": 4,
            "rejection_reasons": { "validate_email:invalid_input": 4 },
            "dead_letter_artifacts": [{
                "uri": "s3://clinical-dlq-prod/unbak/run-retry/part-01-attempt-1-chunk-0000.dlq.parquet.enc",
                "row_count": 4,
                "byte_size": 512,
                "key_id": "dlq-kek",
                "key_version": 3
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "fail1: {fail1}");

    // Wait past the 1s retry backoff before re-leasing attempt 2.
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;

    // Attempt 2: re-lease and complete with 2 rejected rows (must replace 4 -> 2, NOT sum to 6).
    let (status, lease2) = send_json(
        &fx.app,
        Method::POST,
        "/api/worker/lease",
        Some(&fx.worker_tok),
        Some(json!({ "worker_id": "worker-1", "run_id": run.id, "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "lease2: {lease2}");
    let part_retry: RunPartition =
        serde_json::from_value(lease2["partition"].clone()).expect("part_retry");
    assert_eq!(part_retry.id, part.id);

    let (status, comp) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/worker/partitions/{}/complete", part_retry.id),
        Some(&fx.worker_tok),
        Some(json!({
            "worker_id": "worker-1",
            "write_manifest": {
                "partition_id": part_retry.partition_id,
                "rows_in": 100,
                "rows_out": 98,
                "bytes_written": 4096,
                "artifact_ids": ["sink-part-retry"],
                "rows_rejected": 2,
                "rejection_reasons": { "validate_email:invalid_input": 2 },
                "dead_letter_artifacts": [{
                    "uri": "s3://clinical-dlq-prod/unbak/run-retry/part-01-attempt-2-chunk-0000.dlq.parquet.enc",
                    "row_count": 2,
                    "byte_size": 256,
                    "key_id": "dlq-kek",
                    "key_version": 3
                }]
            },
            "lineage_edges": [],
            "log_entries": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "comp: {comp}");

    let (status, updated_run_body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/runs/{}", run.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get run: {updated_run_body}");
    let updated_run: Run = serde_json::from_value(updated_run_body).expect("updated run");
    assert_eq!(
        updated_run.rows_rejected, 2,
        "retry completion must reconcile previous attempt rejected count (2, not 4+2=6)"
    );
    assert_eq!(
        updated_run
            .rejection_reasons
            .get("validate_email:invalid_input"),
        Some(&2),
        "retry completion must reconcile previous attempt reason counts (2, not 4+2=6)"
    );
}
