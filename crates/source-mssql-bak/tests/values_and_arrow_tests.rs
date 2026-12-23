//! Comprehensive unit & integration tests for `values`, `arrow_builder`, and `error`.
//!
//! Exercises all 24 SQL Server wire-format decoders across valid boundary values, malformed
//! payloads, uncompressed records, `ROW`-compressed (`CD`) records, and `PAGE`-compressed (`CI`)
//! records with mandatory projection pushdown.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used)]

use std::sync::Arc;

use arrow_array::cast::AsArray;
use arrow_array::types::{
    Date32Type, Decimal128Type, Float32Type, Float64Type, Int16Type, Int32Type, Int64Type,
    Time64NanosecondType, TimestampMicrosecondType, TimestampNanosecondType, UInt8Type,
};
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use source_mssql_bak::arrow_builder::ProjectedBatchBuilder;
use source_mssql_bak::catalog::PhysicalColumn;
use source_mssql_bak::error::BakError;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, DEFAULT_MAX_LOB_BYTES, LobPageStore,
    ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::page::PAGE_SIZE;
use source_mssql_bak::page_compression::{
    CI_FLAG_HAS_DICTIONARY, CI_HEADER_SIZE, CI_TAG, PageCompressionInfoRef,
};
use source_mssql_bak::record::parse_record;
use source_mssql_bak::record_cd::{
    CD_FLAG_HAS_LONG_DATA, CD_TAG_PRIMARY, CdRecordScratch, parse_cd_record_into,
    parse_cd_record_page_into,
};
use source_mssql_bak::values::{
    decode_bigint, decode_bit, decode_cp1252_into, decode_date, decode_datetime_us,
    decode_datetime2_ns, decode_datetime2_us, decode_decimal, decode_float, decode_int,
    decode_money, decode_real, decode_smalldatetime_us, decode_smallint, decode_smallmoney,
    decode_time_ns, decode_tinyint, decode_uniqueidentifier, decode_utf16le_into,
};
use unbak_core::{ByteBudget, Error as CoreError};
use unbak_types::LogicalType;

#[allow(clippy::too_many_arguments)]
fn make_col(
    name: &str,
    column_id: i32,
    system_type_id: u8,
    sql_type: &str,
    logical_type: LogicalType,
    max_length: i16,
    scale: u8,
    leaf_offset: i16,
    leaf_null_bit: u16,
    leaf_bit_position: u8,
    cd_ordinal: usize,
) -> PhysicalColumn {
    PhysicalColumn {
        name: name.to_owned(),
        column_id,
        system_type_id,
        sql_type: sql_type.to_owned(),
        logical_type,
        nullable: true,
        max_length,
        precision: 18,
        scale,
        leaf_offset,
        leaf_null_bit,
        leaf_bit_position,
        cd_ordinal,
    }
}

/// Build a synthetic `CD` (`ROW`-compressed) record with the given descriptor nibbles,
/// short-region bytes, and optional long-region column entries `(payload, is_complex)`.
fn build_cd_record(
    extra_flags: u8,
    descriptors: &[u8],
    short_region: &[u8],
    long_entries: &[(&[u8], bool)],
) -> Vec<u8> {
    let mut rec = Vec::new();
    let header_byte = CD_TAG_PRIMARY
        | extra_flags
        | if long_entries.is_empty() {
            0
        } else {
            CD_FLAG_HAS_LONG_DATA
        };
    rec.push(header_byte);

    let col_count = descriptors.len();
    if col_count < 0x80 {
        rec.push(u8::try_from(col_count).expect("col_count < 128"));
    } else {
        let hi = u8::try_from((col_count >> 8) & 0x7F).expect("hi") | 0x80;
        let lo = u8::try_from(col_count & 0xFF).expect("lo");
        rec.push(hi);
        rec.push(lo);
    }

    let mut i = 0;
    while i < descriptors.len() {
        let lo = descriptors[i] & 0x0F;
        let hi = if i + 1 < descriptors.len() {
            descriptors[i + 1] & 0x0F
        } else {
            0
        };
        rec.push(lo | (hi << 4));
        i += 2;
    }

    rec.extend_from_slice(short_region);

    if !long_entries.is_empty() {
        rec.extend_from_slice(
            &u16::try_from(long_entries.len())
                .expect("u16")
                .to_le_bytes(),
        );
        let data_start = rec.len() + long_entries.len() * 2;
        let mut cursor = data_start;
        for (payload, is_complex) in long_entries {
            cursor += payload.len();
            let mut end_u16 = u16::try_from(cursor).expect("end u16");
            if *is_complex {
                end_u16 |= 0x8000;
            }
            rec.extend_from_slice(&end_u16.to_le_bytes());
        }
        for (payload, _) in long_entries {
            rec.extend_from_slice(payload);
        }
    }

    rec
}

/// Build a valid CI byte slice carrying an empty dictionary.
fn build_empty_dict_ci() -> Vec<u8> {
    let dict_bytes = 0u16.to_le_bytes();
    let total_len = CI_HEADER_SIZE + dict_bytes.len();
    let mut ci = vec![0u8; total_len];
    ci[0] = CI_TAG | CI_FLAG_HAS_DICTIONARY;
    ci[1..3].copy_from_slice(&u16::try_from(total_len).expect("u16").to_le_bytes());
    ci[9..11].copy_from_slice(&u16::try_from(CI_HEADER_SIZE).expect("u16").to_le_bytes());
    ci[11..13].copy_from_slice(&u16::try_from(dict_bytes.len()).expect("u16").to_le_bytes());
    ci[CI_HEADER_SIZE..].copy_from_slice(&dict_bytes);
    ci
}

/// Build an 8 KiB TextMix page with a single `BlobFragmentType::Data` payload at `(file_id:page_id slot 0)`
/// and return `(page, row_overflow_pointer)`.
fn build_lob_page_and_pointer(
    file_id: i16,
    page_id: i32,
    payload: &[u8],
) -> ([u8; PAGE_SIZE], [u8; ROW_OVERFLOW_POINTER_SIZE]) {
    let mut lob_page = [0u8; PAGE_SIZE];
    lob_page[0] = 1;
    lob_page[1] = 3; // TextMix
    lob_page[22..24].copy_from_slice(&1u16.to_le_bytes());
    lob_page[32..36].copy_from_slice(&page_id.to_le_bytes());
    lob_page[36..38].copy_from_slice(&file_id.to_le_bytes());
    lob_page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("frag_len");
    lob_page[96] = 0x08;
    lob_page[98..100].copy_from_slice(&frag_len.to_le_bytes());
    lob_page[108..110].copy_from_slice(&3u16.to_le_bytes()); // Data
    lob_page[110..110 + payload.len()].copy_from_slice(payload);

    let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
    ptr[12..16].copy_from_slice(&u32::try_from(payload.len()).expect("u32").to_le_bytes());
    ptr[16..20].copy_from_slice(&page_id.to_le_bytes());
    ptr[20..22].copy_from_slice(&file_id.to_le_bytes());
    ptr[22..24].copy_from_slice(&0u16.to_le_bytes());

    (lob_page, ptr)
}

