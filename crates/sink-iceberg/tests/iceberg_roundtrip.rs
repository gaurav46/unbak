//! End-to-end integration tests for `sink-iceberg`:
//! - Full oracle round-trip (`p0_types_matrix` 30×24 and `p0_synthetic_patients` 50×11) with
//!   multi-partition writes, idempotent partition retry verification, Iceberg v2 metadata &
//!   manifest verification, ZSTD compression verification, canary leak scanning, and 100% exact
//!   cell-by-cell comparison via `unbak-testkit`.
//! - Concurrent CAS conflict test proving racing coordinators cannot corrupt table metadata.
//! - Safe DuckDB SQL view generation and SQL injection rejection tests.
//! - `ByteBudget` zero-leak verification on completion, error, cancellation, and `abort` cleanup.
//! - `proptest` coverage of `IcebergTypeMapper` across all 19 `LogicalType` variants.

#![expect(clippy::expect_used)]

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use arrow_array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};
use futures::stream;
use parquet::arrow::PARQUET_FIELD_ID_META_KEY;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use parquet::basic::Compression;
use proptest::prelude::*;
use tokio::sync::Barrier;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Error, ErrorKind, Partition, PartitionSpec, Projection, RunId, Selection,
    SendableBatchStream, Sink, TableId, TargetSchema, TypeMapper, WriteMode,
};
use unbak_testkit::{
    CanaryRegistry, CanaryScanner, CompareOrder, OracleTable, compare_batch_slices,
    load_p0_synthetic_patients, load_p0_types_matrix, p0_canaries_path,
};
use unbak_types::LogicalType;

use sink_iceberg::{
    DuckDbViewSpec, ICEBERG_FORMAT_VERSION, IcebergConfig, IcebergSink, IcebergTypeMapper,
    InMemorySqlCatalog, LakeCatalog, TableMetadataV2, deterministic_data_file_path,
    read_parquet_batches, render_duckdb_views_sql,
};

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempWarehouse {
    path: PathBuf,
}

impl TempWarehouse {
    fn new(label: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("unbak-sink-iceberg-{label}-{pid}-{seq}"));
        std::fs::create_dir_all(&path).expect("create temp warehouse");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempWarehouse {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn batches_stream(batches: Vec<RecordBatch>) -> SendableBatchStream {
    Box::pin(stream::iter(batches.into_iter().map(Ok)))
}

fn make_target_schema(oracle: &OracleTable) -> TargetSchema {
    let meta = oracle.metadata();
    TargetSchema {
        table: TableId::new(meta.schema.clone(), meta.table.clone()),
        arrow_schema: oracle.schema(),
        primary_key: meta.order_by.clone(),
        destination_naming: None,
    }
}

fn make_partition(oracle: &OracleTable, ordinal: u64, start: usize, end: usize) -> Partition {
    let meta = oracle.metadata();
    let cols: Vec<String> = oracle
        .schema()
        .fields()
        .iter()
        .map(|f| f.name().clone())
        .collect();
    let selection = Selection::new(
        TableId::new(meta.schema.clone(), meta.table.clone()),
        Projection::new(cols).expect("non-empty projection"),
    );
    Partition::new(
        "mssql-bak",
        selection,
        PartitionSpec::Range {
            ordinal,
            start_offset: u64::try_from(start).expect("start u64"),
            end_offset: u64::try_from(end).expect("end u64"),
        },
        None,
    )
}

fn verify_zstd_and_field_ids(parquet_path: &Path, expected_cols: usize) {
    let file = File::open(parquet_path).expect("open parquet");
    let builder = ParquetRecordBatchReaderBuilder::try_new(file).expect("parquet builder");
    let parquet_meta = builder.metadata();
    assert!(
        parquet_meta.num_row_groups() >= 1,
        "parquet file must contain at least one row group"
    );
    for rg in parquet_meta.row_groups() {
        assert_eq!(rg.num_columns(), expected_cols);
        for col in rg.columns() {
            assert!(
                matches!(col.compression(), Compression::ZSTD(_)),
                "expected ZSTD compression, found {:?}",
                col.compression()
            );
        }
    }

    let arrow_schema = builder.schema();
    assert_eq!(arrow_schema.fields().len(), expected_cols);
    for (idx, field) in arrow_schema.fields().iter().enumerate() {
        let expected_id = (idx + 1).to_string();
        assert_eq!(
            field.metadata().get(PARQUET_FIELD_ID_META_KEY),
            Some(&expected_id),
            "field `{}` must carry deterministic PARQUET:field_id {expected_id}",
            field.name()
        );
    }
}

async fn run_oracle_roundtrip(oracle: &OracleTable, mode: WriteMode, run_id: &str) {
    let warehouse = TempWarehouse::new(oracle.metadata().table.as_str());
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_test_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    assert_eq!(sink.kind(), "iceberg");
    assert_eq!(sink.type_mapper().kind(), "iceberg");

    let budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new(run_id),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let target = make_target_schema(oracle);
    let handle = sink
        .prepare(&ctx, &target, mode)
        .await
        .expect("prepare succeeds");

    let full_batch = oracle.batch();
    let total_rows = full_batch.num_rows();
    let split1 = total_rows / 3;
    let split2 = (total_rows * 2) / 3;

    // Partition 0: two sub-batches to test multi-batch files per partition.
    let p0 = make_partition(oracle, 0, 0, split1);
    let p0_mid = split1 / 2;
    let p0_b0 = full_batch.slice(0, p0_mid);
    let p0_b1 = full_batch.slice(p0_mid, split1 - p0_mid);

    // Partition 1: single batch (we will write it TWICE to prove retry idempotency!).
    let p1 = make_partition(oracle, 1, split1, split2);
    let p1_b0 = full_batch.slice(split1, split2 - split1);

    // Partition 2: includes an empty batch interspersed to verify 0-row batches are skipped.
    let p2 = make_partition(oracle, 2, split2, total_rows);
    let p2_empty = RecordBatch::new_empty(oracle.schema());
    let p2_b0 = full_batch.slice(split2, total_rows - split2);

    let w0 = sink
        .write(&ctx, &handle, &p0, batches_stream(vec![p0_b0, p0_b1]))
        .await
        .expect("write p0");
    assert_eq!(
        w0.artifact_ids.len(),
        1,
        "multi-batch partition below target_file_size_bytes must emit one consolidated Parquet file"
    );

    // First attempt for partition 1.
    let w1_first = sink
        .write(&ctx, &handle, &p1, batches_stream(vec![p1_b0.clone()]))
        .await
        .expect("write p1 attempt 1");
    assert_eq!(w1_first.artifact_ids.len(), 1);
    let p1_expected_path = deterministic_data_file_path(
        &sink
            .table_location(&oracle.metadata().schema, &oracle.metadata().table)
            .expect("table_location"),
        run_id,
        &p1.id,
        0,
    )
    .expect("p1 path");
    assert_eq!(PathBuf::from(&w1_first.artifact_ids[0]), p1_expected_path);
    let p1_bytes_first = std::fs::read(&p1_expected_path).expect("read p1 attempt 1 bytes");

    // Retry partition 1 idempotently: must overwrite exact same path with byte-identical Parquet!
    let w1_retry = sink
        .write(&ctx, &handle, &p1, batches_stream(vec![p1_b0]))
        .await
        .expect("write p1 retry");
    assert_eq!(w1_retry, w1_first);
    let p1_bytes_retry = std::fs::read(&p1_expected_path).expect("read p1 retry bytes");
    assert_eq!(
        p1_bytes_first, p1_bytes_retry,
        "retried partition must produce byte-identical Parquet output"
    );

    let w2 = sink
        .write(&ctx, &handle, &p2, batches_stream(vec![p2_empty, p2_b0]))
        .await
        .expect("write p2");
    assert_eq!(w2.artifact_ids.len(), 1);

    // Commit in intentionally shuffled order to verify deterministic snapshot manifest ordering.
    let commit_info = sink
        .commit(&ctx, handle, vec![w2, w0, w1_retry])
        .await
        .expect("commit succeeds");

    assert_eq!(commit_info.partitions_committed, 3);
    assert_eq!(
        commit_info.total_rows,
        u64::try_from(total_rows).expect("rows u64")
    );
    assert!(commit_info.total_bytes > 0);
    assert!(commit_info.commit_id.starts_with("iceberg-snap-"));

    // ByteBudget must have been used and fully released back to 0.
    let stats = budget.stats();
    assert_eq!(stats.in_use, 0, "all ByteBudget permits must be released");
    assert!(stats.peak_in_use > 0, "ByteBudget must have been exercised");

    // Load committed metadata.json via the SQL catalog entry.
    let entry = catalog
        .load_table(&oracle.metadata().schema, &oracle.metadata().table)
        .await
        .expect("catalog load")
        .expect("table entry exists");
    assert!(entry.metadata_location.ends_with(".metadata.json"));
    assert!(entry.previous_metadata_location.is_some());

    let meta_path = PathBuf::from(&entry.metadata_location);
    let meta = TableMetadataV2::load_from_file(&meta_path).expect("load metadata.json");
    assert_eq!(meta.format_version, ICEBERG_FORMAT_VERSION);
    assert_eq!(meta.last_sequence_number, 1);
    assert_eq!(
        meta.last_column_id,
        i32::try_from(oracle.num_columns()).expect("col count i32")
    );
    assert_eq!(meta.schemas.len(), 1);
    assert_eq!(meta.schemas[0].fields.len(), oracle.num_columns());
    assert_eq!(meta.partition_specs.len(), 1);
    assert!(meta.current_snapshot_id.is_some());
    assert_eq!(meta.snapshots.len(), 1);
    assert_eq!(meta.snapshot_log.len(), 1);
    assert_eq!(meta.metadata_log.len(), 1);

    let snap = meta.current_snapshot().expect("current snapshot");
    assert_eq!(
        snap.summary.get("added-data-files").map(String::as_str),
        Some("3")
    );
    assert_eq!(
        snap.summary.get("added-records").map(String::as_str),
        Some(total_rows.to_string().as_str())
    );
    assert_eq!(
        snap.summary.get("total-records").map(String::as_str),
        Some(total_rows.to_string().as_str())
    );

    // Scan metadata.json and manifest.json with unbak-testkit's CanaryScanner to prove zero PHI
    // or canary values leak into Iceberg metadata (ADR 0009).
    let registry = CanaryRegistry::from_file(p0_canaries_path()).expect("canaries");
    let scanner = CanaryScanner::new(registry);
    let meta_json_text = std::fs::read_to_string(&meta_path).expect("read metadata.json");
    let meta_hits = scanner.scan_text("iceberg_metadata_json", &meta_json_text);
    assert!(
        meta_hits.is_empty(),
        "metadata.json must contain zero canary values, found: {meta_hits:?}"
    );
    let manifest_json_text =
        std::fs::read_to_string(&snap.manifest_list).expect("read manifest.json");
    let manifest_hits = scanner.scan_text("iceberg_manifest_json", &manifest_json_text);
    assert!(
        manifest_hits.is_empty(),
        "manifest.json must contain zero canary values, found: {manifest_hits:?}"
    );
    let raw_manifest_list = meta
        .load_current_manifest_list()
        .expect("load manifest list")
        .expect("manifest list exists");
    assert!(
        !raw_manifest_list.manifests.is_empty(),
        "new commits must write two-tier delta manifests"
    );
    for manifest_ref in &raw_manifest_list.manifests {
        let delta_json_text =
            std::fs::read_to_string(&manifest_ref.manifest_path).expect("read delta manifest");
        let delta_hits = scanner.scan_text("iceberg_delta_manifest_json", &delta_json_text);
        assert!(
            delta_hits.is_empty(),
            "delta manifest must contain zero canary values, found: {delta_hits:?}"
        );
    }

    // Read back EVERY Parquet file referenced by the committed Iceberg v2 metadata.json.
    let manifest = meta
        .load_current_manifest()
        .expect("load manifest")
        .expect("manifest exists");
    assert_eq!(manifest.data_files.len(), 3);

    let mut read_batches = Vec::new();
    let mut manifest_rows: u64 = 0;
    for data_file in &manifest.data_files {
        assert_eq!(data_file.file_format, "PARQUET");
        assert_eq!(data_file.column_metrics.len(), oracle.num_columns());
        let file_path = Path::new(&data_file.file_path);
        verify_zstd_and_field_ids(file_path, oracle.num_columns());
        let (_schema, batches) = read_parquet_batches(file_path).expect("read parquet");
        let file_rows: u64 = batches
            .iter()
            .map(|b| u64::try_from(b.num_rows()).expect("rows u64"))
            .sum();
        assert_eq!(file_rows, data_file.record_count);
        manifest_rows += file_rows;
        read_batches.extend(batches);
    }
    assert_eq!(
        manifest_rows,
        u64::try_from(total_rows).expect("total_rows u64")
    );

    // 100% exact row counts & cell-by-cell typed equality against the oracle!
    let sort_keys: Vec<&str> = oracle
        .metadata()
        .order_by
        .iter()
        .map(String::as_str)
        .collect();
    compare_batch_slices(
        std::slice::from_ref(full_batch),
        &read_batches,
        CompareOrder::SortByKeys(&sort_keys),
    )
    .expect("committed Iceberg Parquet files must match oracle 100% cell-for-cell");
}

#[tokio::test]
async fn roundtrip_p0_types_matrix_30x24_exact_equality() {
    let oracle = load_p0_types_matrix().expect("load p0_types_matrix oracle");
    assert_eq!(oracle.row_count(), 30);
    assert_eq!(oracle.num_columns(), 24);
    run_oracle_roundtrip(&oracle, WriteMode::Raw, "run-p0-types-matrix").await;
}

#[tokio::test]
async fn roundtrip_p0_synthetic_patients_50x11_exact_equality() {
    let oracle = load_p0_synthetic_patients().expect("load p0_synthetic_patients oracle");
    assert_eq!(oracle.row_count(), 50);
    assert_eq!(oracle.num_columns(), 11);
    run_oracle_roundtrip(&oracle, WriteMode::Lake, "run-p0-synthetic-patients").await;
}

#[tokio::test]
async fn sequential_commits_append_snapshots_and_preserve_history() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("multi-snap");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let target = make_target_schema(&oracle);
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    // Snapshot 1: rows 0..20.
    let ctx1 = Ctx::new(
        RunId::new("run-snap-1"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h1 = sink
        .prepare(&ctx1, &target, WriteMode::Raw)
        .await
        .expect("prepare 1");
    let p1 = make_partition(&oracle, 0, 0, 20);
    let w1 = sink
        .write(
            &ctx1,
            &h1,
            &p1,
            batches_stream(vec![oracle.batch().slice(0, 20)]),
        )
        .await
        .expect("write 1");
    sink.commit(&ctx1, h1, vec![w1]).await.expect("commit 1");

    let entry1 = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load 1")
        .expect("exists 1");
    let meta1 = TableMetadataV2::load_from_file(Path::new(&entry1.metadata_location)).expect("m1");
    let snap1_id = meta1.current_snapshot_id.expect("snap1 id");

    // Snapshot 2: rows 20..50 appended on top of snapshot 1.
    let ctx2 = Ctx::new(
        RunId::new("run-snap-2"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h2 = sink
        .prepare(&ctx2, &target, WriteMode::Raw)
        .await
        .expect("prepare 2");
    let p2 = make_partition(&oracle, 1, 20, 50);
    let w2 = sink
        .write(
            &ctx2,
            &h2,
            &p2,
            batches_stream(vec![oracle.batch().slice(20, 30)]),
        )
        .await
        .expect("write 2");
    sink.commit(&ctx2, h2, vec![w2]).await.expect("commit 2");

    let entry2 = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load 2")
        .expect("exists 2");
    assert_eq!(
        entry2.previous_metadata_location.as_deref(),
        Some(entry1.metadata_location.as_str())
    );

    let meta2 = TableMetadataV2::load_from_file(Path::new(&entry2.metadata_location)).expect("m2");
    assert_eq!(meta2.last_sequence_number, 2);
    assert_eq!(meta2.snapshots.len(), 2);
    assert_eq!(meta2.snapshot_log.len(), 2);
    assert_eq!(meta2.metadata_log.len(), 2);
    let snap2 = meta2.current_snapshot().expect("snap2");
    assert_eq!(snap2.parent_snapshot_id, Some(snap1_id));
    assert_eq!(
        snap2.summary.get("added-records").map(String::as_str),
        Some("30")
    );
    assert_eq!(
        snap2.summary.get("total-records").map(String::as_str),
        Some("50")
    );

    let manifest = meta2
        .load_current_manifest()
        .expect("manifest 2")
        .expect("some");
    assert_eq!(manifest.data_files.len(), 2);
    let mut actual = Vec::new();
    for file in &manifest.data_files {
        let (_, batches) = read_parquet_batches(Path::new(&file.file_path)).expect("read");
        actual.extend(batches);
    }
    compare_batch_slices(
        std::slice::from_ref(oracle.batch()),
        &actual,
        CompareOrder::SortByKeys(&["patient_id"]),
    )
    .expect("cumulative two-snapshot table must equal full oracle");
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn duplicate_partition_commit_is_rejected() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("dup-partition");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");

    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(RunId::new("run-dup"), budget, CancellationToken::new());
    let target = make_target_schema(&oracle);
    let handle = sink
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("prepare");

    let p0 = make_partition(&oracle, 0, 0, 10);
    let w0 = sink
        .write(
            &ctx,
            &handle,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 10)]),
        )
        .await
        .expect("write");

    let err = sink
        .commit(&ctx, handle, vec![w0.clone(), w0])
        .await
        .expect_err("duplicate partition must fail commit");
    assert!(matches!(err, Error::DuplicatePartition { .. }));
}

#[tokio::test]
async fn distributed_worker_writes_and_separate_coordinator_commit() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("distributed");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));

    let coordinator = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("coordinator");
    let worker = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("worker");

    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(RunId::new("run-dist-01"), budget, CancellationToken::new());
    let target = make_target_schema(&oracle);

    let coord_handle = coordinator
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("coord prepare");
    let worker_handle = worker
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("worker prepare");

    let p0 = make_partition(&oracle, 0, 0, 25);
    let p1 = make_partition(&oracle, 1, 25, 50);

    let w0 = worker
        .write(
            &ctx,
            &worker_handle,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 25)]),
        )
        .await
        .expect("worker write p0");
    let w1 = worker
        .write(
            &ctx,
            &worker_handle,
            &p1,
            batches_stream(vec![oracle.batch().slice(25, 25)]),
        )
        .await
        .expect("worker write p1");

    // Coordinator commits PartitionWrites produced by the separate worker instance.
    let info = coordinator
        .commit(&ctx, coord_handle, vec![w0, w1])
        .await
        .expect("coordinator commit");
    assert_eq!(info.total_rows, 50);
    assert_eq!(info.partitions_committed, 2);

    let entry = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load")
        .expect("exists");
    let meta = TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("meta");
    let manifest = meta
        .load_current_manifest()
        .expect("manifest")
        .expect("some");
    let mut actual = Vec::new();
    for file in &manifest.data_files {
        let (_, batches) = read_parquet_batches(Path::new(&file.file_path)).expect("read");
        actual.extend(batches);
    }
    compare_batch_slices(
        std::slice::from_ref(oracle.batch()),
        &actual,
        CompareOrder::SortByKeys(&["patient_id"]),
    )
    .expect("distributed roundtrip must match oracle");
}

