//! Integration tests for the refreshable TTL catalog cache on [`PostgresSource`]:
//! - Single-flight coalescing across concurrent `plan` and `read` calls on a cold cache.
//! - Prompt [`CoreError::Cancelled`] for waiters cancelled while waiting on `refresh_lock`.
//! - Live schema refresh via explicit [`Source::discover`], TTL expiry, `invalidate_catalog_cache`,
//!   `catalog_cache_ttl: None`, and `catalog_cache_ttl: Some(Duration::ZERO)`.
//! - Transient `backend.discover` error propagation without poisoning or clobbering valid cache.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use async_trait::async_trait;
use futures::StreamExt;
use source_postgres::{
    CopyRequest, DEFAULT_CATALOG_CACHE_TTL, InMemoryPostgresBackend, KeyBounds, PgCopyByteStream,
    PgResult, PgSourceError, PostgresBackend, PostgresConfig, PostgresSource,
};
use tokio::sync::{Notify, RwLock};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, Ctx, Error as CoreError, ErrorKind, Partition, PartitionSpec,
    Projection, RunId, SampleRequest, Selection, Source, TableId, TableMeta,
};
use unbak_types::{LogicalType, NativeType};

fn test_ctx(cancel: CancellationToken) -> Ctx {
    let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
    Ctx::new(RunId::new("pg-cache-test"), budget, cancel)
}

fn synthetic_table(schema_name: &str, table_name: &str, rows: i64) -> (TableMeta, RecordBatch) {
    let meta = TableMeta {
        id: TableId::new(schema_name, table_name),
        columns: vec![
            ColumnMeta {
                name: "id".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("int8"),
                logical_type: LogicalType::Int64,
                nullable: false,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "label".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("text"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: Vec::new(),
        estimated_rows: Some(u64::try_from(rows).unwrap_or(0)),
        estimated_bytes: Some(u64::try_from(rows).unwrap_or(0) * 32),
    };

    let arrow_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("label", DataType::Utf8, false),
    ]));
    let ids: Vec<i64> = (1..=rows).collect();
    let labels: Vec<String> = (1..=rows)
        .map(|i| format!("{table_name}-row-{i}"))
        .collect();
    let batch = RecordBatch::try_new(
        arrow_schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(labels)),
        ],
    )
    .expect("batch");
    (meta, batch)
}

struct ControllableBackend {
    inner: RwLock<InMemoryPostgresBackend>,
    discover_calls: AtomicUsize,
    fail_next_discover: AtomicBool,
    gate_started: Option<Arc<Notify>>,
    gate_release: Option<Arc<Notify>>,
}

impl ControllableBackend {
    fn new(inner: InMemoryPostgresBackend) -> Self {
        Self {
            inner: RwLock::new(inner),
            discover_calls: AtomicUsize::new(0),
            fail_next_discover: AtomicBool::new(false),
            gate_started: None,
            gate_release: None,
        }
    }

    fn with_discover_gate(mut self, started: Arc<Notify>, release: Arc<Notify>) -> Self {
        self.gate_started = Some(started);
        self.gate_release = Some(release);
        self
    }

    fn discover_calls(&self) -> usize {
        self.discover_calls.load(Ordering::SeqCst)
    }

    fn set_fail_next_discover(&self, fail: bool) {
        self.fail_next_discover.store(fail, Ordering::SeqCst);
    }

    async fn add_table(&self, meta: TableMeta, batch: &RecordBatch) {
        let mut guard = self.inner.write().await;
        guard
            .add_table_batches(meta, std::slice::from_ref(batch))
            .expect("add table");
    }
}

#[async_trait]
impl PostgresBackend for ControllableBackend {
    async fn discover(&self, ctx: &Ctx) -> PgResult<Catalog> {
        if ctx.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        let call_num = self.discover_calls.fetch_add(1, Ordering::SeqCst);

        if call_num == 0
            && let (Some(started), Some(release)) = (&self.gate_started, &self.gate_release)
        {
            // Like a real catalog query, the gated call observes the schema as of when it began,
            // even though its result is only delivered after the gate is released.
            let snapshot = self.inner.read().await.discover(ctx).await;
            started.notify_one();
            tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => {
                    return Err(PgSourceError::Core(CoreError::Cancelled));
                }
                () = release.notified() => {}
            }
            return snapshot;
        }