#[test]
fn error_core_roundtrip_preserves_core_variant_and_wraps_bak_variants() {
    let inner = CoreError::bug("synthetic core error");
    let wrapped = BakError::from(inner);
    let back: CoreError = wrapped.into();
    assert!(!back.to_string().is_empty());

    let bak_err = BakError::InvalidValue {
        column: "c".to_owned(),
        sql_type: "int".to_owned(),
        detail: "bad int",
    };
    let converted: CoreError = bak_err.into();
    assert!(converted.to_string().contains("source-mssql-bak"));
}

#[test]
fn values_all_numeric_and_bit_decoders_valid_and_invalid() {
    // bit
    assert!(decode_bit(&[0b0000_0100], 2, "b").expect("bit 2"));
    assert!(!decode_bit(&[0b0000_0100], 1, "b").expect("bit 1"));
    assert!(decode_bit(&[], 0, "b").is_err());
    assert!(decode_bit(&[0, 1], 0, "b").is_err());
    assert!(decode_bit(&[0xFF], 8, "b").is_err());

    // tinyint
    assert_eq!(decode_tinyint(&[0xAB], "t").expect("tinyint"), 0xAB);
    assert!(decode_tinyint(&[], "t").is_err());
    assert!(decode_tinyint(&[1, 2], "t").is_err());

    // smallint
    assert_eq!(
        decode_smallint(&(-12345i16).to_le_bytes(), "s").expect("smallint"),
        -12345
    );
    assert!(decode_smallint(&[1], "s").is_err());

    // int
    assert_eq!(
        decode_int(&(-987_654_321i32).to_le_bytes(), "i").expect("int"),
        -987_654_321
    );
    assert!(decode_int(&[1, 2, 3], "i").is_err());

    // bigint
    assert_eq!(
        decode_bigint(&i64::MIN.to_le_bytes(), "bi").expect("bigint"),
        i64::MIN
    );
    assert!(decode_bigint(&[0; 7], "bi").is_err());

    // real
    assert!((decode_real(&3.5f32.to_le_bytes(), "r").expect("real") - 3.5).abs() < f32::EPSILON);
    assert!(decode_real(&[0; 3], "r").is_err());

    // float
    assert!(
        (decode_float(&(-123.75f64).to_le_bytes(), "f").expect("float") + 123.75).abs()
            < f64::EPSILON
    );
    assert!(decode_float(&[0; 5], "f").is_err());

    // decimal (5, 9, 13, 17 bytes) + errors
    let mut dec5 = [0u8; 5];
    dec5[0] = 1;
    dec5[1..5].copy_from_slice(&42u32.to_le_bytes());
    assert_eq!(decode_decimal(&dec5, "d", "decimal").expect("dec5"), 42);

    let mut dec13 = [0u8; 13];
    dec13[0] = 0;
    dec13[1..9].copy_from_slice(&999_999u64.to_le_bytes());
    assert_eq!(
        decode_decimal(&dec13, "d", "numeric").expect("dec13"),
        -999_999
    );

    let mut dec17 = [0u8; 17];
    dec17[0] = 1;
    dec17[1..17].copy_from_slice(&(i128::MAX as u128).to_le_bytes());
    assert_eq!(
        decode_decimal(&dec17, "d", "decimal").expect("dec17"),
        i128::MAX
    );

    // Invalid decimal length
    assert!(decode_decimal(&[1, 2, 3], "d", "decimal").is_err());
    // Invalid sign byte
    let mut bad_sign = [0u8; 5];
    bad_sign[0] = 2;
    assert!(decode_decimal(&bad_sign, "d", "decimal").is_err());
    // Overflow i128 (> i128::MAX)
    let mut overflow_dec = [0xFFu8; 17];
    overflow_dec[0] = 1;
    assert!(decode_decimal(&overflow_dec, "d", "decimal").is_err());

    // money & smallmoney
    assert_eq!(
        decode_money(&(-1_005_000i64).to_le_bytes(), "m").expect("money"),
        -1_005_000
    );
    assert!(decode_money(&[0; 7], "m").is_err());

    assert_eq!(
        decode_smallmoney(&250_000i32.to_le_bytes(), "sm").expect("smallmoney"),
        250_000
    );
    assert!(decode_smallmoney(&[0; 3], "sm").is_err());
}