#[tokio::test]
async fn concurrent_cas_conflict_prevents_metadata_corruption() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("cas-race");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));

    let sink_a = Arc::new(
        IcebergSink::new(
            IcebergConfig::new(warehouse.path(), "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink a"),
    );
    let sink_b = Arc::new(
        IcebergSink::new(
            IcebergConfig::new(warehouse.path(), "dbo"),
            Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
        )
        .expect("sink b"),
    );

    let budget_a = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget a"));
    let budget_b = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget b"));
    let ctx_a = Ctx::new(RunId::new("coord-a"), budget_a, CancellationToken::new());
    let ctx_b = Ctx::new(RunId::new("coord-b"), budget_b, CancellationToken::new());
    let target = make_target_schema(&oracle);

    // Both coordinators prepare against the same initial v0 metadata location.
    let handle_a = sink_a
        .prepare(&ctx_a, &target, WriteMode::Raw)
        .await
        .expect("prepare a");
    let handle_b = sink_b
        .prepare(&ctx_b, &target, WriteMode::Raw)
        .await
        .expect("prepare b");

    let part_a = make_partition(&oracle, 0, 0, 25);
    let part_b = make_partition(&oracle, 1, 25, 50);

    let write_a = sink_a
        .write(
            &ctx_a,
            &handle_a,
            &part_a,
            batches_stream(vec![oracle.batch().slice(0, 25)]),
        )
        .await
        .expect("write a");
    let write_b = sink_b
        .write(
            &ctx_b,
            &handle_b,
            &part_b,
            batches_stream(vec![oracle.batch().slice(25, 25)]),
        )
        .await
        .expect("write b");

    // Synchronize both coordinators at a barrier so both race to commit simultaneously.
    let barrier = Arc::new(Barrier::new(2));
    let b1 = Arc::clone(&barrier);
    let b2 = Arc::clone(&barrier);

    let task_a = tokio::spawn(async move {
        b1.wait().await;
        sink_a.commit(&ctx_a, handle_a, vec![write_a]).await
    });
    let task_b = tokio::spawn(async move {
        b2.wait().await;
        sink_b.commit(&ctx_b, handle_b, vec![write_b]).await
    });

    let (res_a, res_b) = tokio::join!(task_a, task_b);
    let res_a = res_a.expect("join a");
    let res_b = res_b.expect("join b");

    let (winner_info, loser_err, expected_slice) = match (res_a, res_b) {
        (Ok(info), Err(err)) => (info, err, oracle.batch().slice(0, 25)),
        (Err(err), Ok(info)) => (info, err, oracle.batch().slice(25, 25)),
        (Ok(_), Ok(_)) => panic!("both racing CAS commits must NEVER succeed"),
        (Err(e1), Err(e2)) => panic!("at least one CAS commit must succeed: {e1}; {e2}"),
    };

    assert_eq!(winner_info.total_rows, 25);
    assert_eq!(loser_err.kind(), ErrorKind::Transient);
    assert!(
        loser_err.to_string().contains("CAS conflict"),
        "expected CAS conflict error, got: {loser_err}"
    );

    // Table metadata in catalog must remain 100% consistent and readable for the winning snapshot.
    let entry = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load")
        .expect("exists");
    let meta = TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("meta");
    assert_eq!(meta.last_sequence_number, 1);
    assert_eq!(meta.snapshots.len(), 1);
    let manifest = meta
        .load_current_manifest()
        .expect("manifest")
        .expect("some");
    assert_eq!(manifest.data_files.len(), 1);
    let (_, actual) = read_parquet_batches(Path::new(&manifest.data_files[0].file_path))
        .expect("read winning parquet");
    compare_batch_slices(
        std::slice::from_ref(&expected_slice),
        &actual,
        CompareOrder::Exact,
    )
    .expect("winning snapshot data must be intact");
}

#[tokio::test]
async fn duckdb_views_generation_and_sqli_rejection() {
    let oracle_types = load_p0_types_matrix().expect("types matrix");
    let oracle_patients = load_p0_synthetic_patients().expect("patients");
    let warehouse = TempWarehouse::new("duckdb-views");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");

    let budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(RunId::new("run-duckdb"), budget, CancellationToken::new());

    for oracle in [&oracle_types, &oracle_patients] {
        let target = make_target_schema(oracle);
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");
        let part = make_partition(oracle, 0, 0, oracle.row_count());
        let write = sink
            .write(
                &ctx,
                &handle,
                &part,
                batches_stream(vec![oracle.batch().clone()]),
            )
            .await
            .expect("write");
        sink.commit(&ctx, handle, vec![write])
            .await
            .expect("commit");
    }

    let entries = catalog.list_tables().await.expect("list catalog tables");
    let specs: Vec<DuckDbViewSpec> = entries.iter().map(DuckDbViewSpec::from).collect();
    let sql = render_duckdb_views_sql(&specs).expect("render views from catalog");

    let patients_entry = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load")
        .expect("exists");
    let types_entry = catalog
        .load_table("dbo", "p0_types_matrix")
        .await
        .expect("load")
        .expect("exists");

    assert!(sql.contains(&format!(
        "CREATE OR REPLACE VIEW \"dbo_p0_synthetic_patients\" AS SELECT * FROM iceberg_scan('{}');",
        patients_entry.metadata_location
    )));
    assert!(sql.contains(&format!(
        "CREATE OR REPLACE VIEW \"dbo_p0_types_matrix\" AS SELECT * FROM iceberg_scan('{}');",
        types_entry.metadata_location
    )));

    // Single quotes in object-store paths are safely doubled.
    let quoted_sql = render_duckdb_views_sql(&[DuckDbViewSpec::new(
        "dbo",
        "safe_table",
        "s3://lake/o'connor/v1.metadata.json",
    )])
    .expect("escaped quote");
    assert_eq!(
        quoted_sql,
        "CREATE OR REPLACE VIEW \"dbo_safe_table\" AS SELECT * FROM iceberg_scan('s3://lake/o''connor/v1.metadata.json');\n"
    );

    // SQL injection attempts in identifiers and control characters in paths are rejected.
    let sqli_cases = [
        DuckDbViewSpec::new("dbo\"; DROP TABLE x; --", "tbl", "/v1.metadata.json"),
        DuckDbViewSpec::new("dbo", "tbl\" AS SELECT 1; --", "/v1.metadata.json"),
        DuckDbViewSpec::new("dbo", "1invalid_start", "/v1.metadata.json"),
        DuckDbViewSpec::new("dbo", "tbl", ""),
        DuckDbViewSpec::new("dbo", "tbl", "/v1.metadata.json\nDROP TABLE x;"),
        DuckDbViewSpec::new("dbo", "tbl", "/v1.metadata.json\0"),
    ];
    for bad in sqli_cases {
        let err = render_duckdb_views_sql(&[bad]).expect_err("SQLi input must be rejected");
        assert!(matches!(err, Error::InvalidInput { .. }));
    }
}