        if self.fail_next_discover.swap(false, Ordering::SeqCst) {
            return Err(PgSourceError::BackendTransient {
                context: "pg_catalog_discover",
                detail: "simulated transient connection reset".to_owned(),
            });
        }

        let guard = self.inner.read().await;
        guard.discover(ctx).await
    }

    async fn key_bounds(
        &self,
        ctx: &Ctx,
        table: &TableId,
        key_column: &str,
    ) -> PgResult<Option<KeyBounds>> {
        let guard = self.inner.read().await;
        guard.key_bounds(ctx, table, key_column).await
    }

    async fn copy_to_stdout(&self, ctx: &Ctx, request: CopyRequest) -> PgResult<Vec<u8>> {
        let guard = self.inner.read().await;
        guard.copy_to_stdout(ctx, request).await
    }

    async fn copy_to_stdout_stream(
        &self,
        ctx: &Ctx,
        request: CopyRequest,
    ) -> PgResult<PgCopyByteStream> {
        let guard = self.inner.read().await;
        guard.copy_to_stdout_stream(ctx, request).await
    }
}

#[tokio::test]
async fn cold_concurrent_plan_and_read_coalesce_single_flight_and_cancel_waiters() {
    let mut mem = InMemoryPostgresBackend::new().with_database_name("synthetic_db");
    let (meta, batch) = synthetic_table("public", "records", 16);
    let table_id = meta.id.clone();
    mem.add_table_batches(meta, &[batch]).expect("add table");

    let gate_started = Arc::new(Notify::new());
    let gate_release = Arc::new(Notify::new());
    let backend = Arc::new(
        ControllableBackend::new(mem)
            .with_discover_gate(Arc::clone(&gate_started), Arc::clone(&gate_release)),
    );
    let source = Arc::new(PostgresSource::new(
        Arc::clone(&backend) as Arc<dyn PostgresBackend>
    ));

    let sel = Selection::new(
        table_id.clone(),
        Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("projection"),
    );

    // 1. Kick off the first `plan` call; wait until it enters `backend.discover` and blocks on the gate.
    let first_source = Arc::clone(&source);
    let first_sel = sel.clone();
    let first_task = tokio::spawn(async move {
        let ctx = test_ctx(CancellationToken::new());
        first_source.plan(&ctx, &first_sel).await
    });
    gate_started.notified().await;
    assert_eq!(backend.discover_calls(), 1);

    // 2. Spawn multiple concurrent `plan` and `read` callers against the still-cold source.
    let mut plan_tasks = Vec::new();
    for _ in 0..4 {
        let s = Arc::clone(&source);
        let sel_clone = sel.clone();
        plan_tasks.push(tokio::spawn(async move {
            let ctx = test_ctx(CancellationToken::new());
            s.plan(&ctx, &sel_clone).await
        }));
    }

    let mut read_tasks = Vec::new();
    for ordinal in 0..4u64 {
        let s = Arc::clone(&source);
        let part = Partition::new(
            "postgres",
            sel.clone(),
            PartitionSpec::Range {
                ordinal,
                start_offset: 1 + ordinal * 4,
                end_offset: 1 + (ordinal + 1) * 4,
            },
            Some(128),
        );
        read_tasks.push(tokio::spawn(async move {
            let ctx = test_ctx(CancellationToken::new());
            let mut stream = s.read(&ctx, &part).await?;
            let mut rows = 0usize;
            while let Some(item) = stream.next().await {
                rows += item?.num_rows();
            }
            Ok::<usize, CoreError>(rows)
        }));
    }

    // 3. Spawn a waiter whose CancellationToken fires while `refresh_lock` is held by task 1.
    let waiter_cancel = CancellationToken::new();
    let cancelled_waiter = {
        let s = Arc::clone(&source);
        let sel_clone = sel.clone();
        let token = waiter_cancel.clone();
        tokio::spawn(async move {
            let ctx = test_ctx(token);
            s.plan(&ctx, &sel_clone).await
        })
    };

    // Give waiters a moment to queue on `refresh_lock`, then cancel the waiter BEFORE releasing the gate.
    tokio::time::sleep(Duration::from_millis(15)).await;
    waiter_cancel.cancel();

    let cancelled_res = tokio::time::timeout(Duration::from_secs(1), cancelled_waiter)
        .await
        .expect("cancelled waiter must exit promptly without waiting for in-flight discover")
        .expect("join cancelled waiter");
    assert!(
        matches!(cancelled_res, Err(CoreError::Cancelled)),
        "expected CoreError::Cancelled, got {cancelled_res:?}"
    );

    // 4. Release the gate; all remaining tasks must succeed with exactly 1 total `backend.discover` call.
    gate_release.notify_one();

    let first_plan = first_task
        .await
        .expect("join first")
        .expect("first plan ok");
    assert_eq!(first_plan.partitions.len(), 4);

    for task in plan_tasks {
        let plan = task.await.expect("join plan").expect("plan ok");
        assert_eq!(plan.partitions.len(), 4);
    }

    let mut total_rows = 0usize;
    for task in read_tasks {
        total_rows += task.await.expect("join read").expect("read ok");
    }
    assert_eq!(total_rows, 16);
    assert_eq!(
        backend.discover_calls(),
        1,
        "single-flight coalescing must execute exactly 1 backend.discover call"
    );
}

