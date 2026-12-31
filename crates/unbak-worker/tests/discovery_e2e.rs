//! End-to-end integration test exercising `unbak-worker` (`HttpLeaseClient` + discovery executor +
//! `unbak-classify` under `ByteBudget`) against a live in-process `unbak-server` HTTP listener.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use serde_json::json;
use source_postgres::{InMemoryPostgresBackend, PostgresSource};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, ColumnMeta, Ctx, RunId, Sensitive, TableId, TableMeta, Zeroizing};
use unbak_server::models::{
    CatalogResponse, Connection, DiscoveryJob, DiscoveryJobStatus, LoginResponse, Role,
    SourceSnapshot,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use unbak_types::{LogicalType, NativeType};
use unbak_worker::{
    DEFAULT_DISCOVERY_TABLE_CONCURRENCY, DiscoveryLeaseClient, DiscoveryOptions, HttpLeaseClient,
    UNIFORM_LOCAL_SOURCE_ERROR, WorkerConfig, WorkerRunner,
    discover_and_classify_source_with_concurrency, poll_discovery_once_with_options,
};

#[tokio::test]
async fn worker_leases_and_completes_discovery_and_sanitizes_failures_against_live_server() {
    let store = Arc::new(InMemoryStore::new());
    let password = "SyntheticWorkerPass!1234";
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "admin.e2e".to_owned(),
            display_name: "Synthetic Admin".to_owned(),
            password_hash: hash,
            roles: vec![Role::Admin, Role::Operator, Role::DataSteward],
        })
        .await
        .expect("create user");

    let app = build_router(AppState::new(store));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server_handle = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });

    let base_url = format!("http://{addr}");
    let http = reqwest::Client::new();

    // 1. Authenticate as admin/operator.
    let login: LoginResponse = http
        .post(format!("{base_url}/api/auth/login"))
        .json(&json!({ "username": "admin.e2e", "password": password }))
        .send()
        .await
        .expect("login send")
        .json()
        .await
        .expect("login json");
    let token = login.access_token;

    // 2. Register a postgres connection and enqueue a discovery job (HTTP 202).
    let pg_conn: Connection = http
        .post(format!("{base_url}/api/connections"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "synthetic-pg",
            "kind": "postgres",
            "config": { "host": "db.example.invalid" },
            "secret_id": null
        }))
        .send()
        .await
        .expect("create pg conn")
        .json()
        .await
        .expect("pg conn json");

    let enqueue_resp = http
        .post(format!(
            "{base_url}/api/connections/{}/discover",
            pg_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("enqueue pg");
    assert_eq!(enqueue_resp.status(), reqwest::StatusCode::ACCEPTED);
    let pg_job: DiscoveryJob = enqueue_resp.json().await.expect("pg job");

    // 3. Worker leases and completes via HttpLeaseClient.
    let lease_client =
        HttpLeaseClient::new(&base_url, Sensitive::new(Zeroizing::new(token.clone())))
            .expect("lease client");
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    let leased = lease_client
        .lease_next_discovery("worker-local-1", 60)
        .await
        .expect("lease")
        .expect("expected leased job");
    assert_eq!(leased.job.id, pg_job.id);

    // Run real `discover_and_classify_source_with_concurrency` against a populated `PostgresSource` with synthetic
    // PHI columns so `unbak-classify` + `SampleMasker` run under `ByteBudget`.
    let mut backend = InMemoryPostgresBackend::new();
    let table_meta = TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: vec![
            ColumnMeta {
                name: "patient_id".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("bigint"),
                logical_type: LogicalType::Int64,
                nullable: false,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "ssn".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("varchar"),
                logical_type: LogicalType::Utf8,
                nullable: true,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "email".to_owned(),
                ordinal: 2,
                native_type: NativeType::new("varchar"),
                logical_type: LogicalType::Utf8,
                nullable: true,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: Vec::new(),
        estimated_rows: Some(2),
        estimated_bytes: Some(256),
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new("ssn", DataType::Utf8, true),
        Field::new("email", DataType::Utf8, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(vec![1, 2])),
            Arc::new(StringArray::from(vec![
                Some("900-12-3456"),
                Some("900-98-7654"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("alex.synthetic@example.invalid"),
                Some("pat.synthetic@example.invalid"),
            ])),
        ],
    )
    .expect("batch");
    backend
        .add_table_batches(table_meta, &[batch])
        .expect("insert table");

    let pg_source = PostgresSource::new(Arc::new(backend));
    let ctx = Ctx::new(
        RunId::new("discovery-e2e"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let complete_req = discover_and_classify_source_with_concurrency(
        &ctx,
        "worker-local-1",
        &leased.connection,
        &pg_source,
        &leased.custom_rule_packs,
        DEFAULT_DISCOVERY_TABLE_CONCURRENCY,
    )
    .await
    .expect("discover and classify");
    assert_eq!(complete_req.tables.len(), 1);
    assert!(
        !complete_req.suggestions.is_empty(),
        "classifier should emit PHI/PII suggestions"
    );
    // Guardrail: raw synthetic SSN/email values must NEVER appear in the discovery payload.
    let serialized = serde_json::to_string(&complete_req).expect("serialize");
    assert!(!serialized.contains("900-12-3456"));
    assert!(!serialized.contains("alex.synthetic@example.invalid"));

    let completed = lease_client
        .complete_discovery(leased.job.id, complete_req)
        .await
        .expect("complete discovery");
    assert_eq!(completed.job.status, DiscoveryJobStatus::Completed);
    assert_eq!(completed.job.tables_discovered, 1);
    assert!(completed.job.suggestions_registered >= 2);

    // 4. Verify control-plane read endpoints now serve the snapshot, catalog, and masked samples.
    let snaps: Vec<SourceSnapshot> = http
        .get(format!(
            "{base_url}/api/connections/{}/snapshots",
            pg_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list snapshots")
        .json()
        .await
        .expect("snaps json");
    assert_eq!(snaps.len(), 1);

    let catalog: CatalogResponse = http
        .get(format!(
            "{base_url}/api/snapshots/{}/catalog",
            completed.snapshot.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("get catalog")
        .json()
        .await
        .expect("catalog json");
    assert_eq!(catalog.tables.len(), 1);
    assert_eq!(catalog.tables[0].table_name, "patients");

    let suggestions_page: unbak_server::models::ClassificationListResponse = http
        .get(format!(
            "{base_url}/api/snapshots/{}/classifications",
            completed.snapshot.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("get classifications")
        .json()
        .await
        .expect("classifications json");
    let suggestions = suggestions_page.items;
    assert!(suggestions.len() >= 2);
    let suggestions_json = serde_json::to_string(&suggestions).expect("json");
    assert!(!suggestions_json.contains("900-12-3456"));
    assert!(!suggestions_json.contains("alex.synthetic@example.invalid"));

    // 5. Register a `first-run-bak` connection with a missing relative path inside a configured
    // backup root and verify `poll_discovery_once_with_options` marks the job failed with the uniform sanitized
    // error message.
    let backup_root =
        std::env::temp_dir().join(format!("unbak-discovery-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&backup_root).expect("mkdir backup_root");

    let bak_conn: Connection = http
        .post(format!("{base_url}/api/connections"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "first-run-bak",
            "kind": "mssql-bak",
            "config": { "uri": "synthetic-missing.bak" },
            "secret_id": null
        }))
        .send()
        .await
        .expect("create bak conn")
        .json()
        .await
        .expect("bak conn json");

    let bad_resp = http
        .post(format!(
            "{base_url}/api/connections/{}/discover",
            bak_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("enqueue bak");
    assert_eq!(bad_resp.status(), reqwest::StatusCode::ACCEPTED);

    let handled = poll_discovery_once_with_options(
        &lease_client,
        "worker-local-1",
        60,
        Arc::clone(&budget),
        CancellationToken::new(),
        DiscoveryOptions {
            allowed_backup_dir: Some(&backup_root),
            table_concurrency: None,
        },
    )
    .await
    .expect("poll_discovery_once_with_options");
    assert!(handled);

    let bak_jobs: Vec<DiscoveryJob> = http
        .get(format!(
            "{base_url}/api/connections/{}/discovery-jobs",
            bak_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list bak jobs")
        .json()
        .await
        .expect("bak jobs json");
    assert_eq!(bak_jobs.len(), 1);
    assert_eq!(bak_jobs[0].status, DiscoveryJobStatus::Failed);
    let err_detail = bak_jobs[0].error_detail.as_deref().unwrap_or("");
    assert_eq!(err_detail, UNIFORM_LOCAL_SOURCE_ERROR);
    // Must not expose path-existence oracle or filesystem path.
    assert!(!err_detail.contains("does not exist"));
    assert!(!err_detail.contains("synthetic-missing.bak"));

    // 6. Verify graceful cancellation leaves the job Leased (not permanently Failed).
    let cancel_conn: Connection = http
        .post(format!("{base_url}/api/connections"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "cancel-test-bak",
            "kind": "mssql-bak",
            "config": { "uri": "synthetic/cancel.bak" },
            "secret_id": null
        }))
        .send()
        .await
        .expect("create cancel conn")
        .json()
        .await
        .expect("cancel conn json");
    let cancel_enqueue = http
        .post(format!(
            "{base_url}/api/connections/{}/discover",
            cancel_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("enqueue cancel");
    assert_eq!(cancel_enqueue.status(), reqwest::StatusCode::ACCEPTED);

    let cancel_tok = CancellationToken::new();
    let handled_cancel = unbak_worker::poll_discovery_once_with(
        &lease_client,
        "worker-cancel-1",
        60,
        Arc::clone(&budget),
        cancel_tok.clone(),
        |_wid, _conn, _packs, _b, c| async move {
            c.cancel();
            Err(unbak_worker::WorkerError::Core(
                unbak_core::Error::Cancelled,
            ))
        },
    )
    .await
    .expect("poll_discovery_once_with cancel");
    assert!(handled_cancel);

    let cancel_jobs: Vec<DiscoveryJob> = http
        .get(format!(
            "{base_url}/api/connections/{}/discovery-jobs",
            cancel_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list cancel jobs")
        .json()
        .await
        .expect("cancel jobs json");
    assert_eq!(cancel_jobs.len(), 1);
    assert_eq!(
        cancel_jobs[0].status,
        DiscoveryJobStatus::Leased,
        "graceful cancellation must leave job leased for reclaim instead of marking Failed"
    );

    // 7. Verify ByteBudget permits are reserved during sampling and released after masking.
    let budget_stats = budget.stats();
    assert!(
        budget_stats.peak_in_use > 0,
        "ByteBudget permits must be acquired during sampling"
    );
    assert_eq!(
        budget_stats.in_use, 0,
        "ByteBudget permits must be released after masking"
    );

    let tiny_budget = Arc::new(ByteBudget::new(8).expect("tiny budget"));
    let tiny_ctx = Ctx::new(
        RunId::new("discovery-budget-test"),
        tiny_budget,
        CancellationToken::new(),
    );
    let budget_err = discover_and_classify_source_with_concurrency(
        &tiny_ctx,
        "worker-local-1",
        &leased.connection,
        &pg_source,
        &[],
        DEFAULT_DISCOVERY_TABLE_CONCURRENCY,
    )
    .await;
    assert!(
        matches!(
            budget_err,
            Err(unbak_worker::WorkerError::Core(
                unbak_core::Error::BudgetExceeded { .. }
            ))
        ),
        "sampling exceeding ByteBudget must fail with BudgetExceeded instead of silently skipping PHI"
    );

    server_handle.abort();
    let _ = std::fs::remove_dir_all(&backup_root);
}

#[tokio::test]
async fn local_backup_confinement_blocks_traversal_symlink_fifo_and_oracle_end_to_end() {
    let run_dir =
        std::env::temp_dir().join(format!("unbak-confinement-e2e-{}", uuid::Uuid::new_v4()));
    let backups_dir = run_dir.join("backups");
    let outside_dir = run_dir.join("outside");
    std::fs::create_dir_all(&backups_dir).expect("mkdir backups");
    std::fs::create_dir_all(&outside_dir).expect("mkdir outside");

    // Canary files outside and inside backups/.
    let outside_canary = outside_dir.join("canary.txt");
    std::fs::write(&outside_canary, b"not-a-backup-outside").expect("write outside canary");
    let inside_non_bak = backups_dir.join("existing_not_a_bak.txt");
    std::fs::write(&inside_non_bak, b"not-a-backup-inside").expect("write inside non-bak");
    let sub_dir = backups_dir.join("nested_dir");
    std::fs::create_dir_all(&sub_dir).expect("mkdir nested_dir");

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_canary, backups_dir.join("escape_symlink.bak"))
            .expect("create escaping symlink");
        let fifo_path = backups_dir.join("blocking.fifo");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo_path)
            .status()
            .expect("mkfifo");
        assert!(status.success(), "mkfifo failed");
    }

    let store = Arc::new(InMemoryStore::new().with_allowed_backup_dir(backups_dir.clone()));
    let password = "SyntheticConfinePass!1234";
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash");
    let worker = store
        .create_user(NewUser {
            username: "op.confine.e2e".to_owned(),
            display_name: "Synthetic Operator".to_owned(),
            password_hash: hash,
            roles: vec![Role::Operator],
        })
        .await
        .expect("create user");
    store
        .mark_service_account(worker.id)
        .await
        .expect("mark worker service account");

    let app = build_router(AppState::new(store));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server_handle = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });

    let base_url = format!("http://{addr}");
    let http = reqwest::Client::new();
    let login: LoginResponse = http
        .post(format!("{base_url}/api/auth/login"))
        .json(&json!({ "username": "op.confine.e2e", "password": password }))
        .send()
        .await
        .expect("login")
        .json()
        .await
        .expect("login json");
    let token = login.access_token;

    // 1. Exact verification check from task: traversal and outside-root paths are rejected at POST /api/connections (HTTP 422).
    let canary_exists = format!("{}/../outside/canary.txt", backups_dir.display());
    let canary_missing = format!("{}/does_not_exist_canary.bak", outside_dir.display());
    for (name, uri) in [
        ("canary-exists", canary_exists),
        ("canary-missing", canary_missing),
    ] {
        let resp = http
            .post(format!("{base_url}/api/connections"))
            .bearer_auth(&token)
            .json(&json!({
                "name": name,
                "kind": "mssql-bak",
                "config": { "uri": uri },
                "secret_id": null
            }))
            .send()
            .await
            .expect("post connection");
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::UNPROCESSABLE_ENTITY,
            "expected HTTP 422 for `{name}`"
        );
    }

    // 2. Register connections inside backups/ that hit different failure modes on the worker:
    //    - existing non-.bak regular file (decode failure)
    //    - missing file (canonicalize / NotFound failure)
    //    - directory (non-regular file failure)
    //    - symlink escaping backups/ (confinement failure)
    //    - FIFO (O_NONBLOCK non-regular file failure)
    //    All MUST produce the exact same uniform `error_detail` (no existence oracle).
    let lease_client =
        HttpLeaseClient::new(&base_url, Sensitive::new(Zeroizing::new(token.clone())))
            .expect("lease client");
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    let mut cases = vec![
        ("inside-existing-non-bak", "existing_not_a_bak.txt"),
        ("inside-missing", "does_not_exist_inside.bak"),
        ("inside-dir", "nested_dir"),
    ];
    #[cfg(unix)]
    {
        cases.push(("inside-escape-symlink", "escape_symlink.bak"));
        cases.push(("inside-fifo", "blocking.fifo"));
    }

    let mut observed_errors = Vec::new();
    for (name, rel_uri) in cases {
        let conn: Connection = http
            .post(format!("{base_url}/api/connections"))
            .bearer_auth(&token)
            .json(&json!({
                "name": name,
                "kind": "mssql-bak",
                "config": { "uri": rel_uri },
                "secret_id": null
            }))
            .send()
            .await
            .expect("create conn")
            .json()
            .await
            .expect("conn json");

        let enq = http
            .post(format!("{base_url}/api/connections/{}/discover", conn.id))
            .bearer_auth(&token)
            .send()
            .await
            .expect("enqueue");
        assert_eq!(enq.status(), reqwest::StatusCode::ACCEPTED);

        let handled = poll_discovery_once_with_options(
            &lease_client,
            "worker-confine-1",
            60,
            Arc::clone(&budget),
            CancellationToken::new(),
            DiscoveryOptions {
                allowed_backup_dir: Some(&backups_dir),
                table_concurrency: None,
            },
        )
        .await
        .expect("poll_discovery_once_with_options");
        assert!(handled);

        let jobs: Vec<DiscoveryJob> = http
            .get(format!(
                "{base_url}/api/connections/{}/discovery-jobs",
                conn.id
            ))
            .bearer_auth(&token)
            .send()
            .await
            .expect("list jobs")
            .json()
            .await
            .expect("jobs json");
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].status, DiscoveryJobStatus::Failed);
        let detail = jobs[0].error_detail.clone().unwrap_or_default();
        assert_eq!(
            detail, UNIFORM_LOCAL_SOURCE_ERROR,
            "case `{name}` must return uniform error detail"
        );
        observed_errors.push(detail);
    }

    // Verify all error details are identical across all failure modes.
    assert!(
        observed_errors.array_windows().all(|[a, b]| a == b),
        "all local failure modes must emit identical error_detail: {observed_errors:?}"
    );

    // 3. Also verify fail-closed when worker has no allowed_backup_dir (None).
    let no_root_conn: Connection = http
        .post(format!("{base_url}/api/connections"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "worker-no-root",
            "kind": "mssql-bak",
            "config": { "uri": "existing_not_a_bak.txt" },
            "secret_id": null
        }))
        .send()
        .await
        .expect("create conn")
        .json()
        .await
        .expect("conn json");
    let enq = http
        .post(format!(
            "{base_url}/api/connections/{}/discover",
            no_root_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("enqueue");
    assert_eq!(enq.status(), reqwest::StatusCode::ACCEPTED);
    let handled = poll_discovery_once_with_options(
        &lease_client,
        "worker-no-root-1",
        60,
        Arc::clone(&budget),
        CancellationToken::new(),
        DiscoveryOptions {
            allowed_backup_dir: None,
            table_concurrency: None,
        },
    )
    .await
    .expect("poll_discovery_once_with_options without root");
    assert!(handled);
    let no_root_jobs: Vec<DiscoveryJob> = http
        .get(format!(
            "{base_url}/api/connections/{}/discovery-jobs",
            no_root_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list jobs")
        .json()
        .await
        .expect("jobs json");
    assert_eq!(no_root_jobs[0].status, DiscoveryJobStatus::Failed);
    let no_root_detail = no_root_jobs[0].error_detail.as_deref().unwrap_or("");
    assert!(
        no_root_detail.contains("--allowed-backup-dir"),
        "expected actionable --allowed-backup-dir diagnostic, got: {no_root_detail}"
    );
    assert_ne!(no_root_detail, UNIFORM_LOCAL_SOURCE_ERROR);

    // 4. Verify cloud s3:// URI returns an actionable InvalidConfig diagnostic instead of the
    //    opaque local read/decode error.
    let s3_conn: Connection = http
        .post(format!("{base_url}/api/connections"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "worker-s3-uri",
            "kind": "mssql-bak",
            "config": { "uri": "s3://synthetic-bucket/sample.bak" },
            "secret_id": null
        }))
        .send()
        .await
        .expect("create s3 conn")
        .json()
        .await
        .expect("s3 conn json");
    let enq_s3 = http
        .post(format!(
            "{base_url}/api/connections/{}/discover",
            s3_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("enqueue s3");
    assert_eq!(enq_s3.status(), reqwest::StatusCode::ACCEPTED);
    let handled_s3 = poll_discovery_once_with_options(
        &lease_client,
        "worker-s3-1",
        60,
        Arc::clone(&budget),
        CancellationToken::new(),
        DiscoveryOptions {
            allowed_backup_dir: Some(&backups_dir),
            table_concurrency: None,
        },
    )
    .await
    .expect("poll_discovery_once_with_options for s3");
    assert!(handled_s3);
    let s3_jobs: Vec<DiscoveryJob> = http
        .get(format!(
            "{base_url}/api/connections/{}/discovery-jobs",
            s3_conn.id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list s3 jobs")
        .json()
        .await
        .expect("s3 jobs json");
    assert_eq!(s3_jobs[0].status, DiscoveryJobStatus::Failed);
    let s3_detail = s3_jobs[0].error_detail.as_deref().unwrap_or("");
    assert!(
        s3_detail.contains("s3://") && s3_detail.contains("local .bak"),
        "expected actionable cloud URI diagnostic, got: {s3_detail}"
    );
    assert_ne!(s3_detail, UNIFORM_LOCAL_SOURCE_ERROR);

    server_handle.abort();
    let _ = std::fs::remove_dir_all(&run_dir);
}

#[tokio::test]
async fn discovery_dispatches_enabled_custom_rule_packs_alongside_builtins() {
    let store = Arc::new(InMemoryStore::new());
    let admin_hash = hash_password_async(secret_string("AdminCustomRules#1234"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "admin-custom-rules".to_owned(),
            display_name: "Admin Custom Rules".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    let app = build_router(AppState::new(store));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let base_url = format!("http://{addr}");
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let http = reqwest::Client::new();
    let login: LoginResponse = http
        .post(format!("{base_url}/api/auth/login"))
        .json(&json!({
            "username": "admin-custom-rules",
            "password": "AdminCustomRules#1234"
        }))
        .send()
        .await
        .expect("login")
        .json()
        .await
        .expect("login json");
    let token = login.access_token;

    // Create one enabled custom rule pack and one disabled custom rule pack.
    let create_enabled = http
        .post(format!("{base_url}/api/classification-rules"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "clinical-custom-ids",
            "version": "1.0.0",
            "description": "Custom clinic member chart identifiers",
            "enabled": true,
            "rules": [{
                "id": "custom.member_mrn_ext",
                "description": "External member MRN or clinic chart code",
                "label": "phi.direct",
                "name_pattern": "(?:^|_)(?:member_mrn_ext|clinic_chart_code)(?:$|_)",
                "preferred_types": ["string"],
                "required_types": [],
                "base_score": 0.90,
                "type_match_bonus": 0.04
            }]
        }))
        .send()
        .await
        .expect("create enabled pack");
    assert_eq!(create_enabled.status(), reqwest::StatusCode::CREATED);

    let create_disabled = http
        .post(format!("{base_url}/api/classification-rules"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "disabled-billing-pack",
            "version": "1.0.0",
            "description": "Disabled pack must not be dispatched",
            "enabled": false,
            "rules": [{
                "id": "custom.ignored_billing_code",
                "description": "Should not fire while disabled",
                "label": "pii",
                "name_pattern": "(?:^|_)ignored_billing_code(?:$|_)",
                "preferred_types": ["string"],
                "required_types": [],
                "base_score": 0.92,
                "type_match_bonus": 0.02
            }]
        }))
        .send()
        .await
        .expect("create disabled pack");
    assert_eq!(create_disabled.status(), reqwest::StatusCode::CREATED);

    // Register connection and enqueue discovery job.
    let conn: Connection = http
        .post(format!("{base_url}/api/connections"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "pg-custom-rules-src",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "clinic" }
        }))
        .send()
        .await
        .expect("create conn")
        .json()
        .await
        .expect("conn json");

    let enq = http
        .post(format!("{base_url}/api/connections/{}/discover", conn.id))
        .bearer_auth(&token)
        .send()
        .await
        .expect("enqueue");
    assert_eq!(enq.status(), reqwest::StatusCode::ACCEPTED);

    let lease_client =
        HttpLeaseClient::new(base_url.clone(), secret_string(&token)).expect("client");
    let leased = lease_client
        .lease_next_discovery("worker-custom-rules-1", 60)
        .await
        .expect("lease")
        .expect("leased job");
    assert_eq!(leased.custom_rule_packs.len(), 1);
    assert_eq!(leased.custom_rule_packs[0].name, "clinical-custom-ids");

    // Populate a synthetic PostgresSource containing a custom column, a built-in HIPAA column,
    // and a column matching only the disabled pack.
    let mut backend = InMemoryPostgresBackend::new();
    let table_meta = TableMeta {
        id: TableId::new("public", "member_charts"),
        columns: vec![
            ColumnMeta {
                ordinal: 0,
                name: "clinic_chart_code".to_owned(),
                native_type: NativeType::new("text"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                ordinal: 1,
                name: "ssn".to_owned(),
                native_type: NativeType::new("text"),
                logical_type: LogicalType::Utf8,
                nullable: true,
                is_primary_key: false,
            },
            ColumnMeta {
                ordinal: 2,
                name: "ignored_billing_code".to_owned(),
                native_type: NativeType::new("text"),
                logical_type: LogicalType::Utf8,
                nullable: true,
                is_primary_key: false,
            },
        ],
        primary_key: Vec::new(),
        estimated_rows: Some(2),
        estimated_bytes: Some(128),
        foreign_keys: Vec::new(),
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("clinic_chart_code", DataType::Utf8, false),
        Field::new("ssn", DataType::Utf8, true),
        Field::new("ignored_billing_code", DataType::Utf8, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["MRN-SYN-1001", "MRN-SYN-1002"])),
            Arc::new(StringArray::from(vec![
                Some("900-12-3456"),
                Some("900-98-7654"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("BILL-SYN-01"),
                Some("BILL-SYN-02"),
            ])),
        ],
    )
    .expect("batch");
    backend
        .add_table_batches(table_meta, &[batch])
        .expect("add batches");

    let pg_source = PostgresSource::new(Arc::new(backend));
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("discovery-custom-rules"),
        budget,
        CancellationToken::new(),
    );
    let complete_req = discover_and_classify_source_with_concurrency(
        &ctx,
        "worker-custom-rules-1",
        &leased.connection,
        &pg_source,
        &leased.custom_rule_packs,
        DEFAULT_DISCOVERY_TABLE_CONCURRENCY,
    )
    .await
    .expect("discover and classify");

    let custom_sug = complete_req
        .suggestions
        .iter()
        .find(|s| s.column_name == "clinic_chart_code")
        .expect("custom rule must emit suggestion for clinic_chart_code");
    assert_eq!(custom_sug.detector, "custom.member_mrn_ext");
    assert_eq!(
        custom_sug.suggested_label,
        unbak_server::models::ClassificationLabel::PhiDirect
    );

    let builtin_sug = complete_req
        .suggestions
        .iter()
        .find(|s| s.column_name == "ssn")
        .expect("built-in hipaa-18 pack must still emit suggestion for ssn");
    assert_eq!(
        builtin_sug.suggested_label,
        unbak_server::models::ClassificationLabel::PhiDirect
    );

    assert!(
        complete_req
            .suggestions
            .iter()
            .all(|s| s.column_name != "ignored_billing_code"),
        "disabled custom rule pack must not fire during discovery"
    );

    server_handle.abort();
}

fn build_wide_synthetic_table(
    table_name: &str,
    column_count: usize,
    row_count: usize,
) -> (TableMeta, RecordBatch) {
    let mut columns = Vec::with_capacity(column_count);
    let mut fields = Vec::with_capacity(column_count);
    let mut arrays: Vec<Arc<dyn arrow_array::Array>> = Vec::with_capacity(column_count);

    for idx in 0..column_count {
        let col_name = match idx {
            0 => "ssn".to_owned(),
            1 => "email".to_owned(),
            _ => format!("clinical_notes_{idx:03}"),
        };
        columns.push(ColumnMeta {
            ordinal: u32::try_from(idx).expect("ordinal fits u32"),
            name: col_name.clone(),
            native_type: NativeType::new("text"),
            logical_type: LogicalType::Utf8,
            nullable: true,
            is_primary_key: false,
        });
        fields.push(Field::new(&col_name, DataType::Utf8, true));

        let values: Vec<Option<String>> = (0..row_count)
            .map(|row| match idx {
                0 => Some(format!("900-{:02}-{:04}", (row % 89) + 10, 1000 + row)),
                1 => Some(format!("member.{row}@example.invalid")),
                _ => Some(format!(
                    "Synthetic visit note #{row} for column {idx}: routine follow-up with \
                     unstructured observations and reference code REF-{idx:03}-{row:04}."
                )),
            })
            .collect();
        arrays.push(Arc::new(StringArray::from(values)));
    }

    let table_meta = TableMeta {
        id: TableId::new("dbo", table_name),
        columns,
        primary_key: Vec::new(),
        foreign_keys: Vec::new(),
        estimated_rows: Some(u64::try_from(row_count).expect("u64")),
        estimated_bytes: None,
    };
    let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays).expect("wide batch");
    (table_meta, batch)
}

struct RecordingDiscoveryClient {
    leased: std::sync::Mutex<Option<unbak_server::models::LeasedDiscoveryJob>>,
    heartbeats: std::sync::atomic::AtomicUsize,
    completed: std::sync::Mutex<Option<unbak_server::models::CompleteDiscoveryJobRequest>>,
    failed: std::sync::Mutex<Option<String>>,
}

impl DiscoveryLeaseClient for RecordingDiscoveryClient {
    async fn lease_next_discovery(
        &self,
        _worker_id: &str,
        _lease_ttl_secs: i64,
    ) -> unbak_worker::Result<Option<unbak_server::models::LeasedDiscoveryJob>> {
        Ok(self.leased.lock().expect("leased lock").take())
    }

    async fn heartbeat_discovery(
        &self,
        job_id: uuid::Uuid,
        worker_id: &str,
        _lease_ttl_secs: i64,
    ) -> unbak_worker::Result<DiscoveryJob> {
        self.heartbeats
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(DiscoveryJob {
            id: job_id,
            connection_id: uuid::Uuid::new_v4(),
            status: DiscoveryJobStatus::Leased,
            trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
            requested_by: None,
            lease_owner: Some(worker_id.to_owned()),
            lease_expires_at: None,
            snapshot_id: None,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: None,
            created_at: jiff::Timestamp::now(),
            started_at: Some(jiff::Timestamp::now()),
            finished_at: None,
            worker_zone: None,
        })
    }

    async fn complete_discovery(
        &self,
        job_id: uuid::Uuid,
        req: unbak_server::models::CompleteDiscoveryJobRequest,
    ) -> unbak_worker::Result<unbak_server::models::CompleteDiscoveryJobResponse> {
        let tables_discovered = u32::try_from(req.tables.len()).unwrap_or(u32::MAX);
        let suggestions_registered = u32::try_from(req.suggestions.len()).unwrap_or(u32::MAX);
        let snapshot_key = req.snapshot_key.clone();
        let database_name = req.database_name.clone();
        let backup_lsn = req.backup_lsn.clone();
        *self.completed.lock().expect("completed lock") = Some(req);
        let now = jiff::Timestamp::now();
        let snap_id = uuid::Uuid::new_v4();
        let conn_id = uuid::Uuid::new_v4();
        Ok(unbak_server::models::CompleteDiscoveryJobResponse {
            job: DiscoveryJob {
                id: job_id,
                connection_id: conn_id,
                status: DiscoveryJobStatus::Completed,
                trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
                requested_by: None,
                lease_owner: Some("worker-wide-1".to_owned()),
                lease_expires_at: None,
                snapshot_id: Some(snap_id),
                tables_discovered,
                suggestions_registered,
                error_detail: None,
                created_at: now,
                started_at: Some(now),
                finished_at: Some(now),
                worker_zone: None,
            },
            snapshot: SourceSnapshot {
                id: snap_id,
                connection_id: conn_id,
                snapshot_key,
                database_name,
                backup_lsn,
                content_hash: None,
                discovered_at: now,
                is_sample: false,
            },
            schema_changes_detected: 0,
            breaking_changes_detected: 0,
            idempotent_retry: false,
        })
    }

    async fn fail_discovery(
        &self,
        job_id: uuid::Uuid,
        worker_id: &str,
        error_detail: &str,
    ) -> unbak_worker::Result<DiscoveryJob> {
        *self.failed.lock().expect("failed lock") = Some(error_detail.to_owned());
        Ok(DiscoveryJob {
            id: job_id,
            connection_id: uuid::Uuid::new_v4(),
            status: DiscoveryJobStatus::Failed,
            trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
            requested_by: None,
            lease_owner: Some(worker_id.to_owned()),
            lease_expires_at: None,
            snapshot_id: None,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: Some(error_detail.to_owned()),
            created_at: jiff::Timestamp::now(),
            started_at: Some(jiff::Timestamp::now()),
            finished_at: Some(jiff::Timestamp::now()),
            worker_zone: None,
        })
    }
}

#[tokio::test(flavor = "current_thread")]
async fn process_leased_discovery_sends_heartbeats_during_wide_table_classification() {
    let mut backend = InMemoryPostgresBackend::new();
    let (table_meta, batch) = build_wide_synthetic_table("wide_clinical_notes", 260, 256);
    backend
        .add_table_batches(table_meta, &[batch])
        .expect("insert wide table");
    let source = Arc::new(PostgresSource::new(Arc::new(backend)));

    let now = jiff::Timestamp::now();
    let conn_id = uuid::Uuid::new_v4();
    let conn = Connection {
        id: conn_id,
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        name: "wide-synthetic-pg".to_owned(),
        kind: "postgres".to_owned(),
        config: json!({ "host": "db.example.invalid" }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: None,
        created_at: now,
        latest_snapshot_id: None,
        is_sample: false,
        worker_zone: None,
    };
    let leased = unbak_server::models::LeasedDiscoveryJob {
        job: DiscoveryJob {
            id: uuid::Uuid::new_v4(),
            connection_id: conn_id,
            status: DiscoveryJobStatus::Leased,
            trigger_source: unbak_server::models::DiscoveryJobTrigger::Manual,
            requested_by: None,
            lease_owner: Some("worker-wide-1".to_owned()),
            lease_expires_at: None,
            snapshot_id: None,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: None,
            created_at: now,
            started_at: Some(now),
            finished_at: None,
            worker_zone: None,
        },
        connection: conn,
        custom_rule_packs: Vec::new(),
    };

    let client = RecordingDiscoveryClient {
        leased: std::sync::Mutex::new(Some(leased)),
        heartbeats: std::sync::atomic::AtomicUsize::new(0),
        completed: std::sync::Mutex::new(None),
        failed: std::sync::Mutex::new(None),
    };

    // Spawn a concurrent async task on the same single-threaded Tokio runtime to prove
    // async worker threads stay responsive during wide-table classification.
    let concurrent_ticks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ticks_bg = Arc::clone(&concurrent_ticks);
    let stop_ticker = CancellationToken::new();
    let stop_ticker_bg = stop_ticker.clone();
    let ticker_handle = tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(5));
        interval.tick().await;
        loop {
            tokio::select! {
                _ = stop_ticker_bg.cancelled() => break,
                _ = interval.tick() => {
                    ticks_bg.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
    });

    let ticks_during_classify = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ticks_for_exec = Arc::clone(&concurrent_ticks);
    let during_for_exec = Arc::clone(&ticks_during_classify);
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let source_for_exec = Arc::clone(&source);
    let handled = unbak_worker::poll_discovery_once_with(
        &client,
        "worker-wide-1",
        2,
        Arc::clone(&budget),
        CancellationToken::new(),
        move |wid, conn, custom_packs, b, c| async move {
            let ctx = Ctx::new(RunId::new("wide-heartbeat-test"), b, c);
            let res = discover_and_classify_source_with_concurrency(
                &ctx,
                &wid,
                &conn,
                source_for_exec.as_ref(),
                &custom_packs,
                DEFAULT_DISCOVERY_TABLE_CONCURRENCY,
            )
            .await;
            during_for_exec.store(
                ticks_for_exec.load(std::sync::atomic::Ordering::SeqCst),
                std::sync::atomic::Ordering::SeqCst,
            );
            // Ensure the minimum 1s lease heartbeat interval fires even on fast CPUs
            // where wide-table classification finishes in under a second.
            tokio::time::sleep(std::time::Duration::from_millis(1150)).await;
            res
        },
    )
    .await
    .expect("poll_discovery_once_with");

    stop_ticker.cancel();
    ticker_handle.await.expect("ticker task");

    assert!(handled, "expected leased job to be processed");
    assert!(
        client.failed.lock().expect("failed lock").is_none(),
        "discovery job should not fail"
    );
    assert!(
        client.heartbeats.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "process_leased_discovery must deliver lease heartbeats on a single-threaded runtime while wide-table classification runs on spawn_blocking"
    );
    assert!(
        ticks_during_classify.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "concurrent async tasks on the same single-threaded runtime must remain responsive during classification"
    );
    assert!(
        concurrent_ticks.load(std::sync::atomic::Ordering::SeqCst) >= 5,
        "concurrent async tasks on the same single-threaded runtime must keep ticking during lease heartbeat window"
    );

    let completed = client
        .completed
        .lock()
        .expect("completed lock")
        .take()
        .expect("discovery job must complete");
    assert_eq!(completed.tables.len(), 1);
    assert!(
        completed.suggestions.len() >= 2,
        "expected SSN and email suggestions on wide table"
    );
    let serialized = serde_json::to_string(&completed).expect("serialize");
    assert!(!serialized.contains("900-10-1000"));
    assert!(!serialized.contains("member.0@example.invalid"));
    assert_eq!(
        budget.stats().in_use,
        0,
        "ByteBudget permits must be released after completion"
    );
}

struct SamplingSignalSource {
    inner: PostgresSource,
    sampling_done: Arc<tokio::sync::Notify>,
}

#[async_trait::async_trait]
impl unbak_core::Source for SamplingSignalSource {
    fn kind(&self) -> &'static str {
        self.inner.kind()
    }

    async fn discover(&self, ctx: &Ctx) -> unbak_core::Result<unbak_core::Catalog> {
        self.inner.discover(ctx).await
    }

    async fn sample(
        &self,
        ctx: &Ctx,
        req: unbak_core::SampleRequest,
    ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
        let mut inner_stream = self.inner.sample(ctx, req).await?;
        let mut collected = Vec::new();
        while let Some(item) = futures::StreamExt::next(&mut inner_stream).await {
            collected.push(item);
        }
        let notify = Arc::clone(&self.sampling_done);
        let stream = futures::stream::unfold(
            (collected.into_iter(), Some(notify)),
            |(mut iter, notify)| async move {
                match iter.next() {
                    Some(batch) => Some((batch, (iter, notify))),
                    None => {
                        if let Some(n) = notify {
                            n.notify_one();
                        }
                        None
                    }
                }
            },
        );
        Ok(Box::pin(stream))
    }

    async fn plan(
        &self,
        ctx: &Ctx,
        sel: &unbak_core::Selection,
    ) -> unbak_core::Result<unbak_core::ReadPlan> {
        self.inner.plan(ctx, sel).await
    }

    async fn read(
        &self,
        ctx: &Ctx,
        part: &unbak_core::Partition,
    ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
        self.inner.read(ctx, part).await
    }

    fn capabilities(&self) -> unbak_core::SourceCaps {
        self.inner.capabilities()
    }
}

#[tokio::test(flavor = "current_thread")]
async fn discover_and_classify_source_aborts_on_cancellation_during_wide_classification() {
    let mut backend = InMemoryPostgresBackend::new();
    let (table_meta, batch) = build_wide_synthetic_table("wide_cancel_target", 240, 256);
    backend
        .add_table_batches(table_meta, &[batch])
        .expect("insert wide table");

    let sampling_done = Arc::new(tokio::sync::Notify::new());
    let source = SamplingSignalSource {
        inner: PostgresSource::new(Arc::new(backend)),
        sampling_done: Arc::clone(&sampling_done),
    };

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("wide-cancel-test"),
        Arc::clone(&budget),
        cancel.clone(),
    );
    let conn = Connection {
        id: uuid::Uuid::new_v4(),
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        name: "wide-cancel-pg".to_owned(),
        kind: "postgres".to_owned(),
        config: json!({ "host": "db.example.invalid" }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: None,
        created_at: jiff::Timestamp::now(),
        latest_snapshot_id: None,
        is_sample: false,
        worker_zone: None,
    };

    let cancel_trigger = cancel.clone();
    let canceller = tokio::spawn(async move {
        sampling_done.notified().await;
        // Yield so discover_and_classify_source_with_concurrency enters spawn_blocking before cancelling.
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        cancel_trigger.cancel();
    });

    let err = discover_and_classify_source_with_concurrency(
        &ctx,
        "worker-cancel-wide",
        &conn,
        &source,
        &[],
        DEFAULT_DISCOVERY_TABLE_CONCURRENCY,
    )
    .await
    .expect_err("cancellation during wide classification must abort discovery");

    canceller.await.expect("canceller task");
    assert!(
        matches!(
            err,
            unbak_worker::WorkerError::Core(unbak_core::Error::Cancelled)
        ),
        "expected WorkerError::Core(Error::Cancelled), got {err:?}"
    );
    assert_eq!(
        budget.stats().in_use,
        0,
        "ByteBudget permits must be released after cancellation"
    );
}

#[tokio::test]
async fn discover_and_classify_source_releases_byte_budget_sequentially_per_table() {
    let conn = Connection {
        id: uuid::Uuid::new_v4(),
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        name: "seq-budget-pg".to_owned(),
        kind: "postgres".to_owned(),
        config: json!({ "host": "db.example.invalid" }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: None,
        created_at: jiff::Timestamp::now(),
        latest_snapshot_id: None,
        is_sample: false,
        worker_zone: None,
    };

    // Measure exact single-table peak ByteBudget consumption first.
    let mut single_backend = InMemoryPostgresBackend::new();
    let (probe_meta, probe_batch) = build_wide_synthetic_table("seq_table_probe", 12, 64);
    single_backend
        .add_table_batches(probe_meta, &[probe_batch])
        .expect("insert probe table");
    let probe_source = PostgresSource::new(Arc::new(single_backend));
    let probe_budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("probe budget"));
    let probe_ctx = Ctx::new(
        RunId::new("seq-budget-probe"),
        Arc::clone(&probe_budget),
        CancellationToken::new(),
    );
    discover_and_classify_source_with_concurrency(
        &probe_ctx,
        "worker-seq-probe",
        &conn,
        &probe_source,
        &[],
        DEFAULT_DISCOVERY_TABLE_CONCURRENCY,
    )
    .await
    .expect("single-table probe discovery");
    let single_table_peak = probe_budget.stats().peak_in_use;
    assert!(single_table_peak > 0);
    assert_eq!(probe_budget.stats().in_use, 0);

    // Run 4 identical tables under a ByteBudget equal to single-table peak (far below 2 tables
    // held simultaneously), proving per-table permit release after each spawn_blocking task.
    let mut multi_backend = InMemoryPostgresBackend::new();
    for table_idx in 0..4 {
        let (table_meta, batch) =
            build_wide_synthetic_table(&format!("seq_table_{table_idx}"), 12, 64);
        multi_backend
            .add_table_batches(table_meta, &[batch])
            .expect("insert table");
    }
    let multi_source = PostgresSource::new(Arc::new(multi_backend));
    let tight_budget = Arc::new(ByteBudget::new(single_table_peak).expect("tight budget"));
    let multi_ctx = Ctx::new(
        RunId::new("seq-budget-multi"),
        Arc::clone(&tight_budget),
        CancellationToken::new(),
    );

    let completed = discover_and_classify_source_with_concurrency(
        &multi_ctx,
        "worker-seq-budget",
        &conn,
        &multi_source,
        &[],
        DEFAULT_DISCOVERY_TABLE_CONCURRENCY,
    )
    .await
    .expect("sequential per-table ByteBudget release must succeed under single-table cap");
    assert_eq!(completed.tables.len(), 4);
    assert!(
        tight_budget.stats().peak_in_use <= single_table_peak,
        "peak ByteBudget usage across 4 tables ({}) must not exceed single-table sampling ({single_table_peak})",
        tight_budget.stats().peak_in_use
    );
    assert_eq!(tight_budget.stats().in_use, 0);
}

struct DelayedConcurrentSource {
    inner: PostgresSource,
    sample_delay: std::time::Duration,
    active_samplers: Arc<std::sync::atomic::AtomicUsize>,
    peak_active_samplers: Arc<std::sync::atomic::AtomicUsize>,
}

#[async_trait::async_trait]
impl unbak_core::Source for DelayedConcurrentSource {
    fn kind(&self) -> &'static str {
        self.inner.kind()
    }

    async fn discover(&self, ctx: &Ctx) -> unbak_core::Result<unbak_core::Catalog> {
        self.inner.discover(ctx).await
    }

    async fn sample(
        &self,
        ctx: &Ctx,
        req: unbak_core::SampleRequest,
    ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
        let now_active = self
            .active_samplers
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
            + 1;
        self.peak_active_samplers
            .fetch_max(now_active, std::sync::atomic::Ordering::AcqRel);

        let stream = self.inner.sample(ctx, req).await;
        tokio::time::sleep(self.sample_delay).await;
        self.active_samplers
            .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
        stream
    }

    async fn plan(
        &self,
        ctx: &Ctx,
        sel: &unbak_core::Selection,
    ) -> unbak_core::Result<unbak_core::ReadPlan> {
        self.inner.plan(ctx, sel).await
    }

    async fn read(
        &self,
        ctx: &Ctx,
        part: &unbak_core::Partition,
    ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
        self.inner.read(ctx, part).await
    }

    fn capabilities(&self) -> unbak_core::SourceCaps {
        self.inner.capabilities()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discover_and_classify_source_runs_tables_concurrently_with_deterministic_order() {
    let mut backend = InMemoryPostgresBackend::new();
    for table_idx in 0..16 {
        let (table_meta, batch) =
            build_wide_synthetic_table(&format!("conc_table_{table_idx:02}"), 8, 64);
        backend
            .add_table_batches(table_meta, &[batch])
            .expect("insert table");
    }
    let shared_backend: Arc<dyn source_postgres::PostgresBackend> = Arc::new(backend);

    let conn = Connection {
        id: uuid::Uuid::new_v4(),
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        name: "concurrent-pg".to_owned(),
        kind: "postgres".to_owned(),
        config: json!({ "host": "db.example.invalid" }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: None,
        created_at: jiff::Timestamp::now(),
        latest_snapshot_id: None,
        is_sample: false,
        worker_zone: None,
    };

    let sample_delay = std::time::Duration::from_millis(20);

    // Baseline: concurrency 1.
    let serial_active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let serial_peak = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let serial_source = DelayedConcurrentSource {
        inner: PostgresSource::new(Arc::clone(&shared_backend)),
        sample_delay,
        active_samplers: Arc::clone(&serial_active),
        peak_active_samplers: Arc::clone(&serial_peak),
    };
    let serial_budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("serial budget"));
    let serial_ctx = Ctx::new(
        RunId::new("conc-test-serial"),
        Arc::clone(&serial_budget),
        CancellationToken::new(),
    );
    let serial_res = discover_and_classify_source_with_concurrency(
        &serial_ctx,
        "worker-serial",
        &conn,
        &serial_source,
        &[],
        1,
    )
    .await
    .expect("serial discovery");
    assert_eq!(serial_peak.load(std::sync::atomic::Ordering::Acquire), 1);
    assert_eq!(serial_budget.stats().in_use, 0);

    // Concurrent: concurrency 4.
    let conc_active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let conc_peak = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let conc_source = DelayedConcurrentSource {
        inner: PostgresSource::new(shared_backend),
        sample_delay,
        active_samplers: Arc::clone(&conc_active),
        peak_active_samplers: Arc::clone(&conc_peak),
    };
    let conc_budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("conc budget"));
    let conc_ctx = Ctx::new(
        RunId::new("conc-test-parallel"),
        Arc::clone(&conc_budget),
        CancellationToken::new(),
    );
    let conc_res = discover_and_classify_source_with_concurrency(
        &conc_ctx,
        "worker-conc",
        &conn,
        &conc_source,
        &[],
        4,
    )
    .await
    .expect("concurrent discovery");

    assert_eq!(
        conc_peak.load(std::sync::atomic::Ordering::Acquire),
        4,
        "expected 4 tables to sample concurrently"
    );
    assert_eq!(conc_budget.stats().in_use, 0);
    assert_eq!(conc_res.tables.len(), serial_res.tables.len());
    let serial_table_names: Vec<(&str, &str)> = serial_res
        .tables
        .iter()
        .map(|t| (t.schema_name.as_str(), t.table_name.as_str()))
        .collect();
    let conc_table_names: Vec<(&str, &str)> = conc_res
        .tables
        .iter()
        .map(|t| (t.schema_name.as_str(), t.table_name.as_str()))
        .collect();
    assert_eq!(conc_table_names, serial_table_names);

    let serial_sug: Vec<_> = serial_res
        .suggestions
        .iter()
        .map(|s| {
            (
                s.table_ref.as_str(),
                s.column_name.as_str(),
                s.suggested_label,
                s.detector.as_str(),
                &s.masked_samples,
            )
        })
        .collect();
    let conc_sug: Vec<_> = conc_res
        .suggestions
        .iter()
        .map(|s| {
            (
                s.table_ref.as_str(),
                s.column_name.as_str(),
                s.suggested_label,
                s.detector.as_str(),
                &s.masked_samples,
            )
        })
        .collect();
    assert_eq!(
        conc_sug, serial_sug,
        "concurrent discovery must preserve exact suggestion ordering and masked previews"
    );
}

struct FailMidFlightSource {
    inner: PostgresSource,
    fail_table: String,
    probe_table: String,
    barrier: Arc<tokio::sync::Barrier>,
    siblings_cancelled: Arc<std::sync::atomic::AtomicUsize>,
}

#[async_trait::async_trait]
impl unbak_core::Source for FailMidFlightSource {
    fn kind(&self) -> &'static str {
        self.inner.kind()
    }

    async fn discover(&self, ctx: &Ctx) -> unbak_core::Result<unbak_core::Catalog> {
        self.inner.discover(ctx).await
    }

    async fn sample(
        &self,
        ctx: &Ctx,
        req: unbak_core::SampleRequest,
    ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
        if req.table.name == self.probe_table {
            return self.inner.sample(ctx, req).await;
        }

        // Wait until all 3 concurrent siblings (2 healthy + 1 failing) are simultaneously in-flight.
        self.barrier.wait().await;

        if req.table.name == self.fail_table {
            return Err(unbak_core::Error::data(
                "synthetic_fail_source",
                "simulated mid-flight decode failure",
            ));
        }

        // Yield one batch so the sibling acquires a real ByteBudget permit, then wait for
        // scoped child cancellation from the failing sibling.
        let mut inner_stream = self.inner.sample(ctx, req).await?;
        let first_batch = futures::StreamExt::next(&mut inner_stream).await;
        let cancel = ctx.cancel().clone();
        let siblings_cancelled = Arc::clone(&self.siblings_cancelled);
        let stream = futures::stream::unfold(
            (first_batch, cancel, siblings_cancelled),
            |(mut first, cancel, siblings_cancelled)| async move {
                if let Some(item) = first.take() {
                    return Some((item, (None, cancel, siblings_cancelled)));
                }
                cancel.cancelled().await;
                siblings_cancelled.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                Some((
                    Err(unbak_core::Error::Cancelled),
                    (None, cancel, siblings_cancelled),
                ))
            },
        );
        Ok(Box::pin(stream))
    }

    async fn plan(
        &self,
        ctx: &Ctx,
        sel: &unbak_core::Selection,
    ) -> unbak_core::Result<unbak_core::ReadPlan> {
        self.inner.plan(ctx, sel).await
    }

    async fn read(
        &self,
        ctx: &Ctx,
        part: &unbak_core::Partition,
    ) -> unbak_core::Result<unbak_core::SendableBatchStream> {
        self.inner.read(ctx, part).await
    }

    fn capabilities(&self) -> unbak_core::SourceCaps {
        self.inner.capabilities()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discover_and_classify_source_cancels_siblings_and_releases_permits_on_midflight_error() {
    let mut backend = InMemoryPostgresBackend::new();
    for table_idx in 0..6 {
        let (table_meta, batch) =
            build_wide_synthetic_table(&format!("fail_table_{table_idx:02}"), 8, 64);
        backend
            .add_table_batches(table_meta, &[batch])
            .expect("insert table");
    }

    let siblings_cancelled = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let source = FailMidFlightSource {
        inner: PostgresSource::new(Arc::new(backend)),
        probe_table: "fail_table_00".to_owned(),
        fail_table: "fail_table_03".to_owned(),
        barrier: Arc::new(tokio::sync::Barrier::new(3)),
        siblings_cancelled: Arc::clone(&siblings_cancelled),
    };

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let parent_cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("fail-midflight-test"),
        Arc::clone(&budget),
        parent_cancel.clone(),
    );
    let conn = Connection {
        id: uuid::Uuid::new_v4(),
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        name: "fail-midflight-pg".to_owned(),
        kind: "postgres".to_owned(),
        config: json!({ "host": "db.example.invalid" }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: None,
        created_at: jiff::Timestamp::now(),
        latest_snapshot_id: None,
        is_sample: false,
        worker_zone: None,
    };

    let err = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        discover_and_classify_source_with_concurrency(&ctx, "worker-fail", &conn, &source, &[], 3),
    )
    .await
    .expect("sibling cancellation must complete promptly without hanging")
    .expect_err("mid-flight table decode failure must fail discovery");

    assert!(
        matches!(
            err,
            unbak_worker::WorkerError::Core(ref core_err)
                if core_err.kind() == unbak_core::ErrorKind::Data
        ),
        "expected root Data error (not masked by sibling Cancelled), got {err:?}"
    );
    assert!(
        !parent_cancel.is_cancelled(),
        "sibling error cancellation must be scoped to a child token, not parent ctx"
    );
    assert_eq!(
        budget.stats().in_use,
        0,
        "all ByteBudget permits must be released before returning on mid-flight error"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discover_and_classify_source_completes_multi_batch_tables_under_tight_single_table_budget()
{
    let conn = Connection {
        id: uuid::Uuid::new_v4(),
        workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
        name: "tight-multibatch-pg".to_owned(),
        kind: "postgres".to_owned(),
        config: json!({ "host": "db.example.invalid" }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: None,
        created_at: jiff::Timestamp::now(),
        latest_snapshot_id: None,
        is_sample: false,
        worker_zone: None,
    };

    // Build a single multi-batch table (4 batches x 64 rows = 256 rows) to measure exact peak.
    let (probe_meta, probe_batch) = build_wide_synthetic_table("mb_table_probe", 12, 64);
    let mut probe_backend = InMemoryPostgresBackend::new();
    probe_backend
        .add_table_batches(
            probe_meta,
            &[
                probe_batch.clone(),
                probe_batch.clone(),
                probe_batch.clone(),
                probe_batch,
            ],
        )
        .expect("insert multi-batch probe table");
    let probe_source = PostgresSource::new(Arc::new(probe_backend));
    let probe_budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("probe budget"));
    let probe_ctx = Ctx::new(
        RunId::new("tight-mb-probe"),
        Arc::clone(&probe_budget),
        CancellationToken::new(),
    );
    discover_and_classify_source_with_concurrency(
        &probe_ctx,
        "worker-probe",
        &conn,
        &probe_source,
        &[],
        4,
    )
    .await
    .expect("single-table multi-batch probe");
    let single_table_peak = probe_budget.stats().peak_in_use;
    assert!(single_table_peak > 0);
    assert_eq!(probe_budget.stats().in_use, 0);

    // Run 4 identical multi-batch tables with concurrency=4 requested under a ByteBudget equal to
    // a single table's peak. Headroom gating must drop concurrency to 1 and avoid FIFO deadlock.
    let mut multi_backend = InMemoryPostgresBackend::new();
    for table_idx in 0..4 {
        let (table_meta, batch) =
            build_wide_synthetic_table(&format!("mb_table_{table_idx}"), 12, 64);
        multi_backend
            .add_table_batches(
                table_meta,
                &[batch.clone(), batch.clone(), batch.clone(), batch],
            )
            .expect("insert multi-batch table");
    }
    let multi_source = PostgresSource::new(Arc::new(multi_backend));
    let tight_budget = Arc::new(ByteBudget::new(single_table_peak).expect("tight budget"));
    let multi_ctx = Ctx::new(
        RunId::new("tight-mb-multi"),
        Arc::clone(&tight_budget),
        CancellationToken::new(),
    );

    let completed = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        discover_and_classify_source_with_concurrency(
            &multi_ctx,
            "worker-tight-mb",
            &conn,
            &multi_source,
            &[],
            4,
        ),
    )
    .await
    .expect("tight-budget multi-batch discovery must not deadlock or time out")
    .expect("tight-budget multi-batch discovery must succeed");

    assert_eq!(completed.tables.len(), 4);
    assert!(
        tight_budget.stats().peak_in_use <= single_table_peak,
        "peak ByteBudget usage ({}) must stay within single-table cap ({single_table_peak})",
        tight_budget.stats().peak_in_use
    );
    assert_eq!(tight_budget.stats().in_use, 0);
}

#[test]
fn worker_config_validates_discovery_table_concurrency() {
    let mut cfg = WorkerConfig::new("worker-disc-conc");
    assert_eq!(cfg.discovery_table_concurrency, None);

    cfg.discovery_table_concurrency = Some(0);
    assert!(
        WorkerRunner::new(cfg.clone()).is_err(),
        "discovery_table_concurrency = Some(0) must be rejected"
    );

    cfg.discovery_table_concurrency = Some(4);
    let runner = WorkerRunner::new(cfg).expect("valid discovery_table_concurrency");
    assert_eq!(runner.config().discovery_table_concurrency, Some(4));
}
