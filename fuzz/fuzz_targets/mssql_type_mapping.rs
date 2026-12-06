//! Fuzzes the canonical SQL Server type mapper with arbitrary type names and parameters.
//! Invariant: it never panics, and every type it accepts is a valid logical type whose Arrow
//! field round-trips.
#![no_main]

use libfuzzer_sys::fuzz_target;
use unbak_types::mssql::MssqlTypeMapper;
use unbak_types::{LogicalType, NativeLength, NativeType, TypeMapper};

fuzz_target!(|data: &[u8]| {
    let Some((&flags, rest)) = data.split_first() else {
        return;
    };
    let (params, name) = rest.split_at(rest.len().min(6));
    let mut native = NativeType::new(&String::from_utf8_lossy(name));
    let param = |i: usize| params.get(i).copied().unwrap_or(0);
    if flags & 1 != 0 {
        native = native.with_precision(param(0));
    }
    if flags & 2 != 0 {
        native = native.with_scale(param(1));
    }
    if flags & 4 != 0 {
        native = native.with_length(NativeLength::Max);
    } else if flags & 8 != 0 {
        let len = u32::from_le_bytes([param(2), param(3), param(4), param(5)]);
        native = native.with_length(NativeLength::Fixed(len));
    }
    if let Ok(logical) = MssqlTypeMapper.to_logical(&native) {
        assert!(logical.validate().is_ok());
        let field = logical.arrow_field("c", true);
        assert_eq!(LogicalType::from_arrow_field(&field), Ok(logical));
    }
});
