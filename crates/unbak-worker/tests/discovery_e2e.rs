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
    DiscoveryLeaseClient, HttpLeaseClient, discover_and_classify_source, poll_discovery_once,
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
    let complete_req =
        discover_and_classify_source(&ctx, "worker-local-1", &leased.connection, &pg_source)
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

    // 5. Register a `first-run-bak` connection with a missing local path and verify `poll_discovery_once`
    // marks the job failed with a sanitized error message.
    let bak_conn: Connection = http
        .post(format!("{base_url}/api/connections"))
        .bearer_auth(&token)
        .json(&json!({
            "name": "first-run-bak",
            "kind": "mssql-bak",
            "config": { "uri": "file:///nonexistent/synthetic-missing.bak" },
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
    assert!(!err_detail.is_empty());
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
            "config": { "uri": "file:///synthetic/cancel.bak" },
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
        |_wid, _conn, _b, c| async move {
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
    let budget_err =
        discover_and_classify_source(&tiny_ctx, "worker-local-1", &leased.connection, &pg_source)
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
}
