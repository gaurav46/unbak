//! Comprehensive unit & integration tests for `columnstore`.
//!
//! Exercises `ColumnstoreDictionary` (Int64, Float64, Utf8, Binary + errors),
//! `ColumnstoreSegment` (bit-width 0, bit-packed, RLE, all Arrow value & dictionary types with
//! nulls and error paths), `ColumnstoreRowgroup::decode_projected_slices` (bounds, cancellation,
//! schema/rowcount errors), and `RowgroupPartitionSpec` / `plan_rowgroup_partitions`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_array::Array as _;
use arrow_array::cast::AsArray;
use arrow_array::types::{Date32Type, Int32Type, Int64Type, TimestampMicrosecondType};
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use source_mssql_bak::columnstore::{
    ColumnstoreColumnData, ColumnstoreDictionary, ColumnstoreRowgroup, ColumnstoreSegment,
    DICTIONARY_HEADER_SIZE, DICTIONARY_MAGIC, MAX_DICTIONARY_ENTRIES, MAX_RLE_RUNS,
    MAX_ROWGROUP_ROWS, RowgroupPartitionSpec, SEGMENT_HEADER_SIZE, encode_bitpacked_segment,
    encode_rle_segment, plan_rowgroup_partitions,
};
use source_mssql_bak::error::BakError;
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Error as CoreError, PartitionSpec, Projection, Selection, TableId};
use unbak_types::LogicalType;

