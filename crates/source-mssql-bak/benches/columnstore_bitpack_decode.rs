//! Synthetic columnstore bit-packed streaming decode benchmark.
//!
//! Measures `ColumnstoreRowgroup::for_each_projected_slice` across byte-aligned
//! (`8`, `16`, `32`, `64`) and unaligned (`7`, `13`, `21`, `59`) bit widths as well as
//! slice-size sensitivity on 262,144-row synthetic rowgroups.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench columnstore_bitpack_decode`

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_schema::{DataType, Field, Schema};
use source_mssql_bak::columnstore::{
    ColumnstoreColumnData, ColumnstoreDictionary, ColumnstoreRowgroup, encode_bitpacked_segment,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Projection};
use unbak_types::LogicalType;

const FULL_ROWS: usize = 262_144;
const ITERATIONS: usize = 5;
const DICT_ENTRIES: usize = 4_096;

fn build_value_bitpack_rowgroup(
    row_count: usize,
    bit_width: u8,
) -> (ColumnstoreRowgroup, Arc<Schema>, Projection) {
    let mask = if bit_width == 64 {
        u64::MAX
    } else {
        (1u64 << bit_width) - 1
    };
    let mut codes = Vec::with_capacity(row_count);
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    for _ in 0..row_count {
        // SplitMix64 step for deterministic non-trivial bit patterns.
        state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^= z >> 31;
        codes.push(z & mask);
    }

    // Use i64::MIN base for 64-bit codes so all u64 codes map cleanly into i64.
    let base_value = if bit_width == 64 { i64::MIN } else { 0 };
    let seg_bytes = encode_bitpacked_segment(1, 1, 0, false, bit_width, base_value, &codes, None)
        .expect("encode value bit-packed segment");

    let mut columns = BTreeMap::new();
    columns.insert(
        "val".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Int64,
            segment_bytes: seg_bytes,
            dictionary_bytes: None,
        },
    );

    let rg = ColumnstoreRowgroup {
        rowgroup_id: 0,
        row_count: u32::try_from(row_count).expect("row_count fits u32"),
        columns,
    };
    let schema = Arc::new(Schema::new(vec![Field::new("val", DataType::Int64, false)]));
    let projection = Projection::new(vec!["val".to_owned()]).expect("proj");
    (rg, schema, projection)
}

fn build_dict_bitpack_rowgroup(
    row_count: usize,
    bit_width: u8,
) -> (ColumnstoreRowgroup, Arc<Schema>, Projection) {
    let mut dict_values = Vec::with_capacity(DICT_ENTRIES);
    for i in 0..DICT_ENTRIES {
        dict_values.push(i64::try_from(i * 17).expect("usize fits i64"));
    }
    let dict = ColumnstoreDictionary::Int64(dict_values);
    let dict_bytes = dict.to_bytes().expect("encode dictionary");

    let mut codes = Vec::with_capacity(row_count);
    for r in 0..row_count {
        let code =
            u64::try_from((r.wrapping_mul(2_654_435_761)) % DICT_ENTRIES).expect("usize fits u64");
        codes.push(code);
    }

    let seg_bytes = encode_bitpacked_segment(2, 2, 0, true, bit_width, 0, &codes, None)
        .expect("encode dict bit-packed segment");

    let mut columns = BTreeMap::new();
    columns.insert(
        "code".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Int64,
            segment_bytes: seg_bytes,
            dictionary_bytes: Some(dict_bytes),
        },
    );

    let rg = ColumnstoreRowgroup {
        rowgroup_id: 0,
        row_count: u32::try_from(row_count).expect("row_count fits u32"),
        columns,
    };
    let schema = Arc::new(Schema::new(vec![Field::new(
        "code",
        DataType::Int64,
        false,
    )]));
    let projection = Projection::new(vec!["code".to_owned()]).expect("proj");
    (rg, schema, projection)
}

