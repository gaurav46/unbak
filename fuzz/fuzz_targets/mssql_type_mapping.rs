//! Fuzz target for MSSQL native-to-logical type mapping and Arrow field round-tripping.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use unbak_types::{LogicalType, MssqlTypeMapper, NativeType, TypeMapper};

fuzz_target!(|data: &[u8]| {
    if data.is_empty() {
        return;
    }

    let flags = data[0];
    let rest = &data[1..];

    let max_length = if flags & 0x01 != 0 && rest.len() >= 4 {
        Some(i32::from_le_bytes([rest[0], rest[1], rest[2], rest[3]]))
    } else {
        None
    };
    let rest = if max_length.is_some() {
        &rest[4..]
    } else {
        rest
    };

    let precision = if flags & 0x02 != 0 && !rest.is_empty() {
        Some(rest[0])
    } else {
        None
    };
    let rest = if precision.is_some() {
        &rest[1..]
    } else {
        rest
    };

    let scale = if flags & 0x04 != 0 && !rest.is_empty() {
        Some(i8::from_le_bytes([rest[0]]))
    } else {
        None
    };
    let rest = if scale.is_some() { &rest[1..] } else { rest };

    let nullable = flags & 0x08 != 0;
    let name = String::from_utf8_lossy(rest).into_owned();

    let native = NativeType {
        name,
        max_length,
        precision,
        scale,
        nullable,
    };

    let mapper = MssqlTypeMapper;
    if let Ok(logical) = mapper.to_logical(&native)
        && let Ok(field) = logical.to_arrow_field("col", nullable)
    {
        let roundtrip = LogicalType::from_arrow_field(&field);
        assert_eq!(roundtrip.ok(), Some(logical));
    }
});
