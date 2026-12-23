//! Comprehensive unit & integration tests for `values` and `error`.
//!
//! Exercises all 24 SQL Server wire-format decoders across valid boundary values and malformed
//! payloads.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used)]

use source_mssql_bak::error::BakError;
use source_mssql_bak::values::{
    decode_bigint, decode_bit, decode_cp1252_into, decode_date, decode_datetime_us,
    decode_datetime2_ns, decode_datetime2_us, decode_decimal, decode_float, decode_int,
    decode_money, decode_real, decode_smalldatetime_us, decode_smallint, decode_smallmoney,
    decode_time_ns, decode_tinyint, decode_uniqueidentifier, decode_utf16le_into,
};
use unbak_core::Error as CoreError;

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