#[test]
fn values_string_uuid_and_temporal_decoders_valid_and_invalid() {
    let mut scratch = String::new();
    // CP1252 ASCII fast path + mixed ASCII & high bytes
    assert_eq!(
        decode_cp1252_into(b"plain ascii", &mut scratch),
        "plain ascii"
    );
    assert_eq!(
        decode_cp1252_into(&[b'A', 0x80, b' ', 0x99, 0xFF], &mut scratch),
        "A€ ™ÿ"
    );

    // UTF-16LE errors: odd length and unpaired high surrogate
    assert!(decode_utf16le_into(&[0x41, 0x00, 0x42], &mut scratch, "n", "nvarchar").is_err());
    let unpaired = 0xD800u16.to_le_bytes();
    assert!(decode_utf16le_into(&unpaired, &mut scratch, "n", "nvarchar").is_err());

    // uniqueidentifier error
    assert!(decode_uniqueidentifier(&[0; 15], "u").is_err());

    // date: min (0001-01-01), max (9999-12-31), out-of-range, wrong len
    assert_eq!(decode_date(&[0, 0, 0], "d").expect("min date"), -719_162);
    let max_days = 3_652_058u32.to_le_bytes();
    assert_eq!(
        decode_date(&max_days[..3], "d").expect("max date"),
        3_652_058 - 719_162
    );
    let oob_days = 3_652_059u32.to_le_bytes();
    assert!(decode_date(&oob_days[..3], "d").is_err());
    assert!(decode_date(&[0, 0], "d").is_err());

    // time(scale): scales 0..=2 (3B), 3..=4 (4B), 5..=7 (5B), invalid scale, wrong len, >=24h
    let t0 = 3661u32.to_le_bytes(); // 01:01:01 at scale 0
    assert_eq!(
        decode_time_ns(&t0[..3], 0, "t").expect("time 0"),
        3_661_000_000_000
    );
    let t3 = 1_500u32.to_le_bytes(); // 1.5s at scale 3
    assert_eq!(
        decode_time_ns(&t3[..4], 3, "t").expect("time 3"),
        1_500_000_000
    );
    let t7 = 12_345_678u64.to_le_bytes();
    assert_eq!(
        decode_time_ns(&t7[..5], 7, "t").expect("time 7"),
        1_234_567_800
    );
    assert!(decode_time_ns(&[0, 0, 0], 8, "t").is_err());
    assert!(decode_time_ns(&[0, 0], 0, "t").is_err());
    let oob_time = 86_400u32.to_le_bytes();
    assert!(decode_time_ns(&oob_time[..3], 0, "t").is_err());

    // datetime: valid ticks rounding, negative ticks, >=24h ticks, wrong len, day overflow
    let mut dt = [0u8; 8];
    dt[0..4].copy_from_slice(&300i32.to_le_bytes()); // 1 second
    dt[4..8].copy_from_slice(&25_567i32.to_le_bytes()); // 1970-01-01
    assert_eq!(decode_datetime_us(&dt, "dt").expect("dt"), 1_000_000);
    assert!(decode_datetime_us(&[0; 7], "dt").is_err());
    dt[0..4].copy_from_slice(&(-1i32).to_le_bytes());
    assert!(decode_datetime_us(&dt, "dt").is_err());
    dt[0..4].copy_from_slice(&25_920_000i32.to_le_bytes());
    assert!(decode_datetime_us(&dt, "dt").is_err());
    dt[0..4].copy_from_slice(&0i32.to_le_bytes());
    dt[4..8].copy_from_slice(&i32::MAX.to_le_bytes());
    assert!(decode_datetime_us(&dt, "dt").is_err());

    // smalldatetime: valid, wrong len, minutes >= 1440
    let mut sdt = [0u8; 4];
    sdt[0..2].copy_from_slice(&90u16.to_le_bytes()); // 01:30
    sdt[2..4].copy_from_slice(&25_567u16.to_le_bytes()); // 1970-01-01
    assert_eq!(
        decode_smalldatetime_us(&sdt, "sdt").expect("sdt"),
        90 * 60_000_000
    );
    assert!(decode_smalldatetime_us(&[0; 3], "sdt").is_err());
    sdt[0..2].copy_from_slice(&1440u16.to_le_bytes());
    assert!(decode_smalldatetime_us(&sdt, "sdt").is_err());

    // datetime2_us (scales 0, 3, 6) + error paths
    let mut dt2_0 = [0u8; 6];
    dt2_0[0..3].copy_from_slice(&10u32.to_le_bytes()[..3]); // 10s
    dt2_0[3..6].copy_from_slice(&719_162u32.to_le_bytes()[..3]); // 1970-01-01
    assert_eq!(
        decode_datetime2_us(&dt2_0, 0, "dt2").expect("dt2(0)"),
        10_000_000
    );
    let mut dt2_6 = [0u8; 8];
    dt2_6[0..5].copy_from_slice(&1_234_567u64.to_le_bytes()[..5]);
    dt2_6[5..8].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
    assert_eq!(
        decode_datetime2_us(&dt2_6, 6, "dt2").expect("dt2(6)"),
        1_234_567
    );
    assert!(decode_datetime2_us(&dt2_6, 7, "dt2").is_err()); // scale > 6
    assert!(decode_datetime2_us(&[0; 5], 0, "dt2").is_err()); // wrong len
    // time >= 24h
    dt2_0[0..3].copy_from_slice(&86_400u32.to_le_bytes()[..3]);
    assert!(decode_datetime2_us(&dt2_0, 0, "dt2").is_err());
    // date > 9999-12-31
    dt2_0[0..3].copy_from_slice(&0u32.to_le_bytes()[..3]);
    dt2_0[3..6].copy_from_slice(&3_652_059u32.to_le_bytes()[..3]);
    assert!(decode_datetime2_us(&dt2_0, 0, "dt2").is_err());

    // datetime2_ns (scale 7) + error paths
    let mut dt2_7 = [0u8; 8];
    dt2_7[0..5].copy_from_slice(&123u64.to_le_bytes()[..5]); // 12300 ns
    dt2_7[5..8].copy_from_slice(&719_162u32.to_le_bytes()[..3]); // 1970-01-01
    assert_eq!(decode_datetime2_ns(&dt2_7, "dt27").expect("dt2(7)"), 12_300);
    assert!(decode_datetime2_ns(&[0; 7], "dt27").is_err()); // wrong len
    // time >= 24h
    let oob_ticks = 864_000_000_000u64.to_le_bytes();
    dt2_7[0..5].copy_from_slice(&oob_ticks[..5]);
    assert!(decode_datetime2_ns(&dt2_7, "dt27").is_err());
    // date > 9999-12-31
    dt2_7[0..5].copy_from_slice(&[0; 5]);
    dt2_7[5..8].copy_from_slice(&3_652_059u32.to_le_bytes()[..3]);
    assert!(decode_datetime2_ns(&dt2_7, "dt27").is_err());
    // date 0001-01-01 overflows i64 nanoseconds
    dt2_7[5..8].copy_from_slice(&[0, 0, 0]);
    assert!(decode_datetime2_ns(&dt2_7, "dt27").is_err());
}

