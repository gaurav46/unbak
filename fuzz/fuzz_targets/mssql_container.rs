//! Fuzz target for MSSQL backup containers, MTF/MSSQLBAK v2 decompression, and catalog discovery.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use source_mssql_bak::{
    BakContainer, ContainerFormat, decompress_mssqlbak_v2, discover_catalog, extract_mqda_pages,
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
            if let Ok(mtf) = decompress_mssqlbak_v2(data, FUZZ_MAX_DECOMPRESSED)
                && let Ok(pages) = extract_mqda_pages(&mtf)
            {
                let _ = discover_catalog(&pages);
            }
        }
    }
});
