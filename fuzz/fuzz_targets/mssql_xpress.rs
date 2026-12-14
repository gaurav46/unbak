//! Fuzz target for the MSSQL XPRESS Huffman decompressor.

#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use source_mssql_bak::XpressHuffmanDecoder;

fuzz_target!(|data: &[u8]| {
    if data.len() < 2 {
        return;
    }
    // Derive a bounded target output size (0..=65536) from the first 2 bytes.
    let expected_len = usize::from(u16::from_le_bytes([data[0], data[1]]));
    let payload = &data[2..];

    let mut decoder = XpressHuffmanDecoder::new();
    let mut out = Vec::new();
    let _ = decoder.decompress_into(payload, expected_len, &mut out);
});
