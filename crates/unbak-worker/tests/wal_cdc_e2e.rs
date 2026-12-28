//! End-to-end integration tests for PostgreSQL WAL logical replication (`pgoutput`) CDC:
//! - Initial consistent snapshot + `INSERT`, `UPDATE`, `DELETE` WAL propagation into
//!   `ClickHouseSink` (`ReplacingMergeTree(_version, _is_deleted)`).
//! - Crash-before-sink-commit durability: slot confirmed flush LSN and control-plane checkpoint
//!   must NOT advance until sink commit succeeds; retry replays the uncommitted WAL window.
//! - Slot lag warning when retained WAL exceeds the configured threshold.

#![expect(clippy::expect_used, clippy::unwrap_used)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use arrow_array::{Array, BooleanArray, RecordBatch};
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::post;
use futures::StreamExt;
use sink_clickhouse::{ClickHouseConfig, ClickHouseSink};
use source_postgres::wal_cdc::{
    PgOutputColumn, PgTupleColumn, encode_pgoutput_delete, encode_pgoutput_insert,
    encode_pgoutput_relation, encode_pgoutput_update,
};
use source_postgres::{
    InMemoryPostgresBackend, InitialSnapshotMode, PostgresBackend, PostgresSource, WalCdcConfig,
    build_wal_cdc_arrow_schema,
};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, ColumnMeta, Ctx, Partition, PartitionSpec, Projection, RunId, Selection, Sink,
    TableId, TableMeta, TargetSchema, WriteMode,
};
use unbak_types::{LogicalType, NativeType};

#[derive(Clone)]
struct MockClickHouseState {
    queries: Arc<Mutex<Vec<String>>>,
    fail_commit: Arc<AtomicBool>,
}

#[derive(serde::Deserialize)]
struct ChQueryParams {
    query: Option<String>,
}

async fn handle_clickhouse(
    State(state): State<MockClickHouseState>,
    Query(params): Query<ChQueryParams>,
    body: Bytes,
) -> (StatusCode, String) {
    let sql = params
        .query
        .unwrap_or_else(|| String::from_utf8_lossy(&body).into_owned());
    let is_promote = sql.contains("INSERT INTO") && sql.contains("SELECT * FROM");
    state.queries.lock().unwrap().push(sql);
    if is_promote && state.fail_commit.load(Ordering::SeqCst) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "simulated crash before commit".to_owned(),
        );
    }
    (StatusCode::OK, String::new())
}

async fn start_mock_clickhouse() -> (String, MockClickHouseState) {
    let state = MockClickHouseState {
        queries: Arc::new(Mutex::new(Vec::new())),
        fail_commit: Arc::new(AtomicBool::new(false)),
    };
    let app = Router::new()
        .route("/", post(handle_clickhouse))
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state)
}

