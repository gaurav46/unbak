//! Fuzz target for PostgreSQL `COPY BINARY` decoding, numeric parsing, quoting, and type mapping.

#![no_main]
#![forbid(unsafe_code)]

use std::sync::{Arc, LazyLock};

use arrow_schema::Schema;
use libfuzzer_sys::fuzz_target;
use source_postgres::{
    CopyBinaryConfig, PostgresTypeMapper, decode_copy_binary, decode_pg_numeric, quote_ident,
    quote_literal,
};
use tokio_util::sync::CancellationToken;
use unbak_types::{LogicalType, NativeType, TypeMapper};

static FUZZ_SCHEMA: LazyLock<Arc<Schema>> = LazyLock::new(|| {
    let specs: [(&str, LogicalType, bool); 13] = [
        ("c_bool", LogicalType::Boolean, true),
        ("c_i16", LogicalType::Int16, true),
        ("c_i32", LogicalType::Int32, true),
        ("c_i64", LogicalType::Int64, true),
        ("c_f32", LogicalType::Float32, true),
        ("c_f64", LogicalType::Float64, true),
        (
            "c_num",
            LogicalType::Decimal {
                precision: 18,
                scale: 4,
            },
            true,
        ),
        ("c_text", LogicalType::Utf8, true),
        ("c_bin", LogicalType::Binary, true),
        ("c_uuid", LogicalType::Uuid, true),
        ("c_date", LogicalType::Date32, true),
        ("c_time", LogicalType::Time64Nanosecond, true),
        ("c_ts", LogicalType::TimestampMicrosecond, true),
    ];
    let fields = specs
        .iter()
        .filter_map(|(name, lt, nullable)| lt.to_arrow_field(*name, *nullable).ok())
        .collect::<Vec<_>>();
    Arc::new(Schema::new(fields))
});

fuzz_target!(|data: &[u8]| {
    let cancel = CancellationToken::new();
    let cfg = CopyBinaryConfig {
        target_batch_bytes: 32 * 1024,
        max_field_bytes: 64 * 1024,
        max_rows: Some(1024),
        max_decoded_bytes: Some(1024 * 1024),
    };

    // 1. Fuzz full PGCOPY wire decoder over all PostgreSQL types.
    let _ = decode_copy_binary(data, &FUZZ_SCHEMA, cfg, &cancel);

    // 2. Fuzz PostgreSQL base-10000 binary numeric decoder directly.
    let _ = decode_pg_numeric(data, 38, 10, 0, 0, "num", 0);

    // 3. Fuzz SQL identifier/literal quoting and PostgreSQL type-name parser on UTF-8 slices.
    if let Ok(text) = std::str::from_utf8(data) {
        let _ = quote_ident(text);
        let _ = quote_literal("fuzz.table", text);
        let _ = PostgresTypeMapper.to_logical(&NativeType::new(text));
    }
});
