//! Worker-level integration tests and before/after latency benchmark proving that
//! `PostgresSource`'s TTL catalog cache eliminates redundant `PostgresBackend::discover`
//! round-trips during:
//! 1. `discover_and_classify_source` over `T` tables (`1` call instead of `T + 1`).
//! 2. `plan` + `WorkerRunner::run_coordinated_pool` over `T` tables and `P` partitions across `N`
//!    concurrent workers (`1` call instead of `T * (P + 1)`).
//! 3. Simulated catalog latency benchmark comparing uncached baseline (`catalog_cache_ttl = ZERO`)
//!    against cached `O(1)` execution.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use async_trait::async_trait;
use futures::StreamExt;
use source_postgres::{
    CopyRequest, InMemoryPostgresBackend, KeyBounds, PgCopyByteStream, PgResult, PostgresBackend,
    PostgresConfig, PostgresSource, PostgresTypeMapper,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Partition, PartitionWrite, Projection, RunId,
    Selection, SendableBatchStream, Sink, Source, StageHandle, TableId, TableMeta, TargetSchema,
    TypeMapper, WriteMode,
};
use unbak_server::models::Connection;
use unbak_types::{LogicalType, NativeType};
use unbak_worker::{WorkerRunner, discover_and_classify_source};
use uuid::Uuid;

struct CountingPostgresBackend {
    inner: InMemoryPostgresBackend,
    discover_calls: AtomicUsize,
    discover_latency: Duration,
}

impl CountingPostgresBackend {
    fn new(inner: InMemoryPostgresBackend, discover_latency: Duration) -> Self {
        Self {
            inner,
            discover_calls: AtomicUsize::new(0),
            discover_latency,
        }
    }

    fn discover_calls(&self) -> usize {
        self.discover_calls.load(Ordering::SeqCst)
    }

    fn reset_discover_calls(&self) {
        self.discover_calls.store(0, Ordering::SeqCst);
    }
}

#[async_trait]
impl PostgresBackend for CountingPostgresBackend {
    async fn discover(&self, ctx: &Ctx) -> PgResult<Catalog> {
        self.discover_calls.fetch_add(1, Ordering::SeqCst);
        if !self.discover_latency.is_zero() {
            tokio::time::sleep(self.discover_latency).await;
        }
        self.inner.discover(ctx).await
    }

    async fn key_bounds(
        &self,
        ctx: &Ctx,
        table: &TableId,
        key_column: &str,
    ) -> PgResult<Option<KeyBounds>> {
        self.inner.key_bounds(ctx, table, key_column).await
    }

    async fn copy_to_stdout(&self, ctx: &Ctx, request: CopyRequest) -> PgResult<Vec<u8>> {
        self.inner.copy_to_stdout(ctx, request).await
    }

    async fn copy_to_stdout_stream(
        &self,
        ctx: &Ctx,
        request: CopyRequest,
    ) -> PgResult<PgCopyByteStream> {
        self.inner.copy_to_stdout_stream(ctx, request).await
    }
}

struct CountingSink {
    mapper: PostgresTypeMapper,
    rows_written: AtomicU64,
}

impl CountingSink {
    fn new() -> Self {
        Self {
            mapper: PostgresTypeMapper,
            rows_written: AtomicU64::new(0),
        }
    }

    fn total_rows(&self) -> u64 {
        self.rows_written.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl Sink for CountingSink {
    fn kind(&self) -> &'static str {
        "counting-sink"
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        target: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: "stage-catalog-cache".to_owned(),
            target_table: target.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _stage: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut rows = 0u64;
        let mut bytes = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            rows = rows.saturating_add(u64::try_from(batch.num_rows()).unwrap_or(0));
            bytes = bytes.saturating_add(u64::try_from(batch.get_array_memory_size()).unwrap_or(0));
        }
        self.rows_written.fetch_add(rows, Ordering::SeqCst);
        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written: bytes,
            artifact_ids: Vec::new(),
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        _stage: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        let total_rows = writes.iter().map(|w| w.rows_written).sum();
        let total_bytes = writes.iter().map(|w| w.bytes_written).sum();
        Ok(CommitInfo {
            commit_id: "commit-catalog-cache".to_owned(),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes,
        })
    }