fn measure_decode_once(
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

fn measure_decode_median(
    rg: &ColumnstoreRowgroup,
    schema: &Arc<Schema>,
    projection: &Projection,
    slice_rows: usize,
) -> (usize, usize, f64) {
    // One warmup pass to stabilize instruction caches and allocator pools.
    let _ = measure_decode_once(rg, schema, projection, slice_rows);
    let mut samples = Vec::with_capacity(ITERATIONS);
    let mut last_slices = 0usize;
    let mut last_rows = 0usize;
    for _ in 0..ITERATIONS {
        let (slices, rows, ms) = measure_decode_once(rg, schema, projection, slice_rows);
        last_slices = slices;
        last_rows = rows;
        samples.push(ms);
    }
    samples.sort_by(f64::total_cmp);
    (last_slices, last_rows, samples[samples.len() / 2])
}

fn main() {
    println!("=== Columnstore Bit-Packed Streaming Decode Benchmark ===");
    println!("rows={FULL_ROWS}, iterations={ITERATIONS} (median reported)");

    // 1. Bit-width sweep across byte-aligned (8, 16, 32, 64) and unaligned (7, 13, 21, 59) widths.
    let fixed_slice = 4_096usize;
    println!("\n[1] ValueBitPacked width sweep (rows={FULL_ROWS}, slice_rows={fixed_slice}):");
    for bit_width in [8u8, 16, 32, 64, 7, 13, 21, 59] {
        let (rg, schema, projection) = build_value_bitpack_rowgroup(FULL_ROWS, bit_width);
        let (slices, rows, ms) = measure_decode_median(&rg, &schema, &projection, fixed_slice);
        assert_eq!(rows, FULL_ROWS);
        let mrows_per_sec = (rows as f64 / 1_000_000.0) / (ms / 1_000.0);
        let ns_per_row = (ms * 1_000_000.0) / (rows as f64);
        println!(
            "  bit_width={bit_width:>2}  slices={slices:>4}  median={ms:>7.3} ms  ns/row={ns_per_row:>6.2}  throughput={mrows_per_sec:>7.2} Mrows/s"
        );
    }

    // 2. Slice-size sweep on representative aligned (16) and unaligned (13, 59) widths.
    println!("\n[2] Slice-size sweep (rows={FULL_ROWS}):");
    for bit_width in [16u8, 13, 59] {
        let (rg, schema, projection) = build_value_bitpack_rowgroup(FULL_ROWS, bit_width);
        for slice_rows in [256usize, 4_096, 16_384] {
            let (slices, rows, ms) = measure_decode_median(&rg, &schema, &projection, slice_rows);
            assert_eq!(rows, FULL_ROWS);
            let mrows_per_sec = (rows as f64 / 1_000_000.0) / (ms / 1_000.0);
            println!(
                "  bit_width={bit_width:>2}  slice_rows={slice_rows:>6}  slices={slices:>4}  median={ms:>7.3} ms  throughput={mrows_per_sec:>7.2} Mrows/s"
            );
        }
    }

    // 3. DictionaryBitPacked sweep (13-bit unaligned and 16-bit aligned, 4,096 dict entries).
    println!(
        "\n[3] DictionaryBitPacked decode (rows={FULL_ROWS}, dict_entries={DICT_ENTRIES}, slice_rows={fixed_slice}):"
    );
    for bit_width in [13u8, 16] {
        let (rg, schema, projection) = build_dict_bitpack_rowgroup(FULL_ROWS, bit_width);
        let (slices, rows, ms) = measure_decode_median(&rg, &schema, &projection, fixed_slice);
        assert_eq!(rows, FULL_ROWS);
        let mrows_per_sec = (rows as f64 / 1_000_000.0) / (ms / 1_000.0);
        println!(
            "  bit_width={bit_width:>2}  slices={slices:>4}  median={ms:>7.3} ms  throughput={mrows_per_sec:>7.2} Mrows/s"
        );
    }
}