#[test]
fn arrow_builder_decodes_all_24_types_uncompressed_and_null_row() {
    let cols = vec![
        make_col(
            "c_bit",
            1,
            104,
            "bit",
            LogicalType::Boolean,
            1,
            0,
            4,
            1,
            0,
            0,
        ),
        make_col(
            "c_tiny",
            2,
            48,
            "tinyint",
            LogicalType::UInt8,
            1,
            0,
            5,
            2,
            0,
            1,
        ),
        make_col(
            "c_small",
            3,
            52,
            "smallint",
            LogicalType::Int16,
            2,
            0,
            6,
            3,
            0,
            2,
        ),
        make_col("c_int", 4, 56, "int", LogicalType::Int32, 4, 0, 8, 4, 0, 3),
        make_col(
            "c_big",
            5,
            127,
            "bigint",
            LogicalType::Int64,
            8,
            0,
            12,
            5,
            0,
            4,
        ),
        make_col(
            "c_real",
            6,
            59,
            "real",
            LogicalType::Float32,
            4,
            0,
            20,
            6,
            0,
            5,
        ),
        make_col(
            "c_float",
            7,
            62,
            "float",
            LogicalType::Float64,
            8,
            0,
            24,
            7,
            0,
            6,
        ),
        make_col(
            "c_dec",
            8,
            106,
            "decimal",
            LogicalType::Decimal {
                precision: 18,
                scale: 2,
            },
            9,
            2,
            32,
            8,
            0,
            7,
        ),
        make_col(
            "c_num",
            9,
            108,
            "numeric",
            LogicalType::Decimal {
                precision: 9,
                scale: 2,
            },
            5,
            2,
            41,
            9,
            0,
            8,
        ),
        make_col(
            "c_money",
            10,
            60,
            "money",
            LogicalType::Decimal {
                precision: 19,
                scale: 4,
            },
            8,
            4,
            46,
            10,
            0,
            9,
        ),
        make_col(
            "c_smoney",
            11,
            122,
            "smallmoney",
            LogicalType::Decimal {
                precision: 10,
                scale: 4,
            },
            4,
            4,
            54,
            11,
            0,
            10,
        ),
        make_col(
            "c_char",
            12,
            175,
            "char",
            LogicalType::Utf8,
            4,
            0,
            58,
            12,
            0,
            11,
        ),
        make_col(
            "c_nchar",
            13,
            239,
            "nchar",
            LogicalType::Utf8,
            4,
            0,
            62,
            13,
            0,
            12,
        ),
        make_col(
            "c_fbin",
            14,
            173,
            "binary",
            LogicalType::FixedSizeBinary(3),
            3,
            0,
            66,
            14,
            0,
            13,
        ),
        make_col(
            "c_bin",
            15,
            173,
            "binary",
            LogicalType::Binary,
            2,
            0,
            69,
            15,
            0,
            14,
        ),
        make_col(
            "c_uuid",
            16,
            36,
            "uniqueidentifier",
            LogicalType::Uuid,
            16,
            0,
            71,
            16,
            0,
            15,
        ),
        make_col(
            "c_date",
            17,
            40,
            "date",
            LogicalType::Date32,
            3,
            0,
            87,
            17,
            0,
            16,
        ),
        make_col(
            "c_time",
            18,
            41,
            "time",
            LogicalType::Time64Nanosecond,
            4,
            3,
            90,
            18,
            0,
            17,
        ),
        make_col(
            "c_dt",
            19,
            61,
            "datetime",
            LogicalType::TimestampMicrosecond,
            8,
            0,
            94,
            19,
            0,
            18,
        ),
        make_col(
            "c_sdt",
            20,
            58,
            "smalldatetime",
            LogicalType::TimestampMicrosecond,
            4,
            0,
            102,
            20,
            0,
            19,
        ),
        make_col(
            "c_dt2_us",
            21,
            42,
            "datetime2",
            LogicalType::TimestampMicrosecond,
            8,
            6,
            106,
            21,
            0,
            20,
        ),
        make_col(
            "c_dt2_ns",
            22,
            42,
            "datetime2",
            LogicalType::TimestampNanosecond,
            8,
            7,
            114,
            22,
            0,
            21,
        ),
        make_col(
            "c_vchar",
            23,
            167,
            "varchar",
            LogicalType::Utf8,
            100,
            0,
            -1,
            23,
            0,
            22,
        ),
        make_col(
            "c_nvchar",
            24,
            231,
            "nvarchar",
            LogicalType::Utf8,
            100,
            0,
            -2,
            24,
            0,
            23,
        ),
        make_col(
            "c_vbin",
            25,
            165,
            "varbinary",
            LogicalType::Binary,
            100,
            0,
            -3,
            25,
            0,
            24,
        ),
    ];

    let schema = Arc::new(Schema::new(vec![
        Field::new("c_bit", DataType::Boolean, true),
        Field::new("c_tiny", DataType::UInt8, true),
        Field::new("c_small", DataType::Int16, true),
        Field::new("c_int", DataType::Int32, true),
        Field::new("c_big", DataType::Int64, true),
        Field::new("c_real", DataType::Float32, true),
        Field::new("c_float", DataType::Float64, true),
        Field::new("c_dec", DataType::Decimal128(18, 2), true),
        Field::new("c_num", DataType::Decimal128(9, 2), true),
        Field::new("c_money", DataType::Decimal128(19, 4), true),
        Field::new("c_smoney", DataType::Decimal128(10, 4), true),
        Field::new("c_char", DataType::Utf8, true),
        Field::new("c_nchar", DataType::Utf8, true),
        Field::new("c_fbin", DataType::FixedSizeBinary(3), true),
        Field::new("c_bin", DataType::Binary, true),
        Field::new("c_uuid", DataType::FixedSizeBinary(16), true),
        Field::new("c_date", DataType::Date32, true),
        Field::new("c_time", DataType::Time64(TimeUnit::Nanosecond), true),
        Field::new(
            "c_dt",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "c_sdt",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "c_dt2_us",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "c_dt2_ns",
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            true,
        ),
        Field::new("c_vchar", DataType::Utf8, true),
        Field::new("c_nvchar", DataType::Utf8, true),
        Field::new("c_vbin", DataType::Binary, true),
    ]));

    let mut rec = vec![0u8; 122];
    rec[0] = 0x30;
    rec[2..4].copy_from_slice(&122u16.to_le_bytes());
    rec[4] = 0x01;
    rec[5] = 77;
    rec[6..8].copy_from_slice(&(-321i16).to_le_bytes());
    rec[8..12].copy_from_slice(&42_000i32.to_le_bytes());
    rec[12..20].copy_from_slice(&9_000_000_000i64.to_le_bytes());
    rec[20..24].copy_from_slice(&1.25f32.to_le_bytes());
    rec[24..32].copy_from_slice(&(-9.5f64).to_le_bytes());
    rec[32] = 1;
    rec[33..41].copy_from_slice(&12_345u64.to_le_bytes());
    rec[41] = 0;
    rec[42..46].copy_from_slice(&500u32.to_le_bytes());
    rec[46..54].copy_from_slice(&100_000i64.to_le_bytes());
    rec[54..58].copy_from_slice(&(-25_000i32).to_le_bytes());
    rec[58..62].copy_from_slice(b"AB  ");
    rec[62..66].copy_from_slice(&[b'X', 0, b' ', 0]);
    rec[66..69].copy_from_slice(&[0xDE, 0xAD, 0xBE]);
    rec[69..71].copy_from_slice(&[0xCA, 0xFE]);
    rec[71..87].copy_from_slice(&[
        0x04, 0x03, 0x02, 0x01, 0x06, 0x05, 0x08, 0x07, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F,
        0x10,
    ]);
    rec[87..90].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
    rec[90..94].copy_from_slice(&2_000u32.to_le_bytes());
    rec[94..98].copy_from_slice(&300i32.to_le_bytes());
    rec[98..102].copy_from_slice(&25_567i32.to_le_bytes());
    rec[102..104].copy_from_slice(&5u16.to_le_bytes());
    rec[104..106].copy_from_slice(&25_567u16.to_le_bytes());
    rec[106..111].copy_from_slice(&500u64.to_le_bytes()[..5]);
    rec[111..114].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
    rec[114..119].copy_from_slice(&7u64.to_le_bytes()[..5]);
    rec[119..122].copy_from_slice(&719_162u32.to_le_bytes()[..3]);

    rec.extend_from_slice(&25u16.to_le_bytes());
    rec.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
    let v1 = b"hi";
    let v2: Vec<u8> = "ok".encode_utf16().flat_map(u16::to_le_bytes).collect();
    let v3 = [1u8, 2, 3, 4];
    rec.extend_from_slice(&3u16.to_le_bytes());
    let data_start = rec.len() + 6;
    let e1 = u16::try_from(data_start + v1.len()).expect("e1");
    let e2 = u16::try_from(usize::from(e1) + v2.len()).expect("e2");
    let e3 = u16::try_from(usize::from(e2) + v3.len()).expect("e3");
    rec.extend_from_slice(&e1.to_le_bytes());
    rec.extend_from_slice(&e2.to_le_bytes());
    rec.extend_from_slice(&e3.to_le_bytes());
    rec.extend_from_slice(v1);
    rec.extend_from_slice(&v2);
    rec.extend_from_slice(&v3);

    let mut null_rec = vec![0u8; 122];
    null_rec[0] = 0x10;
    null_rec[2..4].copy_from_slice(&122u16.to_le_bytes());
    null_rec.extend_from_slice(&25u16.to_le_bytes());
    null_rec.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF]);

    let mut builder = ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("builder");
    assert_eq!(builder.row_count(), 0);
    assert_eq!(builder.estimated_bytes(), 0);

    let parsed1 = parse_record(&rec, 1, 10, 0).expect("parse1");
    let parsed2 = parse_record(&null_rec, 1, 10, 1).expect("parse2");
    builder.append_record(&parsed1).expect("append1");
    builder.append_record(&parsed2).expect("append2");
    assert_eq!(builder.row_count(), 2);
    assert!(builder.estimated_bytes() > 0);

    let batch = builder.finish_batch().expect("finish");
    assert_eq!(builder.row_count(), 0);
    assert_eq!(builder.estimated_bytes(), 0);
    assert_eq!(batch.num_rows(), 2);
    assert!(batch.column(0).as_boolean().value(0));
    assert_eq!(batch.column(1).as_primitive::<UInt8Type>().value(0), 77);
    assert_eq!(batch.column(2).as_primitive::<Int16Type>().value(0), -321);
    assert_eq!(batch.column(3).as_primitive::<Int32Type>().value(0), 42_000);
    assert_eq!(
        batch.column(4).as_primitive::<Int64Type>().value(0),
        9_000_000_000
    );
    assert!((batch.column(5).as_primitive::<Float32Type>().value(0) - 1.25).abs() < f32::EPSILON);
    assert!((batch.column(6).as_primitive::<Float64Type>().value(0) + 9.5).abs() < f64::EPSILON);
    assert_eq!(
        batch.column(7).as_primitive::<Decimal128Type>().value(0),
        12_345
    );
    assert_eq!(
        batch.column(8).as_primitive::<Decimal128Type>().value(0),
        -500
    );
    assert_eq!(
        batch.column(9).as_primitive::<Decimal128Type>().value(0),
        100_000
    );
    assert_eq!(
        batch.column(10).as_primitive::<Decimal128Type>().value(0),
        -25_000
    );
    assert_eq!(batch.column(11).as_string::<i32>().value(0), "AB  ");
    assert_eq!(batch.column(12).as_string::<i32>().value(0), "X ");
    assert_eq!(
        batch.column(13).as_fixed_size_binary().value(0),
        &[0xDE, 0xAD, 0xBE]
    );
    assert_eq!(batch.column(14).as_binary::<i32>().value(0), &[0xCA, 0xFE]);
    assert_eq!(
        batch.column(15).as_fixed_size_binary().value(0)[0..4],
        [1, 2, 3, 4]
    );
    assert_eq!(batch.column(16).as_primitive::<Date32Type>().value(0), 0);
    assert_eq!(
        batch
            .column(17)
            .as_primitive::<Time64NanosecondType>()
            .value(0),
        2_000_000_000
    );
    assert_eq!(
        batch
            .column(18)
            .as_primitive::<TimestampMicrosecondType>()
            .value(0),
        1_000_000
    );
    assert_eq!(
        batch
            .column(19)
            .as_primitive::<TimestampMicrosecondType>()
            .value(0),
        5 * 60_000_000
    );
    assert_eq!(
        batch
            .column(20)
            .as_primitive::<TimestampMicrosecondType>()
            .value(0),
        500
    );
    assert_eq!(
        batch
            .column(21)
            .as_primitive::<TimestampNanosecondType>()
            .value(0),
        700
    );
    assert_eq!(batch.column(22).as_string::<i32>().value(0), "hi");
    assert_eq!(batch.column(23).as_string::<i32>().value(0), "ok");
    assert_eq!(batch.column(24).as_binary::<i32>().value(0), &[1, 2, 3, 4]);

    for c in 0..25 {
        assert!(
            batch.column(c).is_null(1),
            "col {c} should be null on row 1"
        );
    }
}

