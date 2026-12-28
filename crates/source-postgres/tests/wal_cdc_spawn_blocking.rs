//! Integration tests for offloading PostgreSQL WAL CDC (`pgoutput` decoding, Arrow batch
//! construction, and snapshot `attach_cdc_metadata_columns`) to `tokio::task::spawn_blocking`:
//! - Concurrent multi-table WAL CDC (initial snapshot + WAL tailing) keeps Tokio async workers
//!   responsive while preserving exact `CheckpointCursor::PgWalLsn` ordering.
//! - Tight `ByteBudget` stress tests verify zero FIFO deadlocks and exact permit release.
//! - Oversized WAL messages fail fast with `CoreError::BudgetExceeded`.
//! - Early consumer drop and explicit cancellation terminate feeder + blocking worker cleanly.
//! - Decoder and backend stream errors propagate unchanged with zero leaked permits.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use arrow_array::{BooleanArray, Int64Array, RecordBatch, StringArray};
use async_trait::async_trait;
use futures::{StreamExt, TryStreamExt, stream};
use source_postgres::{
    CopyRequest, InitialSnapshotMode, KeyBounds, PgCopyByteStream, PgOutputColumn, PgResult,
    PgSourceError, PgTupleColumn, PgWalByteStream, PgWalMessage, PostgresBackend, PostgresConfig,
    PostgresSource, WalCdcConfig, WalPreflightReport, WalSlotInfo, WalStreamRequest,
    encode_copy_binary_batch, encode_pgoutput_delete, encode_pgoutput_insert,
    encode_pgoutput_relation, encode_pgoutput_update,
};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, CheckpointCursor, CheckpointTracker, ColumnMeta, Ctx, Error as CoreError,
    Projection, RunId, TableId, TableMeta,
};
use unbak_types::{LogicalType, NativeType};

struct SyntheticWalBackend {
    tables: Vec<TableMeta>,
    snapshot_wire: Vec<Arc<[u8]>>,
    wal_messages: Vec<Arc<[PgWalMessage]>>,
    snapshot_lsn: u64,
    target_lsn: u64,
    inject_stream_err_at: Option<usize>,
}