#[test]
fn columnstore_dictionary_roundtrips_and_validation_errors() {
    let budget = ByteBudget::new(1024 * 1024).expect("budget");

    // Int64 dictionary roundtrip
    let int_dict = ColumnstoreDictionary::Int64(vec![-100, 0, 42, i64::MAX]);
    assert_eq!(int_dict.len(), 4);
    assert!(!int_dict.is_empty());
    let encoded_int = int_dict.to_bytes().expect("encode int64");
    let (decoded_int, _p1) =
        ColumnstoreDictionary::parse_budgeted(&encoded_int, &budget).expect("parse int64");
    assert_eq!(decoded_int, int_dict);

    // Truncated Int64 dictionary
    assert!(matches!(
        ColumnstoreDictionary::parse_budgeted(&encoded_int[..encoded_int.len() - 3], &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Binary dictionary roundtrip
    let bin_dict =
        ColumnstoreDictionary::from_binary([&[1u8, 2][..], &[][..], &[0xDE, 0xAD, 0xBE][..]])
            .expect("bin dict");
    let encoded_bin = bin_dict.to_bytes().expect("encode bin");
    let (decoded_bin, _p2) =
        ColumnstoreDictionary::parse_budgeted(&encoded_bin, &budget).expect("parse bin");
    assert_eq!(decoded_bin, bin_dict);

    // Empty dictionary is_empty()
    let empty_bin =
        ColumnstoreDictionary::from_binary(std::iter::empty::<&[u8]>()).expect("empty bin");
    assert!(empty_bin.is_empty());
    let encoded_empty = empty_bin.to_bytes().expect("encode empty");
    let (decoded_empty, _p3) =
        ColumnstoreDictionary::parse_budgeted(&encoded_empty, &budget).expect("parse empty");
    assert!(decoded_empty.is_empty());

    // Invalid UTF-8 in Utf8 dictionary
    let mut bad_utf8 = Vec::new();
    bad_utf8.extend_from_slice(&DICTIONARY_MAGIC);
    bad_utf8.push(1); // version
    bad_utf8.push(3); // Utf8
    bad_utf8.extend_from_slice(&0u16.to_le_bytes());
    bad_utf8.extend_from_slice(&1u32.to_le_bytes()); // 1 entry
    bad_utf8.extend_from_slice(&2u32.to_le_bytes()); // len = 2
    bad_utf8.extend_from_slice(&[0xFF, 0xFE]); // invalid UTF-8
    assert!(matches!(
        ColumnstoreDictionary::parse_budgeted(&bad_utf8, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Invalid magic
    let mut bad_magic = encoded_int.clone();
    bad_magic[0] = b'X';
    assert!(matches!(
        ColumnstoreDictionary::parse_budgeted(&bad_magic, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Unsupported version
    let mut bad_ver = encoded_int.clone();
    bad_ver[4] = 9;
    assert!(matches!(
        ColumnstoreDictionary::parse_budgeted(&bad_ver, &budget),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // entry_count > MAX_DICTIONARY_ENTRIES -> DecompressionBomb
    let mut bomb_entries = encoded_int.clone();
    let too_many = u32::try_from(MAX_DICTIONARY_ENTRIES + 1).expect("u32");
    bomb_entries[8..12].copy_from_slice(&too_many.to_le_bytes());
    assert!(matches!(
        ColumnstoreDictionary::parse_budgeted(&bomb_entries, &budget),
        Err(BakError::DecompressionBomb { .. })
    ));

    // Unrecognized value_kind
    let mut bad_kind = encoded_int;
    bad_kind[5] = 99;
    assert!(matches!(
        ColumnstoreDictionary::parse_budgeted(&bad_kind, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));
}

#[test]
fn columnstore_segment_header_encoding_and_rle_errors() {
    let budget = ByteBudget::new(1024 * 1024).expect("budget");

    // Encoder error paths
    assert!(matches!(
        encode_bitpacked_segment(1, 1, 0, false, 65, 0, &[0], None),
        Err(BakError::InvalidColumnstore { .. })
    ));
    assert!(matches!(
        encode_bitpacked_segment(1, 1, 0, true, 33, 0, &[0], None),
        Err(BakError::InvalidColumnstore { .. })
    ));
    assert!(matches!(
        encode_rle_segment(1, 1, 0, false, 0, &[(1, 0)], None),
        Err(BakError::InvalidColumnstore { .. })
    ));
    // Empty RLE runs
    let empty_rle = encode_rle_segment(1, 1, 0, false, 0, &[], None).expect("empty rle");
    let parsed_empty_rle = ColumnstoreSegment::parse(&empty_rle).expect("parse empty rle");
    assert_eq!(parsed_empty_rle.header().row_count, 0);

    // Valid bit-packed segment to mutate headers for error branches
    let valid_bp =
        encode_bitpacked_segment(1, 1, 0, false, 8, 10, &[1, 2, 3, 4], None).expect("bp");

    // Unsupported segment version
    let mut bad_ver = valid_bp.clone();
    bad_ver[4] = 2;
    assert!(matches!(
        ColumnstoreSegment::parse(&bad_ver),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // ValueBitPacked bit_width > 64
    let mut bad_vbw = valid_bp.clone();
    bad_vbw[6] = 1; // ValueBitPacked
    bad_vbw[7] = 65;
    assert!(matches!(
        ColumnstoreSegment::parse(&bad_vbw),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // DictionaryBitPacked bit_width > 32
    let mut bad_dbw = valid_bp.clone();
    bad_dbw[6] = 2; // DictionaryBitPacked
    bad_dbw[7] = 33;
    assert!(matches!(
        ColumnstoreSegment::parse(&bad_dbw),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Unrecognized encoding tag
    let mut bad_enc = valid_bp.clone();
    bad_enc[6] = 99;
    assert!(matches!(
        ColumnstoreSegment::parse(&bad_enc),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Bit-packed payload shorter than required bit width (keep payload_len=1 for 4*8=32 bits)
    let mut short_bp = valid_bp.clone();
    short_bp[52..56].copy_from_slice(&1u32.to_le_bytes());
    short_bp.truncate(SEGMENT_HEADER_SIZE + 1);
    assert!(matches!(
        ColumnstoreSegment::parse(&short_bp),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Requested row slice exceeds segment row_count
    let parsed_bp = ColumnstoreSegment::parse(&valid_bp).expect("bp");
    assert!(matches!(
        parsed_bp.decode_slice_to_arrow(&LogicalType::Int32, None, 2, 5, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // RLE segment mutations: run_count > MAX_RLE_RUNS, truncated runs, zero run_len, row mismatch
    let valid_rle = encode_rle_segment(1, 1, 0, false, 0, &[(1, 2), (2, 2)], None).expect("rle");

    let mut bomb_rle = valid_rle.clone();
    let too_many_runs = u32::try_from(MAX_RLE_RUNS + 1).expect("u32");
    bomb_rle[SEGMENT_HEADER_SIZE..SEGMENT_HEADER_SIZE + 4]
        .copy_from_slice(&too_many_runs.to_le_bytes());
    assert!(matches!(
        ColumnstoreSegment::parse(&bomb_rle),
        Err(BakError::DecompressionBomb { .. })
    ));

    // RLE truncated before declared run_count
    let mut trunc_rle = valid_rle.clone();
    trunc_rle[SEGMENT_HEADER_SIZE..SEGMENT_HEADER_SIZE + 4].copy_from_slice(&10u32.to_le_bytes());
    assert!(matches!(
        ColumnstoreSegment::parse(&trunc_rle),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // RLE run_len == 0 during decode
    let mut zero_run = valid_rle.clone();
    zero_run[SEGMENT_HEADER_SIZE + 12..SEGMENT_HEADER_SIZE + 16]
        .copy_from_slice(&0u32.to_le_bytes());
    let seg_zero = ColumnstoreSegment::parse(&zero_run).expect("hdr ok");
    assert!(matches!(
        seg_zero.decode_slice_to_arrow(&LogicalType::Int32, None, 0, 4, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // RLE total runs > row_count
    let mut over_run = valid_rle.clone();
    over_run[SEGMENT_HEADER_SIZE + 12..SEGMENT_HEADER_SIZE + 16]
        .copy_from_slice(&99u32.to_le_bytes());
    let seg_over = ColumnstoreSegment::parse(&over_run).expect("hdr ok");
    assert!(matches!(
        seg_over.decode_slice_to_arrow(&LogicalType::Int32, None, 0, 4, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // RLE total runs < row_count
    let mut under_run = valid_rle;
    under_run[SEGMENT_HEADER_SIZE + 12..SEGMENT_HEADER_SIZE + 16]
        .copy_from_slice(&1u32.to_le_bytes());
    let seg_under = ColumnstoreSegment::parse(&under_run).expect("hdr ok");
    assert!(matches!(
        seg_under.decode_slice_to_arrow(&LogicalType::Int32, None, 0, 4, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));
}

#[test]
fn columnstore_decodes_all_value_and_dictionary_types_with_nulls_and_bitwidth_zero() {
    let budget = ByteBudget::new(1024 * 1024).expect("budget");
    let mask = &[true, false, true];

    // bit_width == 0 (all codes 0 -> base_value repeated!)
    let bw0_raw =
        encode_bitpacked_segment(1, 1, 0, false, 0, 1, &[0, 0, 0], Some(mask)).expect("bw0");
    let bw0_seg = ColumnstoreSegment::parse(&bw0_raw).expect("parse bw0");

    // Boolean value-encoded with null
    let (bool_arr, _p) = bw0_seg
        .decode_slice_to_arrow(&LogicalType::Boolean, None, 0, 3, &budget)
        .expect("bool");
    assert!(bool_arr.as_boolean().value(0));
    assert!(bool_arr.is_null(1));
    assert!(bool_arr.as_boolean().value(2));

    // Int32, Int64, Date32, TimestampMicrosecond value-encoded with nulls
    let val_raw =
        encode_bitpacked_segment(1, 2, 0, false, 4, 100, &[0, 1, 5], Some(mask)).expect("val seg");
    let val_seg = ColumnstoreSegment::parse(&val_raw).expect("parse val");

    let (i32_arr, _p) = val_seg
        .decode_slice_to_arrow(&LogicalType::Int32, None, 0, 3, &budget)
        .expect("i32");
    assert_eq!(i32_arr.as_primitive::<Int32Type>().value(0), 100);
    assert!(i32_arr.is_null(1));
    assert_eq!(i32_arr.as_primitive::<Int32Type>().value(2), 105);

    let (i64_arr, _p) = val_seg
        .decode_slice_to_arrow(&LogicalType::Int64, None, 0, 3, &budget)
        .expect("i64");
    assert_eq!(i64_arr.as_primitive::<Int64Type>().value(2), 105);
    assert!(i64_arr.is_null(1));

    let (d32_arr, _p) = val_seg
        .decode_slice_to_arrow(&LogicalType::Date32, None, 0, 3, &budget)
        .expect("date32");
    assert_eq!(d32_arr.as_primitive::<Date32Type>().value(0), 100);
    assert!(d32_arr.is_null(1));

    let (ts_arr, _p) = val_seg
        .decode_slice_to_arrow(&LogicalType::TimestampMicrosecond, None, 0, 3, &budget)
        .expect("ts");
    assert_eq!(
        ts_arr.as_primitive::<TimestampMicrosecondType>().value(2),
        105
    );
    assert!(ts_arr.is_null(1));

    // Unsupported LogicalType for value-encoded segment
    assert!(matches!(
        val_seg.decode_slice_to_arrow(&LogicalType::Float64, None, 0, 3, &budget),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // Out-of-range Int32 & Date32 value-encoded, plus i64 overflow on base_value + offset
    let big_val_raw =
        encode_bitpacked_segment(1, 3, 0, false, 4, i64::from(i32::MAX), &[1], None).expect("big");
    let big_val_seg = ColumnstoreSegment::parse(&big_val_raw).expect("parse big");
    assert!(matches!(
        big_val_seg.decode_slice_to_arrow(&LogicalType::Int32, None, 0, 1, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));
    assert!(matches!(
        big_val_seg.decode_slice_to_arrow(&LogicalType::Date32, None, 0, 1, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));
    let ovf_val_raw =
        encode_bitpacked_segment(1, 4, 0, false, 4, i64::MAX, &[1], None).expect("ovf");
    let ovf_val_seg = ColumnstoreSegment::parse(&ovf_val_raw).expect("parse ovf");
    assert!(matches!(
        ovf_val_seg.decode_slice_to_arrow(&LogicalType::Int64, None, 0, 1, &budget),
        Err(BakError::Overflow { .. })
    ));

    // Dictionary-encoded Int32, Int64, Utf8 (with null), Binary (with null)
    let dict_seg_raw =
        encode_bitpacked_segment(2, 5, 0, true, 4, 0, &[0, 0, 1], Some(mask)).expect("dict seg");
    let dict_seg = ColumnstoreSegment::parse(&dict_seg_raw).expect("parse dict seg");

    let int_dict = ColumnstoreDictionary::Int64(vec![10, 20]);
    let (di32, _p) = dict_seg
        .decode_slice_to_arrow(&LogicalType::Int32, Some(&int_dict), 0, 3, &budget)
        .expect("di32");
    assert_eq!(di32.as_primitive::<Int32Type>().value(0), 10);
    assert!(di32.is_null(1));
    assert_eq!(di32.as_primitive::<Int32Type>().value(2), 20);

    let (di64, _p) = dict_seg
        .decode_slice_to_arrow(&LogicalType::Int64, Some(&int_dict), 0, 3, &budget)
        .expect("di64");
    assert_eq!(di64.as_primitive::<Int64Type>().value(2), 20);
    assert!(di64.is_null(1));

    let str_dict = ColumnstoreDictionary::from_utf8(["alpha", "beta"]).expect("str dict");
    let (dstr, _p) = dict_seg
        .decode_slice_to_arrow(&LogicalType::Utf8, Some(&str_dict), 0, 3, &budget)
        .expect("dstr");
    assert_eq!(dstr.as_string::<i32>().value(0), "alpha");
    assert!(dstr.is_null(1));
    assert_eq!(dstr.as_string::<i32>().value(2), "beta");

    let bin_dict =
        ColumnstoreDictionary::from_binary([&[0xAAu8][..], &[0xBB, 0xCC][..]]).expect("bin dict");
    let (dbin, _p) = dict_seg
        .decode_slice_to_arrow(&LogicalType::Binary, Some(&bin_dict), 0, 3, &budget)
        .expect("dbin");
    assert_eq!(dbin.as_binary::<i32>().value(0), &[0xAA]);
    assert!(dbin.is_null(1));
    assert_eq!(dbin.as_binary::<i32>().value(2), &[0xBB, 0xCC]);

    // Mismatched (LogicalType, Dictionary) -> InvalidColumnstore
    assert!(matches!(
        dict_seg.decode_slice_to_arrow(&LogicalType::Utf8, Some(&int_dict), 0, 3, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Dictionary index out of bounds (code = 5, dict has 2 entries)
    let oob_code_raw = encode_bitpacked_segment(2, 6, 0, true, 4, 0, &[5], None).expect("oob code");
    let oob_code_seg = ColumnstoreSegment::parse(&oob_code_raw).expect("parse oob");
    assert!(matches!(
        oob_code_seg.decode_slice_to_arrow(&LogicalType::Int32, Some(&int_dict), 0, 1, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));
    assert!(matches!(
        oob_code_seg.decode_slice_to_arrow(&LogicalType::Int64, Some(&int_dict), 0, 1, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));
    assert!(matches!(
        oob_code_seg.decode_slice_to_arrow(&LogicalType::Binary, Some(&bin_dict), 0, 1, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Int32 dictionary entry out of range
    let huge_int_dict = ColumnstoreDictionary::Int64(vec![i64::MAX]);
    let idx0_raw = encode_bitpacked_segment(2, 7, 0, true, 2, 0, &[0], None).expect("idx0");
    let idx0_seg = ColumnstoreSegment::parse(&idx0_raw).expect("parse idx0");
    assert!(matches!(
        idx0_seg.decode_slice_to_arrow(&LogicalType::Int32, Some(&huge_int_dict), 0, 1, &budget),
        Err(BakError::InvalidColumnstore { .. })
    ));
}

#[test]
fn columnstore_rowgroup_and_partition_error_paths() {
    let budget = ByteBudget::new(1024 * 1024).expect("budget");
    let cancel = CancellationToken::new();

    let seg_a = encode_bitpacked_segment(1, 1, 0, false, 4, 0, &[1, 2, 3], None).expect("seg a");
    let seg_mismatch =
        encode_bitpacked_segment(2, 2, 0, false, 4, 0, &[1, 2], None).expect("seg mismatch");

    let mut cols = BTreeMap::new();
    cols.insert(
        "a".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Int32,
            segment_bytes: seg_a,
            dictionary_bytes: None,
        },
    );
    cols.insert(
        "bad_len".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Int32,
            segment_bytes: seg_mismatch,
            dictionary_bytes: None,
        },
    );

    let rg = ColumnstoreRowgroup {
        rowgroup_id: 0,
        row_count: 3,
        columns: cols,
    };

    let schema_a = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, true)]));
    let proj_a = Projection::new(vec!["a".to_owned()]).expect("proj");

    // slice_rows == 0 -> error
    assert!(matches!(
        rg.decode_projected_slices(&schema_a, &proj_a, 0, &budget, &cancel),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // row_count > MAX_ROWGROUP_ROWS -> DecompressionBomb
    let rg_bomb = ColumnstoreRowgroup {
        rowgroup_id: 1,
        row_count: MAX_ROWGROUP_ROWS + 1,
        columns: BTreeMap::new(),
    };
    assert!(matches!(
        rg_bomb.decode_projected_slices(&schema_a, &proj_a, 10, &budget, &cancel),
        Err(BakError::DecompressionBomb { .. })
    ));

    // Missing column -> UnknownColumn
    let proj_missing = Projection::new(vec!["nope".to_owned()]).expect("proj");
    assert!(matches!(
        rg.decode_projected_slices(&schema_a, &proj_missing, 10, &budget, &cancel),
        Err(BakError::Core(CoreError::UnknownColumn { .. }))
    ));

    // Segment row_count disagrees with rowgroup row_count
    let proj_bad_len = Projection::new(vec!["bad_len".to_owned()]).expect("proj");
    assert!(matches!(
        rg.decode_projected_slices(&schema_a, &proj_bad_len, 10, &budget, &cancel),
        Err(BakError::InvalidColumnstore { .. })
    ));

    // Pre-cancelled token -> Cancelled
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(matches!(
        rg.decode_projected_slices(&schema_a, &proj_a, 10, &budget, &cancelled),
        Err(BakError::Core(CoreError::Cancelled))
    ));

    // Arrow schema mismatch -> CoreError::Arrow
    let wrong_schema = Arc::new(Schema::new(vec![Field::new(
        "a",
        DataType::Timestamp(TimeUnit::Microsecond, None),
        true,
    )]));
    assert!(matches!(
        rg.decode_projected_slices(&wrong_schema, &proj_a, 10, &budget, &cancel),
        Err(BakError::Core(_))
    ));

    // plan_rowgroup_partitions on empty rowgroups -> empty Vec
    let sel = Selection::new(TableId::new("dbo", "t"), proj_a);
    assert!(plan_rowgroup_partitions("mssql-bak", &sel, &[], 1024).is_empty());

    // RowgroupPartitionSpec::from_partition_spec errors: inverted range & wrong PartitionSpec variant
    let inverted = PartitionSpec::Columnstore {
        start_rowgroup: 5,
        end_rowgroup: 5,
    };
    assert!(matches!(
        RowgroupPartitionSpec::from_partition_spec(&inverted),
        Err(BakError::InvalidColumnstore { .. })
    ));

    let wrong_spec = PartitionSpec::Streaming {
        stripe: 0,
        start_block: 0,
        end_block: 100,
    };
    assert!(matches!(
        RowgroupPartitionSpec::from_partition_spec(&wrong_spec),
        Err(BakError::InvalidColumnstore { .. })
    ));
}

#[test]
#[expect(clippy::too_many_lines)]
fn flat_dictionary_edge_cases_invalid_utf8_oob_and_arrow_offset_limit() {
    let budget = ByteBudget::new(16 * 1024 * 1024).expect("budget");

    // 1. Empty Utf8 and Binary dictionaries initialize offsets to [0] and fail cleanly on lookup.
    let empty_utf8 =
        ColumnstoreDictionary::from_utf8(std::iter::empty::<&str>()).expect("empty utf8");
    assert_eq!(empty_utf8.len(), 0);
    assert!(empty_utf8.is_empty());
    assert!(matches!(
        empty_utf8,
        ColumnstoreDictionary::Utf8 { ref data, ref offsets } if data.is_empty() && offsets == &[0]
    ));
    assert!(matches!(
        empty_utf8.get_utf8(0),
        Err(BakError::InvalidColumnstore {
            detail: "dictionary index out of bounds",
        })
    ));
    let encoded_empty_utf8 = empty_utf8.to_bytes().expect("encode empty utf8");
    let (parsed_empty_utf8, p_eu) =
        ColumnstoreDictionary::parse_budgeted(&encoded_empty_utf8, &budget)
            .expect("parse empty utf8");
    assert_eq!(parsed_empty_utf8, empty_utf8);
    assert!(matches!(
        parsed_empty_utf8.get_utf8(0),
        Err(BakError::InvalidColumnstore { .. })
    ));
    drop(p_eu);

    let empty_bin =
        ColumnstoreDictionary::from_binary(std::iter::empty::<&[u8]>()).expect("empty bin");
    assert!(matches!(
        empty_bin,
        ColumnstoreDictionary::Binary { ref data, ref offsets } if data.is_empty() && offsets == &[0]
    ));
    assert!(matches!(
        empty_bin.get_binary(0),
        Err(BakError::InvalidColumnstore {
            detail: "dictionary index out of bounds",
        })
    ));

    // 2. Zero-length entries preserve equal adjacent offsets (start == end) and decode accurately.
    let utf8_with_empties =
        ColumnstoreDictionary::from_utf8(["", "hello", "", "world", ""]).expect("utf8 empties");
    let (parsed_utf8, p_u) = ColumnstoreDictionary::parse_budgeted(
        &utf8_with_empties.to_bytes().expect("encode utf8"),
        &budget,
    )
    .expect("parse utf8");
    assert_eq!(parsed_utf8, utf8_with_empties);
    assert_eq!(parsed_utf8.get_utf8(0).expect("idx 0"), "");
    assert_eq!(parsed_utf8.get_utf8(1).expect("idx 1"), "hello");
    assert_eq!(parsed_utf8.get_utf8(2).expect("idx 2"), "");
    assert_eq!(parsed_utf8.get_utf8(3).expect("idx 3"), "world");
    assert_eq!(parsed_utf8.get_utf8(4).expect("idx 4"), "");
    assert!(matches!(
        parsed_utf8.get_utf8(5),
        Err(BakError::InvalidColumnstore {
            detail: "dictionary index out of bounds",
        })
    ));
    assert!(matches!(
        parsed_utf8.get_binary(0),
        Err(BakError::InvalidColumnstore { .. })
    ));

    let seg_raw =
        encode_bitpacked_segment(1, 1, 0, true, 4, 0, &[0, 1, 2, 3, 4], None).expect("seg");
    let seg = ColumnstoreSegment::parse(&seg_raw).expect("parse seg");
    let (arr, p_arr) = seg
        .decode_slice_to_arrow(&LogicalType::Utf8, Some(&parsed_utf8), 0, 5, &budget)
        .expect("decode utf8 empties");
    let strs = arr.as_string::<i32>();
    assert_eq!(
        (0..5).map(|i| strs.value(i)).collect::<Vec<_>>(),
        vec!["", "hello", "", "world", ""]
    );
    drop(p_arr);
    drop(p_u);

    // 3. Invalid UTF-8 in a later dictionary entry is rejected cleanly without leaking budget.
    let mut bad_utf8 = Vec::new();
    bad_utf8.extend_from_slice(&DICTIONARY_MAGIC);
    bad_utf8.push(1);
    bad_utf8.push(3); // Utf8
    bad_utf8.extend_from_slice(&0u16.to_le_bytes());
    bad_utf8.extend_from_slice(&2u32.to_le_bytes());
    bad_utf8.extend_from_slice(&2u32.to_le_bytes());
    bad_utf8.extend_from_slice(b"ok");
    bad_utf8.extend_from_slice(&2u32.to_le_bytes());
    bad_utf8.extend_from_slice(&[0xC3, 0x28]); // invalid UTF-8 sequence
    assert!(matches!(
        ColumnstoreDictionary::parse_budgeted(&bad_utf8, &budget),
        Err(BakError::InvalidColumnstore {
            detail: "UTF-8 dictionary entry contains invalid UTF-8",
        })
    ));

    // 4. Out-of-bounds index during slice decode on empty and non-empty flat dictionaries.
    let oob_raw = encode_bitpacked_segment(2, 2, 0, true, 8, 0, &[0], None).expect("oob seg");
    let oob_seg = ColumnstoreSegment::parse(&oob_raw).expect("parse oob");
    assert!(matches!(
        oob_seg.decode_slice_to_arrow(&LogicalType::Utf8, Some(&empty_utf8), 0, 1, &budget),
        Err(BakError::InvalidColumnstore {
            detail: "dictionary index out of bounds",
        })
    ));
    assert!(matches!(
        oob_seg.decode_slice_to_arrow(&LogicalType::Binary, Some(&empty_bin), 0, 1, &budget),
        Err(BakError::InvalidColumnstore {
            detail: "dictionary index out of bounds",
        })
    ));

    // 5. MAX_ARROW_BYTE_OFFSET guard rejects oversized flat Utf8 and Binary slices before panic.
    let huge_utf8 = ColumnstoreDictionary::from_utf8(["A".repeat(4096)]).expect("huge utf8");
    let huge_bin = ColumnstoreDictionary::from_binary([vec![0x5Au8; 4096]]).expect("huge bin");
    let huge_rle = encode_rle_segment(3, 3, 0, true, 0, &[(0, 600_000)], None).expect("huge rle");
    let huge_seg = ColumnstoreSegment::parse(&huge_rle).expect("parse huge rle");
    assert!(matches!(
        huge_seg.decode_slice_to_arrow(&LogicalType::Utf8, Some(&huge_utf8), 0, 600_000, &budget),
        Err(BakError::DecompressionBomb {
            context: "columnstore_arrow_i32_offset_limit",
            ..
        })
    ));
    assert!(matches!(
        huge_seg.decode_slice_to_arrow(&LogicalType::Binary, Some(&huge_bin), 0, 600_000, &budget),
        Err(BakError::DecompressionBomb {
            context: "columnstore_arrow_i32_offset_limit",
            ..
        })
    ));

    // 6. Slice whose actual byte length exceeds the dictionary average-length pre-sizing hint
    //    grows StringBuilder/BinaryBuilder safely and decodes exact values.
    let mut skewed_entries = vec![String::new(); 128];
    let long_val = "X".repeat(512);
    skewed_entries.push(long_val.clone());
    let skewed_dict = ColumnstoreDictionary::from_utf8(skewed_entries).expect("skewed dict");
    let skewed_rle = encode_rle_segment(4, 4, 0, true, 0, &[(128, 64)], None).expect("skewed rle");
    let skewed_seg = ColumnstoreSegment::parse(&skewed_rle).expect("parse skewed");
    let (skewed_arr, p_skewed) = skewed_seg
        .decode_slice_to_arrow(&LogicalType::Utf8, Some(&skewed_dict), 0, 64, &budget)
        .expect("decode skewed slice");
    let skewed_strs = skewed_arr.as_string::<i32>();
    assert_eq!(skewed_strs.len(), 64);
    for i in 0..64 {
        assert_eq!(skewed_strs.value(i), long_val);
    }
    drop(p_skewed);
    assert_eq!(budget.stats().in_use, 0);
}

#[test]
fn flat_dictionary_10k_entries_contiguous_buffers_and_shared_scratch_budget() {
    let entry_count = 12_000usize;
    let budget = ByteBudget::new(32 * 1024 * 1024).expect("budget");

    // 1. Utf8 dictionary with 12,000 entries uses two exact pre-allocated contiguous buffers.
    let utf8_entries: Vec<String> = (0..entry_count)
        .map(|i| format!("entry-{i:05}-payload"))
        .collect();
    let expected_utf8_bytes: usize = utf8_entries.iter().map(String::len).sum();
    let utf8_dict = ColumnstoreDictionary::from_utf8(&utf8_entries).expect("utf8 dict");
    let encoded_utf8 = utf8_dict.to_bytes().expect("encode utf8");

    let (parsed_utf8, utf8_permit) =
        ColumnstoreDictionary::parse_budgeted(&encoded_utf8, &budget).expect("parse utf8");
    let expected_utf8_reserve = (encoded_utf8.len() - DICTIONARY_HEADER_SIZE)
        + (entry_count + 1) * std::mem::size_of::<u32>();
    assert_eq!(budget.stats().in_use, expected_utf8_reserve);
    match &parsed_utf8 {
        ColumnstoreDictionary::Utf8 { data, offsets } => {
            assert_eq!(data.len(), expected_utf8_bytes);
            assert_eq!(data.capacity(), expected_utf8_bytes);
            assert_eq!(offsets.len(), entry_count + 1);
            assert_eq!(offsets.capacity(), entry_count + 1);
        }
        other => panic!("expected Utf8 dictionary, got {other:?}"),
    }
    assert_eq!(parsed_utf8.get_utf8(0).expect("first"), utf8_entries[0]);
    assert_eq!(
        parsed_utf8.get_utf8(entry_count / 2).expect("mid"),
        utf8_entries[entry_count / 2]
    );
    assert_eq!(
        parsed_utf8.get_utf8(entry_count - 1).expect("last"),
        utf8_entries[entry_count - 1]
    );
    drop(utf8_permit);
    assert_eq!(budget.stats().in_use, 0);

    // 2. Binary dictionary with 12,000 entries uses two exact pre-allocated contiguous buffers.
    let bin_entries: Vec<Vec<u8>> = (0..entry_count)
        .map(|i| {
            let b = u8::try_from(i % 251).expect("u8");
            vec![b; (i % 17) + 1]
        })
        .collect();
    let expected_bin_bytes: usize = bin_entries.iter().map(Vec::len).sum();
    let bin_dict = ColumnstoreDictionary::from_binary(&bin_entries).expect("bin dict");
    let encoded_bin = bin_dict.to_bytes().expect("encode bin");

    let (parsed_bin, bin_permit) =
        ColumnstoreDictionary::parse_budgeted(&encoded_bin, &budget).expect("parse bin");
    let expected_bin_reserve = (encoded_bin.len() - DICTIONARY_HEADER_SIZE)
        + (entry_count + 1) * std::mem::size_of::<u32>();
    assert_eq!(budget.stats().in_use, expected_bin_reserve);
    match &parsed_bin {
        ColumnstoreDictionary::Binary { data, offsets } => {
            assert_eq!(data.len(), expected_bin_bytes);
            assert_eq!(data.capacity(), expected_bin_bytes);
            assert_eq!(offsets.len(), entry_count + 1);
            assert_eq!(offsets.capacity(), entry_count + 1);
        }
        other => panic!("expected Binary dictionary, got {other:?}"),
    }
    assert_eq!(
        parsed_bin.get_binary(0).expect("first bin"),
        bin_entries[0].as_slice()
    );
    assert_eq!(
        parsed_bin.get_binary(entry_count - 1).expect("last bin"),
        bin_entries[entry_count - 1].as_slice()
    );
    drop(bin_permit);
    assert_eq!(budget.stats().in_use, 0);

    // 3. Streaming rowgroup holds a single shared scratch permit across all slices and columns.
    let total_rows = 2_048usize;
    let slice_rows = 256usize;
    let val_runs: Vec<(u64, u32)> = (0..512u64).map(|r| (r, 4)).collect();
    let dict_runs: Vec<(u64, u32)> = (0..512u64).map(|r| (r % 12_000, 4)).collect();
    let mut columns = BTreeMap::new();
    columns.insert(
        "id".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Int64,
            segment_bytes: encode_rle_segment(1, 1, 0, false, 0, &val_runs, None).expect("id rle"),
            dictionary_bytes: None,
        },
    );
    columns.insert(
        "label".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Utf8,
            segment_bytes: encode_rle_segment(2, 2, 0, true, 0, &dict_runs, None)
                .expect("label rle"),
            dictionary_bytes: Some(encoded_utf8),
        },
    );
    let rg = ColumnstoreRowgroup {
        rowgroup_id: 0,
        row_count: u32::try_from(total_rows).expect("rows fit u32"),
        columns,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("label", DataType::Utf8, false),
    ]));
    let proj = Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj");
    let cancel = CancellationToken::new();

    let expected_scratch_bytes = slice_rows * 8;
    let mut in_use_after_drop = Vec::new();
    let emitted = rg
        .for_each_projected_slice(
            &schema,
            &proj,
            slice_rows,
            &budget,
            &cancel,
            |batch, permits| {
                assert_eq!(batch.num_rows(), slice_rows);
                drop(permits);
                // After dropping slice permits, only dictionary + single shared scratch permit remain.
                in_use_after_drop.push(budget.stats().in_use);
                Ok(())
            },
        )
        .expect("stream slices");

    assert_eq!(emitted, total_rows / slice_rows);
    assert!(
        in_use_after_drop
            .iter()
            .all(|&bytes| bytes == expected_utf8_reserve + expected_scratch_bytes),
        "expected constant dictionary + single shared scratch reservation across slices, got {in_use_after_drop:?}"
    );
    assert_eq!(budget.stats().in_use, 0);
}