#[tokio::test]
async fn byte_budget_releases_to_zero_on_error_cancellation_and_abort_cleans_files() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("budget-abort");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let target = make_target_schema(&oracle);

    // 1. Commit an initial snapshot (partition 0) so we verify abort NEVER deletes committed files.
    let budget_ok = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx_ok = Ctx::new(
        RunId::new("run-committed"),
        Arc::clone(&budget_ok),
        CancellationToken::new(),
    );
    let h_commit = sink
        .prepare(&ctx_ok, &target, WriteMode::Raw)
        .await
        .expect("prepare");
    let p_committed = make_partition(&oracle, 0, 0, 10);
    let w_committed = sink
        .write(
            &ctx_ok,
            &h_commit,
            &p_committed,
            batches_stream(vec![oracle.batch().slice(0, 10)]),
        )
        .await
        .expect("write committed");
    let committed_file = PathBuf::from(&w_committed.artifact_ids[0]);
    sink.commit(&ctx_ok, h_commit, vec![w_committed])
        .await
        .expect("commit");
    assert!(committed_file.exists());
    assert_eq!(budget_ok.stats().in_use, 0);

    // 2. Tiny budget error releases ByteBudget to 0.
    let tiny_budget = Arc::new(ByteBudget::new(128).expect("tiny budget"));
    let ctx_tiny = Ctx::new(
        RunId::new("run-tiny"),
        Arc::clone(&tiny_budget),
        CancellationToken::new(),
    );
    let h_tiny = sink
        .prepare(&ctx_tiny, &target, WriteMode::Raw)
        .await
        .expect("prepare tiny");
    let p_tiny = make_partition(&oracle, 1, 10, 20);
    let err = sink
        .write(
            &ctx_tiny,
            &h_tiny,
            &p_tiny,
            batches_stream(vec![oracle.batch().slice(10, 10)]),
        )
        .await
        .expect_err("oversized batch must fail with BudgetExceeded");
    assert!(matches!(err, Error::BudgetExceeded { .. }));
    assert_eq!(tiny_budget.stats().in_use, 0);
    sink.abort(&ctx_tiny, h_tiny).await.expect("abort tiny");

    // 3. Cancellation releases ByteBudget to 0 cleanly.
    let cancel = CancellationToken::new();
    let budget_cancel = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx_cancel = Ctx::new(
        RunId::new("run-cancel"),
        Arc::clone(&budget_cancel),
        cancel.clone(),
    );
    let h_cancel = sink
        .prepare(&ctx_cancel, &target, WriteMode::Raw)
        .await
        .expect("prepare cancel");
    cancel.cancel();
    let p_cancel = make_partition(&oracle, 2, 20, 30);
    let cancel_err = sink
        .write(
            &ctx_cancel,
            &h_cancel,
            &p_cancel,
            batches_stream(vec![oracle.batch().slice(20, 10)]),
        )
        .await
        .expect_err("cancelled write must return Cancelled");
    assert!(matches!(cancel_err, Error::Cancelled));
    assert_eq!(budget_cancel.stats().in_use, 0);
    sink.abort(&ctx_cancel, h_cancel)
        .await
        .expect("abort cancel");

    // 4. Stage uncommitted Parquet files, fail mid-partition on schema mismatch, and verify abort
    //    deletes EVERY uncommitted file while preserving the previously committed snapshot file!
    let budget_abort = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx_abort = Ctx::new(
        RunId::new("run-abort"),
        Arc::clone(&budget_abort),
        CancellationToken::new(),
    );
    let h_abort = sink
        .prepare(&ctx_abort, &target, WriteMode::Raw)
        .await
        .expect("prepare abort");

    let p_staged = make_partition(&oracle, 3, 30, 40);
    let w_staged = sink
        .write(
            &ctx_abort,
            &h_abort,
            &p_staged,
            batches_stream(vec![oracle.batch().slice(30, 10)]),
        )
        .await
        .expect("write staged");
    let staged_file = PathBuf::from(&w_staged.artifact_ids[0]);
    assert!(staged_file.exists());

    // Write a partial partition where batch 0 succeeds and batch 1 has a bad schema.
    let p_partial = make_partition(&oracle, 4, 40, 50);
    let wrong_schema = Arc::new(Schema::new(vec![Field::new(
        "wrong",
        DataType::Int32,
        false,
    )]));
    let wrong_batch = RecordBatch::new_empty(wrong_schema);
    let schema_err = sink
        .write(
            &ctx_abort,
            &h_abort,
            &p_partial,
            batches_stream(vec![oracle.batch().slice(40, 5), wrong_batch]),
        )
        .await
        .expect_err("schema mismatch must fail");
    assert!(matches!(schema_err, Error::InvalidInput { .. }));
    assert_eq!(budget_abort.stats().in_use, 0);

    // Unrolled partial partition must have removed its active .tmp-* file immediately and never
    // renamed to the target path.
    let data_dir = sink
        .table_location("dbo", "p0_synthetic_patients")
        .expect("table_location")
        .join("data");
    let partial_file = deterministic_data_file_path(
        &sink
            .table_location("dbo", "p0_synthetic_patients")
            .expect("table_location"),
        "run-abort",
        &p_partial.id,
        0,
    )
    .expect("partial path");
    assert!(
        !partial_file.exists(),
        "unrolled partial partition must not leave a finalized file on mid-partition error"
    );
    let tmp_files: Vec<_> = std::fs::read_dir(&data_dir)
        .expect("read data dir")
        .filter_map(std::result::Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
        .collect();
    assert!(
        tmp_files.is_empty(),
        "mid-partition error must remove active .tmp-* file immediately, found: {tmp_files:?}"
    );

    sink.abort(&ctx_abort, h_abort).await.expect("abort run");
    assert!(
        !staged_file.exists(),
        "abort must delete staged Parquet file"
    );
    assert!(
        !partial_file.exists(),
        "abort must leave no partial Parquet file"
    );
    assert!(
        committed_file.exists(),
        "abort must NOT delete previously committed Parquet file"
    );
    assert_eq!(budget_abort.stats().in_use, 0);
}

#[tokio::test]
async fn cross_run_same_partition_abort_preserves_committed_snapshot_immutable() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("cross-run-immutability");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let target = make_target_schema(&oracle);
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    // Run 1 commits partition p0 with rows 0..10.
    let ctx1 = Ctx::new(
        RunId::new("run-1"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h1 = sink
        .prepare(&ctx1, &target, WriteMode::Raw)
        .await
        .expect("prepare run-1");
    let p0 = make_partition(&oracle, 0, 0, 10);
    let run1_slice = oracle.batch().slice(0, 10);
    let w1 = sink
        .write(&ctx1, &h1, &p0, batches_stream(vec![run1_slice.clone()]))
        .await
        .expect("write run-1");
    let run1_file = PathBuf::from(&w1.artifact_ids[0]);
    sink.commit(&ctx1, h1, vec![w1])
        .await
        .expect("commit run-1");

    let run1_bytes_before = std::fs::read(&run1_file).expect("read run-1 parquet");
    assert!(
        run1_file
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("run-1-")),
        "run-1 file must be scoped by run_id"
    );

    // Run 2 executes the EXACT SAME PartitionId (p0) with different row content, then aborts.
    let ctx2 = Ctx::new(
        RunId::new("run-2"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h2 = sink
        .prepare(&ctx2, &target, WriteMode::Raw)
        .await
        .expect("prepare run-2");
    let w2 = sink
        .write(
            &ctx2,
            &h2,
            &p0,
            batches_stream(vec![oracle.batch().slice(10, 15)]),
        )
        .await
        .expect("write run-2");
    let run2_file = PathBuf::from(&w2.artifact_ids[0]);

    assert_ne!(
        run1_file, run2_file,
        "distinct runs with the same PartitionId must write distinct run-scoped files"
    );
    assert!(run2_file.exists());

    sink.abort(&ctx2, h2).await.expect("abort run-2");
    assert!(!run2_file.exists(), "aborted run-2 file must be deleted");
    assert!(
        run1_file.exists(),
        "committed run-1 file must remain intact"
    );

    // Verify run-1's Parquet bytes are 100% unchanged and snapshot data matches run1_slice.
    let run1_bytes_after = std::fs::read(&run1_file).expect("re-read run-1 parquet");
    assert_eq!(run1_bytes_before, run1_bytes_after);

    let entry = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load")
        .expect("exists");
    let meta = TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("meta");
    let manifest = meta
        .load_current_manifest()
        .expect("manifest")
        .expect("some");
    assert_eq!(manifest.data_files.len(), 1);
    assert_eq!(PathBuf::from(&manifest.data_files[0].file_path), run1_file);

    let (_, actual) = read_parquet_batches(&run1_file).expect("read committed parquet");
    compare_batch_slices(
        std::slice::from_ref(&run1_slice),
        &actual,
        CompareOrder::Exact,
    )
    .expect("run-1 committed snapshot data must remain 100% intact after run-2 abort");
    assert_eq!(budget.stats().in_use, 0);
}

fn arb_valid_logical_type() -> impl Strategy<Value = LogicalType> {
    prop_oneof![
        Just(LogicalType::Boolean),
        Just(LogicalType::Int8),
        Just(LogicalType::Int16),
        Just(LogicalType::Int32),
        Just(LogicalType::Int64),
        Just(LogicalType::UInt8),
        Just(LogicalType::Float32),
        Just(LogicalType::Float64),
        (1_u8..=38_u8).prop_flat_map(|p| {
            let max_s = i8::try_from(p).unwrap_or(38);
            (Just(p), 0_i8..=max_s)
                .prop_map(|(precision, scale)| LogicalType::Decimal { precision, scale })
        }),
        Just(LogicalType::Utf8),
        Just(LogicalType::LargeUtf8),
        Just(LogicalType::Binary),
        Just(LogicalType::LargeBinary),
        (1_i32..=4096_i32).prop_map(LogicalType::FixedSizeBinary),
        Just(LogicalType::Date32),
        Just(LogicalType::Time64Nanosecond),
        Just(LogicalType::TimestampMicrosecond),
        Just(LogicalType::TimestampNanosecond),
        Just(LogicalType::Uuid),
    ]
}

proptest! {
    #[test]
    fn iceberg_type_mapper_accepts_every_valid_logical_type(
        logical in arb_valid_logical_type(),
        nullable in any::<bool>()
    ) {
        let mapper = IcebergTypeMapper;
        let ddl = mapper.to_sink_ddl(&logical, nullable).expect("valid logical type maps");
        prop_assert!(!ddl.is_empty());
        prop_assert!(ddl.is_ascii());
    }
}

fn synthetic_rolling_schema() -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        LogicalType::Utf8
            .to_arrow_field("payload", true)
            .expect("payload"),
        LogicalType::Float64
            .to_arrow_field("metric", true)
            .expect("metric"),
    ]))
}

fn synthetic_rolling_batch(
    schema: &Arc<Schema>,
    start_id: i64,
    rows: usize,
    payload_bytes: usize,
) -> RecordBatch {
    use arrow_array::{Float64Array, Int64Array, StringArray};

    let mut ids = Vec::with_capacity(rows);
    let mut payloads: Vec<Option<String>> = Vec::with_capacity(rows);
    let mut metrics: Vec<Option<f64>> = Vec::with_capacity(rows);
    for i in 0..rows {
        let id = start_id + i64::try_from(i).expect("i64");
        ids.push(id);
        if i.is_multiple_of(10) {
            payloads.push(None);
        } else {
            // Deterministic varied string so ZSTD does not collapse the entire batch to a few bytes.
            let mut s = format!("row-{id:08}-");
            while s.len() < payload_bytes {
                let n = (id.unsigned_abs().wrapping_mul(6364136223846793005))
                    .wrapping_add(u64::try_from(s.len()).expect("u64"));
                s.push_str(&format!("{n:016x}"));
            }
            s.truncate(payload_bytes);
            payloads.push(Some(s));
        }
        if i.is_multiple_of(7) {
            metrics.push(None);
        } else if i.is_multiple_of(11) {
            metrics.push(Some(f64::NAN));
        } else {
            metrics.push(Some(f64::from(u32::try_from(i).expect("u32")) * 0.5));
        }
    }
    RecordBatch::try_new(
        Arc::clone(schema),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(payloads)),
            Arc::new(Float64Array::from(metrics)),
        ],
    )
    .expect("synthetic batch")
}