    async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }
}

fn build_multi_table_backend(
    num_tables: usize,
    rows_per_table: i64,
    discover_latency: Duration,
) -> (Arc<CountingPostgresBackend>, Vec<TableId>) {
    let mut mem = InMemoryPostgresBackend::new()
        .with_database_name("synthetic_clinical")
        .with_snapshot_id("lsn-0001");
    let mut table_ids = Vec::with_capacity(num_tables);

    for t in 0..num_tables {
        let table_name = format!("dataset_{t}");
        let table_id = TableId::new("public", &table_name);
        let meta = TableMeta {
            id: table_id.clone(),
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
                    name: "email".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(u64::try_from(rows_per_table).unwrap_or(0)),
            estimated_bytes: Some(u64::try_from(rows_per_table).unwrap_or(0) * 48),
        };

        let arrow_schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("email", DataType::Utf8, false),
        ]));
        let ids: Vec<i64> = (1..=rows_per_table).collect();
        let emails: Vec<String> = (1..=rows_per_table)
            .map(|r| format!("user{t}_{r}@example.invalid"))
            .collect();
        let batch = RecordBatch::try_new(
            arrow_schema,
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(StringArray::from(emails)),
            ],
        )
        .expect("batch");
        mem.add_table_batches(meta, &[batch]).expect("add table");
        table_ids.push(table_id);
    }

    (
        Arc::new(CountingPostgresBackend::new(mem, discover_latency)),
        table_ids,
    )
}

fn synthetic_connection() -> Connection {
    Connection {
        id: Uuid::new_v4(),
        name: "synthetic-pg".to_owned(),
        kind: "postgres".to_owned(),
        config: serde_json::json!({ "host": "db.example.invalid" }),
        secret_id: None,
        created_by: None,
        created_at: jiff::Timestamp::UNIX_EPOCH,
    }
}

#[tokio::test]
async fn discover_and_classify_source_executes_single_backend_discover_across_many_tables() {
    const NUM_TABLES: usize = 5;
    let (backend, _table_ids) = build_multi_table_backend(NUM_TABLES, 8, Duration::ZERO);
    let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);
    let conn = synthetic_connection();
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("discover-cache-test"),
        budget,
        CancellationToken::new(),
    );

    let report = discover_and_classify_source(&ctx, "worker-1", &conn, &source, &[])
        .await
        .expect("discover and classify");

    assert_eq!(report.tables.len(), NUM_TABLES);
    assert!(
        !report.suggestions.is_empty(),
        "classifier should still classify sampled email columns"
    );
    assert_eq!(
        backend.discover_calls(),
        1,
        "expected 1 backend.discover call across {NUM_TABLES} tables instead of T + 1 ({})",
        NUM_TABLES + 1
    );
}

#[tokio::test]
async fn plan_and_coordinated_worker_pool_execute_single_backend_discover() {
    const NUM_TABLES: usize = 4;
    const PARTITIONS_PER_TABLE: usize = 4;
    const WORKERS: usize = 4;
    const ROWS_PER_TABLE: i64 = 24;

    let (backend, table_ids) =
        build_multi_table_backend(NUM_TABLES, ROWS_PER_TABLE, Duration::ZERO);
    let source: Arc<dyn Source> = Arc::new(
        PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>).with_config(
            PostgresConfig {
                target_partitions: PARTITIONS_PER_TABLE,
                ..PostgresConfig::default()
            },
        ),
    );

    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("pool-cache-test"),
        budget,
        CancellationToken::new(),
    );

    let mut all_partitions = Vec::new();
    for table_id in &table_ids {
        let sel = Selection::new(
            table_id.clone(),
            Projection::new(vec!["id".to_owned(), "email".to_owned()]).expect("proj"),
        );
        let plan = source.plan(&ctx, &sel).await.expect("plan");
        assert_eq!(plan.partitions.len(), PARTITIONS_PER_TABLE);
        all_partitions.extend(plan.partitions);
    }
    assert_eq!(all_partitions.len(), NUM_TABLES * PARTITIONS_PER_TABLE);

    let sink = Arc::new(CountingSink::new());
    let stage = StageHandle {
        stage_id: "stage-pool".to_owned(),
        target_table: TableId::new("lake", "combined"),
        mode: WriteMode::Raw,
    };

    let (commit, reports) = WorkerRunner::run_coordinated_pool(
        &ctx,
        WORKERS,
        8 * 1024 * 1024,
        Arc::clone(&source),
        Arc::new(Vec::new()),
        Arc::clone(&sink) as Arc<dyn Sink>,
        stage,
        all_partitions,
    )
    .await
    .expect("coordinated pool");

    assert_eq!(reports.len(), NUM_TABLES * PARTITIONS_PER_TABLE);
    let expected_rows =
        u64::try_from(NUM_TABLES).unwrap_or(0) * u64::try_from(ROWS_PER_TABLE).unwrap_or(0);
    assert_eq!(commit.total_rows, expected_rows);
    assert_eq!(sink.total_rows(), expected_rows);
    assert_eq!(
        backend.discover_calls(),
        1,
        "expected 1 backend.discover call across {NUM_TABLES} tables x {PARTITIONS_PER_TABLE} partitions instead of T * (P + 1) ({})",
        NUM_TABLES * (PARTITIONS_PER_TABLE + 1)
    );
}

