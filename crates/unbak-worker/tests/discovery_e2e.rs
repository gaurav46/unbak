//! End-to-end integration test exercising `unbak-worker` (`HttpLeaseClient` + discovery executor +
//! `unbak-classify` under `ByteBudget`) against a live in-process `unbak-server` HTTP listener.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use serde_json::json;
use source_postgres::{InMemoryPostgresBackend, PostgresSource};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, ColumnMeta, Ctx, RunId, Sensitive, TableId, TableMeta, Zeroizing};
use unbak_server::models::{
    CatalogResponse, ClassificationSuggestion, Connection, DiscoveryJob, DiscoveryJobStatus,
    LoginResponse, Role, SourceSnapshot,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use unbak_types::{LogicalType, NativeType};
use unbak_worker::{
    DiscoveryLeaseClient, HttpLeaseClient, UNIFORM_LOCAL_SOURCE_ERROR,
    discover_and_classify_source, poll_discovery_once,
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

    // Run real `discover_and_classify_source` against a populated `PostgresSource` with synthetic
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
    let complete_req = discover_and_classify_source(
        &ctx,
        "worker-local-1",
        &leased.connection,
        &pg_source,
        &leased.custom_rule_packs,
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

    let suggestions: Vec<ClassificationSuggestion> = http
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
    assert!(suggestions.len() >= 2);
    let suggestions_json = serde_json::to_string(&suggestions).expect("json");
    assert!(!suggestions_json.contains("900-12-3456"));
    assert!(!suggestions_json.contains("alex.synthetic@example.invalid"));

    // 5. Register a `first-run-bak` connection with a missing relative path inside a configured
    // backup root and verify `poll_discovery_once` marks the job failed with the uniform sanitized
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

    let handled = poll_discovery_once(
        &lease_client,
        "worker-local-1",
        60,
        Arc::clone(&budget),
        CancellationToken::new(),
        Some(&backup_root),
    )
    .await
    .expect("poll_discovery_once");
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
    let budget_err = discover_and_classify_source(
        &tiny_ctx,
        "worker-local-1",
        &leased.connection,
        &pg_source,
        &[],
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
    store
        .create_user(NewUser {
            username: "op.confine.e2e".to_owned(),
            display_name: "Synthetic Operator".to_owned(),
            password_hash: hash,
            roles: vec![Role::Operator],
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

        let handled = poll_discovery_once(
            &lease_client,
            "worker-confine-1",
            60,
            Arc::clone(&budget),
            CancellationToken::new(),
            Some(&backups_dir),
        )
        .await
        .expect("poll_discovery_once");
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
        observed_errors.windows(2).all(|pair| pair[0] == pair[1]),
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
    let handled = poll_discovery_once(
        &lease_client,
        "worker-no-root-1",
        60,
        Arc::clone(&budget),
        CancellationToken::new(),
        None,
    )
    .await
    .expect("poll_discovery_once without root");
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
    let handled_s3 = poll_discovery_once(
        &lease_client,
        "worker-s3-1",
        60,
        Arc::clone(&budget),
        CancellationToken::new(),
        Some(&backups_dir),
    )
    .await
    .expect("poll_discovery_once for s3");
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
    let complete_req = discover_and_classify_source(
        &ctx,
        "worker-custom-rules-1",
        &leased.connection,
        &pg_source,
        &leased.custom_rule_packs,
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