#[test]
fn arrow_builder_decodes_all_24_types_in_cd_and_page_cd_modes() {
    let cols = vec![
        make_col(
            "c_bit",
            1,
            104,
            "bit",
            LogicalType::Boolean,
            1,
            0,
            4,
            1,
            0,
            0,
        ),
        make_col(
            "c_bit_short",
            2,
            104,
            "bit",
            LogicalType::Boolean,
            1,
            0,
            5,
            2,
            0,
            1,
        ),
        make_col(
            "c_tiny",
            3,
            48,
            "tinyint",
            LogicalType::UInt8,
            1,
            0,
            6,
            3,
            0,
            2,
        ),
        make_col(
            "c_small",
            4,
            52,
            "smallint",
            LogicalType::Int16,
            2,
            0,
            7,
            4,
            0,
            3,
        ),
        make_col("c_int", 5, 56, "int", LogicalType::Int32, 4, 0, 9, 5, 0, 4),
        make_col(
            "c_big",
            6,
            127,
            "bigint",
            LogicalType::Int64,
            8,
            0,
            13,
            6,
            0,
            5,
        ),
        make_col(
            "c_real",
            7,
            59,
            "real",
            LogicalType::Float32,
            4,
            0,
            21,
            7,
            0,
            6,
        ),
        make_col(
            "c_float",
            8,
            62,
            "float",
            LogicalType::Float64,
            8,
            0,
            25,
            8,
            0,
            7,
        ),
        make_col(
            "c_dec",
            9,
            106,
            "decimal",
            LogicalType::Decimal {
                precision: 18,
                scale: 2,
            },
            9,
            2,
            33,
            9,
            0,
            8,
        ),
        make_col(
            "c_money",
            10,
            60,
            "money",
            LogicalType::Decimal {
                precision: 19,
                scale: 4,
            },
            8,
            4,
            42,
            10,
            0,
            9,
        ),
        make_col(
            "c_smoney",
            11,
            122,
            "smallmoney",
            LogicalType::Decimal {
                precision: 10,
                scale: 4,
            },
            4,
            4,
            50,
            11,
            0,
            10,
        ),
        make_col(
            "c_char",
            12,
            175,
            "char",
            LogicalType::Utf8,
            4,
            0,
            54,
            12,
            0,
            11,
        ),
        make_col(
            "c_vchar",
            13,
            167,
            "varchar",
            LogicalType::Utf8,
            100,
            0,
            -1,
            13,
            0,
            12,
        ),
        make_col(
            "c_nchar",
            14,
            239,
            "nchar",
            LogicalType::Utf8,
            4,
            0,
            58,
            14,
            0,
            13,
        ),
        make_col(
            "c_nvchar",
            15,
            231,
            "nvarchar",
            LogicalType::Utf8,
            100,
            0,
            -2,
            15,
            0,
            14,
        ),
        make_col(
            "c_fbin_pad",
            16,
            173,
            "binary",
            LogicalType::FixedSizeBinary(3),
            3,
            0,
            62,
            16,
            0,
            15,
        ),
        make_col(
            "c_fbin_nopad",
            17,
            173,
            "binary",
            LogicalType::FixedSizeBinary(2),
            -1,
            0,
            65,
            17,
            0,
            16,
        ),
        make_col(
            "c_bin_pad",
            18,
            173,
            "binary",
            LogicalType::Binary,
            3,
            0,
            67,
            18,
            0,
            17,
        ),
        make_col(
            "c_bin_nopad",
            19,
            173,
            "binary",
            LogicalType::Binary,
            -1,
            0,
            70,
            19,
            0,
            18,
        ),
        make_col(
            "c_uuid",
            20,
            36,
            "uniqueidentifier",
            LogicalType::Uuid,
            16,
            0,
            72,
            20,
            0,
            19,
        ),
        make_col(
            "c_date",
            21,
            40,
            "date",
            LogicalType::Date32,
            3,
            0,
            88,
            21,
            0,
            20,
        ),
        make_col(
            "c_time",
            22,
            41,
            "time",
            LogicalType::Time64Nanosecond,
            4,
            3,
            91,
            22,
            0,
            21,
        ),
        make_col(
            "c_dt",
            23,
            61,
            "datetime",
            LogicalType::TimestampMicrosecond,
            8,
            0,
            95,
            23,
            0,
            22,
        ),
        make_col(
            "c_sdt",
            24,
            58,
            "smalldatetime",
            LogicalType::TimestampMicrosecond,
            4,
            0,
            103,
            24,
            0,
            23,
        ),
        make_col(
            "c_dt2_us",
            25,
            42,
            "datetime2",
            LogicalType::TimestampMicrosecond,
            8,
            6,
            107,
            25,
            0,
            24,
        ),
        make_col(
            "c_dt2_ns",
            26,
            42,
            "datetime2",
            LogicalType::TimestampNanosecond,
            8,
            7,
            115,
            26,
            0,
            25,
        ),
    ];

    let schema = Arc::new(Schema::new(vec![
        Field::new("c_bit", DataType::Boolean, true),
        Field::new("c_bit_short", DataType::Boolean, true),
        Field::new("c_tiny", DataType::UInt8, true),
        Field::new("c_small", DataType::Int16, true),
        Field::new("c_int", DataType::Int32, true),
        Field::new("c_big", DataType::Int64, true),
        Field::new("c_real", DataType::Float32, true),
        Field::new("c_float", DataType::Float64, true),
        Field::new("c_dec", DataType::Decimal128(18, 2), true),
        Field::new("c_money", DataType::Decimal128(19, 4), true),
        Field::new("c_smoney", DataType::Decimal128(10, 4), true),
        Field::new("c_char", DataType::Utf8, true),
        Field::new("c_vchar", DataType::Utf8, true),
        Field::new("c_nchar", DataType::Utf8, true),
        Field::new("c_nvchar", DataType::Utf8, true),
        Field::new("c_fbin_pad", DataType::FixedSizeBinary(3), true),
        Field::new("c_fbin_nopad", DataType::FixedSizeBinary(2), true),
        Field::new("c_bin_pad", DataType::Binary, true),
        Field::new("c_bin_nopad", DataType::Binary, true),
        Field::new("c_uuid", DataType::FixedSizeBinary(16), true),
        Field::new("c_date", DataType::Date32, true),
        Field::new("c_time", DataType::Time64(TimeUnit::Nanosecond), true),
        Field::new(
            "c_dt",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "c_sdt",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "c_dt2_us",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "c_dt2_ns",
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            true,
        ),
    ]));

    let (lob_page, lob_ptr) = build_lob_page_and_pointer(1, 710, b"cd-lob-text");
    let lob_store = LobPageStore::from_pages(&[&lob_page]).expect("lob store");

    // Note: bit_columns[0] = true (uses nibble 0x2 for true), bit_columns[1] = false so col 1
    // arrives as Short(&[1]) to exercise the `append_cd_value(Bit, Boolean)` path!
    let mut bit_cols = vec![false; cols.len()];
    bit_cols[0] = true;

    // CD descriptors:
    //  0x0 = Null, 0x1 = ShortZero, 0x2..=0x9 = ShortLen(n-1), 0xA = Long
    let descriptors = vec![
        0x2, // 0: bit true (is_bit=true -> 0 short bytes)
        0x2, // 1: bit via Short(1B)
        0x2, // 2: tinyint (1B)
        0x1, // 3: smallint ZeroOrEmpty
        0x2, // 4: int (1B -> 0x85 -> +5)
        0x1, // 5: bigint ZeroOrEmpty
        0x5, // 6: real (4B)
        0x9, // 7: float (8B)
        0x1, // 8: decimal ZeroOrEmpty
        0x1, // 9: money ZeroOrEmpty
        0x1, // 10: smallmoney ZeroOrEmpty
        0x3, // 11: char(4) short 2B -> "Hi  "
        0xA, // 12: varchar complex long -> "cd-lob-text"
        0x3, // 13: nchar(2) short 2B -> "Z "
        0xA, // 14: nvarchar non-complex long -> "hello world"
        0x2, // 15: fbin_pad short 1B -> [0xAA, 0, 0]
        0x3, // 16: fbin_nopad short 2B -> [0x01, 0x02]
        0x2, // 17: bin_pad short 1B -> [0xBB, 0, 0]
        0x3, // 18: bin_nopad short 2B -> [0xCC, 0xDD]
        0xA, // 19: uuid long 16B
        0x1, // 20: date ZeroOrEmpty
        0x1, // 21: time(3) ZeroOrEmpty
        0x1, // 22: datetime ZeroOrEmpty
        0x1, // 23: smalldatetime ZeroOrEmpty
        0x1, // 24: datetime2(6) ZeroOrEmpty
        0x9, // 25: datetime2(7) 8B
    ];
    let mut short = Vec::new();
    short.push(1u8); // c_bit_short
    short.push(9u8); // c_tiny
    short.push(0x85u8); // c_int = +5
    short.extend_from_slice(&2.0f32.to_le_bytes()); // c_real
    short.extend_from_slice(&4.0f64.to_le_bytes()); // c_float
    short.extend_from_slice(b"Hi"); // c_char
    short.extend_from_slice(&[b'Z', 0]); // c_nchar
    short.push(0xAA); // c_fbin_pad
    short.extend_from_slice(&[0x01, 0x02]); // c_fbin_nopad
    short.push(0xBB); // c_bin_pad
    short.extend_from_slice(&[0xCC, 0xDD]); // c_bin_nopad
    let mut dt2_7 = [0u8; 8];
    dt2_7[0..5].copy_from_slice(&1u64.to_le_bytes()[..5]);
    dt2_7[5..8].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
    short.extend_from_slice(&dt2_7);

    let nv_long: Vec<u8> = "hello world"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let uuid_raw = [
        0x04, 0x03, 0x02, 0x01, 0x06, 0x05, 0x08, 0x07, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F,
        0x10,
    ];

    let cd_raw = build_cd_record(
        0,
        &descriptors,
        &short,
        &[(&lob_ptr, true), (&nv_long, false), (&uuid_raw, false)],
    );
    let mut row_scratch = CdRecordScratch::new();
    let parsed_cd = parse_cd_record_into(&cd_raw, &bit_cols, 1, 20, 0, None, &mut row_scratch)
        .expect("parse cd");

    let mut builder = ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("builder");
    let budget = ByteBudget::new(8192).expect("budget");
    builder
        .append_cd_record_ref_with_lob(
            parsed_cd,
            Some(&lob_store),
            DEFAULT_MAX_LOB_BYTES,
            Some(&budget),
        )
        .expect("append cd");

    let ci_raw = build_empty_dict_ci();
    let mut anchor_scratch = CdRecordScratch::new();
    let ci = PageCompressionInfoRef::parse_ci_bytes_into(
        &ci_raw,
        &bit_cols,
        1,
        20,
        None,
        &mut anchor_scratch,
    )
    .expect("ci");
    let parsed_page_cd =
        parse_cd_record_page_into(&cd_raw, &bit_cols, 1, 20, 1, None, &mut row_scratch)
            .expect("page cd");
    builder
        .append_page_cd_record_ref_with_lob(
            parsed_page_cd,
            ci,
            Some(&lob_store),
            DEFAULT_MAX_LOB_BYTES,
            Some(&budget),
        )
        .expect("append page cd");

    let null_descs = vec![0x0u8; cols.len()];
    let null_cd_raw = build_cd_record(0, &null_descs, &[], &[]);
    let parsed_null_page_cd =
        parse_cd_record_page_into(&null_cd_raw, &bit_cols, 1, 20, 2, None, &mut row_scratch)
            .expect("null page cd");
    builder
        .append_page_cd_record_ref_with_lob(
            parsed_null_page_cd,
            ci,
            Some(&lob_store),
            DEFAULT_MAX_LOB_BYTES,
            None,
        )
        .expect("append null page cd");

    let batch = builder.finish_batch().expect("finish");
    assert_eq!(batch.num_rows(), 3);
    assert!(batch.column(0).as_boolean().value(0));
    assert!(batch.column(1).as_boolean().value(0));
    assert_eq!(batch.column(2).as_primitive::<UInt8Type>().value(0), 9);
    assert_eq!(batch.column(4).as_primitive::<Int32Type>().value(0), 5);
    assert_eq!(batch.column(11).as_string::<i32>().value(0), "Hi  ");
    assert_eq!(batch.column(12).as_string::<i32>().value(0), "cd-lob-text");
    assert_eq!(batch.column(13).as_string::<i32>().value(0), "Z ");
    assert_eq!(batch.column(14).as_string::<i32>().value(0), "hello world");
    assert_eq!(
        batch.column(15).as_fixed_size_binary().value(0),
        &[0xAA, 0, 0]
    );
    assert_eq!(
        batch.column(16).as_fixed_size_binary().value(0),
        &[0x01, 0x02]
    );
    assert_eq!(batch.column(17).as_binary::<i32>().value(0), &[0xBB, 0, 0]);
    assert_eq!(batch.column(18).as_binary::<i32>().value(0), &[0xCC, 0xDD]);
    assert_eq!(
        batch
            .column(25)
            .as_primitive::<TimestampNanosecondType>()
            .value(0),
        100
    );
    assert_eq!(batch.column(12).as_string::<i32>().value(1), "cd-lob-text");
    assert!(batch.column(0).is_null(2));
}