#[tokio::test]
async fn benchmark_uncached_baseline_vs_cached_o1_catalog_latency() {
    const NUM_TABLES: usize = 4;
    const PARTITIONS_PER_TABLE: usize = 4;
    const WORKERS: usize = 4;
    const ROWS_PER_TABLE: i64 = 16;
    const SIMULATED_DISCOVER_LATENCY: Duration = Duration::from_millis(8);

    let (backend, table_ids) =
        build_multi_table_backend(NUM_TABLES, ROWS_PER_TABLE, SIMULATED_DISCOVER_LATENCY);

    let run_workflow = |ttl: Option<Duration>| {
        let backend = Arc::clone(&backend);
        let table_ids = table_ids.clone();
        async move {
            backend.reset_discover_calls();
            let source: Arc<dyn Source> = Arc::new(
                PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>).with_config(
                    PostgresConfig {
                        target_partitions: PARTITIONS_PER_TABLE,
                        catalog_cache_ttl: ttl,
                        ..PostgresConfig::default()
                    },
                ),
            );
            let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("bench-catalog-cache"),
                budget,
                CancellationToken::new(),
            );

            let started = Instant::now();
            let mut partitions = Vec::new();
            for table_id in &table_ids {
                let sel = Selection::new(
                    table_id.clone(),
                    Projection::new(vec!["id".to_owned(), "email".to_owned()]).expect("proj"),
                );
                let plan = source.plan(&ctx, &sel).await.expect("plan");
                partitions.extend(plan.partitions);
            }

            let sink = Arc::new(CountingSink::new());
            let stage = StageHandle {
                stage_id: "stage-bench".to_owned(),
                target_table: TableId::new("lake", "bench"),
                mode: WriteMode::Raw,
            };

            let (commit, _) = WorkerRunner::run_coordinated_pool(
                &ctx,
                WORKERS,
                8 * 1024 * 1024,
                source,
                Arc::new(Vec::new()),
                sink,
                stage,
                partitions,
            )
            .await
            .expect("pool run");

            (
                started.elapsed(),
                backend.discover_calls(),
                commit.total_rows,
            )
        }
    };

    // Baseline (uncached via `Some(Duration::ZERO)`): T * (P + 1) = 20 backend.discover calls.
    let (baseline_elapsed, baseline_calls, baseline_rows) =
        run_workflow(Some(Duration::ZERO)).await;
    // Post-fix (default TTL): O(1) = 1 backend.discover call.
    let (cached_elapsed, cached_calls, cached_rows) =
        run_workflow(PostgresConfig::default().catalog_cache_ttl).await;

    let expected_baseline_calls = NUM_TABLES * (PARTITIONS_PER_TABLE + 1);
    assert_eq!(baseline_calls, expected_baseline_calls);
    assert_eq!(cached_calls, 1);
    assert_eq!(baseline_rows, cached_rows);
    assert!(
        cached_elapsed < baseline_elapsed,
        "cached workflow ({cached_elapsed:?}, {cached_calls} discover call) should be faster than uncached baseline ({baseline_elapsed:?}, {baseline_calls} discover calls)"
    );
}
