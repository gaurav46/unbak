//! Fuzz target for MSSQL ROW-compressed (CD) records, complex pointers, IAM/PFS pages, and LOB B-trees.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use source_mssql_bak::lob::{DEFAULT_MAX_LOB_BYTES, LobPageStore, parse_complex_pointer};
use source_mssql_bak::page::{PAGE_SIZE, Page};
use source_mssql_bak::record_cd::{
    CdColumnValue, CdRecordScratch, decode_cd_bigint, decode_cd_char_into, decode_cd_date,
    decode_cd_datetime_us, decode_cd_datetime2_ns, decode_cd_datetime2_us, decode_cd_decimal,
    decode_cd_fixed_binary, decode_cd_float, decode_cd_int, decode_cd_money, decode_cd_nchar_into,
    decode_cd_real, decode_cd_smalldatetime_us, decode_cd_smallint, decode_cd_smallmoney,
    decode_cd_time_ns, decode_cd_tinyint, decode_cd_uniqueidentifier, parse_cd_record_into,
};
use source_mssql_bak::selective::{IamPage, PfsPage};

fuzz_target!(|data: &[u8]| {
    let mut scratch = String::new();
    let mut bin_scratch = Vec::new();
    let mut cd_scratch = CdRecordScratch::new();

    // Derive a small deterministic bit-column mask and bounded projection index from the first
    // byte (if present) so the fuzzer explores both bit/non-bit and bounded/unbounded CD paths.
    let mut bit_mask = [false; 8];
    let bounded_col = data.first().map(|&b| usize::from(b & 0x1f));
    if let Some(&mask_byte) = data.first() {
        for (i, slot) in bit_mask.iter_mut().enumerate() {
            *slot = ((mask_byte >> i) & 1) != 0;
        }
    }

    // 1. Exercise ROW-compression (CD) record parser on raw input and with offset-1 slice,
    //    reusing `cd_scratch` across both unbounded and projection-bounded parses.
    for slice in [data, data.get(1..).unwrap_or(&[])] {
        for max_col_idx in [None, bounded_col] {
            if let Ok(rec) =
                parse_cd_record_into(slice, &bit_mask, 1, 1, 0, max_col_idx, &mut cd_scratch)
            {
                let _ = rec.is_live_data();
                let _ = rec.has_long_data();
                let cols = usize::from(rec.num_columns()).min(32);
                for col in 0..cols {
                    let _ = rec.descriptor(col);
                    if let Ok(val) = rec.column_value(col) {
                        let payload = match val {
                            CdColumnValue::Null | CdColumnValue::Bit(_) => continue,
                            CdColumnValue::ZeroOrEmpty => &[][..],
                            CdColumnValue::Short(b) => b,
                            CdColumnValue::Long(v) => {
                                if v.is_complex {
                                    let _ = parse_complex_pointer(v.bytes);
                                }
                                v.bytes
                            }
                            CdColumnValue::PageSymbol(b) => b,
                        };
                        let _ = decode_cd_tinyint(payload, "c");
                        let _ = decode_cd_smallint(payload, "c");
                        let _ = decode_cd_int(payload, "c");
                        let _ = decode_cd_bigint(payload, "c");
                        let _ = decode_cd_real(payload, "c");
                        let _ = decode_cd_float(payload, "c");
                        let _ = decode_cd_decimal(payload, "c", "decimal");
                        let _ = decode_cd_money(payload, "c");
                        let _ = decode_cd_smallmoney(payload, "c");
                        let _ = decode_cd_char_into(payload, Some(8), &mut scratch);
                        let _ = decode_cd_nchar_into(payload, Some(4), &mut scratch, "c", "nchar");
                        let _ = decode_cd_fixed_binary(payload, 8, &mut bin_scratch, "c");
                        let _ = decode_cd_uniqueidentifier(payload, "c");
                        let _ = decode_cd_date(payload, "c");
                        let _ = decode_cd_smalldatetime_us(payload, "c");
                        let _ = decode_cd_datetime_us(payload, "c");
                        let _ = decode_cd_datetime2_ns(payload, "c");
                        for scale in 0..=7u8 {
                            let _ = decode_cd_time_ns(payload, scale, "c");
                            if scale <= 6 {
                                let _ = decode_cd_datetime2_us(payload, scale, "c");
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Exercise complex pointer parser directly.
    let _ = parse_complex_pointer(data);

    // 3. Index all 8 KiB pages in `data` to fuzz IAM, PFS, multi-page LOB B-trees, and multi-hop cycles.
    let (chunks, remainder) = data.as_chunks::<PAGE_SIZE>();
    let mut store = LobPageStore::new();
    for page_bytes in chunks.iter().take(16) {
        if let Ok(page) = Page::parse(page_bytes) {
            let _ = IamPage::parse(&page);
            let _ = PfsPage::parse(&page);
        }
        let _ = store.insert_page(page_bytes);
    }
    if store.page_count() > 0 && !remainder.is_empty() {
        let _ = store.resolve_complex_column(remainder, DEFAULT_MAX_LOB_BYTES.min(65_536), None);
    }
});
