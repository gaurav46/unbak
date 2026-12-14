//! Fuzz target for MSSQL PAGE compression, DCM pages, ZSTD decoding, and columnstore segments.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use source_mssql_bak::columnstore::{ColumnstoreDictionary, ColumnstoreSegment};
use source_mssql_bak::differential::DiffMapPage;
use source_mssql_bak::page::{PAGE_SIZE, Page};
use source_mssql_bak::page_compression::{
    PageCompressionInfo, PageDictionary, parse_page_data_slot, resolve_page_cd_column,
};
use source_mssql_bak::record_cd::parse_cd_record_page;
use source_mssql_bak::zstd_codec::{MAX_ZSTD_CHUNK_OUTPUT, decompress_zstd};

fuzz_target!(|data: &[u8]| {
    let mut scratch = Vec::new();
    let mut bit_mask = [false; 8];
    if let Some(&mask_byte) = data.first() {
        for (i, slot) in bit_mask.iter_mut().enumerate() {
            *slot = ((mask_byte >> i) & 1) != 0;
        }
    }

    // 1. Fuzz raw CI parser and PageDictionary parser directly.
    let _ = PageDictionary::parse(data, 1, 1);
    if let Ok(ci) = PageCompressionInfo::parse_ci_bytes(data, &bit_mask, 1, 1) {
        let _ = ci.page_mod_count();
        for col in 0..8 {
            let _ = ci.anchor_column_bytes(col);
            let _ = ci.resolve_symbol(col, data.get(0..4).unwrap_or(data), &mut scratch);
        }
    }

    // 2. Fuzz PAGE-compressed CD record parser directly.
    if let Ok(rec) = parse_cd_record_page(data, &bit_mask, 1, 1, 1) {
        let cols = usize::from(rec.num_columns()).min(32);
        for col in 0..cols {
            let _ = rec.column_value(col);
        }
    }

    // 3. Fuzz full 8 KiB PAGE-compressed pages (slot 0 CI + slots 1..N) and DCM pages.
    for page_bytes in data.as_chunks::<PAGE_SIZE>().0.iter().take(4) {
        if let Ok(page) = Page::parse(page_bytes) {
            let _ = DiffMapPage::parse(&page);
            if let Ok(ci) = PageCompressionInfo::parse(&page, &bit_mask) {
                let slots = page.header().slot_count.min(32);
                for slot in 1..slots {
                    if let Ok(Some(rec)) = parse_page_data_slot(&page, slot, &bit_mask) {
                        let cols = usize::from(rec.num_columns()).min(16);
                        for col in 0..cols {
                            let _ = resolve_page_cd_column(&rec, &ci, col, &mut scratch);
                        }
                    }
                }
            }
        }
    }

    // 4. Fuzz ZSTD bomb-capped decoder and columnstore segment/dictionary parsers + slice decode.
    let _ = decompress_zstd(data, MAX_ZSTD_CHUNK_OUTPUT.min(16_384));
    if let Ok(budget) = unbak_core::ByteBudget::new(64 * 1024) {
        let parsed_dict = ColumnstoreDictionary::parse_budgeted(data, &budget).ok();
        if let Ok(seg) = ColumnstoreSegment::parse(data) {
            let total_rows = usize::try_from(seg.header().row_count).unwrap_or(0);
            let slice_rows = total_rows.min(64);
            let dict_ref = parsed_dict.as_ref().map(|(d, _)| d);
            for ty in [
                unbak_types::LogicalType::Boolean,
                unbak_types::LogicalType::Int32,
                unbak_types::LogicalType::Int64,
                unbak_types::LogicalType::Float64,
                unbak_types::LogicalType::Utf8,
                unbak_types::LogicalType::Binary,
            ] {
                let _ = seg.decode_slice_to_arrow(&ty, dict_ref, 0, slice_rows, &budget);
            }
        }
    }
});
