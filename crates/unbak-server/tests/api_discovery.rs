//! Integration tests for the worker-driven asynchronous snapshot discovery queue API:
//! RBAC enforcement (`connections:manage` and `runs:execute`), HTTP 202 enqueue, lease/complete/fail
//! lifecycle, snapshot + masked classification registration, and audit log integrity.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditVerifyResponse, CatalogColumnDto, CatalogResponse, CatalogTableDto, ClassificationLabel,
    CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse, ConnectionOverview, DiscoveryJob,
    DiscoveryJobStatus, GovernanceReadiness, LeaseDiscoveryJobResponse, LoginResponse,
    ReportedClassificationSuggestion, Role, SourceSnapshot,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, RealtimeEventKind, build_router,
    hash_password_async, secret_string,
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
        table_samples: Vec::new(),
        json_schemas: Vec::new(),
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
            .list_snapshots(unbak_server::models::DEFAULT_WORKSPACE_ID, conn_id)
            .await
            .expect("list snapshots")
            .is_empty(),
        "losing worker must not leave orphaned snapshots"
    );

    // A wide catalog is larger than Axum's 2 MiB default, so this must reach the lease check.
    let mut wide_req = losing_req;
    wide_req.database_name = Some("x".repeat(3 * 1024 * 1024));
    let wide_body = serde_json::to_value(&wide_req).expect("serialize");
    let complete_uri = format!("/api/worker/discovery/{}/complete", job.id);
    let (status, _) = send_json(
        &app,
        Method::POST,
        &complete_uri,
        Some(&operator_tok),
        Some(wide_body),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // The permission is checked before the body, which is not even valid here.
    let (status, _) = send_json(
        &app,
        Method::POST,
        &complete_uri,
        Some(&viewer_tok),
        Some(json!("not a discovery result")),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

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
        table_samples: Vec::new(),
        json_schemas: Vec::new(),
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
    assert_eq!(
        store
            .list_snapshots(unbak_server::models::DEFAULT_WORKSPACE_ID, conn_id)
            .await
            .expect("snaps")
            .len(),
        1
    );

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
    let cls_page: unbak_server::models::ClassificationListResponse =
        serde_json::from_value(cls_val).expect("cls");
    let cls = cls_page.items;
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

#[tokio::test]
async fn connections_overview_requires_catalog_read_and_returns_grouped_snapshots_and_jobs() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.overview",
        "SyntheticPass!1234",
        vec![Role::Viewer],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.overview",
        "SyntheticPass!1234",
        vec![Role::Operator],
    )
    .await;

    // Unauthenticated requests are rejected with 401.
    let (status, _) = send_json(&app, Method::GET, "/api/connections/overview", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Register two connections.
    let (status, conn1_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "overview-src-a",
            "kind": "mssql-bak",
            "config": { "uri": "s3://synthetic-bucket/a.bak" },
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn1_id: Uuid = serde_json::from_value(conn1_body["id"].clone()).expect("conn1 id");

    let (status, conn2_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "overview-src-b",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "claims" },
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn2_id: Uuid = serde_json::from_value(conn2_body["id"].clone()).expect("conn2 id");

    // Enqueue, lease, and complete a discovery job on conn1.
    let (status, job1_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn1_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job1: DiscoveryJob = serde_json::from_value(job1_body).expect("job1");

    let (status, lease_body) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-overview-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let leased: LeaseDiscoveryJobResponse = serde_json::from_value(lease_body).expect("lease");
    assert_eq!(leased.lease.expect("leased job").job.id, job1.id);

    let complete_req = CompleteDiscoveryJobRequest {
        worker_id: "worker-overview-1".to_owned(),
        snapshot_key: "snap-overview-001".to_owned(),
        database_name: Some("ClinicDB".to_owned()),
        backup_lsn: Some("00000010:00000001:0001".to_owned()),
        tables: vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "records".to_owned(),
            primary_key: vec!["id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 0,
                name: "id".to_owned(),
                native_type: "bigint".to_owned(),
                logical_type: "Int64".to_owned(),
                nullable: false,
                is_primary_key: true,
                unsupported_reason: None,
                classification_label: None,
                description: None,
            }],
            foreign_keys: vec![],
        }],
        suggestions: vec![],
        table_samples: Vec::new(),
        json_schemas: Vec::new(),
    };
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", job1.id),
        Some(&operator_tok),
        Some(serde_json::to_value(complete_req).expect("serialize complete")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Enqueue a pending job on conn2.
    let (status, job2_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn2_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job2: DiscoveryJob = serde_json::from_value(job2_body).expect("job2");

    // Viewer with catalog:read fetches GET /api/connections/overview in one request.
    let (status, overview_body) = send_json(
        &app,
        Method::GET,
        "/api/connections/overview",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let overview: Vec<ConnectionOverview> =
        serde_json::from_value(overview_body).expect("overview response");
    assert_eq!(overview.len(), 2);

    let entry1 = overview
        .iter()
        .find(|e| e.connection.id == conn1_id)
        .expect("conn1 overview");
    assert_eq!(entry1.snapshots.len(), 1);
    assert_eq!(entry1.total_snapshot_count, 1);
    assert!(!entry1.has_more_snapshots);
    assert_eq!(entry1.snapshots[0].snapshot_key, "snap-overview-001");
    assert_eq!(entry1.discovery_jobs.len(), 1);
    assert_eq!(entry1.discovery_jobs[0].id, job1.id);
    assert_eq!(
        entry1.discovery_jobs[0].status,
        DiscoveryJobStatus::Completed
    );

    let entry2 = overview
        .iter()
        .find(|e| e.connection.id == conn2_id)
        .expect("conn2 overview");
    assert!(entry2.snapshots.is_empty());
    assert_eq!(entry2.total_snapshot_count, 0);
    assert!(!entry2.has_more_snapshots);
    assert_eq!(entry2.discovery_jobs.len(), 1);
    assert_eq!(entry2.discovery_jobs[0].id, job2.id);
    assert_eq!(entry2.discovery_jobs[0].status, DiscoveryJobStatus::Pending);
}

#[tokio::test]
async fn connections_overview_endpoint_respects_default_and_explicit_limits() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let operator_password = format!("pw-{}", Uuid::new_v4());
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.overview.limits",
        &operator_password,
        vec![Role::Operator],
    )
    .await;
    let viewer_password = format!("pw-{}", Uuid::new_v4());
    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.overview.limits",
        &viewer_password,
        vec![Role::Viewer],
    )
    .await;

    let (status, conn_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "overview-bounded-src",
            "kind": "mssql-bak",
            "config": { "uri": "s3://synthetic-backups/bounded.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_body["id"].clone()).expect("conn_id");

    // Seed 25 snapshots via discovery completions (more than default snapshot_limit=20 and discovery_job_limit=5).
    for idx in 0..25usize {
        let (status, job_body) = send_json(
            &app,
            Method::POST,
            &format!("/api/connections/{conn_id}/discover"),
            Some(&operator_tok),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let job: DiscoveryJob = serde_json::from_value(job_body).expect("job");

        let (status, _) = send_json(
            &app,
            Method::POST,
            "/api/worker/discovery/lease",
            Some(&operator_tok),
            Some(json!({ "worker_id": "worker-overview-limits", "lease_ttl_secs": 30 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let complete_req = CompleteDiscoveryJobRequest {
            worker_id: "worker-overview-limits".to_owned(),
            snapshot_key: format!("snap-bounded-{idx:03}"),
            database_name: Some("SyntheticBoundedDB".to_owned()),
            backup_lsn: None,
            tables: Vec::new(),
            suggestions: Vec::new(),
            table_samples: Vec::new(),
            json_schemas: Vec::new(),
        };
        let (status, _) = send_json(
            &app,
            Method::POST,
            &format!("/api/worker/discovery/{}/complete", job.id),
            Some(&operator_tok),
            Some(serde_json::to_value(complete_req).expect("serialize complete")),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    // Default request applies snapshot_limit=20 and discovery_job_limit=5.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/connections/overview",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let overview: Vec<ConnectionOverview> = serde_json::from_value(body).expect("default overview");
    assert_eq!(overview.len(), 1);
    assert_eq!(overview[0].snapshots.len(), 20);
    assert_eq!(overview[0].total_snapshot_count, 25);
    assert!(overview[0].has_more_snapshots);
    assert_eq!(overview[0].discovery_jobs.len(), 5);
    assert_eq!(overview[0].snapshots[0].snapshot_key, "snap-bounded-005");
    assert_eq!(overview[0].snapshots[19].snapshot_key, "snap-bounded-024");

    // Explicit query params override defaults.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/connections/overview?snapshot_limit=3&discovery_job_limit=2",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let small: Vec<ConnectionOverview> = serde_json::from_value(body).expect("small overview");
    assert_eq!(small[0].snapshots.len(), 3);
    assert_eq!(small[0].total_snapshot_count, 25);
    assert!(small[0].has_more_snapshots);
    assert_eq!(small[0].discovery_jobs.len(), 2);
    assert_eq!(small[0].snapshots[0].snapshot_key, "snap-bounded-022");
    assert_eq!(small[0].snapshots[2].snapshot_key, "snap-bounded-024");

    // Explicit limit covering all snapshots sets has_more_snapshots = false.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/connections/overview?snapshot_limit=50&discovery_job_limit=10",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let full: Vec<ConnectionOverview> = serde_json::from_value(body).expect("full overview");
    assert_eq!(full[0].snapshots.len(), 25);
    assert_eq!(full[0].total_snapshot_count, 25);
    assert!(!full[0].has_more_snapshots);
    assert_eq!(full[0].discovery_jobs.len(), 10);
}

#[tokio::test]
async fn discovery_job_transitions_emit_realtime_events() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let mut rx = state.events.subscribe();
    let app = build_router(state);

    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.events",
        "SyntheticPass!1234",
        vec![Role::Operator],
    )
    .await;

    let (status, conn_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "events-src",
            "kind": "mssql-bak",
            "config": { "uri": "s3://synthetic-bucket/events.bak" },
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_body["id"].clone()).expect("conn id");
    // Drain ConnectionCreated event.
    let created_ev = rx.recv().await.expect("connection_created event");
    assert_eq!(created_ev.event.kind, RealtimeEventKind::ConnectionCreated);

    // 1. Enqueue emits DiscoveryJobUpdated with resource_id = job.id and parent_id = Some(conn_id).
    let (status, job_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job: DiscoveryJob = serde_json::from_value(job_body).expect("job");

    let enqueue_ev = rx.recv().await.expect("enqueue event");
    assert_eq!(
        enqueue_ev.event.kind,
        RealtimeEventKind::DiscoveryJobUpdated
    );
    assert_eq!(enqueue_ev.event.screen, "connections");
    assert_eq!(enqueue_ev.event.resource_id, job.id.to_string());
    assert_eq!(
        enqueue_ev.event.parent_id.as_deref(),
        Some(conn_id.to_string().as_str())
    );

    // 2. Lease emits DiscoveryJobUpdated with resource_id = job.id and parent_id = Some(conn_id).
    // (First-seen worker heartbeats also emit WorkerFleetUpdated.)
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-events-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let lease_ev = loop {
        let ev = rx.recv().await.expect("lease event");
        if ev.event.kind != RealtimeEventKind::WorkerFleetUpdated {
            break ev;
        }
    };
    assert_eq!(lease_ev.event.kind, RealtimeEventKind::DiscoveryJobUpdated);
    assert_eq!(lease_ev.event.resource_id, job.id.to_string());
    assert_eq!(
        lease_ev.event.parent_id.as_deref(),
        Some(conn_id.to_string().as_str())
    );

    // 3. Fail emits DiscoveryJobUpdated with resource_id = job.id and parent_id = Some(conn_id).
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/fail", job.id),
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-events-1", "error_detail": "synthetic scan error" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let fail_ev = loop {
        let ev = rx.recv().await.expect("fail event");
        if ev.event.kind != RealtimeEventKind::WorkerFleetUpdated {
            break ev;
        }
    };
    assert_eq!(fail_ev.event.kind, RealtimeEventKind::DiscoveryJobUpdated);
    assert_eq!(fail_ev.event.resource_id, job.id.to_string());
    assert_eq!(
        fail_ev.event.parent_id.as_deref(),
        Some(conn_id.to_string().as_str())
    );
}

#[tokio::test]
async fn cancel_discovery_job_enforces_rbac_emits_event_audits_and_unlocks_rescan() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let mut rx = state.events.subscribe();
    let app = build_router(state);

    let viewer_pw = format!("Syn-{}!", Uuid::new_v4());
    let operator_pw = format!("Syn-{}!", Uuid::new_v4());
    let admin_pw = format!("Syn-{}!", Uuid::new_v4());
    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.cancel",
        &viewer_pw,
        vec![Role::Viewer],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.cancel",
        &operator_pw,
        vec![Role::Operator],
    )
    .await;
    let admin_tok =
        create_and_login(&app, &store, "admin.cancel", &admin_pw, vec![Role::Admin]).await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "cancel-source",
            "kind": "mssql-bak",
            "config": { "uri": "synthetic/cancel.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");
    let _ = rx.recv().await; // ConnectionCreated

    // Enqueue pending scan.
    let (status, job_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job: DiscoveryJob = serde_json::from_value(job_body).expect("job");
    let _ = rx.recv().await; // DiscoveryJobUpdated (enqueue)

    // Viewer lacks connections:manage -> 403 Forbidden.
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/connections/{conn_id}/discovery-jobs/{}/cancel",
            job.id
        ),
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Operator cancels pending scan -> 200 OK with status=cancelled + realtime event + audit log.
    let (status, cancelled_body) = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/connections/{conn_id}/discovery-jobs/{}/cancel",
            job.id
        ),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{cancelled_body}");
    let cancelled: DiscoveryJob = serde_json::from_value(cancelled_body).expect("cancelled");
    assert_eq!(cancelled.status, DiscoveryJobStatus::Cancelled);
    assert!(cancelled.finished_at.is_some());

    let cancel_ev = rx.recv().await.expect("cancel event");
    assert_eq!(cancel_ev.event.kind, RealtimeEventKind::DiscoveryJobUpdated);
    assert_eq!(cancel_ev.event.resource_id, job.id.to_string());
    assert_eq!(
        cancel_ev.event.parent_id.as_deref(),
        Some(conn_id.to_string().as_str())
    );

    // Audit log contains `discovery.cancel` and verifies cleanly.
    let (status, audit_body) = send_json(
        &app,
        Method::GET,
        "/api/audit?action=discovery.cancel",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entries = audit_body["entries"]
        .as_array()
        .expect("audit entries array");
    assert!(
        entries
            .iter()
            .any(|e| e["resource_id"] == json!(job.id.to_string()))
    );

    let (status, verify_body) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_body).expect("verify");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);

    // Immediate re-enqueue succeeds (202 Accepted) after cancellation.
    let (status, rescan_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{rescan_body}");
}

#[tokio::test]
async fn scheduler_tick_reaps_expired_pending_discovery_job_and_broadcasts_event() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let events = state.events.clone();
    let mut rx = events.subscribe();
    let app = build_router(state);

    let operator_pw = format!("Syn-{}!", Uuid::new_v4());
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.ttl",
        &operator_pw,
        vec![Role::Operator],
    )
    .await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "ttl-source",
            "kind": "mssql-bak",
            "config": { "uri": "synthetic/ttl.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_val["id"].clone()).expect("conn id");
    let _ = rx.recv().await; // ConnectionCreated

    let (status, job_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job: DiscoveryJob = serde_json::from_value(job_body).expect("job");
    let _ = rx.recv().await; // DiscoveryJobUpdated (enqueue)

    let future = job.created_at + jiff::SignedDuration::from_secs(301);
    unbak_server::run_scheduler_tick(store.as_ref(), &events, future)
        .await
        .expect("scheduler tick");

    let timeout_ev = rx.recv().await.expect("timeout event");
    assert_eq!(
        timeout_ev.event.kind,
        RealtimeEventKind::DiscoveryJobUpdated
    );
    assert_eq!(timeout_ev.event.resource_id, job.id.to_string());
    assert_eq!(
        timeout_ev.event.parent_id.as_deref(),
        Some(conn_id.to_string().as_str())
    );

    let (status, jobs_body) = send_json(
        &app,
        Method::GET,
        &format!("/api/connections/{conn_id}/discovery-jobs"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let jobs: Vec<DiscoveryJob> = serde_json::from_value(jobs_body).expect("jobs");
    assert_eq!(jobs[0].status, DiscoveryJobStatus::Failed);
    assert!(
        jobs[0]
            .error_detail
            .as_deref()
            .is_some_and(|d| d.contains("300s"))
    );
}

#[tokio::test]
async fn governance_readiness_enforces_auth_and_tracks_connection_and_snapshot_lifecycle() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    // Unauthenticated request -> HTTP 401.
    let (status, _) = send_json(&app, Method::GET, "/api/governance/readiness", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let test_pw = format!("pw-{}", Uuid::new_v4());
    let admin_tok =
        create_and_login(&app, &store, "admin.readiness", &test_pw, vec![Role::Admin]).await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.readiness",
        &test_pw,
        vec![Role::Operator],
    )
    .await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer.readiness",
        &test_pw,
        vec![Role::Viewer],
    )
    .await;

    // Create a user with catalog:read explicitly denied -> HTTP 403.
    let no_catalog_tok = create_and_login(
        &app,
        &store,
        "nocatalog.readiness",
        &test_pw,
        vec![Role::Viewer],
    )
    .await;
    let (status, me_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&no_catalog_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let no_catalog_id: Uuid = serde_json::from_value(me_body["id"].clone()).expect("user id");
    let (status, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{no_catalog_id}"),
        Some(&admin_tok),
        Some(json!({
            "permission_overrides": [
                { "permission": "catalog:read", "effect": "deny" }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Permission reduction revokes active sessions; log in again with the restricted user.
    let (status, relogin_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": "nocatalog.readiness", "password": test_pw })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let no_catalog_relogin: LoginResponse =
        serde_json::from_value(relogin_body).expect("relogin response");

    let (status, _) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&no_catalog_relogin.access_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 1. Empty workspace (no Approver yet) -> (false, false, false).
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let readiness: GovernanceReadiness =
        serde_json::from_value(body).expect("governance readiness");
    assert_eq!(
        readiness,
        GovernanceReadiness {
            has_connections: false,
            has_snapshots: false,
            has_approver: false,
        }
    );
    let encoded_len = serde_json::to_vec(&readiness).expect("encode").len();
    assert!(
        encoded_len < 128,
        "expected fixed-size payload under 128 bytes, got {encoded_len}"
    );

    // 2. After creating a connection -> (true, false, false).
    let (status, conn_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "readiness-src",
            "kind": "mssql-bak",
            "config": { "uri": "s3://synthetic-bucket/readiness.bak" },
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let conn_id: Uuid = serde_json::from_value(conn_body["id"].clone()).expect("conn id");

    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let readiness: GovernanceReadiness =
        serde_json::from_value(body).expect("governance readiness");
    assert_eq!(
        readiness,
        GovernanceReadiness {
            has_connections: true,
            has_snapshots: false,
            has_approver: false,
        }
    );

    // 3. After completing snapshot discovery -> (true, true, false).
    let (status, job_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let job: DiscoveryJob = serde_json::from_value(job_body).expect("job");

    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-readiness-01", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let complete_req = CompleteDiscoveryJobRequest {
        worker_id: "worker-readiness-01".to_owned(),
        snapshot_key: "snap-readiness-001".to_owned(),
        database_name: Some("ReadinessDB".to_owned()),
        backup_lsn: Some("000001:000001:0001".to_owned()),
        tables: vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            primary_key: vec!["patient_id".to_owned()],
            estimated_rows: Some(10),
            estimated_bytes: Some(1024),
            description: None,
            columns: vec![CatalogColumnDto {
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
            }],
            foreign_keys: Vec::new(),
        }],
        suggestions: Vec::new(),
        table_samples: Vec::new(),
        json_schemas: Vec::new(),
    };
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", job.id),
        Some(&operator_tok),
        Some(serde_json::to_value(complete_req).expect("serialize complete")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let readiness: GovernanceReadiness =
        serde_json::from_value(body).expect("governance readiness");
    assert_eq!(
        readiness,
        GovernanceReadiness {
            has_connections: true,
            has_snapshots: true,
            has_approver: false,
        }
    );

    // 4. After provisioning an active Approver user -> (true, true, true).
    let _approver_tok = create_and_login(
        &app,
        &store,
        "approver.readiness",
        &test_pw,
        vec![Role::Approver],
    )
    .await;
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/governance/readiness",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let readiness: GovernanceReadiness =
        serde_json::from_value(body).expect("governance readiness");
    assert_eq!(
        readiness,
        GovernanceReadiness {
            has_connections: true,
            has_snapshots: true,
            has_approver: true,
        }
    );
}

#[tokio::test]
async fn list_connections_and_get_connection_populate_latest_snapshot_id() {
    use unbak_server::models::Connection;

    // Backward-compatible deserialization: JSON omitting `latest_snapshot_id` defaults to `None`.
    let legacy_json = json!({
        "id": Uuid::new_v4(),
        "name": "legacy-conn",
        "kind": "mssql-bak",
        "config": {},
        "secret_id": null,
        "created_by": null,
        "created_at": "2026-12-01T00:00:00Z"
    });
    let deserialized: Connection =
        serde_json::from_value(legacy_json).expect("deserialize legacy connection");
    assert_eq!(deserialized.latest_snapshot_id, None);

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let test_pw = format!("pw-{}", Uuid::new_v4());
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.latest.snap",
        &test_pw,
        vec![Role::Operator],
    )
    .await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "latest-snap-source",
            "kind": "mssql-bak",
            "config": { "uri": "synthetic/latest.bak" },
            "secret_id": null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let created: Connection = serde_json::from_value(conn_val).expect("created connection");
    assert_eq!(created.latest_snapshot_id, None);

    // Before discovery, GET /api/connections returns latest_snapshot_id: null.
    let (status, list_val) = send_json(
        &app,
        Method::GET,
        "/api/connections",
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let connections: Vec<Connection> = serde_json::from_value(list_val).expect("connections");
    assert_eq!(connections.len(), 1);
    assert_eq!(connections[0].id, created.id);
    assert_eq!(connections[0].latest_snapshot_id, None);
    assert_eq!(
        store
            .get_connection(created.id)
            .await
            .expect("get connection")
            .latest_snapshot_id,
        None
    );

    // Discover first snapshot.
    let mut snap_ids = Vec::new();
    for key in ["nightly-2026-12-01.bak", "nightly-2026-12-02.bak"] {
        let (status, _) = send_json(
            &app,
            Method::POST,
            &format!("/api/connections/{}/discover", created.id),
            Some(&operator_tok),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED);

        let (status, lease_val) = send_json(
            &app,
            Method::POST,
            "/api/worker/discovery/lease",
            Some(&operator_tok),
            Some(json!({ "worker_id": "worker-latest-1", "lease_ttl_secs": 60 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let lease_resp: LeaseDiscoveryJobResponse =
            serde_json::from_value(lease_val).expect("lease resp");
        let leased = lease_resp.lease.expect("leased job");

        let complete_req = CompleteDiscoveryJobRequest {
            worker_id: "worker-latest-1".to_owned(),
            snapshot_key: key.to_owned(),
            database_name: Some("SyntheticClinic".to_owned()),
            backup_lsn: None,
            tables: Vec::new(),
            suggestions: Vec::new(),
            table_samples: Vec::new(),
            json_schemas: Vec::new(),
        };
        let (status, complete_val) = send_json(
            &app,
            Method::POST,
            &format!("/api/worker/discovery/{}/complete", leased.job.id),
            Some(&operator_tok),
            Some(serde_json::to_value(&complete_req).expect("serialize complete")),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let completed: CompleteDiscoveryJobResponse =
            serde_json::from_value(complete_val).expect("complete resp");
        snap_ids.push(completed.snapshot.id);

        // Verify GET /api/connections and get_connection reflect the newly discovered snapshot.
        let (status, list_val) = send_json(
            &app,
            Method::GET,
            "/api/connections",
            Some(&operator_tok),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let connections: Vec<Connection> = serde_json::from_value(list_val).expect("connections");
        assert_eq!(
            connections[0].latest_snapshot_id,
            Some(completed.snapshot.id)
        );
        assert_eq!(
            store
                .get_connection(created.id)
                .await
                .expect("get connection")
                .latest_snapshot_id,
            Some(completed.snapshot.id)
        );
    }

    assert_ne!(snap_ids[0], snap_ids[1]);
}

#[tokio::test]
async fn complete_discovery_stores_and_serves_bounded_json_schemas_in_catalog() {
    use unbak_server::models::{JsonColumnSchemaDto, JsonSchemaNodeDto, JsonValueKind};

    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let operator_pw = format!("Syn-{}!", Uuid::new_v4());
    let steward_pw = format!("Syn-{}!", Uuid::new_v4());
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator.json",
        &operator_pw,
        vec![Role::Operator],
    )
    .await;
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.json",
        &steward_pw,
        vec![Role::DataSteward],
    )
    .await;

    let (status, conn_val) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "synthetic-json-conn",
            "kind": "postgres",
            "config": { "host": "db.example.invalid" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let created_id = conn_val["id"].as_str().expect("connection id");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{created_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);

    let (status, lease_val) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-json-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let leased = serde_json::from_value::<LeaseDiscoveryJobResponse>(lease_val)
        .expect("lease resp")
        .lease
        .expect("leased job");

    let complete_req = CompleteDiscoveryJobRequest {
        worker_id: "worker-json-1".to_owned(),
        snapshot_key: "snap-json-1".to_owned(),
        database_name: Some("SyntheticClinical".to_owned()),
        backup_lsn: None,
        tables: vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "clinical".to_owned(),
            table_name: "encounters".to_owned(),
            primary_key: vec!["encounter_id".to_owned()],
            estimated_rows: Some(100),
            estimated_bytes: Some(4096),
            description: None,
            columns: vec![CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal: 0,
                name: "payload_json".to_owned(),
                native_type: "jsonb".to_owned(),
                logical_type: "Utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: None,
                description: None,
            }],
            foreign_keys: Vec::new(),
        }],
        suggestions: Vec::new(),
        table_samples: Vec::new(),
        json_schemas: vec![
            JsonColumnSchemaDto {
                table_ref: "clinical.encounters".to_owned(),
                column_name: "payload_json".to_owned(),
                sampled_rows: 100,
                parse_error_rows: 0,
                truncated: false,
                nodes: vec![
                    JsonSchemaNodeDto {
                        path: "$".to_owned(),
                        key: "$".to_owned(),
                        parent_path: None,
                        depth: 0,
                        value_types: vec![JsonValueKind::Object],
                        present_count: 100,
                        frequency: 1.0,
                        is_leaf: false,
                        masked_samples: Vec::new(),
                        sensitivity_hint: None,
                    },
                    JsonSchemaNodeDto {
                        path: "$.patient.ssn".to_owned(),
                        key: "ssn".to_owned(),
                        parent_path: Some("$.patient".to_owned()),
                        depth: 2,
                        value_types: vec![JsonValueKind::String],
                        present_count: 98,
                        frequency: 0.98,
                        is_leaf: true,
                        masked_samples: vec!["***-**-6789".to_owned()],
                        sensitivity_hint: Some("phi.direct".to_owned()),
                    },
                ],
                sample_documents: vec![json!({
                    "patient": { "ssn": "***-**-6789" }
                })],
            },
            // Orphan table_ref/column_name not present in `tables` must be dropped server-side.
            JsonColumnSchemaDto {
                table_ref: "clinical.unknown_table".to_owned(),
                column_name: "payload_json".to_owned(),
                sampled_rows: 10,
                parse_error_rows: 0,
                truncated: false,
                nodes: vec![JsonSchemaNodeDto {
                    path: "$".to_owned(),
                    key: "$".to_owned(),
                    parent_path: None,
                    depth: 0,
                    value_types: vec![JsonValueKind::Object],
                    present_count: 10,
                    frequency: 1.0,
                    is_leaf: false,
                    masked_samples: Vec::new(),
                    sensitivity_hint: None,
                }],
                sample_documents: Vec::new(),
            },
            JsonColumnSchemaDto {
                table_ref: "clinical.encounters".to_owned(),
                column_name: "nonexistent_col".to_owned(),
                sampled_rows: 10,
                parse_error_rows: 0,
                truncated: false,
                nodes: vec![JsonSchemaNodeDto {
                    path: "$".to_owned(),
                    key: "$".to_owned(),
                    parent_path: None,
                    depth: 0,
                    value_types: vec![JsonValueKind::Object],
                    present_count: 10,
                    frequency: 1.0,
                    is_leaf: false,
                    masked_samples: Vec::new(),
                    sensitivity_hint: None,
                }],
                sample_documents: Vec::new(),
            },
        ],
    };

    let (status, complete_val) = send_json(
        &app,
        Method::POST,
        &format!("/api/worker/discovery/{}/complete", leased.job.id),
        Some(&operator_tok),
        Some(serde_json::to_value(&complete_req).expect("serialize complete")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let completed: CompleteDiscoveryJobResponse =
        serde_json::from_value(complete_val).expect("complete resp");

    let (status, catalog_val) = send_json(
        &app,
        Method::GET,
        &format!("/api/snapshots/{}/catalog", completed.snapshot.id),
        Some(&steward_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let catalog: CatalogResponse = serde_json::from_value(catalog_val).expect("catalog resp");
    assert_eq!(catalog.json_schemas.len(), 1);
    let schema = &catalog.json_schemas[0];
    assert_eq!(schema.table_ref, "clinical.encounters");
    assert_eq!(schema.column_name, "payload_json");
    assert_eq!(schema.sampled_rows, 100);
    assert_eq!(schema.nodes.len(), 2);
    assert_eq!(schema.nodes[1].path, "$.patient.ssn");
    assert_eq!(schema.sample_documents.len(), 1);
    drop(store);
}

#[tokio::test]
async fn discovery_complete_sheds_load_before_reading_body() {
    let store = Arc::new(InMemoryStore::new());
    let state = AppState::new(store.clone());
    let sem = state.discovery_complete_semaphore();
    let app = build_router(state);

    let operator_tok =
        create_and_login(&app, &store, "op-load", "OpPass!1234", vec![Role::Operator]).await;
    let held_permits = sem
        .try_acquire_many_owned(
            u32::try_from(unbak_server::api::DEFAULT_DISCOVERY_COMPLETE_CONCURRENCY_LIMIT)
                .expect("limit fits u32"),
        )
        .expect("acquire all discovery completion permits");

    // Even invalid JSON must get 429 rather than 422 because load shedding precedes body reads.
    let uri = format!("/api/worker/discovery/{}/complete", Uuid::new_v4());
    let (status, _) = send_json(
        &app,
        Method::POST,
        &uri,
        Some(&operator_tok),
        Some(json!("not a discovery result")),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);

    drop(held_permits);
    let (status, _) = send_json(
        &app,
        Method::POST,
        &uri,
        Some(&operator_tok),
        Some(json!("not a discovery result")),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}