#[tokio::test]
async fn discover_refreshes_live_schema_ttl_expires_and_invalidate_clears_cache() {
    assert_eq!(
        PostgresConfig::default().catalog_cache_ttl,
        Some(DEFAULT_CATALOG_CACHE_TTL)
    );
    assert_eq!(DEFAULT_CATALOG_CACHE_TTL, Duration::from_secs(300));

    let mut mem = InMemoryPostgresBackend::new().with_database_name("synthetic_db");
    let (users_meta, users_batch) = synthetic_table("public", "users", 4);
    mem.add_table_batches(users_meta, &[users_batch])
        .expect("add users");

    let backend = Arc::new(ControllableBackend::new(mem));
    let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);
    let ctx = test_ctx(CancellationToken::new());

    let users_sel = Selection::new(
        TableId::new("public", "users"),
        Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj"),
    );
    let orders_sel = Selection::new(
        TableId::new("public", "orders"),
        Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj"),
    );

    // Warm the cache via `plan`.
    let _ = source.plan(&ctx, &users_sel).await.expect("plan users");
    assert_eq!(backend.discover_calls(), 1);

    // Simulate a DDL migration adding `public.orders` to PostgreSQL.
    let (orders_meta, orders_batch) = synthetic_table("public", "orders", 6);
    backend.add_table(orders_meta, &orders_batch).await;

    // While the cache is still fresh, `plan` on the new table uses the cached snapshot (0 extra calls).
    let stale_err = source.plan(&ctx, &orders_sel).await;
    assert!(stale_err.is_err(), "stale cache does not yet have orders");
    assert_eq!(backend.discover_calls(), 1);

    // Explicit `Source::discover` queries the backend directly and refreshes the cache.
    let fresh_catalog = source.discover(&ctx).await.expect("explicit discover");
    assert_eq!(fresh_catalog.tables.len(), 2);
    assert_eq!(backend.discover_calls(), 2);

    // Subsequent `plan` and `sample` reuse the refreshed cache with zero extra backend calls.
    let orders_plan = source
        .plan(&ctx, &orders_sel)
        .await
        .expect("plan orders after discover");
    assert!(!orders_plan.partitions.is_empty());
    let mut sample_stream = source
        .sample(
            &ctx,
            SampleRequest::new(
                TableId::new("public", "orders"),
                Projection::new(vec!["id".to_owned()]).expect("proj"),
                3,
            )
            .expect("sample req"),
        )
        .await
        .expect("sample orders");
    let mut sampled_rows = 0usize;
    while let Some(item) = sample_stream.next().await {
        sampled_rows += item.expect("batch").num_rows();
    }
    assert_eq!(sampled_rows, 3);
    assert_eq!(backend.discover_calls(), 2);

    // Explicit `invalidate_catalog_cache` forces the next operation to re-query the backend.
    source.invalidate_catalog_cache().await;
    let _ = source
        .plan(&ctx, &orders_sel)
        .await
        .expect("plan after invalidate");
    assert_eq!(backend.discover_calls(), 3);

    // Short TTL expires automatically and triggers a fresh backend query.
    let ttl_source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>)
        .with_config(PostgresConfig {
            catalog_cache_ttl: Some(Duration::from_millis(35)),
            ..PostgresConfig::default()
        });
    let _ = ttl_source.plan(&ctx, &users_sel).await.expect("ttl plan 1");
    assert_eq!(backend.discover_calls(), 4);
    let _ = ttl_source
        .plan(&ctx, &orders_sel)
        .await
        .expect("ttl plan 2 cached");
    assert_eq!(backend.discover_calls(), 4);

    tokio::time::sleep(Duration::from_millis(50)).await;
    let _ = ttl_source
        .plan(&ctx, &users_sel)
        .await
        .expect("ttl plan 3 expired");
    assert_eq!(backend.discover_calls(), 5);

    // `catalog_cache_ttl: None` disables expiry.
    let no_expiry_source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>)
        .with_config(PostgresConfig {
            catalog_cache_ttl: None,
            ..PostgresConfig::default()
        });
    let _ = no_expiry_source
        .plan(&ctx, &users_sel)
        .await
        .expect("no-expiry plan 1");
    assert_eq!(backend.discover_calls(), 6);
    tokio::time::sleep(Duration::from_millis(20)).await;
    let _ = no_expiry_source
        .plan(&ctx, &orders_sel)
        .await
        .expect("no-expiry plan 2");
    assert_eq!(backend.discover_calls(), 6);

    // `catalog_cache_ttl: Some(Duration::ZERO)` disables reuse.
    let no_reuse_source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>)
        .with_config(PostgresConfig {
            catalog_cache_ttl: Some(Duration::ZERO),
            ..PostgresConfig::default()
        });
    let _ = no_reuse_source
        .plan(&ctx, &users_sel)
        .await
        .expect("zero-ttl plan 1");
    let _ = no_reuse_source
        .plan(&ctx, &users_sel)
        .await
        .expect("zero-ttl plan 2");
    assert_eq!(backend.discover_calls(), 8);
}