fn make_synthetic_partition(table: &TableId, ordinal: u64) -> Partition {
    let selection = Selection::new(
        table.clone(),
        Projection::new(vec![
            "id".to_owned(),
            "payload".to_owned(),
            "metric".to_owned(),
        ])
        .expect("proj"),
    );
    Partition::new(
        "synthetic",
        selection,
        PartitionSpec::Range {
            ordinal,
            start_offset: ordinal * 10_000,
            end_offset: (ordinal + 1) * 10_000,
        },
        None,
    )
}

#[tokio::test]
async fn rolling_partition_emits_deterministic_files_metrics_retries_and_distributed_commit() {
    let warehouse = TempWarehouse::new("rolling-multi-file");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let config = IcebergConfig::new(warehouse.path(), "dbo")
        .with_target_file_size_bytes(8 * 1024)
        .with_max_row_group_bytes(4 * 1024);

    let worker = IcebergSink::new(config.clone(), Arc::clone(&catalog) as Arc<dyn LakeCatalog>)
        .expect("worker");
    let coordinator = IcebergSink::new(config, Arc::clone(&catalog) as Arc<dyn LakeCatalog>)
        .expect("coordinator");

    let schema = synthetic_rolling_schema();
    let table = TableId::new("dbo", "rolling_events");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };

    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("run-roll-01"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let coord_handle = coordinator
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("coord prepare");
    let worker_handle = worker
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("worker prepare");

    let p0 = make_synthetic_partition(&table, 0);
    let p1 = make_synthetic_partition(&table, 1);

    // 8 batches × 50 rows = 400 rows per partition; small target_file_size_bytes forces rolling.
    let p0_batches: Vec<RecordBatch> = (0..8)
        .map(|i| synthetic_rolling_batch(&schema, i * 50, 50, 128))
        .collect();
    let p1_batches: Vec<RecordBatch> = (0..8)
        .map(|i| synthetic_rolling_batch(&schema, 10_000 + i * 50, 50, 128))
        .collect();

    let w0_first = worker
        .write(
            &ctx,
            &worker_handle,
            &p0,
            batches_stream(p0_batches.clone()),
        )
        .await
        .expect("write p0 attempt 1");
    assert!(
        w0_first.artifact_ids.len() >= 2,
        "partition exceeding target_file_size_bytes must roll into multiple files, got {}",
        w0_first.artifact_ids.len()
    );
    assert!(w0_first.artifact_ids[0].ends_with("-000000.parquet"));
    assert!(w0_first.artifact_ids[1].ends_with("-000001.parquet"));

    let first_attempt_bytes: Vec<Vec<u8>> = w0_first
        .artifact_ids
        .iter()
        .map(|p| std::fs::read(p).expect("read attempt 1"))
        .collect();

    // Retry partition 0: must produce byte-identical files at identical paths.
    let w0_retry = worker
        .write(
            &ctx,
            &worker_handle,
            &p0,
            batches_stream(p0_batches.clone()),
        )
        .await
        .expect("write p0 retry");
    assert_eq!(w0_retry, w0_first);
    let retry_bytes: Vec<Vec<u8>> = w0_retry
        .artifact_ids
        .iter()
        .map(|p| std::fs::read(p).expect("read retry"))
        .collect();
    assert_eq!(
        first_attempt_bytes, retry_bytes,
        "retried rolling partition must produce byte-identical Parquet files"
    );

    let w1 = worker
        .write(
            &ctx,
            &worker_handle,
            &p1,
            batches_stream(p1_batches.clone()),
        )
        .await
        .expect("write p1");
    assert!(w1.artifact_ids.len() >= 2);
    assert_eq!(budget.stats().in_use, 0);

    // Distributed commit in shuffled order.
    let commit_info = coordinator
        .commit(&ctx, coord_handle, vec![w1, w0_retry])
        .await
        .expect("distributed commit");
    assert_eq!(commit_info.partitions_committed, 2);
    assert_eq!(commit_info.total_rows, 800);

    // Verify exact row counts, byte sizes, null counts, and NaN counts in manifest + on-disk data.
    let entry = catalog
        .load_table("dbo", "rolling_events")
        .await
        .expect("load")
        .expect("exists");
    let meta = TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("meta");
    let manifest = meta
        .load_current_manifest()
        .expect("manifest")
        .expect("some");

    let mut total_manifest_rows = 0_u64;
    let mut total_payload_nulls = 0_u64;
    let mut total_metric_nulls = 0_u64;
    let mut read_batches = Vec::new();
    for df in &manifest.data_files {
        let on_disk_len = std::fs::metadata(&df.file_path).expect("stat").len();
        assert_eq!(df.file_size_in_bytes, on_disk_len);
        total_manifest_rows += df.record_count;
        total_payload_nulls += df.column_metrics[1].null_value_count;
        total_metric_nulls += df.column_metrics[2].null_value_count;
        let (_s, batches) = read_parquet_batches(Path::new(&df.file_path)).expect("read");
        read_batches.extend(batches);
    }
    assert_eq!(total_manifest_rows, 800);
    // Each 50-row batch has 5 payload nulls (i % 10 == 0) and 8 metric nulls (i % 7 == 0: 0,7,14,21,28,35,42,49).
    assert_eq!(total_payload_nulls, 16 * 5);
    assert_eq!(total_metric_nulls, 16 * 8);

    // Verify exact accumulated NaN counts via same-process rolling commit as well.
    let same_proc_handle = worker
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("same-proc prepare");
    let same_proc_w0 = worker
        .write(
            &ctx,
            &same_proc_handle,
            &p0,
            batches_stream(p0_batches.clone()),
        )
        .await
        .expect("same-proc write");
    let same_proc_w1 = worker
        .write(
            &ctx,
            &same_proc_handle,
            &p1,
            batches_stream(p1_batches.clone()),
        )
        .await
        .expect("same-proc write p1");
    worker
        .commit(&ctx, same_proc_handle, vec![same_proc_w1, same_proc_w0])
        .await
        .expect("same-proc commit");
    let entry2 = catalog
        .load_table("dbo", "rolling_events")
        .await
        .expect("load 2")
        .expect("exists 2");
    let meta2 = TableMetadataV2::load_from_file(Path::new(&entry2.metadata_location)).expect("m2");
    let manifest2 = meta2
        .load_current_manifest()
        .expect("manifest 2")
        .expect("some 2");
    let total_metric_nans: u64 = manifest2
        .data_files
        .iter()
        .map(|df| df.column_metrics[2].nan_value_count)
        .sum();
    // Each 50-row batch has 4 NaN values where i % 11 == 0 and i % 7 != 0 (11, 22, 33, 44).
    assert_eq!(total_metric_nans, 16 * 4);

    let mut expected_batches = p0_batches;
    expected_batches.extend(p1_batches);
    compare_batch_slices(
        &expected_batches,
        &read_batches,
        CompareOrder::SortByKeys(&["id"]),
    )
    .expect("distributed rolling snapshot must match all input rows exactly");
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn mid_partition_error_after_roll_cleans_tmp_immediately_and_abort_removes_rolled_files() {
    let warehouse = TempWarehouse::new("error-after-roll");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo")
            .with_target_file_size_bytes(4 * 1024)
            .with_max_row_group_bytes(2 * 1024),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");

    let schema = synthetic_rolling_schema();
    let table = TableId::new("dbo", "abort_roll_events");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };

    // 1. Commit an initial snapshot that must survive abort untouched.
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx1 = Ctx::new(
        RunId::new("run-keep"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h1 = sink
        .prepare(&ctx1, &target, WriteMode::Raw)
        .await
        .expect("prepare 1");
    let p0 = make_synthetic_partition(&table, 0);
    let w1 = sink
        .write(
            &ctx1,
            &h1,
            &p0,
            batches_stream(vec![synthetic_rolling_batch(&schema, 0, 10, 64)]),
        )
        .await
        .expect("write 1");
    let committed_file = PathBuf::from(&w1.artifact_ids[0]);
    sink.commit(&ctx1, h1, vec![w1]).await.expect("commit 1");
    assert!(committed_file.exists());

    // 2. Start a second run where batch 0 rolls file 000000.parquet, batch 1 stays buffered in
    //    .tmp-*, and batch 2 fails with a schema mismatch.
    let ctx2 = Ctx::new(
        RunId::new("run-fail-roll"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h2 = sink
        .prepare(&ctx2, &target, WriteMode::Raw)
        .await
        .expect("prepare 2");
    let p1 = make_synthetic_partition(&table, 1);

    let big_batch = synthetic_rolling_batch(&schema, 100, 400, 256);
    let small_batch = synthetic_rolling_batch(&schema, 300, 2, 16);
    let bad_schema = Arc::new(Schema::new(vec![Field::new(
        "wrong",
        DataType::Int32,
        false,
    )]));
    let bad_batch = RecordBatch::new_empty(bad_schema);

    let err = sink
        .write(
            &ctx2,
            &h2,
            &p1,
            batches_stream(vec![big_batch, small_batch, bad_batch]),
        )
        .await
        .expect_err("schema mismatch must fail");
    assert!(matches!(err, Error::InvalidInput { .. }));
    assert_eq!(budget.stats().in_use, 0);

    let table_loc = sink
        .table_location("dbo", "abort_roll_events")
        .expect("loc");
    let rolled_file =
        deterministic_data_file_path(&table_loc, "run-fail-roll", &p1.id, 0).expect("rolled path");
    assert!(
        rolled_file.exists(),
        "batch 0 should have rolled to 000000.parquet before batch 2 failed"
    );

    // Zero .tmp-* files may remain after error.
    let data_dir = table_loc.join("data");
    let leftover_tmps: Vec<_> = std::fs::read_dir(&data_dir)
        .expect("read_dir")
        .filter_map(std::result::Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
        .collect();
    assert!(
        leftover_tmps.is_empty(),
        "open .tmp-* file must be deleted immediately on error, found: {leftover_tmps:?}"
    );

    // Abort deletes already-rolled files from run-fail-roll without touching committed_file.
    sink.abort(&ctx2, h2).await.expect("abort");
    assert!(
        !rolled_file.exists(),
        "abort must delete already-rolled uncommitted files"
    );
    assert!(
        committed_file.exists(),
        "abort must never delete previously committed snapshot files"
    );
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn rolling_writer_reduces_file_count_and_commit_overhead_vs_per_batch_splitting() {
    use std::time::Instant;

    let schema = synthetic_rolling_schema();
    let table = TableId::new("dbo", "bench_events");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };

    let num_partitions: u64 = 4;
    let batches_per_partition: usize = 20;
    let rows_per_batch: usize = 64;
    let expected_total_rows =
        num_partitions * u64::try_from(batches_per_partition * rows_per_batch).expect("u64");

    let run_workload = |label: &'static str, target_file_size_bytes: u64| {
        let schema = Arc::clone(&schema);
        let table = table.clone();
        let target = target.clone();
        async move {
            let warehouse = TempWarehouse::new(label);
            let catalog = Arc::new(InMemorySqlCatalog::new("bench_lake").expect("catalog"));
            let cfg = IcebergConfig::new(warehouse.path(), "dbo")
                .with_target_file_size_bytes(target_file_size_bytes);
            let worker =
                IcebergSink::new(cfg.clone(), Arc::clone(&catalog) as Arc<dyn LakeCatalog>)
                    .expect("worker");
            let coordinator = IcebergSink::new(cfg, Arc::clone(&catalog) as Arc<dyn LakeCatalog>)
                .expect("coordinator");

            let budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
            let ctx = Ctx::new(
                RunId::new(format!("run-{label}")),
                Arc::clone(&budget),
                CancellationToken::new(),
            );

            let coord_handle = coordinator
                .prepare(&ctx, &target, WriteMode::Raw)
                .await
                .expect("coord prepare");
            let worker_handle = worker
                .prepare(&ctx, &target, WriteMode::Raw)
                .await
                .expect("worker prepare");

            let write_start = Instant::now();
            let mut writes = Vec::new();
            for p_idx in 0..num_partitions {
                let part = make_synthetic_partition(&table, p_idx);
                let base_id = i64::try_from(p_idx).expect("i64") * 100_000;
                let batches: Vec<RecordBatch> = (0..batches_per_partition)
                    .map(|b| {
                        synthetic_rolling_batch(
                            &schema,
                            base_id + i64::try_from(b * rows_per_batch).expect("i64"),
                            rows_per_batch,
                            64,
                        )
                    })
                    .collect();
                let pw = worker
                    .write(&ctx, &worker_handle, &part, batches_stream(batches))
                    .await
                    .expect("write");
                writes.push(pw);
            }
            let write_elapsed = write_start.elapsed();

            let total_files: usize = writes.iter().map(|w| w.artifact_ids.len()).sum();

            let commit_start = Instant::now();
            let info = coordinator
                .commit(&ctx, coord_handle, writes)
                .await
                .expect("distributed commit");
            let commit_elapsed = commit_start.elapsed();

            assert_eq!(info.total_rows, expected_total_rows);
            assert_eq!(budget.stats().in_use, 0);

            (total_files, write_elapsed, commit_elapsed)
        }
    };

    // Baseline simulated per-batch splitting (target_file_size_bytes = 1 rolls every batch).
    let (per_batch_files, per_batch_write, per_batch_commit) =
        run_workload("per-batch-baseline", 1).await;

    // Rolling default (128 MiB target file size consolidates each partition to 1 file).
    let (rolling_files, rolling_write, rolling_commit) =
        run_workload("rolling-default", 128 * 1024 * 1024).await;

    eprintln!(
        "sink-iceberg benchmark ({num_partitions} partitions x {batches_per_partition} batches): \
         per-batch files={per_batch_files} write={per_batch_write:?} commit={per_batch_commit:?} | \
         rolling files={rolling_files} write={rolling_write:?} commit={rolling_commit:?}"
    );

    // Regression guard: rolling mode must emit 1 file per partition, never 1 file per batch.
    assert_eq!(
        per_batch_files,
        usize::try_from(num_partitions).expect("usize") * batches_per_partition
    );
    assert_eq!(
        rolling_files,
        usize::try_from(num_partitions).expect("usize")
    );
    assert!(
        rolling_files < per_batch_files,
        "rolling writer must reduce Parquet file count vs per-batch splitting"
    );
}

struct BudgetedBatch {
    batch: RecordBatch,
    _permit: unbak_core::BudgetPermit,
}

struct BudgetedBatchStream {
    rx: tokio::sync::mpsc::Receiver<unbak_core::Result<BudgetedBatch>>,
}

impl futures::Stream for BudgetedBatchStream {
    type Item = unbak_core::Result<RecordBatch>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            std::task::Poll::Ready(Some(Ok(item))) => std::task::Poll::Ready(Some(Ok(item.batch))),
            std::task::Poll::Ready(Some(Err(err))) => std::task::Poll::Ready(Some(Err(err))),
            std::task::Poll::Ready(None) => std::task::Poll::Ready(None),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

#[tokio::test]
async fn shared_budget_mpsc_channel_backpressure_completes_without_deadlock_or_bypass() {
    use std::time::Duration;

    let schema = synthetic_rolling_schema();
    let table = TableId::new("dbo", "mpsc_tight_budget");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let part = make_synthetic_partition(&table, 0);

    // 24 multi-row batches, each ~4-6 KiB in Arrow array memory (~120+ KiB total).
    let num_batches: usize = 24;
    let rows_per_batch: usize = 48;
    let batches: Vec<RecordBatch> = (0..num_batches)
        .map(|b| {
            synthetic_rolling_batch(
                &schema,
                i64::try_from(b * rows_per_batch).expect("i64"),
                rows_per_batch,
                64,
            )
        })
        .collect();
    let max_batch_array_bytes = batches
        .iter()
        .map(RecordBatch::get_array_memory_size)
        .max()
        .expect("non-empty batches");
    let single_batch_reserve = max_batch_array_bytes + sink_iceberg::PARQUET_WRITER_OVERHEAD_BYTES;

    // Shared-budget mpsc channel pipeline: channel_capacity = 4 (up to 5 in-flight producer
    // permits) + bounded max_row_group_bytes + single batch reserve, all fitting in a tight
    // budget that is far smaller than the total 24-batch stream so real backpressure occurs
    // without bypassing ByteBudget or deadlocking.
    let channel_capacity: usize = 4;
    let max_row_group_bytes = 16 * 1024;
    let tight_capacity =
        (channel_capacity + 1) * max_batch_array_bytes + max_row_group_bytes + single_batch_reserve;
    let total_stream_bytes: usize = batches.iter().map(RecordBatch::get_array_memory_size).sum();
    assert!(
        tight_capacity < total_stream_bytes,
        "tight shared budget ({tight_capacity}) must be smaller than total stream ({total_stream_bytes})"
    );

    // Exercise both rolling multi-file mode and single-file consolidation mode under the tight
    // shared budget, and verify byte-identical output against an ample 32 MiB budget (ADR 0010).
    for (mode_label, target_file_size_bytes) in [
        ("rolling", 8_u64 * 1024),
        ("consolidated", 128_u64 * 1024 * 1024),
    ] {
        let run_once = |budget_bytes: usize, dir_label: String| {
            let batches_owned = batches.clone();
            let target_ref = &target;
            let part_ref = &part;
            async move {
                let warehouse = TempWarehouse::new(&dir_label);
                let catalog = Arc::new(InMemorySqlCatalog::new("mpsc_lake").expect("catalog"));
                let sink = IcebergSink::new(
                    IcebergConfig::new(warehouse.path(), "dbo")
                        .with_target_file_size_bytes(target_file_size_bytes)
                        .with_max_row_group_bytes(max_row_group_bytes),
                    Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
                )
                .expect("sink");

                let budget = Arc::new(ByteBudget::new(budget_bytes).expect("budget"));
                let ctx = Ctx::new(
                    RunId::new(format!("mpsc-tight-{mode_label}")),
                    Arc::clone(&budget),
                    CancellationToken::new(),
                );
                let stage = sink
                    .prepare(&ctx, target_ref, WriteMode::Raw)
                    .await
                    .expect("prepare");

                let (tx, rx) = tokio::sync::mpsc::channel::<unbak_core::Result<BudgetedBatch>>(
                    channel_capacity,
                );
                let sink_stream: SendableBatchStream = Box::pin(BudgetedBatchStream { rx });
                let sink_fut = sink.write(&ctx, &stage, part_ref, sink_stream);

                let producer_budget = Arc::clone(&budget);
                let producer_cancel = ctx.cancel().clone();
                let producer_fut = async move {
                    for batch in batches_owned {
                        let batch_bytes = batch.get_array_memory_size().max(1);
                        let permit = producer_budget
                            .acquire_cancellable(batch_bytes, &producer_cancel)
                            .await?;
                        tx.send(Ok(BudgetedBatch {
                            batch,
                            _permit: permit,
                        }))
                        .await
                        .map_err(|_| Error::transient("mpsc_producer", "channel closed"))?;
                    }
                    drop(tx);
                    Ok::<(), Error>(())
                };

                let (producer_res, sink_res) =
                    tokio::time::timeout(Duration::from_secs(15), async {
                        tokio::join!(producer_fut, sink_fut)
                    })
                    .await
                    .expect("shared-budget mpsc + IcebergSink must not deadlock");
                producer_res.expect("producer succeeds");
                let write = sink_res.expect("sink write succeeds");

                let stats = budget.stats();
                assert_eq!(
                    stats.in_use, 0,
                    "ByteBudget must return to 0 after partition"
                );
                assert_eq!(
                    stats.rejections, 0,
                    "strict ByteBudget reservation must not inflate rejections"
                );
                assert!(stats.peak_in_use > 0, "ByteBudget must be exercised");
                assert!(
                    stats.peak_in_use <= budget_bytes,
                    "peak_in_use ({}) must never exceed budget capacity ({budget_bytes})",
                    stats.peak_in_use
                );

                let expected_rows = u64::try_from(num_batches * rows_per_batch).expect("u64");
                assert_eq!(write.rows_written, expected_rows);

                let file_bytes: Vec<(String, Vec<u8>)> = write
                    .artifact_ids
                    .iter()
                    .map(|p| {
                        let name = Path::new(p)
                            .file_name()
                            .expect("file name")
                            .to_string_lossy()
                            .into_owned();
                        let bytes = std::fs::read(p).expect("read parquet");
                        (name, bytes)
                    })
                    .collect();

                let commit = sink.commit(&ctx, stage, vec![write]).await.expect("commit");
                assert_eq!(commit.total_rows, expected_rows);
                file_bytes
            }
        };

        let tight_files = run_once(tight_capacity, format!("tight-{mode_label}")).await;
        let large_files = run_once(32 * 1024 * 1024, format!("large-{mode_label}")).await;

        assert!(
            !tight_files.is_empty(),
            "{mode_label} must emit at least one Parquet file"
        );
        if mode_label == "rolling" {
            assert!(
                tight_files.len() >= 2,
                "rolling mode must emit multiple Parquet files, got {}",
                tight_files.len()
            );
        } else {
            assert_eq!(
                tight_files.len(),
                1,
                "consolidated mode must emit exactly 1 Parquet file"
            );
        }
        assert_eq!(
            tight_files, large_files,
            "{mode_label}: tight shared ByteBudget must produce byte-identical filenames and Parquet bytes as ample budget (ADR 0010)"
        );
    }
}

#[tokio::test]
async fn concurrent_partitions_sharing_tight_budget_complete_without_abba_deadlock() {
    use std::time::Duration;

    let schema = synthetic_rolling_schema();
    let table = TableId::new("dbo", "concurrent_tight_budget");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };

    let num_partitions: usize = 4;
    let batches_per_partition: usize = 12;
    let rows_per_batch: usize = 48;

    let partition_batches: Vec<(Partition, Vec<RecordBatch>)> = (0..num_partitions)
        .map(|p_idx| {
            let part = make_synthetic_partition(&table, u64::try_from(p_idx).expect("u64"));
            let batches: Vec<RecordBatch> = (0..batches_per_partition)
                .map(|b_idx| {
                    let start_id =
                        i64::try_from((p_idx * batches_per_partition + b_idx) * rows_per_batch)
                            .expect("i64");
                    synthetic_rolling_batch(&schema, start_id, rows_per_batch, 64)
                })
                .collect();
            (part, batches)
        })
        .collect();

    let max_batch_array_bytes = partition_batches
        .iter()
        .flat_map(|(_, bs)| bs.iter())
        .map(RecordBatch::get_array_memory_size)
        .max()
        .expect("non-empty batches");
    let max_row_group_bytes: usize = 32 * 1024;
    let writer_reservation =
        max_row_group_bytes + sink_iceberg::PARQUET_WRITER_OVERHEAD_BYTES + max_batch_array_bytes;

    // Budget is strictly less than `2 * writer_reservation` so at most one partition can hold an
    // active Parquet file reservation at a time. Under hold-and-wait incremental acquisition, two
    // concurrent partitions could each hold partial permits and ABBA-deadlock permanently; atomic
    // zero-held upfront reservation guarantees deadlock-free completion for all 4 partitions.
    let tight_capacity = writer_reservation + (writer_reservation / 2);
    assert!(
        tight_capacity > writer_reservation && tight_capacity < 2 * writer_reservation,
        "tight_capacity ({tight_capacity}) must lie strictly between 1x and 2x writer_reservation ({writer_reservation})"
    );

    for (mode_label, target_file_size_bytes) in [
        ("rolling", 8_u64 * 1024),
        ("consolidated", 128_u64 * 1024 * 1024),
    ] {
        let run_once = |budget_bytes: usize, dir_label: String| {
            let partition_batches_ref = &partition_batches;
            let target_ref = &target;
            async move {
                let warehouse = TempWarehouse::new(&dir_label);
                let catalog = Arc::new(InMemorySqlCatalog::new("conc_lake").expect("catalog"));
                let sink = Arc::new(
                    IcebergSink::new(
                        IcebergConfig::new(warehouse.path(), "dbo")
                            .with_target_file_size_bytes(target_file_size_bytes)
                            .with_max_row_group_bytes(max_row_group_bytes),
                        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
                    )
                    .expect("sink"),
                );

                let budget = Arc::new(ByteBudget::new(budget_bytes).expect("budget"));
                let ctx = Arc::new(Ctx::new(
                    RunId::new(format!("conc-tight-{mode_label}")),
                    Arc::clone(&budget),
                    CancellationToken::new(),
                ));
                let stage = sink
                    .prepare(&ctx, target_ref, WriteMode::Raw)
                    .await
                    .expect("prepare");

                let mut handles = Vec::with_capacity(num_partitions);
                for (part, batches) in partition_batches_ref {
                    let sink_clone = Arc::clone(&sink);
                    let ctx_clone = Arc::clone(&ctx);
                    let stage_clone = stage.clone();
                    let part_clone = part.clone();
                    let batches_clone = batches.clone();
                    handles.push(tokio::spawn(async move {
                        sink_clone
                            .write(
                                &ctx_clone,
                                &stage_clone,
                                &part_clone,
                                batches_stream(batches_clone),
                            )
                            .await
                    }));
                }

                let joined = tokio::time::timeout(Duration::from_secs(15), async {
                    let mut out = Vec::with_capacity(handles.len());
                    for h in handles {
                        let write = h.await.expect("task join").expect("partition write");
                        out.push(write);
                    }
                    out
                })
                .await
                .expect("4 concurrent partitions on tight shared ByteBudget must not deadlock");

                let stats = budget.stats();
                assert_eq!(
                    stats.in_use, 0,
                    "ByteBudget must return to 0 after all concurrent partitions complete"
                );
                assert_eq!(
                    stats.rejections, 0,
                    "atomic upfront reservation must not inflate ByteBudget rejections"
                );
                assert!(
                    stats.peak_in_use >= writer_reservation,
                    "peak_in_use ({}) must reflect full upfront writer reservation ({writer_reservation})",
                    stats.peak_in_use
                );
                assert!(
                    stats.peak_in_use <= budget_bytes,
                    "peak_in_use ({}) must never exceed budget capacity ({budget_bytes})",
                    stats.peak_in_use
                );

                let mut files: Vec<(String, Vec<u8>)> = joined
                    .iter()
                    .flat_map(|w| w.artifact_ids.iter())
                    .map(|p| {
                        let name = Path::new(p)
                            .file_name()
                            .expect("file name")
                            .to_string_lossy()
                            .into_owned();
                        let bytes = std::fs::read(p).expect("read parquet");
                        (name, bytes)
                    })
                    .collect();
                files.sort_by(|a, b| a.0.cmp(&b.0));

                let expected_rows =
                    u64::try_from(num_partitions * batches_per_partition * rows_per_batch)
                        .expect("u64");
                let commit = sink.commit(&ctx, stage, joined).await.expect("commit");
                assert_eq!(commit.total_rows, expected_rows);
                files
            }
        };

        let tight_files = run_once(tight_capacity, format!("conc-tight-{mode_label}")).await;
        let large_files = run_once(32 * 1024 * 1024, format!("conc-large-{mode_label}")).await;

        if mode_label == "rolling" {
            assert!(
                tight_files.len() > num_partitions,
                "rolling mode must emit multiple files per partition, got {}",
                tight_files.len()
            );
        } else {
            assert_eq!(
                tight_files.len(),
                num_partitions,
                "consolidated mode must emit 1 file per partition"
            );
        }
        assert_eq!(
            tight_files, large_files,
            "{mode_label}: concurrent tight shared ByteBudget must produce byte-identical Parquet output to ample budget (ADR 0010)"
        );
    }
}

#[tokio::test]
async fn default_config_smaller_shared_budget_mpsc_channel_does_not_deadlock() {
    use std::time::Duration;

    // Default `IcebergConfig` has `max_row_group_bytes = 16 MiB`, which exceeds a `4 MiB` worker
    // `ByteBudget`. Clamping the blocking upfront reservation to `budget_capacity` (100% of the
    // budget) would deadlock permanently against an upstream bounded-channel producer holding
    // queued batch permits. Acquiring `reserve_bytes` + non-blocking headroom avoids deadlocking
    // while keeping `ArrowWriter` memory budgeted and output byte-identical (ADR 0010).
    let schema = synthetic_rolling_schema();
    let table = TableId::new("dbo", "default_cfg_small_budget");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let part = make_synthetic_partition(&table, 0);

    let num_batches: usize = 16;
    let rows_per_batch: usize = 64;
    let batches: Vec<RecordBatch> = (0..num_batches)
        .map(|b| {
            synthetic_rolling_batch(
                &schema,
                i64::try_from(b * rows_per_batch).expect("i64"),
                rows_per_batch,
                64,
            )
        })
        .collect();

    let run_once = |budget_bytes: usize, dir_label: &'static str| {
        let batches_owned = batches.clone();
        let target_ref = &target;
        let part_ref = &part;
        async move {
            let warehouse = TempWarehouse::new(dir_label);
            let catalog = Arc::new(InMemorySqlCatalog::new("small_mpsc_lake").expect("catalog"));
            let sink = IcebergSink::new(
                IcebergConfig::new(warehouse.path(), "dbo"),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
            )
            .expect("sink");

            let budget = Arc::new(ByteBudget::new(budget_bytes).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("default-cfg-small-budget"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let stage = sink
                .prepare(&ctx, target_ref, WriteMode::Raw)
                .await
                .expect("prepare");

            let (tx, rx) = tokio::sync::mpsc::channel::<unbak_core::Result<BudgetedBatch>>(8);
            let sink_stream: SendableBatchStream = Box::pin(BudgetedBatchStream { rx });
            let sink_fut = sink.write(&ctx, &stage, part_ref, sink_stream);

            let producer_budget = Arc::clone(&budget);
            let producer_cancel = ctx.cancel().clone();
            let producer_fut = async move {
                for batch in batches_owned {
                    let batch_bytes = batch.get_array_memory_size().max(1);
                    let permit = producer_budget
                        .acquire_cancellable(batch_bytes, &producer_cancel)
                        .await?;
                    tx.send(Ok(BudgetedBatch {
                        batch,
                        _permit: permit,
                    }))
                    .await
                    .map_err(|_| Error::transient("mpsc_producer", "channel closed"))?;
                }
                drop(tx);
                Ok::<(), Error>(())
            };

            let (producer_res, sink_res) = tokio::time::timeout(Duration::from_secs(15), async {
                tokio::join!(producer_fut, sink_fut)
            })
            .await
            .expect("default IcebergConfig on 4 MiB shared-budget mpsc channel must not deadlock");
            producer_res.expect("producer succeeds");
            let write = sink_res.expect("sink write succeeds");

            assert_eq!(budget.stats().in_use, 0);
            assert!(budget.stats().peak_in_use <= budget_bytes);
            assert_eq!(write.artifact_ids.len(), 1);
            std::fs::read(&write.artifact_ids[0]).expect("read parquet")
        }
    };

    let small_budget_bytes = run_once(4 * 1024 * 1024, "default-cfg-4mib").await;
    let large_budget_bytes = run_once(32 * 1024 * 1024, "default-cfg-32mib").await;
    assert_eq!(
        small_budget_bytes, large_budget_bytes,
        "4 MiB shared-budget output must be byte-identical to 32 MiB output (ADR 0010)"
    );
}

#[tokio::test]
async fn default_config_smaller_shared_budget_slow_producer_larger_batch1_does_not_deadlock() {
    use std::time::Duration;

    // Regression test for slow/yielding upstream producer when `desired_upfront > budget_capacity`:
    // batch 0 is small and drains completely so the mpsc channel is empty (`available == capacity`)
    // when `PartitionParquetWriter` opens the active file, and then batch 1 is substantially
    // larger than batch 0. The writer must leave sufficient headroom in `ByteBudget` so the slow
    // producer can acquire batch 1's permit instead of deadlocking against `batches.next().await`.
    let schema = synthetic_rolling_schema();
    let table = TableId::new("dbo", "default_cfg_slow_prod");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let part = make_synthetic_partition(&table, 0);

    let batch0 = synthetic_rolling_batch(&schema, 0, 16, 32);
    let batch1 = synthetic_rolling_batch(&schema, 16, 1024, 256);
    let batch2 = synthetic_rolling_batch(&schema, 1040, 512, 256);
    assert!(
        batch1.get_array_memory_size() > batch0.get_array_memory_size() * 10,
        "batch 1 must be substantially larger than batch 0"
    );
    let batches = vec![batch0, batch1, batch2];

    let run_once = |budget_bytes: usize, dir_label: &'static str| {
        let batches_owned = batches.clone();
        let target_ref = &target;
        let part_ref = &part;
        async move {
            let warehouse = TempWarehouse::new(dir_label);
            let catalog = Arc::new(InMemorySqlCatalog::new("slow_mpsc_lake").expect("catalog"));
            let sink = IcebergSink::new(
                IcebergConfig::new(warehouse.path(), "dbo"),
                Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
            )
            .expect("sink");

            let budget = Arc::new(ByteBudget::new(budget_bytes).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("default-cfg-slow-prod"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let stage = sink
                .prepare(&ctx, target_ref, WriteMode::Raw)
                .await
                .expect("prepare");

            let (tx, rx) = tokio::sync::mpsc::channel::<unbak_core::Result<BudgetedBatch>>(8);
            let sink_stream: SendableBatchStream = Box::pin(BudgetedBatchStream { rx });
            let sink_fut = sink.write(&ctx, &stage, part_ref, sink_stream);

            let producer_budget = Arc::clone(&budget);
            let producer_cancel = ctx.cancel().clone();
            let batch0_reserve = batches_owned[0].get_array_memory_size()
                + sink_iceberg::PARQUET_WRITER_OVERHEAD_BYTES;
            let producer_fut = async move {
                for (idx, batch) in batches_owned.into_iter().enumerate() {
                    if idx == 1 {
                        // Deterministically wait until the sink has drained batch 0 from the
                        // channel and opened `ActiveParquetFile` while the channel is empty
                        // (`in_use >= batch0_reserve`), then assert substantial headroom
                        // (`>= budget_bytes / 8`) remains free for larger subsequent batches.
                        for _ in 0..500 {
                            if producer_budget.stats().in_use > batch0_reserve {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(1)).await;
                        }
                        assert!(
                            producer_budget.stats().in_use > batch0_reserve,
                            "expected sink to acquire writer headroom after batch 0 (in_use={})",
                            producer_budget.stats().in_use
                        );
                        if budget_bytes < sink_iceberg::DEFAULT_MAX_ROW_GROUP_BYTES {
                            assert!(
                                producer_budget.available() >= budget_bytes / 8,
                                "fallback reservation must leave >= budget/8 free for slow producer (avail={})",
                                producer_budget.available()
                            );
                        }
                    }
                    let batch_bytes = batch.get_array_memory_size().max(1);
                    let permit = producer_budget
                        .acquire_cancellable(batch_bytes, &producer_cancel)
                        .await?;
                    tx.send(Ok(BudgetedBatch {
                        batch,
                        _permit: permit,
                    }))
                    .await
                    .map_err(|_| Error::transient("mpsc_producer", "channel closed"))?;
                }
                drop(tx);
                Ok::<(), Error>(())
            };

            let (producer_res, sink_res) = tokio::time::timeout(Duration::from_secs(15), async {
                tokio::join!(producer_fut, sink_fut)
            })
            .await
            .expect("slow producer with larger batch 1 on 4 MiB shared budget must not deadlock");
            producer_res.expect("producer succeeds");
            let write = sink_res.expect("sink write succeeds");

            assert_eq!(budget.stats().in_use, 0);
            assert!(budget.stats().peak_in_use <= budget_bytes);
            assert_eq!(write.rows_written, 16 + 1024 + 512);
            assert_eq!(write.artifact_ids.len(), 1);
            std::fs::read(&write.artifact_ids[0]).expect("read parquet")
        }
    };

    let small_budget_bytes = run_once(4 * 1024 * 1024, "slow-prod-4mib").await;
    let large_budget_bytes = run_once(32 * 1024 * 1024, "slow-prod-32mib").await;
    assert_eq!(
        small_budget_bytes, large_budget_bytes,
        "4 MiB slow-producer output must be byte-identical to 32 MiB output (ADR 0010)"
    );
}

#[tokio::test]
async fn sequential_200_commits_write_ok_manifests_and_bounded_metadata() {
    use arrow_array::Int64Array;

    let warehouse = TempWarehouse::new("seq-200");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let max_delta_manifests = 64_usize;
    let max_meta_log = 25_usize;
    let max_snapshots = 25_usize;
    let max_snap_log = 25_usize;
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo")
            .with_max_delta_manifests(max_delta_manifests)
            .with_metadata_previous_versions_max(max_meta_log)
            .with_max_snapshots_retained(max_snapshots)
            .with_max_snapshot_log_entries(max_snap_log),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");

    let arrow_schema = Arc::new(Schema::new(vec![
        LogicalType::Int64.to_arrow_field("id", false).expect("id"),
    ]));
    let table = TableId::new("dbo", "seq_200_tbl");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&arrow_schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let selection = Selection::new(
        table,
        Projection::new(vec!["id".to_owned()]).expect("projection"),
    );
    let batch = RecordBatch::try_new(
        Arc::clone(&arrow_schema),
        vec![Arc::new(Int64Array::from(vec![1_i64, 2, 3, 4]))],
    )
    .expect("batch");
    let budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));

    let num_commits = 200_usize;
    let files_per_commit = 10_usize;
    let partitions: Vec<Partition> = (0..files_per_commit)
        .map(|ord| {
            let ord_u64 = u64::try_from(ord).expect("u64");
            Partition::new(
                "seq200",
                selection.clone(),
                PartitionSpec::Range {
                    ordinal: ord_u64,
                    start_offset: ord_u64 * 10,
                    end_offset: (ord_u64 + 1) * 10,
                },
                None,
            )
        })
        .collect();

    let mut commit_1_delta_bytes = 0_u64;
    let mut commit_50_meta_bytes = 0_u64;
    let mut commit_200_delta_bytes = 0_u64;
    let mut commit_200_meta_bytes = 0_u64;
    let mut compaction_events = 0_usize;

    for commit_idx in 1..=num_commits {
        let ctx = Ctx::new(
            RunId::new(format!("run-{commit_idx:04}")),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");
        let mut writes = Vec::with_capacity(files_per_commit);
        for part in &partitions {
            let w = sink
                .write(&ctx, &handle, part, batches_stream(vec![batch.clone()]))
                .await
                .expect("write");
            writes.push(w);
        }
        sink.commit(&ctx, handle, writes).await.expect("commit");

        let entry = catalog
            .load_table("dbo", "seq_200_tbl")
            .await
            .expect("load")
            .expect("exists");
        let meta_size = std::fs::metadata(&entry.metadata_location)
            .expect("meta stat")
            .len();
        let meta =
            TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("meta");
        let manifest_list = meta
            .load_current_manifest_list()
            .expect("list")
            .expect("some");
        assert!(
            manifest_list.manifests.len() <= max_delta_manifests,
            "manifest list fan-out must stay <= {max_delta_manifests} at commit {commit_idx}, got {}",
            manifest_list.manifests.len()
        );
        if commit_idx > 1 && manifest_list.manifests.len() == 1 {
            compaction_events += 1;
        }
        let latest_delta_path = &manifest_list
            .manifests
            .last()
            .expect("latest delta ref")
            .manifest_path;
        let delta_size = std::fs::metadata(latest_delta_path)
            .expect("delta stat")
            .len();

        if commit_idx == 1 {
            commit_1_delta_bytes = delta_size;
        }
        if commit_idx == 50 {
            commit_50_meta_bytes = meta_size;
        }
        if commit_idx == num_commits {
            commit_200_delta_bytes = delta_size;
            commit_200_meta_bytes = meta_size;
            assert_eq!(meta.metadata_log.len(), max_meta_log);
            assert_eq!(meta.snapshots.len(), max_snapshots);
            assert_eq!(meta.snapshot_log.len(), max_snap_log);

            let resolved = meta
                .load_current_manifest()
                .expect("resolved")
                .expect("some");
            assert_eq!(resolved.data_files.len(), num_commits * files_per_commit);
            let snap = meta.current_snapshot().expect("current snap");
            assert_eq!(
                snap.summary.get("total-data-files").map(String::as_str),
                Some("2000")
            );
            assert_eq!(
                snap.summary.get("total-records").map(String::as_str),
                Some("8000")
            );
        }
    }

    // Periodic compaction must have occurred (at commits 65, 129, 193 -> 3 times).
    assert!(
        compaction_events >= 3,
        "expected periodic manifest compaction across 200 commits, saw {compaction_events}"
    );
    // Commit 200 is a non-compaction commit: its delta manifest must stay O(k) (within 2x of commit 1).
    assert!(
        commit_200_delta_bytes <= commit_1_delta_bytes * 2,
        "commit 200 delta manifest ({commit_200_delta_bytes}B) must remain O(k) vs commit 1 ({commit_1_delta_bytes}B)"
    );
    // Once retention caps (25) are reached, metadata.json size must stay bounded (commit 200 ~ commit 50).
    assert!(
        commit_200_meta_bytes <= commit_50_meta_bytes + 512,
        "commit 200 metadata.json ({commit_200_meta_bytes}B) must stay bounded vs commit 50 ({commit_50_meta_bytes}B)"
    );
}

#[tokio::test]
async fn commit_100_writes_fewer_bytes_than_cumulative_rewrite_and_bounds_metadata_log() {
    use arrow_array::Int64Array;
    use sink_iceberg::SnapshotManifest;

    let warehouse = TempWarehouse::new("reg-100");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let configured_meta_log_max = 20_usize;
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo")
            .with_metadata_previous_versions_max(configured_meta_log_max)
            .with_max_snapshots_retained(20)
            .with_max_snapshot_log_entries(20),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");

    let arrow_schema = Arc::new(Schema::new(vec![
        LogicalType::Int64.to_arrow_field("id", false).expect("id"),
    ]));
    let table = TableId::new("dbo", "reg_100_tbl");
    let target = TargetSchema {
        table: table.clone(),
        arrow_schema: Arc::clone(&arrow_schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let selection = Selection::new(
        table,
        Projection::new(vec!["id".to_owned()]).expect("projection"),
    );
    let batch = RecordBatch::try_new(
        Arc::clone(&arrow_schema),
        vec![Arc::new(Int64Array::from(vec![10_i64, 20]))],
    )
    .expect("batch");
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    let partitions: Vec<Partition> = (0..4_u64)
        .map(|ord| {
            Partition::new(
                "reg100",
                selection.clone(),
                PartitionSpec::Range {
                    ordinal: ord,
                    start_offset: ord * 10,
                    end_offset: (ord + 1) * 10,
                },
                None,
            )
        })
        .collect();

    for commit_idx in 1..=100_usize {
        let ctx = Ctx::new(
            RunId::new(format!("reg-run-{commit_idx:04}")),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let handle = sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare");
        let mut writes = Vec::with_capacity(partitions.len());
        for part in &partitions {
            let w = sink
                .write(&ctx, &handle, part, batches_stream(vec![batch.clone()]))
                .await
                .expect("write");
            writes.push(w);
        }
        sink.commit(&ctx, handle, writes).await.expect("commit");
    }

    let entry = catalog
        .load_table("dbo", "reg_100_tbl")
        .await
        .expect("load")
        .expect("exists");
    let meta_bytes_100 = std::fs::metadata(&entry.metadata_location)
        .expect("meta stat")
        .len();
    let meta =
        TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("load meta");
    assert_eq!(meta.metadata_log.len(), configured_meta_log_max);

    let snap = meta.current_snapshot().expect("snap 100");
    let manifest_list_bytes_100 = std::fs::metadata(&snap.manifest_list)
        .expect("list stat")
        .len();
    let manifest_list = meta
        .load_current_manifest_list()
        .expect("list")
        .expect("some");
    let latest_delta_bytes_100 = std::fs::metadata(
        &manifest_list
            .manifests
            .last()
            .expect("delta ref")
            .manifest_path,
    )
    .expect("delta stat")
    .len();
    let commit_100_total_bytes = meta_bytes_100 + manifest_list_bytes_100 + latest_delta_bytes_100;

    // Compare against what a full pretty-printed cumulative manifest + metadata rewrite would cost.
    let resolved = meta
        .load_current_manifest()
        .expect("resolved")
        .expect("some");
    assert_eq!(resolved.data_files.len(), 400);
    let cumulative_manifest = SnapshotManifest {
        format_version: ICEBERG_FORMAT_VERSION,
        snapshot_id: resolved.snapshot_id,
        sequence_number: resolved.sequence_number,
        schema_id: resolved.schema_id,
        data_files: resolved.data_files,
        manifests: Vec::new(),
    };
    let cumulative_manifest_bytes = u64::try_from(
        serde_json::to_vec_pretty(&cumulative_manifest)
            .expect("pretty cumulative")
            .len(),
    )
    .expect("u64");
    let pretty_meta_bytes =
        u64::try_from(serde_json::to_vec_pretty(&meta).expect("pretty meta").len()).expect("u64");
    let full_cumulative_rewrite_bytes = cumulative_manifest_bytes + pretty_meta_bytes;

    assert!(
        commit_100_total_bytes < full_cumulative_rewrite_bytes / 4,
        "commit 100 bytes ({commit_100_total_bytes}B) must be dramatically smaller than a full cumulative rewrite ({full_cumulative_rewrite_bytes}B)"
    );
}

#[tokio::test]
async fn cas_conflict_cleans_up_delta_manifest_manifest_list_and_metadata_json() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("cas-cleanup-3files");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));

    let sink_a = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink a");
    let sink_b = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink b");

    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let ctx_a = Ctx::new(
        RunId::new("cas-win"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let ctx_b = Ctx::new(
        RunId::new("cas-lose"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let target = make_target_schema(&oracle);

    // Both prepare against the same v0 metadata location.
    let handle_a = sink_a
        .prepare(&ctx_a, &target, WriteMode::Raw)
        .await
        .expect("prepare a");
    let handle_b = sink_b
        .prepare(&ctx_b, &target, WriteMode::Raw)
        .await
        .expect("prepare b");

    let part_a = make_partition(&oracle, 0, 0, 25);
    let part_b = make_partition(&oracle, 1, 25, 50);
    let write_a = sink_a
        .write(
            &ctx_a,
            &handle_a,
            &part_a,
            batches_stream(vec![oracle.batch().slice(0, 25)]),
        )
        .await
        .expect("write a");
    let write_b = sink_b
        .write(
            &ctx_b,
            &handle_b,
            &part_b,
            batches_stream(vec![oracle.batch().slice(25, 25)]),
        )
        .await
        .expect("write b");

    // Coordinator A commits first and wins CAS.
    sink_a
        .commit(&ctx_a, handle_a, vec![write_a])
        .await
        .expect("winner commit");

    // Coordinator B commits against stale v0 and loses CAS.
    let loser_err = sink_b
        .commit(&ctx_b, handle_b, vec![write_b])
        .await
        .expect_err("loser commit must fail CAS");
    assert_eq!(loser_err.kind(), ErrorKind::Transient);

    // Inspect `<table_location>/metadata/`: only v0 metadata + winner's 3 files (v1 metadata,
    // snap manifest list, delta manifest) should exist — ZERO orphaned files from the loser!
    let metadata_dir = sink_a
        .table_location("dbo", "p0_synthetic_patients")
        .expect("loc")
        .join("metadata");
    let mut meta_files: Vec<String> = std::fs::read_dir(&metadata_dir)
        .expect("read metadata dir")
        .map(|e| e.expect("entry").file_name().to_string_lossy().into_owned())
        .collect();
    meta_files.sort();

    let v0_count = meta_files
        .iter()
        .filter(|f| f.starts_with("v0-") && f.ends_with(".metadata.json"))
        .count();
    let v1_count = meta_files
        .iter()
        .filter(|f| f.starts_with("v1-") && f.ends_with(".metadata.json"))
        .count();
    let snap_count = meta_files
        .iter()
        .filter(|f| f.starts_with("snap-") && f.ends_with(".manifest.json"))
        .count();
    let delta_count = meta_files
        .iter()
        .filter(|f| f.starts_with("manifest-") && f.ends_with(".json"))
        .count();

    assert_eq!(v0_count, 1, "expected 1 v0 metadata file: {meta_files:?}");
    assert_eq!(
        v1_count, 1,
        "expected only winner's v1 metadata file (loser cleaned up): {meta_files:?}"
    );
    assert_eq!(
        snap_count, 1,
        "expected only winner's manifest list (loser cleaned up): {meta_files:?}"
    );
    assert_eq!(
        delta_count, 1,
        "expected only winner's delta manifest (loser cleaned up): {meta_files:?}"
    );
    assert_eq!(
        meta_files.len(),
        4,
        "no temp or orphaned files: {meta_files:?}"
    );
}

#[tokio::test]
async fn idempotent_overwrite_and_legacy_manifest_upgrade_preserve_exact_totals() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("overwrite-and-legacy");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let target = make_target_schema(&oracle);
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    // Commit 1 with run_id = "same-run", partition 0 (rows 0..20).
    let ctx1 = Ctx::new(
        RunId::new("same-run"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h1 = sink
        .prepare(&ctx1, &target, WriteMode::Raw)
        .await
        .expect("prepare 1");
    let p0 = make_partition(&oracle, 0, 0, 20);
    let w0 = sink
        .write(
            &ctx1,
            &h1,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 20)]),
        )
        .await
        .expect("write 1");
    sink.commit(&ctx1, h1, vec![w0]).await.expect("commit 1");

    // Commit 2 with the SAME run_id = "same-run", overwriting partition 0's exact file path
    // AND adding partition 1 (rows 20..50).
    let ctx2 = Ctx::new(
        RunId::new("same-run"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h2 = sink
        .prepare(&ctx2, &target, WriteMode::Raw)
        .await
        .expect("prepare 2");
    let p1 = make_partition(&oracle, 1, 20, 50);
    let w0_retry = sink
        .write(
            &ctx2,
            &h2,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 20)]),
        )
        .await
        .expect("write 2a");
    let w1 = sink
        .write(
            &ctx2,
            &h2,
            &p1,
            batches_stream(vec![oracle.batch().slice(20, 30)]),
        )
        .await
        .expect("write 2b");
    sink.commit(&ctx2, h2, vec![w0_retry, w1])
        .await
        .expect("commit 2");

    let entry = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load")
        .expect("exists");
    let meta = TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("meta");
    let snap = meta.current_snapshot().expect("snap 2");
    assert_eq!(
        snap.summary.get("total-data-files").map(String::as_str),
        Some("2"),
        "overwritten path must be deduplicated in total-data-files"
    );
    assert_eq!(
        snap.summary.get("total-records").map(String::as_str),
        Some("50"),
        "overwritten path must not double-count rows"
    );
    let manifest = meta
        .load_current_manifest()
        .expect("manifest")
        .expect("some");
    assert_eq!(manifest.data_files.len(), 2);
}

#[tokio::test]
async fn fresh_run_reads_zero_historical_delta_manifests_during_prepare_commit_and_abort() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("zero-manifest-reads");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let target = make_target_schema(&oracle);
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    // Commit 1 establishes a historical delta manifest.
    let ctx1 = Ctx::new(
        RunId::new("hist-run-1"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h1 = sink
        .prepare(&ctx1, &target, WriteMode::Raw)
        .await
        .expect("prepare 1");
    let p0 = make_partition(&oracle, 0, 0, 15);
    let w1 = sink
        .write(
            &ctx1,
            &h1,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 15)]),
        )
        .await
        .expect("write 1");
    sink.commit(&ctx1, h1, vec![w1]).await.expect("commit 1");

    let entry1 = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load 1")
        .expect("exists 1");
    let meta1 = TableMetadataV2::load_from_file(Path::new(&entry1.metadata_location)).expect("m1");
    let list1 = meta1
        .load_current_manifest_list()
        .expect("list 1")
        .expect("some");
    assert_eq!(list1.manifests.len(), 1);
    let historical_delta_path = PathBuf::from(&list1.manifests[0].manifest_path);

    // Corrupt the historical delta manifest so any attempt to read/parse it fails immediately.
    std::fs::write(&historical_delta_path, b"CORRUPT_DELTA_MANIFEST").expect("corrupt delta");
    assert!(
        meta1.load_current_manifest().is_err(),
        "corrupted delta manifest must fail full manifest load"
    );
    assert!(
        meta1.load_current_manifest_paths().is_err(),
        "corrupted delta manifest must fail path-only manifest load"
    );

    // Fresh run 2: prepare -> write -> non-compacting commit must succeed with ZERO reads of the
    // corrupted historical delta manifest.
    let ctx2 = Ctx::new(
        RunId::new("fresh-run-2"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h2 = sink
        .prepare(&ctx2, &target, WriteMode::Raw)
        .await
        .expect("fresh prepare must not read historical delta manifests");
    let p1 = make_partition(&oracle, 1, 15, 30);
    let w2 = sink
        .write(
            &ctx2,
            &h2,
            &p1,
            batches_stream(vec![oracle.batch().slice(15, 15)]),
        )
        .await
        .expect("write 2");
    let info2 = sink
        .commit(&ctx2, h2, vec![w2])
        .await
        .expect("fresh non-compacting commit must not read historical delta manifests");
    assert_eq!(info2.total_rows, 15);

    // Fresh run 3: prepare -> write -> abort must also succeed with ZERO reads of the corrupted
    // historical delta manifest, and still delete its uncommitted file.
    let ctx3 = Ctx::new(
        RunId::new("fresh-run-3"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h3 = sink
        .prepare(&ctx3, &target, WriteMode::Raw)
        .await
        .expect("fresh prepare 3 must not read historical delta manifests");
    let p2 = make_partition(&oracle, 2, 30, 40);
    let w3 = sink
        .write(
            &ctx3,
            &h3,
            &p2,
            batches_stream(vec![oracle.batch().slice(30, 10)]),
        )
        .await
        .expect("write 3");
    let uncommitted_file = PathBuf::from(&w3.artifact_ids[0]);
    assert!(uncommitted_file.exists());
    sink.abort(&ctx3, h3)
        .await
        .expect("fresh abort must not read historical delta manifests");
    assert!(!uncommitted_file.exists());
}

#[tokio::test]
async fn rerun_committed_run_id_older_than_max_snapshots_protects_on_abort_and_compacts_on_commit()
{
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("pruned-run-id-retry");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    // Keep only 2 snapshots in metadata so the initial run_id is pruned from `snapshots`.
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo").with_max_snapshots_retained(2),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let target = make_target_schema(&oracle);
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    // Commit 1 with run_id = "old-committed-run", partition 0 (rows 0..10).
    let old_ctx = Ctx::new(
        RunId::new("old-committed-run"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h1 = sink
        .prepare(&old_ctx, &target, WriteMode::Raw)
        .await
        .expect("prepare 1");
    let p0 = make_partition(&oracle, 0, 0, 10);
    let w0 = sink
        .write(
            &old_ctx,
            &h1,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 10)]),
        )
        .await
        .expect("write 1");
    let committed_p0_path = PathBuf::from(&w0.artifact_ids[0]);
    sink.commit(&old_ctx, h1, vec![w0]).await.expect("commit 1");

    // Advance 3 more commits with fresh run_ids so "old-committed-run" is pruned from `snapshots`.
    for idx in 1..=3_usize {
        let ctx = Ctx::new(
            RunId::new(format!("newer-run-{idx}")),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let h = sink
            .prepare(&ctx, &target, WriteMode::Raw)
            .await
            .expect("prepare newer");
        let start = idx * 10;
        let part = make_partition(&oracle, u64::try_from(idx).expect("u64"), start, start + 10);
        let w = sink
            .write(
                &ctx,
                &h,
                &part,
                batches_stream(vec![oracle.batch().slice(start, 10)]),
            )
            .await
            .expect("write newer");
        sink.commit(&ctx, h, vec![w]).await.expect("commit newer");
    }

    let entry_mid = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load mid")
        .expect("exists mid");
    let meta_mid =
        TableMetadataV2::load_from_file(Path::new(&entry_mid.metadata_location)).expect("meta mid");
    assert_eq!(meta_mid.snapshots.len(), 2);
    assert!(
        meta_mid
            .snapshots
            .iter()
            .all(|s| s.summary.get("unbak.run-id").map(String::as_str) != Some("old-committed-run")),
        "old-committed-run must have been pruned from metadata.snapshots"
    );

    // Re-run "old-committed-run" and abort: must protect committed p0 while deleting new p4.
    let h_abort = sink
        .prepare(&old_ctx, &target, WriteMode::Raw)
        .await
        .expect("prepare retry abort");
    let _w0_overwrite = sink
        .write(
            &old_ctx,
            &h_abort,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 10)]),
        )
        .await
        .expect("write p0 overwrite");
    let p4 = make_partition(&oracle, 4, 40, 50);
    let w4_new = sink
        .write(
            &old_ctx,
            &h_abort,
            &p4,
            batches_stream(vec![oracle.batch().slice(40, 10)]),
        )
        .await
        .expect("write p4 new");
    let uncommitted_p4_path = PathBuf::from(&w4_new.artifact_ids[0]);
    assert!(committed_p0_path.exists());
    assert!(uncommitted_p4_path.exists());

    sink.abort(&old_ctx, h_abort).await.expect("abort retry");
    assert!(
        committed_p0_path.exists(),
        "abort must protect previously committed file even when its snapshot was pruned"
    );
    assert!(
        !uncommitted_p4_path.exists(),
        "abort must still delete newly created uncommitted files"
    );

    // Re-run "old-committed-run" and commit: must detect collision, compact, and deduplicate totals.
    let h_commit = sink
        .prepare(&old_ctx, &target, WriteMode::Raw)
        .await
        .expect("prepare retry commit");
    let w0_retry = sink
        .write(
            &old_ctx,
            &h_commit,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 10)]),
        )
        .await
        .expect("write p0 retry");
    let w4_commit = sink
        .write(
            &old_ctx,
            &h_commit,
            &p4,
            batches_stream(vec![oracle.batch().slice(40, 10)]),
        )
        .await
        .expect("write p4 commit");
    sink.commit(&old_ctx, h_commit, vec![w0_retry, w4_commit])
        .await
        .expect("commit retry");

    let entry_final = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load final")
        .expect("exists final");
    let meta_final = TableMetadataV2::load_from_file(Path::new(&entry_final.metadata_location))
        .expect("meta final");
    let snap_final = meta_final.current_snapshot().expect("snap final");
    assert_eq!(
        snap_final
            .summary
            .get("total-data-files")
            .map(String::as_str),
        Some("5"),
        "overwritten pruned-snapshot path must be deduplicated"
    );
    assert_eq!(
        snap_final.summary.get("total-records").map(String::as_str),
        Some("50"),
        "overwritten pruned-snapshot path must not double-count rows"
    );
    let manifest_final = meta_final
        .load_current_manifest()
        .expect("manifest final")
        .expect("some");
    assert_eq!(manifest_final.data_files.len(), 5);
}

#[tokio::test]
async fn rerun_crashed_run_id_deletes_uncommitted_orphan_on_abort() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("crashed-orphan-cleanup");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("sink");
    let target = make_target_schema(&oracle);
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    // Simulate a crashed run that wrote a Parquet file on disk but never committed.
    let crashed_ctx = Ctx::new(
        RunId::new("crashed-run"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let h_crashed = sink
        .prepare(&crashed_ctx, &target, WriteMode::Raw)
        .await
        .expect("prepare crashed");
    let p0 = make_partition(&oracle, 0, 0, 15);
    let w_crashed = sink
        .write(
            &crashed_ctx,
            &h_crashed,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 15)]),
        )
        .await
        .expect("write crashed");
    let orphan_path = PathBuf::from(&w_crashed.artifact_ids[0]);
    assert!(orphan_path.exists());
    // Drop handle without commit or abort (simulating worker/process crash).
    drop(h_crashed);

    // Re-run with a fresh sink instance using the same run_id, then abort.
    let retry_sink = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("retry sink");
    let h_retry = retry_sink
        .prepare(&crashed_ctx, &target, WriteMode::Raw)
        .await
        .expect("prepare retry");
    let _w_retry = retry_sink
        .write(
            &crashed_ctx,
            &h_retry,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 15)]),
        )
        .await
        .expect("write retry");
    assert!(orphan_path.exists());

    retry_sink
        .abort(&crashed_ctx, h_retry)
        .await
        .expect("abort retry");
    assert!(
        !orphan_path.exists(),
        "abort must delete uncommitted orphan file from crashed prior run"
    );
}

