//! Fuzz target for MSSQL backup containers, MTF/MSSQLBAK v2 decompression, and catalog discovery.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use source_mssql_bak::container::DEFAULT_COALESCED_CHUNK_SPAN_BYTES;
use source_mssql_bak::{
    BakContainer, ContainerFormat, SliceReader, XpressHuffmanDecoder, discover_catalog,
    extract_mqda_pages,
};

/// Cap decompressed output during fuzzing to 4 MiB per iteration to keep fuzzing fast and bounded.
const FUZZ_MAX_DECOMPRESSED: usize = 4 * 1024 * 1024;

fuzz_target!(|data: &[u8]| {
    let Ok(container) = BakContainer::parse(data) else {
        return;
    };

    match container.format {
        ContainerFormat::MtfUncompressed => {
            if let Ok(pages) = extract_mqda_pages(data) {
                let _ = discover_catalog(&pages);
            }
        }
        ContainerFormat::MssqlBakV2 { .. } => {
            let mut xpress = XpressHuffmanDecoder::new();
            let mut zstd = None;
            let mut comp_scratch = Vec::new();
            let mut mtf = Vec::new();
            if container
                .decompress_chunk_range_from_reader_with_cap(
                    &SliceReader(data),
                    0,
                    container.chunks.len(),
                    FUZZ_MAX_DECOMPRESSED,
                    DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                    &mut xpress,
                    &mut zstd,
                    &mut comp_scratch,
                    &mut mtf,
                    None,
                )
                .is_ok()
                && let Ok(pages) = extract_mqda_pages(&mtf)
            {
                let _ = discover_catalog(&pages);
            }
        }
    }
});