#[tokio::test]
async fn transient_discover_error_does_not_poison_cache_or_clobber_valid_entry() {
    let mut mem = InMemoryPostgresBackend::new().with_database_name("synthetic_db");
    let (meta, batch) = synthetic_table("public", "accounts", 8);
    mem.add_table_batches(meta, &[batch]).expect("add accounts");

    let backend = Arc::new(ControllableBackend::new(mem));
    let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);
    let ctx = test_ctx(CancellationToken::new());
    let sel = Selection::new(
        TableId::new("public", "accounts"),
        Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj"),
    );

    // 1. Transient failure on cold cache propagates as retryable CoreError without poisoning cache.
    backend.set_fail_next_discover(true);
    let err = source
        .plan(&ctx, &sel)
        .await
        .expect_err("expected transient error");
    assert_eq!(err.kind(), ErrorKind::Transient);
    assert!(err.is_retryable());
    assert_eq!(backend.discover_calls(), 1);

    // 2. Subsequent retry succeeds and populates the cache.
    let plan = source.plan(&ctx, &sel).await.expect("retry plan succeeds");
    assert_eq!(plan.partitions.len(), 4);
    assert_eq!(backend.discover_calls(), 2);

    // 3. Cached hit reuses the populated entry.
    let _ = source.plan(&ctx, &sel).await.expect("cached plan succeeds");
    assert_eq!(backend.discover_calls(), 2);

    // 4. Failed explicit `Source::discover` propagates error and leaves prior valid cache untouched.
    backend.set_fail_next_discover(true);
    let discover_err = source
        .discover(&ctx)
        .await
        .expect_err("expected transient discover error");
    assert_eq!(discover_err.kind(), ErrorKind::Transient);
    assert_eq!(backend.discover_calls(), 3);

    // Subsequent `plan` still succeeds from the untouched valid cache without calling backend again.
    let _ = source
        .plan(&ctx, &sel)
        .await
        .expect("plan still uses valid prior cache");
    assert_eq!(backend.discover_calls(), 3);
}