#[async_trait]
impl PostgresBackend for SyntheticWalBackend {
    async fn discover(&self, _ctx: &Ctx) -> PgResult<Catalog> {
        Ok(Catalog {
            source_kind: "postgres".to_owned(),
            database_name: Some("wal_test_db".to_owned()),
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
        request: CopyRequest,
    ) -> PgResult<PgCopyByteStream> {
        let idx = self
            .tables
            .iter()
            .position(|t| t.id == request.table)
            .expect("table index");
        let wire = Arc::clone(&self.snapshot_wire[idx]);
        let s = stream::unfold((wire, 0usize), |(wire, pos)| async move {
            if pos >= wire.len() {
                return None;
            }
            let end = pos.saturating_add(16 * 1024).min(wire.len());
            let chunk = wire[pos..end].to_vec();
            Some((Ok(chunk), (wire, end)))
        });
        Ok(Box::pin(s))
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
            confirmed_flush_lsn: self.snapshot_lsn,
            current_wal_lsn: self.target_lsn,
            consistent_point_lsn: self.snapshot_lsn,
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
        let msgs = Arc::clone(&self.wal_messages[idx]);
        let inject_err = self.inject_stream_err_at;
        let s = stream::unfold((msgs, 0usize), move |(msgs, pos)| async move {
            if inject_err == Some(pos) {
                let end = msgs.len();
                return Some((
                    Err(PgSourceError::BackendTransient {
                        context: "stream_wal_changes",
                        detail: "simulated replication socket reset".to_owned(),
                    }),
                    (msgs, end),
                ));
            }
            let msg = msgs.get(pos)?.clone();
            Some((Ok(msg), (msgs, pos + 1)))
        });
        Ok(Box::pin(s))
    }
}

fn build_table_meta(name: &str, estimated_rows: usize, payload_bytes: usize) -> TableMeta {
    TableMeta {
        id: TableId::new("public", name),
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
        estimated_rows: Some(u64::try_from(estimated_rows).unwrap_or(0)),
        estimated_bytes: Some(u64::try_from(estimated_rows * (payload_bytes + 16)).unwrap_or(0)),
    }
}

fn encode_snapshot_wire(meta: &TableMeta, num_rows: usize, payload_bytes: usize) -> Arc<[u8]> {
    let schema = meta.to_arrow_schema().expect("schema");
    let ids: Vec<i64> = (1..=i64::try_from(num_rows).expect("i64")).collect();
    let pad = "s".repeat(payload_bytes);
    let payloads: Vec<String> = (0..num_rows)
        .map(|i| format!("snap-{i:05}-{pad}"))
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .expect("snapshot batch");
    Arc::from(encode_copy_binary_batch(&batch).expect("encode pgcopy"))
}

fn relation_msg(rel_id: u32, table_name: &str, lsn: u64) -> PgWalMessage {
    let cols = vec![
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
    PgWalMessage {
        lsn,
        payload: encode_pgoutput_relation(rel_id, "public", table_name, b'd', &cols),
    }
}

fn build_wal_fixture(
    num_tables: usize,
    snapshot_rows: usize,
    wal_rows: usize,
    payload_bytes: usize,
) -> (Arc<SyntheticWalBackend>, Vec<TableId>) {
    let snapshot_lsn = 0x1000u64;
    let mut tables = Vec::with_capacity(num_tables);
    let mut snapshot_wire = Vec::with_capacity(num_tables);
    let mut wal_messages = Vec::with_capacity(num_tables);
    let mut max_lsn = snapshot_lsn;
    let pad = "w".repeat(payload_bytes);

    for t in 0..num_tables {
        let name = format!("wal_offload_{t}");
        let meta = build_table_meta(&name, snapshot_rows + wal_rows, payload_bytes);
        let wire = encode_snapshot_wire(&meta, snapshot_rows, payload_bytes);
        let rel_id = u32::try_from(20_000 + t).expect("rel_id");

        let mut msgs = Vec::with_capacity(wal_rows + 1);
        msgs.push(relation_msg(rel_id, &name, snapshot_lsn));
        for r in 0..wal_rows {
            let lsn = snapshot_lsn + u64::try_from(r + 1).expect("lsn") * 16;
            max_lsn = max_lsn.max(lsn);
            let id_bytes = (snapshot_rows + r + 1).to_string().into_bytes();
            let payload = format!("wal-{t:02}-{r:05}-{pad}").into_bytes();
            let raw = encode_pgoutput_insert(
                rel_id,
                &[PgTupleColumn::Text(id_bytes), PgTupleColumn::Text(payload)],
            );
            msgs.push(PgWalMessage { lsn, payload: raw });
        }

        tables.push(meta);
        snapshot_wire.push(wire);
        wal_messages.push(Arc::from(msgs));
    }

    let table_ids: Vec<TableId> = tables.iter().map(|t| t.id.clone()).collect();
    let backend = Arc::new(SyntheticWalBackend {
        tables,
        snapshot_wire,
        wal_messages,
        snapshot_lsn,
        target_lsn: max_lsn,
        inject_stream_err_at: None,
    });
    (backend, table_ids)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn concurrent_multi_table_wal_cdc_with_snapshot_keeps_async_heartbeat_responsive_and_preserves_lsn_order()
 {
    const TABLES: usize = 4;
    const SNAPSHOT_ROWS: usize = 400;
    const WAL_ROWS: usize = 1_200;

    let (backend, table_ids) = build_wal_fixture(TABLES, SNAPSHOT_ROWS, WAL_ROWS, 256);
    let source = Arc::new(PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 64 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    }));

    let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");

    let done = Arc::new(AtomicBool::new(false));
    let ticks = Arc::new(AtomicUsize::new(0));
    let hb_done = Arc::clone(&done);
    let hb_ticks = Arc::clone(&ticks);
    let heartbeat = tokio::spawn(async move {
        while !hb_done.load(Ordering::Acquire) {
            hb_ticks.fetch_add(1, Ordering::Relaxed);
            tokio::task::yield_now().await;
        }
    });

    let mut set = JoinSet::new();
    for (idx, table_id) in table_ids.into_iter().enumerate() {
        let src = Arc::clone(&source);
        let b = Arc::clone(&budget);
        let proj = projection.clone();
        set.spawn(async move {
            let tracker = Arc::new(CheckpointTracker::new(None));
            let ctx = Ctx::new(
                RunId::new(format!("wal-resp-{idx}")),
                b,
                CancellationToken::new(),
            )
            .with_checkpoint_tracker(Arc::clone(&tracker));
            let mut wal_cfg = WalCdcConfig::new(format!("slot_{idx}"), "test_pub");
            wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Initial;
            let (mut stream, summary) = src
                .read_wal_cdc(&ctx, &table_id, &proj, &wal_cfg, None)
                .await?;
            assert!(summary.performed_initial_snapshot);

            let mut total_rows = 0usize;
            let mut prev_lsn = 0u64;
            let mut batch_idx = 0usize;
            while let Some(res) = stream.next().await {
                let batch = res?;
                assert!(batch.num_rows() > 0);
                total_rows += batch.num_rows();
                let versions = batch
                    .column_by_name("_version")
                    .expect("_version")
                    .as_any()
                    .downcast_ref::<Int64Array>()
                    .expect("Int64Array");
                let batch_max_lsn = u64::try_from(
                    (0..versions.len())
                        .map(|i| versions.value(i))
                        .max()
                        .expect("non-empty batch"),
                )
                .expect("positive lsn");
                let rows_u64 = u64::try_from(batch.num_rows()).expect("u64");
                tracker.commit_source_batch_to_sink(rows_u64);
                tracker.record_sink_flush(rows_u64, 1, format!("art-{idx}-{batch_idx}"));
                batch_idx += 1;
                let latest = tracker.latest_checkpoint();
                let Some(CheckpointCursor::PgWalLsn { lsn }) = latest.map(|cp| cp.cursor) else {
                    panic!("expected CheckpointCursor::PgWalLsn");
                };
                assert_eq!(lsn, batch_max_lsn);
                assert!(
                    lsn >= prev_lsn,
                    "LSN checkpoints must be monotonically non-decreasing: {lsn} < {prev_lsn}"
                );
                prev_lsn = lsn;
            }
            assert_eq!(prev_lsn, summary.target_lsn);
            Ok::<usize, CoreError>(total_rows)
        });
    }

    let mut total_rows = 0usize;
    while let Some(res) = tokio::time::timeout(Duration::from_secs(15), set.join_next())
        .await
        .expect("concurrent WAL CDC reads must not deadlock")
    {
        total_rows += res.expect("join").expect("read_wal_cdc ok");
    }

    done.store(true, Ordering::Release);
    heartbeat.await.expect("heartbeat join");

    assert_eq!(total_rows, TABLES * (SNAPSHOT_ROWS + WAL_ROWS));
    assert!(
        ticks.load(Ordering::Relaxed) > 0,
        "async heartbeat task must make progress during concurrent WAL CDC decoding"
    );
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tight_byte_budget_concurrent_wal_cdc_no_fifo_deadlock_and_exact_permit_release() {
    const TABLES: usize = 4;
    const WAL_ROWS: usize = 800;
    const BUDGET_BYTES: usize = 512 * 1024;

    let (backend, table_ids) = build_wal_fixture(TABLES, 0, WAL_ROWS, 384);
    let source = Arc::new(PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 64 * 1024,
        channel_capacity: 1,
        ..PostgresConfig::default()
    }));

    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("tight budget"));
    let ctx = Ctx::new(
        RunId::new("wal-tight-budget-stress"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");

    let mut set = JoinSet::new();
    for (idx, table_id) in table_ids.into_iter().enumerate() {
        let src = Arc::clone(&source);
        let c = ctx.clone();
        let proj = projection.clone();
        set.spawn(async move {
            let mut wal_cfg = WalCdcConfig::new(format!("tight_slot_{idx}"), "test_pub");
            wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;
            let (stream, _summary) = src
                .read_wal_cdc(&c, &table_id, &proj, &wal_cfg, Some(0x1000))
                .await?;
            let batches: Vec<RecordBatch> = stream.try_collect().await?;
            Ok::<usize, CoreError>(batches.iter().map(RecordBatch::num_rows).sum())
        });
    }

    let mut total_rows = 0usize;
    while let Some(res) = tokio::time::timeout(Duration::from_secs(15), set.join_next())
        .await
        .expect("tight budget concurrent WAL CDC must not FIFO-deadlock")
    {
        total_rows += res.expect("join").expect("read_wal_cdc ok");
    }

    assert_eq!(total_rows, TABLES * WAL_ROWS);
    assert!(budget.stats().peak_in_use <= BUDGET_BYTES);
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn oversized_wal_message_fails_fast_with_budget_exceeded_and_releases_permits() {
    let budget_cap = 2 * 1024;
    let payload_len = 8 * 1024;
    let (backend, table_ids) = build_wal_fixture(1, 0, 10, payload_len);
    let source = PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 1024,
        channel_capacity: 1,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(budget_cap).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("wal-oversized-msg"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");
    let mut wal_cfg = WalCdcConfig::new("oversized_slot", "test_pub");
    wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;

    let err = tokio::time::timeout(Duration::from_secs(5), async {
        let (stream, _summary) = source
            .read_wal_cdc(&ctx, &table_ids[0], &projection, &wal_cfg, Some(0x1000))
            .await?;
        let _batches: Vec<RecordBatch> = stream.try_collect().await?;
        Ok::<(), CoreError>(())
    })
    .await
    .expect("oversized WAL message must not hang")
    .expect_err("oversized WAL message must fail fast with BudgetExceeded");

    assert!(
        matches!(
            err,
            CoreError::BudgetExceeded {
                requested,
                capacity
            } if requested >= payload_len && capacity == budget_cap
        ),
        "expected BudgetExceeded, got {err:?}"
    );
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn early_consumer_drop_cancels_blocking_wal_worker_and_releases_permits() {
    let (backend, table_ids) = build_wal_fixture(1, 0, 2_000, 256);
    let source = PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 16 * 1024,
        channel_capacity: 1,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(512 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("wal-early-drop"),
        Arc::clone(&budget),
        cancel.clone(),
    );
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");
    let mut wal_cfg = WalCdcConfig::new("drop_slot", "test_pub");
    wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;

    let (mut stream, _summary) = source
        .read_wal_cdc(&ctx, &table_ids[0], &projection, &wal_cfg, Some(0x1000))
        .await
        .expect("read_wal_cdc");
    let first = stream
        .next()
        .await
        .expect("first item")
        .expect("first batch ok");
    assert!(first.num_rows() > 0);
    drop(stream);

    for _ in 0..200 {
        if budget.stats().in_use == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    assert!(
        !cancel.is_cancelled(),
        "dropping a single WAL CDC stream must not cancel the parent CancellationToken"
    );
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn parent_cancellation_terminates_feeder_and_blocking_worker_cleanly() {
    let (backend, table_ids) = build_wal_fixture(1, 0, 2_000, 256);
    let source = PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 16 * 1024,
        channel_capacity: 1,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(512 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("wal-cancel"),
        Arc::clone(&budget),
        cancel.clone(),
    );
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");
    let mut wal_cfg = WalCdcConfig::new("cancel_slot", "test_pub");
    wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;

    let (mut stream, _summary) = source
        .read_wal_cdc(&ctx, &table_ids[0], &projection, &wal_cfg, Some(0x1000))
        .await
        .expect("read_wal_cdc");
    let _first = stream
        .next()
        .await
        .expect("first item")
        .expect("first batch ok");

    cancel.cancel();
    let next_err = stream
        .next()
        .await
        .expect("cancelled item")
        .expect_err("must yield Cancelled");
    assert!(
        matches!(next_err, CoreError::Cancelled),
        "expected CoreError::Cancelled, got {next_err:?}"
    );
    assert!(
        stream.next().await.is_none(),
        "stream must terminate cleanly after yielding Cancelled"
    );

    for _ in 0..200 {
        if budget.stats().in_use == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn wal_decoder_and_stream_errors_propagate_unchanged_from_blocking_worker() {
    let meta = build_table_meta("wal_errors", 10, 32);
    let table_id = meta.id.clone();
    let rel_id = 42u32;
    let rel = relation_msg(rel_id, "wal_errors", 0x1000);
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");

    let mut truncate_payload = Vec::new();
    truncate_payload.push(b'T');
    truncate_payload.extend_from_slice(&1u32.to_be_bytes());
    truncate_payload.push(0u8);
    truncate_payload.extend_from_slice(&rel_id.to_be_bytes());

    let cases: [(&str, Vec<PgWalMessage>, Option<usize>, &str); 4] = [
        (
            "malformed_wal",
            vec![
                rel.clone(),
                PgWalMessage {
                    lsn: 0x1010,
                    payload: vec![b'I', 0x00],
                },
            ],
            None,
            "expected u32 in pgoutput message",
        ),
        (
            "unsupported_truncate",
            vec![
                rel.clone(),
                PgWalMessage {
                    lsn: 0x1010,
                    payload: truncate_payload,
                },
            ],
            None,
            "TRUNCATE received for tracked table",
        ),
        (
            "unchanged_toast",
            vec![
                rel.clone(),
                PgWalMessage {
                    lsn: 0x1010,
                    payload: encode_pgoutput_update(
                        rel_id,
                        None,
                        &[
                            PgTupleColumn::Text(b"1".to_vec()),
                            PgTupleColumn::UnchangedToast,
                        ],
                    ),
                },
            ],
            None,
            "unchanged TOASTed value",
        ),
        (
            "backend_stream_transient",
            vec![
                rel,
                PgWalMessage {
                    lsn: 0x1010,
                    payload: encode_pgoutput_delete(
                        rel_id,
                        true,
                        &[PgTupleColumn::Text(b"1".to_vec()), PgTupleColumn::Null],
                    ),
                },
            ],
            Some(1),
            "simulated replication socket reset",
        ),
    ];

    for (name, msgs, inject_err, expected_substr) in cases {
        let backend = Arc::new(SyntheticWalBackend {
            tables: vec![meta.clone()],
            snapshot_wire: vec![Arc::from(Vec::new())],
            wal_messages: vec![Arc::from(msgs)],
            snapshot_lsn: 0x1000,
            target_lsn: 0x1020,
            inject_stream_err_at: inject_err,
        });
        let source = PostgresSource::new(backend);
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(
            RunId::new(format!("wal-err-{name}")),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let mut wal_cfg = WalCdcConfig::new(format!("err_slot_{name}"), "test_pub");
        wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;

        let (stream, _summary) = source
            .read_wal_cdc(&ctx, &table_id, &projection, &wal_cfg, Some(0x1000))
            .await
            .expect("read_wal_cdc");
        let err = stream
            .try_collect::<Vec<RecordBatch>>()
            .await
            .expect_err("expected error");
        let msg = err.to_string();
        assert!(
            msg.contains(expected_substr),
            "case `{name}`: expected `{expected_substr}`, got `{msg}`"
        );
        assert_eq!(budget.stats().in_use, 0, "case `{name}` leaked permits");
    }
}

#[tokio::test]
async fn wal_update_pk_change_emits_tombstone_and_upsert_in_order() {
    let meta = build_table_meta("wal_pk_change", 10, 16);
    let table_id = meta.id.clone();
    let rel_id = 77u32;
    let msgs = vec![
        relation_msg(rel_id, "wal_pk_change", 0x1000),
        PgWalMessage {
            lsn: 0x1010,
            payload: encode_pgoutput_update(
                rel_id,
                Some(&[
                    PgTupleColumn::Text(b"10".to_vec()),
                    PgTupleColumn::Text(b"before".to_vec()),
                ]),
                &[
                    PgTupleColumn::Text(b"20".to_vec()),
                    PgTupleColumn::Text(b"after".to_vec()),
                ],
            ),
        },
    ];
    let backend = Arc::new(SyntheticWalBackend {
        tables: vec![meta],
        snapshot_wire: vec![Arc::from(Vec::new())],
        wal_messages: vec![Arc::from(msgs)],
        snapshot_lsn: 0x1000,
        target_lsn: 0x1020,
        inject_stream_err_at: None,
    });
    let source = PostgresSource::new(backend);
    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("wal-pk-change"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");
    let mut wal_cfg = WalCdcConfig::new("pk_slot", "test_pub");
    wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;

    let (stream, _summary) = source
        .read_wal_cdc(&ctx, &table_id, &projection, &wal_cfg, Some(0x1000))
        .await
        .expect("read_wal_cdc");
    let batches: Vec<RecordBatch> = stream.try_collect().await.expect("batches");
    assert_eq!(batches.len(), 1);
    let batch = &batches[0];
    assert_eq!(batch.num_rows(), 2);

    let ids = batch
        .column_by_name("id")
        .expect("id")
        .as_any()
        .downcast_ref::<Int64Array>()
        .expect("Int64Array");
    let deleted = batch
        .column_by_name("_is_deleted")
        .expect("_is_deleted")
        .as_any()
        .downcast_ref::<BooleanArray>()
        .expect("BooleanArray");
    assert_eq!(ids.value(0), 10);
    assert!(deleted.value(0), "old PK must emit tombstone first");
    assert_eq!(ids.value(1), 20);
    assert!(!deleted.value(1), "new PK must emit live upsert second");
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oversized_first_msg_under_tight_budget_drains_without_deadlock_or_budget_exceeded() {
    // Tight budget where `raw_chunk_target_bytes` (~1 KiB) is much smaller than individual
    // large WAL messages (~5 KiB), and two large messages cannot fit in budget simultaneously.
    const BUDGET_BYTES: usize = 8 * 1024;
    const LARGE_PAYLOAD_BYTES: usize = 5 * 1024;
    const SMALL_PAYLOAD_BYTES: usize = 128;

    let meta = build_table_meta("wal_tight_oversized", 20, LARGE_PAYLOAD_BYTES);
    let table_id = meta.id.clone();
    let rel_id = 91u32;
    let small_pad = "s".repeat(SMALL_PAYLOAD_BYTES);
    let large_pad = "L".repeat(LARGE_PAYLOAD_BYTES);

    let mut msgs = vec![relation_msg(rel_id, "wal_tight_oversized", 0x1000)];
    let mut expected_rows = 0usize;
    let mut lsn = 0x1000u64;
    for i in 0..24usize {
        lsn += 16;
        let payload = if i % 3 == 1 {
            format!("big-{i:02}-{large_pad}").into_bytes()
        } else {
            format!("sml-{i:02}-{small_pad}").into_bytes()
        };
        msgs.push(PgWalMessage {
            lsn,
            payload: encode_pgoutput_insert(
                rel_id,
                &[
                    PgTupleColumn::Text((i + 1).to_string().into_bytes()),
                    PgTupleColumn::Text(payload),
                ],
            ),
        });
        expected_rows += 1;
    }

    let backend = Arc::new(SyntheticWalBackend {
        tables: vec![meta],
        snapshot_wire: vec![Arc::from(Vec::new())],
        wal_messages: vec![Arc::from(msgs)],
        snapshot_lsn: 0x1000,
        target_lsn: lsn,
        inject_stream_err_at: None,
    });
    let source = PostgresSource::new(backend).with_config(PostgresConfig {
        target_partitions: 1,
        target_batch_bytes: 2 * 1024,
        channel_capacity: 2,
        ..PostgresConfig::default()
    });

    let budget = Arc::new(ByteBudget::new(BUDGET_BYTES).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("wal-tight-oversized-first-msg"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let projection = Projection::new(vec!["id".to_owned(), "payload".to_owned()]).expect("proj");
    let mut wal_cfg = WalCdcConfig::new("tight_oversized_slot", "test_pub");
    wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Never;

    let batches: Vec<RecordBatch> = tokio::time::timeout(Duration::from_secs(10), async {
        let (stream, _summary) = source
            .read_wal_cdc(&ctx, &table_id, &projection, &wal_cfg, Some(0x1000))
            .await?;
        stream.try_collect().await
    })
    .await
    .expect("interleaved oversized WAL messages must not deadlock under tight budget")
    .expect("interleaved oversized WAL messages must not trigger spurious BudgetExceeded");

    let mut seen_ids = Vec::with_capacity(expected_rows);
    for batch in batches {
        let ids = batch
            .column_by_name("id")
            .expect("id")
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("Int64Array");
        for row in 0..ids.len() {
            seen_ids.push(ids.value(row));
        }
    }

    let expected_ids: Vec<i64> = (1..=i64::try_from(expected_rows).expect("i64")).collect();
    assert_eq!(seen_ids, expected_ids);
    assert!(budget.stats().peak_in_use <= BUDGET_BYTES);
    assert_eq!(budget.stats().in_use, 0);
}
