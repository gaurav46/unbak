//! Synthetic columnstore RLE + variable-length dictionary streaming decode benchmark.
//!
//! Measures `ColumnstoreRowgroup::for_each_projected_slice` across small and large slice sizes
//! on a multi-run RLE and `Utf8` dictionary rowgroup (default: 262,144 rows, 65,536 runs,
//! 16,384 dictionary entries) as well as row-count scaling (65,536 / 131,072 / 262,144 rows).
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench columnstore_rle_decode`

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_schema::{DataType, Field, Schema};
use source_mssql_bak::columnstore::{
    ColumnstoreColumnData, ColumnstoreDictionary, ColumnstoreRowgroup, encode_rle_segment,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Projection};
use unbak_types::LogicalType;

const DICT_ENTRIES: usize = 16_384;
const ROWS_PER_RUN: u32 = 4;

fn build_rle_dict_rowgroup(row_count: usize) -> (ColumnstoreRowgroup, Arc<Schema>, Projection) {
    let run_count = row_count / usize::try_from(ROWS_PER_RUN).expect("u32 fits usize");
    let mut dict_values = Vec::with_capacity(DICT_ENTRIES);
    for i in 0..DICT_ENTRIES {
        dict_values.push(format!("dept-{i:05}-synthetic-label"));
    }
    let dict = ColumnstoreDictionary::from_utf8(dict_values).expect("build utf8 dictionary");
    let dict_bytes = dict.to_bytes().expect("encode dictionary");

    let mut dict_runs = Vec::with_capacity(run_count);
    let mut val_runs = Vec::with_capacity(run_count);
    for r in 0..run_count {
        let code = u64::try_from(r % DICT_ENTRIES).expect("usize fits u64");
        dict_runs.push((code, ROWS_PER_RUN));
        val_runs.push((u64::try_from(r).expect("usize fits u64"), ROWS_PER_RUN));
    }

    let val_seg =
        encode_rle_segment(1, 1, 0, false, 10_000, &val_runs, None).expect("encode value rle");
    let dict_seg = encode_rle_segment(2, 2, 0, true, 0, &dict_runs, None).expect("encode dict rle");

    let mut columns = BTreeMap::new();
    columns.insert(
        "id".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Int64,
            segment_bytes: val_seg,
            dictionary_bytes: None,
        },
    );
    columns.insert(
        "label".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Utf8,
            segment_bytes: dict_seg,
            dictionary_bytes: Some(dict_bytes),
        },
    );

    let rg = ColumnstoreRowgroup {
        rowgroup_id: 0,
        row_count: u32::try_from(row_count).expect("row_count fits u32"),
        columns,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("label", DataType::Utf8, false),
    ]));
    let projection = Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj");
    (rg, schema, projection)
}

fn measure_decode(
    rg: &ColumnstoreRowgroup,
    schema: &Arc<Schema>,
    projection: &Projection,
    slice_rows: usize,
) -> (usize, usize, f64) {
    let budget = ByteBudget::new(64 * 1024 * 1024).expect("budget");
    let cancel = CancellationToken::new();
    let t0 = Instant::now();
    let mut decoded_rows = 0usize;
    let slices = rg
        .for_each_projected_slice(
            schema,
            projection,
            slice_rows,
            &budget,
            &cancel,
            |batch, permits| {
                decoded_rows += black_box(batch.num_rows());
                drop(permits);
                Ok(())
            },
        )
        .expect("decode rowgroup");
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1_000.0;
    assert_eq!(budget.stats().in_use, 0);
    (slices, decoded_rows, elapsed_ms)
}

fn main() {
    println!("=== Columnstore RLE + Dictionary Streaming Decode Benchmark ===");
    println!("dictionary_entries={DICT_ENTRIES}, rows_per_run={ROWS_PER_RUN}");

    // 1. Slice-size sensitivity on 262,144 rows (65,536 RLE runs, 16,384 dict entries).
    let full_rows = 262_144usize;
    let (rg, schema, projection) = build_rle_dict_rowgroup(full_rows);
    println!(
        "\n[1] Slice-size sweep (rows={full_rows}, runs={}):",
        full_rows / 4
    );
    for slice_rows in [256usize, 1_024, 4_096, 16_384] {
        let (slices, rows, ms) = measure_decode(&rg, &schema, &projection, slice_rows);
        assert_eq!(rows, full_rows);
        let mrows_per_sec = (rows as f64 / 1_000_000.0) / (ms / 1_000.0);
        println!(
            "  slice_rows={slice_rows:>6}  slices={slices:>4}  elapsed={ms:>8.2} ms  throughput={mrows_per_sec:>6.2} Mrows/s"
        );
    }

    // 2. Row-count scaling at fixed slice_rows = 256.
    println!("\n[2] Row-count scaling (slice_rows=256):");
    for row_count in [65_536usize, 131_072, 262_144] {
        let (rg_n, schema_n, proj_n) = build_rle_dict_rowgroup(row_count);
        let (slices, rows, ms) = measure_decode(&rg_n, &schema_n, &proj_n, 256);
        assert_eq!(rows, row_count);
        let ns_per_row = (ms * 1_000_000.0) / (rows as f64);
        println!(
            "  rows={row_count:>7}  runs={:>5}  slices={slices:>4}  elapsed={ms:>8.2} ms  ns/row={ns_per_row:>7.1}",
            row_count / 4
        );
    }
}