#[tokio::test]
async fn distributed_uncached_commit_detects_committed_collision_and_compacts() {
    let oracle = load_p0_synthetic_patients().expect("oracle");
    let warehouse = TempWarehouse::new("dist-uncached-collision");
    let catalog = Arc::new(InMemorySqlCatalog::new("unbak_lake").expect("catalog"));
    let target = make_target_schema(&oracle);
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));

    let coordinator = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("coordinator");
    let worker = IcebergSink::new(
        IcebergConfig::new(warehouse.path(), "dbo"),
        Arc::clone(&catalog) as Arc<dyn LakeCatalog>,
    )
    .expect("worker");

    let ctx = Ctx::new(
        RunId::new("dist-collision-run"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let p0 = make_partition(&oracle, 0, 0, 20);
    let p1 = make_partition(&oracle, 1, 20, 50);

    // Commit 1: worker writes p0, separate coordinator commits it via uncached artifact path.
    let ch1 = coordinator
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("coord prepare 1");
    let wh1 = worker
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("worker prepare 1");
    let w0 = worker
        .write(
            &ctx,
            &wh1,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 20)]),
        )
        .await
        .expect("worker write p0");
    coordinator
        .commit(&ctx, ch1, vec![w0])
        .await
        .expect("coord commit 1");

    // Commit 2: same run_id, worker re-writes p0 (colliding with committed path) and writes p1,
    // and a separate coordinator (with empty staged_files) commits both via uncached artifacts.
    let ch2 = coordinator
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("coord prepare 2");
    let wh2 = worker
        .prepare(&ctx, &target, WriteMode::Raw)
        .await
        .expect("worker prepare 2");
    let w0_retry = worker
        .write(
            &ctx,
            &wh2,
            &p0,
            batches_stream(vec![oracle.batch().slice(0, 20)]),
        )
        .await
        .expect("worker write p0 retry");
    let w1 = worker
        .write(
            &ctx,
            &wh2,
            &p1,
            batches_stream(vec![oracle.batch().slice(20, 30)]),
        )
        .await
        .expect("worker write p1");
    coordinator
        .commit(&ctx, ch2, vec![w0_retry, w1])
        .await
        .expect("coord commit 2");

    let entry = catalog
        .load_table("dbo", "p0_synthetic_patients")
        .await
        .expect("load")
        .expect("exists");
    let meta = TableMetadataV2::load_from_file(Path::new(&entry.metadata_location)).expect("meta");
    let snap = meta.current_snapshot().expect("snap");
    assert_eq!(
        snap.summary.get("total-data-files").map(String::as_str),
        Some("2"),
        "distributed uncached commit must deduplicate colliding committed path"
    );
    assert_eq!(
        snap.summary.get("total-records").map(String::as_str),
        Some("50"),
        "distributed uncached commit must not double-count rows"
    );
    let manifest_list = meta
        .load_current_manifest_list()
        .expect("list")
        .expect("some");
    assert_eq!(
        manifest_list.manifests.len(),
        1,
        "collision must trigger manifest compaction into a single delta manifest"
    );
    let manifest = meta
        .load_current_manifest()
        .expect("manifest")
        .expect("some");
    assert_eq!(manifest.data_files.len(), 2);
}