fn orders_table_meta() -> TableMeta {
    TableMeta {
        id: TableId::new("public", "orders"),
        columns: vec![
            ColumnMeta {
                name: "order_id".to_owned(),
                logical_type: LogicalType::Int64,
                native_type: NativeType::new("int8"),
                nullable: false,
                ordinal: 0,
                is_primary_key: true,
            },
            ColumnMeta {
                name: "status".to_owned(),
                logical_type: LogicalType::Utf8,
                native_type: NativeType::new("text"),
                nullable: true,
                ordinal: 1,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["order_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(1),
        estimated_bytes: Some(64),
    }
}

fn encode_orders_pgcopy_snapshot() -> Vec<u8> {
    let mut buf = Vec::new();
    // PGCOPY binary header
    buf.extend_from_slice(b"PGCOPY\n\xff\r\n\0");
    buf.extend_from_slice(&0u32.to_be_bytes()); // flags
    buf.extend_from_slice(&0u32.to_be_bytes()); // header extension len
    // Row 1: (1i64, "created")
    buf.extend_from_slice(&2i16.to_be_bytes());
    buf.extend_from_slice(&8i32.to_be_bytes());
    buf.extend_from_slice(&1i64.to_be_bytes());
    let status = b"created";
    buf.extend_from_slice(&(status.len() as i32).to_be_bytes());
    buf.extend_from_slice(status);
    // Trailer
    buf.extend_from_slice(&(-1i16).to_be_bytes());
    buf
}

fn build_orders_backend() -> Arc<InMemoryPostgresBackend> {
    let table = orders_table_meta();
    let mut backend = InMemoryPostgresBackend::new()
        .with_wal_level("logical")
        .with_replication_privilege(true);
    backend.add_publication("unbak_pub");
    backend
        .add_table_pgcopy(table, encode_orders_pgcopy_snapshot())
        .expect("add snapshot table");

    let backend = Arc::new(backend);

    let cols = vec![
        PgOutputColumn {
            flags: 1,
            name: "order_id".to_owned(),
            type_oid: 20,
            type_modifier: -1,
        },
        PgOutputColumn {
            flags: 0,
            name: "status".to_owned(),
            type_oid: 25,
            type_modifier: -1,
        },
    ];

    // Enqueue a pgoutput stream: Relation + INSERT(2, paid) + UPDATE(1, shipped) + DELETE(2).
    backend.append_wal_message(
        0x1120,
        encode_pgoutput_relation(16384, "public", "orders", b'd', &cols),
    );
    backend.append_wal_message(
        0x1150,
        encode_pgoutput_insert(
            16384,
            &[
                PgTupleColumn::Text(b"2".to_vec()),
                PgTupleColumn::Text(b"paid".to_vec()),
            ],
        ),
    );
    backend.append_wal_message(
        0x1210,
        encode_pgoutput_update(
            16384,
            None,
            &[
                PgTupleColumn::Text(b"1".to_vec()),
                PgTupleColumn::Text(b"shipped".to_vec()),
            ],
        ),
    );
    backend.append_wal_message(
        0x1310,
        encode_pgoutput_delete(
            16384,
            true,
            &[PgTupleColumn::Text(b"2".to_vec()), PgTupleColumn::Null],
        ),
    );

    backend
}

#[tokio::test]
async fn postgres_wal_cdc_snapshot_dml_clickhouse_and_crash_replay_safety() {
    let (ch_url, ch_state) = start_mock_clickhouse().await;
    let backend = build_orders_backend();
    let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("run-wal-e2e-1"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let mut wal_cfg = WalCdcConfig::new("unbak_orders_slot", "unbak_pub");
    wal_cfg.initial_snapshot_mode = InitialSnapshotMode::Initial;
    wal_cfg.slot_lag_warning_bytes = 128; // lag exceeds 128 bytes -> triggers lag warning

    // 1. Preflight succeeds when wal_level=logical, REPLICATION granted, and publication exists.
    let preflight = source
        .wal_preflight(&ctx, &wal_cfg.replication_slot, &wal_cfg.publication_name)
        .await
        .expect("preflight");
    assert_eq!(preflight.wal_level, "logical");
    assert!(preflight.has_replication_privilege);
    assert!(preflight.publication_exists);

    let table_id = TableId::new("public", "orders");
    let projection =
        Projection::new(vec!["order_id".to_owned(), "status".to_owned()]).expect("proj");
    let selection = Selection::new(table_id.clone(), projection.clone());

    // 2. Simulate crash before sink commit: slot confirmed flush LSN must NOT advance.
    ch_state.fail_commit.store(true, Ordering::SeqCst);
    let sink = ClickHouseSink::new(ClickHouseConfig::new(&ch_url, "analytics")).expect("ch sink");

    let (mut stream1, summary1) = source
        .read_wal_cdc(&ctx, &table_id, &projection, &wal_cfg, None)
        .await
        .expect("wal cdc run 1");
    let mut batches1 = Vec::new();
    while let Some(res) = stream1.next().await {
        batches1.push(res.expect("batch"));
    }
    assert!(summary1.performed_initial_snapshot);
    assert!(
        summary1.slot_lag_warning_emitted,
        "expected slot lag warning when lag exceeds threshold"
    );
    assert_eq!(summary1.target_lsn, 0x1310);

    // Initial snapshot COPY must bind to the slot's exported transaction snapshot.
    let executed = backend.executed_queries();
    let snap_pos = executed
        .iter()
        .position(|q| q == "SET TRANSACTION SNAPSHOT '00000003-00000001-1'")
        .expect("expected SET TRANSACTION SNAPSHOT statement for initial WAL CDC snapshot");
    let copy_pos = executed
        .iter()
        .position(|q| q.starts_with("COPY "))
        .expect("expected COPY statement for initial snapshot");
    assert!(
        snap_pos < copy_pos,
        "SET TRANSACTION SNAPSHOT must precede initial snapshot COPY"
    );

    // Verify snapshot + INSERT + UPDATE + DELETE rows and _is_deleted tombstones.
    let total_rows: usize = batches1.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(total_rows, 4, "1 snapshot + 3 WAL DML events");
    let wal_batch = &batches1[1];
    let deleted = wal_batch
        .column_by_name("_is_deleted")
        .expect("_is_deleted")
        .as_any()
        .downcast_ref::<BooleanArray>()
        .expect("BooleanArray");
    assert!(!deleted.value(0), "INSERT is not deleted");
    assert!(!deleted.value(1), "UPDATE is not deleted");
    assert!(deleted.value(2), "DELETE sets _is_deleted = true");
    assert!(
        wal_batch
            .column_by_name("status")
            .expect("status")
            .is_null(2)
    );

    let base_schema = Arc::new(arrow_schema::Schema::new(vec![
        LogicalType::Int64
            .to_arrow_field("order_id", false)
            .expect("order_id"),
        LogicalType::Utf8
            .to_arrow_field("status", true)
            .expect("status"),
    ]));
    let cdc_schema = build_wal_cdc_arrow_schema(&base_schema, &["order_id".to_owned()]);
    let target = TargetSchema {
        table: table_id.clone(),
        arrow_schema: cdc_schema,
        primary_key: vec!["order_id".to_owned()],
        destination_naming: None,
    };
    let part = Partition::new(
        "postgres",
        selection,
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 4,
        },
        Some(4),
    );

    let handle1 = sink
        .prepare(&ctx, &target, WriteMode::Incremental)
        .await
        .expect("prepare1");
    let write1 = sink
        .write(
            &ctx,
            &handle1,
            &part,
            Box::pin(futures::stream::iter(batches1.into_iter().map(Ok))),
        )
        .await
        .expect("write1");
    let commit1_err = sink.commit(&ctx, handle1, vec![write1]).await;
    assert!(
        commit1_err.is_err(),
        "simulated crash must fail ClickHouse commit"
    );

    // Slot confirmed_flush_lsn must still be 0 (newly created, unconfirmed), NOT 0x1310!
    assert_eq!(
        backend.slot_confirmed_flush_lsn("unbak_orders_slot"),
        Some(0),
        "slot must not advance past uncommitted sink LSN"
    );

    // 3. Recovery retry: replay from uncommitted slot LSN (0x1000), commit succeeds,
    // and only THEN advance slot to 0x1310.
    ch_state.fail_commit.store(false, Ordering::SeqCst);
    let ctx2 = Ctx::new(
        RunId::new("run-wal-e2e-2"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let (mut stream2, summary2) = source
        .read_wal_cdc(&ctx2, &table_id, &projection, &wal_cfg, Some(0x1000))
        .await
        .expect("wal cdc retry");
    let mut batches2 = Vec::new();
    while let Some(res) = stream2.next().await {
        batches2.push(res.expect("batch2"));
    }
    assert!(
        !summary2.performed_initial_snapshot,
        "resume skips initial snapshot"
    );
    let replayed_rows: usize = batches2.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(replayed_rows, 3, "replayed all 3 uncommitted WAL events");

    let handle2 = sink
        .prepare(&ctx2, &target, WriteMode::Incremental)
        .await
        .expect("prepare2");
    let write2 = sink
        .write(
            &ctx2,
            &handle2,
            &part,
            Box::pin(futures::stream::iter(batches2.into_iter().map(Ok))),
        )
        .await
        .expect("write2");
    let commit2 = sink
        .commit(&ctx2, handle2, vec![write2])
        .await
        .expect("commit2 succeeds");
    assert_eq!(commit2.total_rows, 3);

    // Now advance the replication slot after durable sink commit.
    source
        .confirm_wal_lsn(&ctx2, &wal_cfg.replication_slot, summary2.target_lsn)
        .await
        .expect("confirm lsn");
    assert_eq!(
        backend.slot_confirmed_flush_lsn("unbak_orders_slot"),
        Some(0x1310)
    );

    // Verify ClickHouse DDL used ReplacingMergeTree(`_version`, `_is_deleted`) and explicit column promotion.
    let queries = ch_state.queries.lock().unwrap();
    assert!(
        queries
            .iter()
            .any(|q| q.contains("ENGINE = ReplacingMergeTree(`_version`, `_is_deleted`)")),
        "expected ClickHouse target DDL with ReplacingMergeTree(`_version`, `_is_deleted`), got: {queries:?}"
    );
    assert!(
        queries
            .iter()
            .any(|q| q.contains("INSERT INTO") && q.contains("SELECT * FROM")),
        "expected explicit _version/_is_deleted promotion SQL"
    );
}
