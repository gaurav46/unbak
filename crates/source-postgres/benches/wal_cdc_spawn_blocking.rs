//! Multi-table poll-latency and throughput benchmark for offloading PostgreSQL WAL CDC
//! decoding (`pgoutput` parsing + Arrow batch assembly) to `tokio::task::spawn_blocking`.
//!
//! Run with:
//! `cargo bench -p source-postgres --bench wal_cdc_spawn_blocking`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use arrow_array::RecordBatch;
use async_trait::async_trait;
use futures::{TryStreamExt, stream};
use source_postgres::{
    CopyRequest, InitialSnapshotMode, KeyBounds, PgCopyByteStream, PgOutputColumn, PgResult,
    PgTupleColumn, PgWalByteStream, PgWalMessage, PostgresBackend, PostgresConfig, PostgresSource,
    WalCdcConfig, WalPreflightReport, WalSlotInfo, WalStreamRequest, encode_pgoutput_insert,
    encode_pgoutput_relation,
};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, Ctx, Error as CoreError, Projection, RunId, TableId, TableMeta,
};
use unbak_types::{LogicalType, NativeType};

struct SyntheticWalBackend {
    tables: Vec<TableMeta>,
    messages_by_table: Vec<Arc<[PgWalMessage]>>,
    target_lsn: u64,
}

#[async_trait]
impl PostgresBackend for SyntheticWalBackend {
    async fn discover(&self, _ctx: &Ctx) -> PgResult<Catalog> {
        Ok(Catalog {
            source_kind: "postgres".to_owned(),
            database_name: Some("bench_wal_db".to_owned()),
            snapshot_id: None,
            tables: self.tables.clone(),
        })
    }

    async fn key_bounds(
        &self,
        _ctx: &Ctx,
        _table: &TableId,
        _key_column: &str,
    ) -> PgResult<Option<KeyBounds>> {
        Ok(None)
    }

    async fn copy_to_stdout_stream(
        &self,
        _ctx: &Ctx,
        _request: CopyRequest,
    ) -> PgResult<PgCopyByteStream> {
        Ok(Box::pin(stream::empty()))
    }

    async fn wal_preflight(
        &self,
        _ctx: &Ctx,
        _slot: &str,
        _publication: &str,
    ) -> PgResult<WalPreflightReport> {
        Ok(WalPreflightReport {
            wal_level: "logical".to_owned(),
            has_replication_privilege: true,
            publication_exists: true,
            slot_exists: true,
        })
    }

    async fn ensure_replication_slot(
        &self,
        _ctx: &Ctx,
        slot: &str,
        _publication: &str,
    ) -> PgResult<WalSlotInfo> {
        Ok(WalSlotInfo {
            slot_name: slot.to_owned(),
            confirmed_flush_lsn: 0x1000,
            current_wal_lsn: self.target_lsn,
            consistent_point_lsn: 0x1000,
            snapshot_name: Some("00000003-00000001-1".to_owned()),
        })
    }

    async fn stream_wal_changes(
        &self,
        _ctx: &Ctx,
        request: WalStreamRequest,
    ) -> PgResult<PgWalByteStream> {
        let idx = self
            .tables
            .iter()
            .position(|t| t.id == request.table)
            .expect("table index");
        let msgs = Arc::clone(&self.messages_by_table[idx]);
        let s = stream::unfold((msgs, 0usize), |(msgs, pos)| async move {
            let msg = msgs.get(pos)?.clone();
            Some((Ok(msg), (msgs, pos + 1)))
        });
        Ok(Box::pin(s))
    }
}

fn synthetic_wal_tables(
    num_tables: usize,
    rows_per_table: usize,
    payload_bytes: usize,
) -> (Vec<TableMeta>, Vec<Arc<[PgWalMessage]>>, u64, usize) {
    let mut tables = Vec::with_capacity(num_tables);
    let mut messages_by_table = Vec::with_capacity(num_tables);
    let mut total_payload_bytes = 0usize;
    let mut max_lsn = 0x1000u64;
    let pad = "p".repeat(payload_bytes);

    for t in 0..num_tables {
        let name = format!("wal_bench_{t}");
        let meta = TableMeta {
            id: TableId::new("public", &name),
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
                    name: "payload".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(u64::try_from(rows_per_table).unwrap_or(0)),
            estimated_bytes: Some(
                u64::try_from(rows_per_table * (payload_bytes + 16)).unwrap_or(0),
            ),
        };

        let rel_id = u32::try_from(10_000 + t).expect("rel_id");
        let rel_cols = vec![
            PgOutputColumn {
                flags: 1,
                name: "id".to_owned(),
                type_oid: 20,
                type_modifier: -1,
            },
            PgOutputColumn {
                flags: 0,
                name: "payload".to_owned(),
                type_oid: 25,
                type_modifier: -1,
            },
        ];

        let mut msgs = Vec::with_capacity(rows_per_table + 1);
        let rel_payload = encode_pgoutput_relation(rel_id, "public", &name, b'd', &rel_cols);
        total_payload_bytes = total_payload_bytes.saturating_add(rel_payload.len());
        msgs.push(PgWalMessage {
            lsn: 0x1000,
            payload: rel_payload,
        });

        for r in 0..rows_per_table {
            let lsn = 0x1000u64 + u64::try_from(r + 1).expect("lsn") * 16;
            max_lsn = max_lsn.max(lsn);
            let id_text = (r + 1).to_string().into_bytes();
            let payload_text = format!("row-{t:02}-{r:06}-{pad}").into_bytes();
            let raw = encode_pgoutput_insert(
                rel_id,
                &[
                    PgTupleColumn::Text(id_text),
                    PgTupleColumn::Text(payload_text),
                ],
            );
            total_payload_bytes = total_payload_bytes.saturating_add(raw.len());
            msgs.push(PgWalMessage { lsn, payload: raw });
        }

        tables.push(meta);
        messages_by_table.push(Arc::from(msgs));
    }

    (tables, messages_by_table, max_lsn, total_payload_bytes)
}

