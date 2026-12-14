//! Fuzz target for MSSQL 8 KiB pages, uncompressed records, and wire-value decoders.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use source_mssql_bak::page::{PAGE_SIZE, Page};
use source_mssql_bak::record::parse_record;
use source_mssql_bak::values::{
    decode_bigint, decode_bit, decode_cp1252_into, decode_date, decode_datetime_us,
    decode_datetime2_ns, decode_datetime2_us, decode_decimal, decode_float, decode_int,
    decode_money, decode_real, decode_smalldatetime_us, decode_smallint, decode_smallmoney,
    decode_time_ns, decode_tinyint, decode_uniqueidentifier, decode_utf16le_into,
};

fuzz_target!(|data: &[u8]| {
    let mut scratch = String::new();

    // 1. Exercise direct record and wire-value parsers on arbitrary slices.
    if let Ok(rec) = parse_record(data, 1, 1, 0) {
        let _ = rec.is_null(1);
        let _ = rec.fixed_slice(4, 4);
        for v in 0..usize::from(rec.var_col_count()).min(16) {
            if let Ok(slice) = rec.var_slice(v) {
                let _ = decode_cp1252_into(slice.bytes, &mut scratch);
                let _ = decode_utf16le_into(slice.bytes, &mut scratch, "c", "nvarchar");
            }
        }
    }

    let _ = decode_bit(data, 0, "c");
    let _ = decode_tinyint(data, "c");
    let _ = decode_smallint(data, "c");
    let _ = decode_int(data, "c");
    let _ = decode_bigint(data, "c");
    let _ = decode_real(data, "c");
    let _ = decode_float(data, "c");
    let _ = decode_decimal(data, "c", "decimal");
    let _ = decode_money(data, "c");
    let _ = decode_smallmoney(data, "c");
    let _ = decode_uniqueidentifier(data, "c");
    let _ = decode_date(data, "c");
    for scale in 0..=7u8 {
        let _ = decode_time_ns(data, scale, "c");
        if scale <= 6 {
            let _ = decode_datetime2_us(data, scale, "c");
        }
    }
    let _ = decode_datetime_us(data, "c");
    let _ = decode_smalldatetime_us(data, "c");
    let _ = decode_datetime2_ns(data, "c");

    // 2. If enough bytes are present, exercise full 8 KiB page header + slot array + records.
    if let Some(page_bytes) = data.get(0..PAGE_SIZE)
        && let Ok(page) = Page::parse(page_bytes)
    {
        let hdr = page.header();
        for slot in 0..hdr.slot_count {
            if let Ok(Some(rec_slice)) = page.record_slice(slot) {
                let _ = parse_record(rec_slice, hdr.file_id, hdr.page_id, slot);
            }
        }
    }
});
