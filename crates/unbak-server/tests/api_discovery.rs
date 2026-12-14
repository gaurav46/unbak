//! Integration tests for the worker-driven asynchronous snapshot discovery queue API:
//! RBAC enforcement (`connections:manage` and `runs:execute`), HTTP 202 enqueue, lease/complete/fail
//! lifecycle, snapshot + masked classification registration, and audit log integrity.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditVerifyResponse, CatalogColumnDto, CatalogResponse, CatalogTableDto, ClassificationLabel,
    ClassificationSuggestion, CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse,
    DiscoveryJob, DiscoveryJobStatus, LeaseDiscoveryJobResponse, LoginResponse,
    ReportedClassificationSuggestion, Role, SourceSnapshot,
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
    password: &str,
    roles: Vec<Role>,
) -> String {
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash password");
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
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

#[tokio::test]
async fn discovery_queue_enforces_rbac_registers_snapshot_and_masked_suggestions_and_audits() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.disc",
        "SyntheticPass!1234",
        vec![Role::Viewer],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.disc",
        "SyntheticPass!1234",
        vec![Role::Operator],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.disc",
        "SyntheticPass!1234",
        vec![Role::DataSteward],
    )
    .await;
    let admin_tok = create_and_login(
        &app,
        &store,
        "admin.disc",
        "SyntheticPass!1234",
        vec![Role::Admin],
    )
    .await;

    // Register source connection `first-run-bak`.
    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "first-run-bak",
            "kind": "mssql-bak",
            "config": { "uri": "synthetic/demo.bak" },
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");

    // Viewer without `connections:manage` receives HTTP 403 on POST /discover.
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Operator with `connections:manage` enqueues a discovery job and receives HTTP 202.
    let (status, job_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job: DiscoveryJob = serde_json::from_value(job_val).expect("discovery job");
    assert_eq!(job.connection_id, conn_id);
    assert_eq!(job.status, DiscoveryJobStatus::Pending);

    // Enqueuing a second active scan for the same connection is rejected with HTTP 409 Conflict.
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Viewer can read discovery job status (`catalog:read`).
    let (status, jobs_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/connections/{conn_id}/discovery-jobs"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let jobs: Vec<DiscoveryJob> = serde_json::from_value(jobs_val).expect("jobs list");
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].id, job.id);

    // Worker discovery endpoints enforce `runs:execute`: Viewer gets HTTP 403.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&viewer_tok),
        Some(json!({ "worker_id": "worker-local-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Operator/Worker leases the pending job.
    let (status, lease_val) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-local-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let lease_resp: LeaseDiscoveryJobResponse =
        serde_json::from_value(lease_val).expect("lease resp");
    let leased = lease_resp.lease.expect("should lease pending job");
    assert_eq!(leased.job.id, job.id);
    assert_eq!(leased.job.status, DiscoveryJobStatus::Leased);
    assert_eq!(leased.job.lease_owner.as_deref(), Some("worker-local-1"));
    assert_eq!(leased.connection.name, "first-run-bak");

    // Heartbeat renewal enforces RBAC (`runs:execute`) and lease ownership.
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/heartbeat", job.id),
        Some(&viewer_tok),
        Some(json!({ "worker_id": "worker-local-1", "lease_ttl_secs": 120 })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/heartbeat", job.id),
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-other", "lease_ttl_secs": 120 })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, hb_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/heartbeat", job.id),
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-local-1", "lease_ttl_secs": 120 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let hb_job: DiscoveryJob = serde_json::from_value(hb_val).expect("hb job");
    assert!(hb_job.lease_expires_at >= leased.job.lease_expires_at);

    // Losing worker attempting to complete does NOT persist any orphaned snapshot or suggestion.
    let losing_req = CompleteDiscoveryJobRequest {
        worker_id: "worker-stale".to_owned(),
        snapshot_key: "snap-orphaned-should-not-exist".to_owned(),
        database_name: Some("SyntheticClinic".to_owned()),
        backup_lsn: None,
        tables: Vec::new(),
        suggestions: Vec::new(),
    };
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", job.id),
        Some(&operator_tok),
        Some(serde_json::to_value(&losing_req).expect("serialize")),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(
        store
            .list_snapshots(conn_id)
            .await
            .expect("list snapshots")
            .is_empty(),
        "losing worker must not leave orphaned snapshots"
    );

    // Second lease while active returns null.
    let (status, empty_lease_val) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-local-2", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let empty_resp: LeaseDiscoveryJobResponse =
        serde_json::from_value(empty_lease_val).expect("empty lease resp");
    assert!(empty_resp.lease.is_none());

    // Worker completes the discovery job with catalog tables + masked suggestions.
    let col_id = Uuid::new_v4();
    let complete_req = CompleteDiscoveryJobRequest {
        worker_id: "worker-local-1".to_owned(),
        snapshot_key: "snap-2026-12-10-full".to_owned(),
        database_name: Some("SyntheticClinic".to_owned()),
        backup_lsn: Some("00000024:000001a8:0001".to_owned()),
        tables: vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            primary_key: vec!["patient_id".to_owned()],
            estimated_rows: Some(120),
            estimated_bytes: Some(16_384),
            description: None,
            columns: vec![
                CatalogColumnDto {
                    id: Uuid::new_v4(),
                    ordinal: 0,
                    name: "patient_id".to_owned(),
                    native_type: "bigint".to_owned(),
                    logical_type: "Int64".to_owned(),
                    nullable: false,
                    is_primary_key: true,
                    unsupported_reason: None,
                    classification_label: None,
                    description: None,
                },
                CatalogColumnDto {
                    id: col_id,
                    ordinal: 1,
                    name: "ssn".to_owned(),
                    native_type: "varchar".to_owned(),
                    logical_type: "String".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: None,
                    description: None,
                },
            ],
            foreign_keys: Vec::new(),
        }],
        suggestions: vec![ReportedClassificationSuggestion {
            table_ref: "dbo.patients".to_owned(),
            column_name: "ssn".to_owned(),
            suggested_label: ClassificationLabel::PhiDirect,
            detector: "hipaa18.ssn".to_owned(),
            score: 0.98,
            match_rate: Some(1.0),
            masked_samples: vec!["***-**-4321".to_owned()],
        }],
    };

    let (status, complete_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", job.id),
        Some(&operator_tok),
        Some(serde_json::to_value(&complete_req).expect("serialize")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let completed: CompleteDiscoveryJobResponse =
        serde_json::from_value(complete_val).expect("complete resp");
    assert_eq!(completed.job.status, DiscoveryJobStatus::Completed);
    assert_eq!(completed.job.tables_discovered, 1);
    assert_eq!(completed.job.suggestions_registered, 1);
    assert_eq!(completed.job.snapshot_id, Some(completed.snapshot.id));

    // Idempotent completion retry from the same worker returns the exact same snapshot without duplicating.
    let (status, retry_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", job.id),
        Some(&operator_tok),
        Some(serde_json::to_value(&complete_req).expect("serialize")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let retried: CompleteDiscoveryJobResponse =
        serde_json::from_value(retry_val).expect("retry complete resp");
    assert_eq!(retried.snapshot.id, completed.snapshot.id);
    assert_eq!(store.list_snapshots(conn_id).await.expect("snaps").len(), 1);

    // Snapshots, catalog, and classifications endpoints now return the discovered snapshot.
    let (status, snaps_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/connections/{conn_id}/snapshots"),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let snaps: Vec<SourceSnapshot> = serde_json::from_value(snaps_val).expect("snaps");
    assert_eq!(snaps.len(), 1);
    assert_eq!(snaps[0].snapshot_key, "snap-2026-12-10-full");

    let (status, cat_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/catalog", completed.snapshot.id),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let catalog: CatalogResponse = serde_json::from_value(cat_val).expect("catalog");
    assert_eq!(catalog.tables.len(), 1);
    assert_eq!(catalog.tables[0].table_name, "patients");

    let (status, cls_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/classifications", completed.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cls: Vec<ClassificationSuggestion> = serde_json::from_value(cls_val).expect("cls");
    assert_eq!(cls.len(), 1);
    assert_eq!(cls[0].column_id, col_id);
    assert_eq!(cls[0].masked_samples, vec!["***-**-4321".to_owned()]);

    // Enqueue a second job and exercise the failure path with sanitized error detail.
    let (status, job2_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job2: DiscoveryJob = serde_json::from_value(job2_val).expect("job2");

    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-local-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, failed_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/fail", job2.id),
        Some(&operator_tok),
        Some(json!({
            "worker_id": "worker-local-1",
            "error_detail": "backup path\nnot\tfound for postgres://svc:canary_uri_pw@db.example.invalid/app Bearer canary_bearer_tok password=canary_kv_pw unbak_pqt_canary_sig.part"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let failed: DiscoveryJob = serde_json::from_value(failed_val).expect("failed job");
    assert_eq!(failed.status, DiscoveryJobStatus::Failed);
    let detail = failed.error_detail.as_deref().unwrap_or("");
    assert!(
        detail
            .starts_with("backup path not found for postgres://<redacted>@db.example.invalid/app")
    );
    assert!(detail.contains("Bearer <redacted>"));
    assert!(detail.contains("password=<redacted>"));
    for canary in [
        "canary_uri_pw",
        "canary_bearer_tok",
        "canary_kv_pw",
        "unbak_pqt_canary_sig",
    ] {
        assert!(
            !detail.contains(canary),
            "discovery error_detail must redact `{canary}`: {detail}"
        );
    }

    // Verify audit log integrity after enqueue, complete, and fail events.
    let (status, verify_val) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_val).expect("verify");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
}

#[tokio::test]
async fn create_connection_rejects_mssql_bak_traversal_and_arbitrary_host_paths() {
    let store = Arc::new(
        InMemoryStore::new().with_allowed_backup_dir(std::path::PathBuf::from("/var/backups")),
    );
    let app = build_router(AppState::new(store.clone()));
    let operator_tok = create_and_login(
        &app,
        &store,
        "op.confine",
        "SyntheticPass!1234",
        vec![Role::Operator],
    )
    .await;

    for (name, config) in [
        ("traversal-rel", json!({ "uri": "../outside/canary.txt" })),
        (
            "traversal-abs",
            json!({ "uri": "/var/backups/../outside/canary.txt" }),
        ),
        (
            "traversal-encoded",
            json!({ "uri": "file:///var/backups/%2e%2e/outside/canary.txt" }),
        ),
        (
            "outside-abs",
            json!({ "uri": "/outside/does_not_exist_canary.bak" }),
        ),
        ("nul-byte", json!({ "path": "valid.bak\0.txt" })),
        (
            "bad-scheme",
            json!({ "uri": "http://169.254.169.254/latest/meta-data" }),
        ),
    ] {
        let (status, _) = send_json(
            &app,
            Method::POST,
            "/api/connections",
            Some(&operator_tok),
            Some(json!({
                "name": name,
                "kind": "mssql-bak",
                "config": config,
                "secret_id": null
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected HTTP 422 for `{name}`"
        );
    }

    // Valid relative path and valid path inside allowed_backup_dir succeed.
    let mut created_id = None;
    for (name, config) in [
        ("ok-rel", json!({ "uri": "nightly/clinic.bak" })),
        (
            "ok-abs",
            json!({ "uri": "file:///var/backups/nightly/clinic.bak" }),
        ),
    ] {
        let (status, body) = send_json(
            &app,
            Method::POST,
            "/api/connections",
            Some(&operator_tok),
            Some(json!({
                "name": name,
                "kind": "mssql-bak",
                "config": config,
                "secret_id": null
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "expected HTTP 201 for `{name}`"
        );
        if created_id.is_none() {
            created_id = body["id"].as_str().map(str::to_owned);
        }
    }

    // Updating an existing connection via PATCH must enforce the same path confinement.
    let conn_id = created_id.expect("created connection id");
    let patch_path = format!("/api/connections/{conn_id}");
    for (label, bad_config) in [
        ("patch-traversal", json!({ "uri": "../outside/canary.txt" })),
        ("patch-outside-abs", json!({ "uri": "/outside/canary.bak" })),
    ] {
        let (status, _) = send_json(
            &app,
            Method::PATCH,
            &patch_path,
            Some(&operator_tok),
            Some(json!({ "config": bad_config })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected HTTP 422 for `{label}`"
        );
    }

    let (status, _) = send_json(
        &app,
        Method::PATCH,
        &patch_path,
        Some(&operator_tok),
        Some(json!({ "config": { "uri": "file:///var/backups/nightly/clinic-v2.bak" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}