/// Starts a `plan` whose catalog fetch observes only `public.records`, then blocks it inside
/// `backend.discover` until the returned gate is released.
async fn start_gated_stale_plan(
    backend: &Arc<ControllableBackend>,
    source: &Arc<PostgresSource>,
    gate_started: &Notify,
) -> (
    tokio::task::JoinHandle<Result<unbak_core::ReadPlan, CoreError>>,
    TableId,
) {
    let (records_meta, records_batch) = synthetic_table("public", "records", 8);
    let records_id = records_meta.id.clone();
    backend.add_table(records_meta, &records_batch).await;

    let stale_sel = Selection::new(
        records_id,
        Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("projection"),
    );
    let stale_source = Arc::clone(source);
    let stale_task = tokio::spawn(async move {
        let ctx = test_ctx(CancellationToken::new());
        stale_source.plan(&ctx, &stale_sel).await
    });
    gate_started.notified().await;

    // The schema changes while the stale fetch is still in flight.
    let (events_meta, events_batch) = synthetic_table("public", "events", 8);
    let events_id = events_meta.id.clone();
    backend.add_table(events_meta, &events_batch).await;
    (stale_task, events_id)
}

fn gated_source() -> (
    Arc<ControllableBackend>,
    Arc<PostgresSource>,
    Arc<Notify>,
    Arc<Notify>,
) {
    let gate_started = Arc::new(Notify::new());
    let gate_release = Arc::new(Notify::new());
    let mem = InMemoryPostgresBackend::new().with_database_name("synthetic_db");
    let backend = Arc::new(
        ControllableBackend::new(mem)
            .with_discover_gate(Arc::clone(&gate_started), Arc::clone(&gate_release)),
    );
    let source = Arc::new(PostgresSource::new(
        Arc::clone(&backend) as Arc<dyn PostgresBackend>
    ));
    (backend, source, gate_started, gate_release)
}

#[tokio::test]
async fn slow_refresh_started_before_discover_does_not_overwrite_newer_catalog() {
    let (backend, source, gate_started, gate_release) = gated_source();
    let (stale_task, events_id) = start_gated_stale_plan(&backend, &source, &gate_started).await;

    // An explicit discover starts after the stale fetch, sees both tables and caches them.
    let ctx = test_ctx(CancellationToken::new());
    let fresh = source.discover(&ctx).await.expect("discover");
    assert!(fresh.table(&events_id).is_some());
    assert_eq!(backend.discover_calls(), 2);

    // The stale fetch now finishes; its older catalog must not replace the newer cached one.
    gate_release.notify_one();
    stale_task.await.expect("join").expect("stale plan ok");

    let events_sel = Selection::new(
        events_id,
        Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("projection"),
    );
    source
        .plan(&ctx, &events_sel)
        .await
        .expect("plan must see the table found by the newer discover");
    assert_eq!(
        backend.discover_calls(),
        2,
        "the newer catalog must still be cached, so no further backend.discover call is needed"
    );
}

#[tokio::test]
async fn slow_refresh_started_before_invalidation_is_not_cached() {
    let (backend, source, gate_started, gate_release) = gated_source();
    let (stale_task, events_id) = start_gated_stale_plan(&backend, &source, &gate_started).await;

    source.invalidate_catalog_cache().await;
    gate_release.notify_one();
    stale_task.await.expect("join").expect("stale plan ok");

    let ctx = test_ctx(CancellationToken::new());
    let events_sel = Selection::new(
        events_id,
        Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("projection"),
    );
    source
        .plan(&ctx, &events_sel)
        .await
        .expect("a fetch begun before invalidation must not be served afterwards");
    assert_eq!(backend.discover_calls(), 2);
}