#[test]
fn arrow_builder_error_branches_are_strict_and_typed() {
    let empty_schema = Arc::new(Schema::empty());
    let no_bits: &[bool] = &[false];
    let one_bit: &[bool] = &[true];

    // 1. Unsupported SQL type
    let bad_sql = make_col("x", 1, 99, "xml", LogicalType::Utf8, -1, 0, -1, 1, 0, 0);
    assert!(matches!(
        ProjectedBatchBuilder::new(Arc::clone(&empty_schema), &[bad_sql]),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // 2. datetime2 with unexpected LogicalType
    let bad_dt2 = make_col(
        "x",
        1,
        42,
        "datetime2",
        LogicalType::Date32,
        8,
        6,
        4,
        1,
        0,
        0,
    );
    assert!(matches!(
        ProjectedBatchBuilder::new(Arc::clone(&empty_schema), &[bad_dt2]),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // 3. LogicalType with no Arrow builder (Int8)
    let bad_logical = make_col("x", 1, 56, "int", LogicalType::Int8, 4, 0, 4, 1, 0, 0);
    assert!(matches!(
        ProjectedBatchBuilder::new(Arc::clone(&empty_schema), &[bad_logical]),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // 4. Mismatched encoding vs builder in uncompressed and CD paths
    let mismatch_col = make_col("x", 1, 56, "int", LogicalType::Utf8, 4, 0, 4, 1, 0, 0);
    let schema_str = Arc::new(Schema::new(vec![Field::new("x", DataType::Utf8, true)]));
    let mut b_mis =
        ProjectedBatchBuilder::new(Arc::clone(&schema_str), std::slice::from_ref(&mismatch_col))
            .expect("builder allows construction before append");
    let mut raw_rec = vec![0x10, 0x00, 0x08, 0x00, 1, 0, 0, 0, 1, 0, 0];
    let parsed_uncomp = parse_record(&raw_rec, 1, 1, 0).expect("rec");
    assert!(matches!(
        b_mis.append_record(&parsed_uncomp),
        Err(BakError::Core(_))
    ));
    let mut row_scratch = CdRecordScratch::new();
    let mut anchor_scratch = CdRecordScratch::new();
    let mut anchor_bit_scratch = CdRecordScratch::new();

    let cd_short = build_cd_record(0, &[0x2], &[0x81], &[]);
    let parsed_cd_short =
        parse_cd_record_into(&cd_short, no_bits, 1, 1, 0, None, &mut row_scratch).expect("cd");
    assert!(matches!(
        b_mis.append_cd_record_ref_with_lob(parsed_cd_short, None, DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::Core(_))
    ));

    // 5. Fixed column with negative max_length
    let neg_len_col = make_col("x", 1, 56, "int", LogicalType::Int32, -4, 0, 4, 1, 0, 0);
    let schema_i32 = Arc::new(Schema::new(vec![Field::new("x", DataType::Int32, true)]));
    let mut b_neg = ProjectedBatchBuilder::new(Arc::clone(&schema_i32), &[neg_len_col]).expect("b");
    assert!(matches!(
        b_neg.append_record(&parsed_uncomp),
        Err(BakError::InvalidValue { .. })
    ));

    // 6. Complex column without LobPageStore (uncompressed, CD, PAGE CD)
    let (_, lob_ptr) = build_lob_page_and_pointer(1, 720, b"hi");
    let vcol = make_col(
        "v",
        1,
        167,
        "varchar",
        LogicalType::Utf8,
        100,
        0,
        -1,
        1,
        0,
        0,
    );
    raw_rec.clear();
    raw_rec.extend_from_slice(&[0x30, 0x00, 0x04, 0x00, 1, 0, 0, 1, 0]);
    let end = u16::try_from(raw_rec.len() + 2 + lob_ptr.len()).expect("u16") | 0x8000;
    raw_rec.extend_from_slice(&end.to_le_bytes());
    raw_rec.extend_from_slice(&lob_ptr);
    let parsed_cplx = parse_record(&raw_rec, 1, 1, 0).expect("cplx");
    let mut b_v = ProjectedBatchBuilder::new(Arc::clone(&schema_str), std::slice::from_ref(&vcol))
        .expect("bv");
    assert!(matches!(
        b_v.append_record(&parsed_cplx),
        Err(BakError::UnsupportedFeature { .. })
    ));

    let cd_cplx = build_cd_record(0, &[0xA], &[], &[(&lob_ptr, true)]);
    let parsed_cd_cplx =
        parse_cd_record_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch).expect("cd cplx");
    assert!(matches!(
        b_v.append_cd_record_ref_with_lob(parsed_cd_cplx, None, DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::UnsupportedFeature { .. })
    ));

    let ci_raw = build_empty_dict_ci();
    let ci = PageCompressionInfoRef::parse_ci_bytes_into(
        &ci_raw,
        no_bits,
        1,
        1,
        None,
        &mut anchor_scratch,
    )
    .expect("ci");
    let parsed_page_cplx =
        parse_cd_record_page_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch)
            .expect("page cplx");
    assert!(matches!(
        b_v.append_page_cd_record_ref_with_lob(
            parsed_page_cplx,
            ci,
            None,
            DEFAULT_MAX_LOB_BYTES,
            None
        ),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // 7. CD Bit value on non-bit builder (CD and PAGE CD)
    let cd_bit = build_cd_record(0, &[0x2], &[], &[]);
    let parsed_cd_bit =
        parse_cd_record_into(&cd_bit, one_bit, 1, 1, 0, None, &mut row_scratch).expect("cd bit");
    assert!(matches!(
        b_v.append_cd_record_ref_with_lob(parsed_cd_bit, None, DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidValue { .. })
    ));
    let ci_bit = PageCompressionInfoRef::parse_ci_bytes_into(
        &ci_raw,
        one_bit,
        1,
        1,
        None,
        &mut anchor_bit_scratch,
    )
    .expect("ci bit");
    let parsed_page_bit =
        parse_cd_record_page_into(&cd_bit, one_bit, 1, 1, 0, None, &mut row_scratch)
            .expect("page bit");
    assert!(matches!(
        b_v.append_page_cd_record_ref_with_lob(
            parsed_page_bit,
            ci_bit,
            None,
            DEFAULT_MAX_LOB_BYTES,
            None
        ),
        Err(BakError::InvalidValue { .. })
    ));

    // 8. CD Long column & PAGE CD Complex column on bit column, and CD bit payload > 1 byte
    let bit_col = make_col("b", 1, 104, "bit", LogicalType::Boolean, 1, 0, 4, 1, 0, 0);
    let schema_bit = Arc::new(Schema::new(vec![Field::new("b", DataType::Boolean, true)]));
    let mut b_bit = ProjectedBatchBuilder::new(schema_bit, &[bit_col]).expect("b_bit");
    let parsed_cd_cplx =
        parse_cd_record_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch).expect("cd cplx");
    assert!(matches!(
        b_bit.append_cd_record_ref_with_lob(parsed_cd_cplx, None, DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidValue { .. })
    ));
    let parsed_page_cplx =
        parse_cd_record_page_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch)
            .expect("page cplx");
    assert!(matches!(
        b_bit.append_page_cd_record_ref_with_lob(
            parsed_page_cplx,
            ci,
            None,
            DEFAULT_MAX_LOB_BYTES,
            None
        ),
        Err(BakError::InvalidValue { .. })
    ));
    let cd_bit_2b = build_cd_record(0, &[0x3], &[0x01, 0x02], &[]);
    let parsed_cd_bit_2b =
        parse_cd_record_into(&cd_bit_2b, no_bits, 1, 1, 0, None, &mut row_scratch)
            .expect("cd bit 2b");
    assert!(matches!(
        b_bit.append_cd_record_ref_with_lob(parsed_cd_bit_2b, None, DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidValue { .. })
    ));

    // 9. CD PageSymbol (0xB) without PAGE CI context
    let cd_sym = build_cd_record(0, &[0xB], &[], &[(&[0x80], false)]);
    let parsed_cd_sym =
        parse_cd_record_page_into(&cd_sym, no_bits, 1, 1, 0, None, &mut row_scratch)
            .expect("cd sym");
    assert!(matches!(
        b_v.append_cd_record_ref_with_lob(parsed_cd_sym, None, DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // 10. Invalid Decimal128 precision/scale during finish_batch
    let bad_dec = make_col(
        "d",
        1,
        106,
        "decimal",
        LogicalType::Decimal {
            precision: 99,
            scale: 2,
        },
        9,
        2,
        4,
        1,
        0,
        0,
    );
    let schema_dec = Arc::new(Schema::new(vec![Field::new(
        "d",
        DataType::Decimal128(18, 2),
        true,
    )]));
    let mut b_dec = ProjectedBatchBuilder::new(schema_dec, &[bad_dec]).expect("b_dec");
    assert!(matches!(b_dec.finish_batch(), Err(BakError::Core(_))));
}