async fn run_benchmark_case(target_batch_bytes: usize) {
    const TABLES: usize = 4;
    const ROWS_PER_TABLE: usize = 6_000;
    const PAYLOAD_BYTES: usize = 512;
    const BUDGET_BYTES: usize = 16 * 1024 * 1024;

    let (tables, messages_by_table, target_lsn, total_payload_bytes) =
        synthetic_wal_tables(TABLES, ROWS_PER_TABLE, PAYLOAD_BYTES);
    let table_ids: Vec<TableId> = tables.iter().map(|t| t.id.clone()).collect();
    let backend = Arc::new(SyntheticWalBackend {
        tables,
        messages_by_table,
        target_lsn,
    });
    let source = Arc::new(PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes,
        channel_capacity: 2,
        ..PostgresConfig::default()
    }));

    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("budget"));
    let ctx = Ctx::new(
        RunId::new(format!("pg-wal-bench-{target_batch_bytes}")),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");

    let done = Arc::new(AtomicBool::new(false));
    let timer_done = Arc::clone(&done);
    let timer = tokio::spawn(async move {
        let period = Duration::from_millis(1);
        let mut lags = Vec::new();
        while !timer_done.load(Ordering::Acquire) {
            let t0 = Instant::now();
            tokio::time::sleep(period).await;
            let lag = t0.elapsed().saturating_sub(period);
            lags.push(lag);
        }
        lags
    });

    let started = Instant::now();
    let mut set = JoinSet::new();
    for (idx, table_id) in table_ids.into_iter().enumerate() {
        let src = Arc::clone(&source);
        let c = ctx.clone();
        let proj = projection.clone();
        set.spawn(async move {
            let mut wal_cfg = WalCdcConfig::new(format!("slot_{idx}"), "bench_pub");
            wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;
            let (stream, _summary) = src
                .read_wal_cdc(&c, &table_id, &proj, &wal_cfg, Some(0x1000))
                .await?;
            let batches: Vec<RecordBatch> = stream.try_collect().await?;
            Ok::<usize, CoreError>(batches.iter().map(RecordBatch::num_rows).sum())
        });
    }

    let mut total_rows = 0usize;
    while let Some(res) = set.join_next().await {
        total_rows += res.expect("join").expect("read_wal_cdc ok");
    }
    let elapsed = started.elapsed();
    done.store(true, Ordering::Release);
    let mut lags = timer.await.expect("timer join");
    lags.sort_unstable();

    let max_lag = lags.last().copied().unwrap_or(Duration::ZERO);
    let p99_idx = lags.len().saturating_mul(99) / 100;
    let p99_lag = lags
        .get(p99_idx.min(lags.len().saturating_sub(1)))
        .copied()
        .unwrap_or(Duration::ZERO);
    let total_mib = total_payload_bytes as f64 / (1024.0 * 1024.0);
    let throughput = total_mib / elapsed.as_secs_f64().max(1e-9);
    let stats = budget.stats();

    println!(
        "[wal-cdc-spawn-blocking-bench] target_batch_bytes={target_batch_bytes} tables={TABLES} \
         total_mib={total_mib:.2} elapsed={elapsed:?} throughput={throughput:.1} MiB/s | \
         timer_ticks={} max_poll_lag={max_lag:?} p99_poll_lag={p99_lag:?} | \
         peak_budget={} in_use={}",
        lags.len(),
        stats.peak_in_use,
        stats.in_use
    );

    assert_eq!(total_rows, TABLES * ROWS_PER_TABLE);
    assert!(stats.peak_in_use <= BUDGET_BYTES);
    assert_eq!(stats.in_use, 0);
}

async fn run_benchmark() {
    for target_batch_bytes in [1024 * 1024, 256 * 1024] {
        run_benchmark_case(target_batch_bytes).await;
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
