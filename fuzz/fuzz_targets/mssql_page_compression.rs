//! Fuzz target for MSSQL PAGE compression, DCM pages, ZSTD decoding, and columnstore segments.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use source_mssql_bak::columnstore::{ColumnstoreDictionary, ColumnstoreSegment};
use source_mssql_bak::differential::DiffMapPage;
use source_mssql_bak::page::{PAGE_SIZE, Page};
use source_mssql_bak::page_compression::{
    PageCompressionInfoRef, PageDictionary, resolve_page_cd_column_ref,
};
use source_mssql_bak::record_cd::{CdRecordScratch, parse_cd_record_page_into};
use source_mssql_bak::zstd_codec::{MAX_ZSTD_CHUNK_OUTPUT, ZstdChunkDecoder};

fuzz_target!(|data: &[u8]| {
    let mut scratch = Vec::new();
    let mut anchor_scratch = CdRecordScratch::new();
    let mut row_scratch = CdRecordScratch::new();
    let mut bit_mask = [false; 8];
    let bounded_col = data.first().map(|&b| usize::from(b & 0x0f));
    if let Some(&mask_byte) = data.first() {
        for (i, slot) in bit_mask.iter_mut().enumerate() {
            *slot = ((mask_byte >> i) & 1) != 0;
        }
    }

    // 1. Fuzz raw CI parser and PageDictionary parser directly (unbounded & projection-bounded).
    let _ = PageDictionary::parse(data, 1, 1);
    for max_col_idx in [None, bounded_col] {
        if let Ok(ci) = PageCompressionInfoRef::parse_ci_bytes_into(
            data,
            &bit_mask,
            1,
            1,
            max_col_idx,
            &mut anchor_scratch,
        ) {
            let _ = ci.page_mod_count();
            for col in 0..8 {
                let _ = ci.anchor_column_bytes(col);
                let _ = ci.resolve_symbol(col, data.get(0..4).unwrap_or(data), &mut scratch);
            }
        }
    }

    // 2. Fuzz PAGE-compressed CD record parser directly (unbounded & projection-bounded).
    for max_col_idx in [None, bounded_col] {
        if let Ok(rec) =
            parse_cd_record_page_into(data, &bit_mask, 1, 1, 1, max_col_idx, &mut row_scratch)
        {
            let cols = usize::from(rec.num_columns()).min(32);
            for col in 0..cols {
                let _ = rec.column_value(col);
            }
        }
    }

    // 3. Fuzz full 8 KiB PAGE-compressed pages (slot 0 CI + slots 1..N) and DCM pages.
    for page_bytes in data.as_chunks::<PAGE_SIZE>().0.iter().take(4) {
        if let Ok(page) = Page::parse(page_bytes) {
            let _ = DiffMapPage::parse(&page);
            let hdr = page.header();
            for max_col_idx in [None, bounded_col] {
                if let Ok(ci) = PageCompressionInfoRef::parse_into(
                    &page,
                    &bit_mask,
                    max_col_idx,
                    &mut anchor_scratch,
                ) {
                    let slots = hdr.slot_count.min(32);
                    for slot in 1..slots {
                        if let Ok(Some(slice)) = page.record_slice(slot)
                            && let Ok(rec) = parse_cd_record_page_into(
                                slice,
                                &bit_mask,
                                hdr.file_id,
                                hdr.page_id,
                                slot,
                                max_col_idx,
                                &mut row_scratch,
                            )
                        {
                            let cols = usize::from(rec.num_columns()).min(16);
                            for col in 0..cols {
                                let _ = resolve_page_cd_column_ref(rec, ci, col, &mut scratch);
                            }
                        }
                    }
                }
            }
        }
    }

    // 4. Fuzz ZSTD bomb-capped decoder and columnstore segment/dictionary parsers + slice decode.
    let _ = ZstdChunkDecoder::new().decompress_into(
        data,
        MAX_ZSTD_CHUNK_OUTPUT.min(16_384),
        &mut scratch,
    );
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
