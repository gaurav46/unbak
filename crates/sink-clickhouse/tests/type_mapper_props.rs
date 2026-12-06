//! Property tests for [`ClickHouseTypeMapper`], SQL identifier validation, LEB128 varint
//! encoding, and ClickHouse `UUID` wire-format transposition.

#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use proptest::prelude::*;
use sink_clickhouse::{
    ClickHouseTypeMapper, MAX_IDENT_LEN, encode_uuid_clickhouse, leb128_u64_len, quote_ident,
    validate_ident, write_leb128_u64,
};
use unbak_types::{LogicalType, TypeMapper};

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
        (1u8..=38u8).prop_flat_map(|p| {
            let max_s = i8::try_from(p).expect("p <= 38 fits i8");
            (0i8..=max_s).prop_map(move |s| LogicalType::Decimal {
                precision: p,
                scale: s,
            })
        }),
        Just(LogicalType::Utf8),
        Just(LogicalType::LargeUtf8),
        Just(LogicalType::Binary),
        Just(LogicalType::LargeBinary),
        (1i32..=1024i32).prop_map(LogicalType::FixedSizeBinary),
        Just(LogicalType::Date32),
        Just(LogicalType::Time64Nanosecond),
        Just(LogicalType::TimestampMicrosecond),
        Just(LogicalType::TimestampNanosecond),
        Just(LogicalType::Uuid),
    ]
}

fn decode_leb128(bytes: &[u8]) -> (u64, usize) {
    let mut val = 0u64;
    let mut shift = 0u32;
    for (idx, &b) in bytes.iter().enumerate() {
        val |= u64::from(b & 0x7F) << shift;
        if b & 0x80 == 0 {
            return (val, idx + 1);
        }
        shift += 7;
    }
    panic!("unterminated leb128");
}

proptest! {
    #[test]
    fn every_valid_logical_type_maps_and_wraps_nullable_consistently(
        logical in arb_valid_logical_type()
    ) {
        let mapper = ClickHouseTypeMapper;
        let non_null = mapper.to_sink_ddl(&logical, false).expect("non-null ddl");
        let nullable = mapper.to_sink_ddl(&logical, true).expect("nullable ddl");

        prop_assert!(!non_null.is_empty());
        prop_assert!(!non_null.starts_with("Nullable("));
        prop_assert_eq!(nullable, format!("Nullable({non_null})"));
    }

    #[test]
    fn leb128_encoding_matches_precomputed_length_and_roundtrips(value in any::<u64>()) {
        let mut buf = Vec::new();
        write_leb128_u64(value, &mut buf);
        prop_assert_eq!(buf.len(), leb128_u64_len(value));
        let (decoded, consumed) = decode_leb128(&buf);
        prop_assert_eq!(decoded, value);
        prop_assert_eq!(consumed, buf.len());
    }

    #[test]
    fn uuid_wire_encoding_is_exact_involution(bytes in any::<[u8; 16]>()) {
        let encoded = encode_uuid_clickhouse(&bytes);
        let roundtripped = encode_uuid_clickhouse(&encoded);
        prop_assert_eq!(roundtripped, bytes);
    }

    #[test]
    fn identifier_validation_matches_strict_grammar(s in "\\PC{0,300}") {
        let bytes = s.as_bytes();
        let expected_valid = !bytes.is_empty()
            && bytes.len() <= MAX_IDENT_LEN
            && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
            && bytes.iter().all(|&b| b.is_ascii_alphanumeric() || b == b'_');

        prop_assert_eq!(validate_ident(&s, "prop").is_ok(), expected_valid);
        if expected_valid {
            prop_assert_eq!(quote_ident(&s).expect("quote"), format!("`{s}`"));
        } else {
            prop_assert!(quote_ident(&s).is_err());
        }
    }
}
