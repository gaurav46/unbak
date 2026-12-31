//! Single-core throughput benchmark for P0 Exit Gate #2:
//! 1. MS-XCA XPRESS decompression throughput (MB/s compressed input & MB/s decompressed output).
//! 2. Full end-to-end `.bak` XPRESS -> MTF -> Page -> Record -> Arrow decode throughput.
//! 3. Extrapolated worker cores required for the 1.4 GB/s (10 TB / 2 h) scale target.
//!
//! Run with:
//! `UNBAK_TESTDATA_CACHE=<path> cargo bench -p source-mssql-bak --bench decode_throughput`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::disallowed_methods)]

use std::env;
use std::fs;
use std::hint::black_box;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::RecordBatch;
use futures::TryStreamExt;
use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use source_mssql_bak::{
    BakContainer, CD_FLAG_HAS_LONG_DATA, CD_TAG_PRIMARY, CdRecordScratch, MssqlBakSource,
    PAGE_SYM_ANCHOR_PREFIX, PAGE_SYM_COMPACT_DICT_BIT, PAGE_SYM_DICT_LITERAL,
    PageCompressionInfoRef, SliceReader, XpressHuffmanDecoder,
    container::{
        CHUNK_HEADER_SIZE, CompressionAlgorithm, DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
        MSSQLBAK_HEADER_SIZE,
    },
    discover_catalog, extract_mqda_pages,
    page_compression::build_ci_bytes,
    parse_cd_record_into, parse_cd_record_page_into,
    record_cd::{decode_cd_char_into, decode_cd_nchar_into},
    resolve_page_cd_column_ref,
    values::{decode_cp1252_into, decode_utf16le_into},
};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Ctx, Projection, RunId, Selection, Source, TableId};

const TARGET_THROUGHPUT_MB_PER_SEC: f64 = 1400.0; // ~1.4 GB/s (10 TB / 2 h)
const MIN_BENCH_DURATION: Duration = Duration::from_secs(2);
const WIDE_CD_BENCH_DURATION: Duration = Duration::from_millis(500);
const STRING_BENCH_DURATION: Duration = Duration::from_millis(300);

fn build_cp1252_input(len: usize, mixed: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    for i in 0..len {
        if mixed && i % 20 == 5 {
            // Alternate between CP1252 euro (0x80) and accented e (0xE9).
            out.push(if (i / 20).is_multiple_of(2) {
                0x80
            } else {
                0xE9
            });
        } else {
            out.push(b'a' + u8::try_from(i % 26).expect("mod 26 fits u8"));
        }
    }
    out
}

fn build_utf16le_input(byte_len: usize, mixed: bool) -> Vec<u8> {
    assert!(byte_len.is_multiple_of(2));
    let units = byte_len / 2;
    let mut out = Vec::with_capacity(byte_len);
    let mut i = 0;
    while i < units {
        if mixed && i % 20 == 5 {
            if (i / 20).is_multiple_of(2) && i + 1 < units {
                // U+1F600 (surrogate pair: 0xD83D, 0xDE00)
                out.extend_from_slice(&0xD83Du16.to_le_bytes());
                out.extend_from_slice(&0xDE00u16.to_le_bytes());
                i += 2;
                continue;
            }
            // U+00E9 ('é')
            out.extend_from_slice(&0x00E9u16.to_le_bytes());
        } else {
            let ascii = u16::from(b'a' + u8::try_from(i % 26).expect("mod 26 fits u8"));
            out.extend_from_slice(&ascii.to_le_bytes());
        }
        i += 1;
    }
    out
}

#[expect(clippy::cast_precision_loss)]
fn bench_string_case<F>(label: &str, bytes_per_iter: usize, mut f: F)
where
    F: FnMut() -> usize,
{
    // Warmup + verify work happens.
    let decoded_len = f();
    assert!(decoded_len > 0, "{label} produced empty output");

    let mut iters: u64 = 0;
    let start = Instant::now();
    while start.elapsed() < STRING_BENCH_DURATION {
        for _ in 0..64 {
            black_box(f());
        }
        iters += 64;
    }
    let elapsed = start.elapsed().as_secs_f64();
    let mb_per_sec = (iters as f64 * bytes_per_iter as f64) / (1_000_000.0 * elapsed);
    println!("  {label:<42} {mb_per_sec:9.2} MB/s ({iters} iters in {elapsed:.2} s)");
}

fn run_string_decode_benchmarks() {
    println!("\n=== String decode microbenchmarks (CP1252, UTF-16LE, CD char/nchar) ===");
    let mut scratch = String::with_capacity(8192);

    for &(size_label, size) in &[("16B", 16usize), ("128B", 128usize), ("4KiB", 4096usize)] {
        let utf16_ascii = build_utf16le_input(size, false);
        let utf16_mixed = build_utf16le_input(size, true);
        let cp1252_ascii = build_cp1252_input(size, false);
        let cp1252_mixed = build_cp1252_input(size, true);

        bench_string_case(
            &format!("decode_utf16le_into ascii  {size_label}"),
            size,
            || {
                decode_utf16le_into(black_box(&utf16_ascii), &mut scratch, "c", "nvarchar")
                    .expect("utf16 ascii")
                    .len()
            },
        );
        bench_string_case(
            &format!("decode_utf16le_into mixed  {size_label}"),
            size,
            || {
                decode_utf16le_into(black_box(&utf16_mixed), &mut scratch, "c", "nvarchar")
                    .expect("utf16 mixed")
                    .len()
            },
        );
        bench_string_case(
            &format!("decode_cp1252_into  ascii  {size_label}"),
            size,
            || decode_cp1252_into(black_box(&cp1252_ascii), &mut scratch).len(),
        );
        bench_string_case(
            &format!("decode_cp1252_into  mixed  {size_label}"),
            size,
            || decode_cp1252_into(black_box(&cp1252_mixed), &mut scratch).len(),
        );
        bench_string_case(
            &format!("decode_cd_char_into ascii  {size_label}"),
            size,
            || decode_cd_char_into(black_box(&cp1252_ascii), None, &mut scratch).len(),
        );
        bench_string_case(
            &format!("decode_cd_char_into mixed  {size_label}"),
            size,
            || decode_cd_char_into(black_box(&cp1252_mixed), None, &mut scratch).len(),
        );
        bench_string_case(
            &format!("decode_cd_nchar_into ascii {size_label}"),
            size,
            || {
                decode_cd_nchar_into(black_box(&utf16_ascii), None, &mut scratch, "c", "nvarchar")
                    .expect("cd nchar ascii")
                    .len()
            },
        );
        bench_string_case(
            &format!("decode_cd_nchar_into mixed {size_label}"),
            size,
            || {
                decode_cd_nchar_into(black_box(&utf16_mixed), None, &mut scratch, "c", "nvarchar")
                    .expect("cd nchar mixed")
                    .len()
            },
        );
    }

    // Fixed-length CD padding paths (ROW-compressed trailing-space restoration).
    let char_short_ascii = build_cp1252_input(16, false);
    let char_short_mixed = build_cp1252_input(16, true);
    let nchar_short_ascii = build_utf16le_input(32, false);
    let nchar_short_mixed = build_utf16le_input(32, true);
    bench_string_case("decode_cd_char_into  pad 16->256 ascii", 256, || {
        decode_cd_char_into(black_box(&char_short_ascii), Some(256), &mut scratch).len()
    });
    bench_string_case("decode_cd_char_into  pad 16->256 mixed", 256, || {
        decode_cd_char_into(black_box(&char_short_mixed), Some(256), &mut scratch).len()
    });
    bench_string_case("decode_cd_nchar_into pad 16->256 ascii", 256, || {
        decode_cd_nchar_into(
            black_box(&nchar_short_ascii),
            Some(256),
            &mut scratch,
            "c",
            "nchar",
        )
        .expect("cd nchar pad ascii")
        .len()
    });
    bench_string_case("decode_cd_nchar_into pad 16->256 mixed", 256, || {
        decode_cd_nchar_into(
            black_box(&nchar_short_mixed),
            Some(256),
            &mut scratch,
            "c",
            "nchar",
        )
        .expect("cd nchar pad mixed")
        .len()
    });
}

fn build_synthetic_cd(descriptors: &[u8], short_region: &[u8], long_entries: &[&[u8]]) -> Vec<u8> {
    let mut rec = Vec::new();
    rec.push(
        CD_TAG_PRIMARY
            | if long_entries.is_empty() {
                0
            } else {
                CD_FLAG_HAS_LONG_DATA
            },
    );
    let count = descriptors.len();
    if count < 0x80 {
        rec.push(u8::try_from(count).expect("u8"));
    } else {
        rec.push(u8::try_from((count >> 8) & 0x7F).expect("hi") | 0x80);
        rec.push(u8::try_from(count & 0xFF).expect("lo"));
    }
    let mut i = 0;
    while i < descriptors.len() {
        let lo = descriptors[i] & 0x0F;
        let hi = if i + 1 < descriptors.len() {
            descriptors[i + 1] & 0x0F
        } else {
            0
        };
        rec.push(lo | (hi << 4));
        i += 2;
    }
    rec.extend_from_slice(short_region);
    if !long_entries.is_empty() {
        rec.extend_from_slice(
            &u16::try_from(long_entries.len())
                .expect("u16")
                .to_le_bytes(),
        );
        let data_start = rec.len() + long_entries.len() * 2;
        let mut cursor = data_start;
        for payload in long_entries {
            cursor += payload.len();
            let end_u16 = u16::try_from(cursor).expect("end u16");
            rec.extend_from_slice(&end_u16.to_le_bytes());
        }
        for payload in long_entries {
            rec.extend_from_slice(payload);
        }
    }
    rec
}

fn build_wide_row_cd(num_cols: usize) -> (Vec<u8>, Vec<bool>) {
    let mut descriptors = Vec::with_capacity(num_cols);
    let mut bit_cols = vec![false; num_cols];
    let mut short_region = Vec::new();
    let mut long_storage: Vec<Vec<u8>> = Vec::new();

    for (col, is_bit) in bit_cols.iter_mut().enumerate() {
        match col % 6 {
            0 => descriptors.push(0x0), // Null
            1 => descriptors.push(0x1), // ShortZero
            2 => {
                *is_bit = true;
                descriptors.push(0x2); // Bit(true)
            }
            3 => {
                descriptors.push(0x3); // ShortLen(2)
                short_region.extend_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
            }
            4 => {
                descriptors.push(0x5); // ShortLen(4)
                short_region.extend_from_slice(&(u32::try_from(col).expect("u32")).to_le_bytes());
            }
            _ => {
                descriptors.push(0xA); // Long (12 bytes)
                let mut payload = [b'L'; 12];
                payload[..2].copy_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
                long_storage.push(payload.to_vec());
            }
        }
    }
    let long_refs: Vec<&[u8]> = long_storage.iter().map(Vec::as_slice).collect();
    (
        build_synthetic_cd(&descriptors, &short_region, &long_refs),
        bit_cols,
    )
}

fn build_wide_page_prefix_cd(num_cols: usize) -> (Vec<u8>, Vec<u8>, Vec<bool>) {
    // Keep anchor + CI header <= PAGE_SIZE - PAGE_HEADER_SIZE (8096 bytes) even at 4096 columns.
    // Every 4th column is a 2-byte short prefix in the anchor and a 0xB anchor-prefix symbol in
    // the data record; remaining columns exercise Null, ShortZero, and Bit.
    let mut anchor_desc = Vec::with_capacity(num_cols);
    let mut anchor_short = Vec::new();
    let mut data_desc = Vec::with_capacity(num_cols);
    let mut bit_cols = vec![false; num_cols];
    let mut sym_storage: Vec<[u8; 5]> = Vec::new();

    for (col, is_bit) in bit_cols.iter_mut().enumerate() {
        match col % 4 {
            0 => {
                // Anchor holds 2-byte short prefix; data row references it via 0xB anchor prefix.
                anchor_desc.push(0x3); // ShortLen(2)
                anchor_short.extend_from_slice(b"PR");
                data_desc.push(0xB); // PageSymbol
                sym_storage.push([
                    PAGE_SYM_ANCHOR_PREFIX,
                    2,
                    0,
                    u8::try_from(col & 0xFF).expect("u8"),
                    u8::try_from((col >> 8) & 0xFF).expect("u8"),
                ]);
            }
            1 => {
                anchor_desc.push(0x0);
                data_desc.push(0x0);
            }
            2 => {
                *is_bit = true;
                anchor_desc.push(0x2);
                data_desc.push(0x2);
            }
            _ => {
                anchor_desc.push(0x1);
                data_desc.push(0x1);
            }
        }
    }

    let anchor_cd = build_synthetic_cd(&anchor_desc, &anchor_short, &[]);
    let ci_bytes = build_ci_bytes(Some(&anchor_cd), &[], 1).expect("build wide CI");
    let sym_refs: Vec<&[u8]> = sym_storage.iter().map(<[u8; 5]>::as_slice).collect();
    let data_cd = build_synthetic_cd(&data_desc, &[], &sym_refs);
    (ci_bytes, data_cd, bit_cols)
}

fn build_wide_page_dict_cd(num_cols: usize) -> (Vec<u8>, Vec<u8>, Vec<bool>) {
    // 16 synthetic 32-byte dictionary literals referenced by both compact 1-byte (0x80..=0xFF)
    // and extended 3-byte (PAGE_SYM_DICT_LITERAL) 0xB symbols.
    let dict_storage: Vec<[u8; 32]> = (0u8..16)
        .map(|i| {
            let mut entry = [b'D'; 32];
            entry[0] = b'0' + (i / 10);
            entry[1] = b'0' + (i % 10);
            entry
        })
        .collect();
    let dict_refs: Vec<&[u8]> = dict_storage.iter().map(<[u8; 32]>::as_slice).collect();
    let ci_bytes = build_ci_bytes(None, &dict_refs, 1).expect("build wide dict CI");

    let mut data_desc = Vec::with_capacity(num_cols);
    let mut bit_cols = vec![false; num_cols];
    let mut sym_storage: Vec<Vec<u8>> = Vec::new();

    for (col, is_bit) in bit_cols.iter_mut().enumerate() {
        match col % 4 {
            0 => {
                data_desc.push(0xB); // PageSymbol
                let sym_idx = u8::try_from((col / 4) % dict_storage.len()).expect("u8");
                if ((col / 4) & 1) == 0 {
                    sym_storage.push(vec![PAGE_SYM_COMPACT_DICT_BIT | sym_idx]);
                } else {
                    sym_storage.push(vec![PAGE_SYM_DICT_LITERAL, sym_idx, 0]);
                }
            }
            1 => data_desc.push(0x0),
            2 => {
                *is_bit = true;
                data_desc.push(0x2);
            }
            _ => data_desc.push(0x1),
        }
    }

    let sym_refs: Vec<&[u8]> = sym_storage.iter().map(Vec::as_slice).collect();
    let data_cd = build_synthetic_cd(&data_desc, &[], &sym_refs);
    (ci_bytes, data_cd, bit_cols)
}

#[expect(clippy::cast_precision_loss, clippy::too_many_lines)]
fn run_wide_cd_benchmarks() {
    println!("\n=== Wide-CD column lookup benchmark (ROW & PAGE prefix-compressed) ===");
    let mut row_scratch = CdRecordScratch::new();
    let mut anchor_scratch = CdRecordScratch::new();
    let mut sym_scratch = Vec::new();

    for num_cols in [1024usize, 4096usize] {
        // ROW-compressed wide record: full projection with scratch reuse.
        let (row_rec, row_bits) = build_wide_row_cd(num_cols);
        let mut row_iters: u64 = 0;
        let start = Instant::now();
        while start.elapsed() < WIDE_CD_BENCH_DURATION {
            let parsed = parse_cd_record_into(
                black_box(&row_rec),
                &row_bits,
                1,
                1,
                0,
                None,
                &mut row_scratch,
            )
            .expect("parse row cd");
            for col in 0..num_cols {
                black_box(parsed.column_value(col).expect("row col"));
            }
            row_iters += 1;
        }
        let row_elapsed = start.elapsed().as_secs_f64();
        let row_us_per_row = (row_elapsed * 1_000_000.0) / row_iters as f64;
        println!(
            "  ROW  {num_cols:4} cols (full):           {row_us_per_row:10.3} us/row ({row_iters} rows in {row_elapsed:.2} s)"
        );

        // ROW-compressed wide record: narrow projection (2 early short columns: 3 and 4).
        let mut row_narrow_iters: u64 = 0;
        let start = Instant::now();
        while start.elapsed() < WIDE_CD_BENCH_DURATION {
            let parsed = parse_cd_record_into(
                black_box(&row_rec),
                &row_bits,
                1,
                1,
                0,
                Some(4),
                &mut row_scratch,
            )
            .expect("parse row cd narrow");
            black_box(parsed.column_value(3).expect("row col 3"));
            black_box(parsed.column_value(4).expect("row col 4"));
            row_narrow_iters += 1;
        }
        let row_narrow_elapsed = start.elapsed().as_secs_f64();
        let row_narrow_us_per_row = (row_narrow_elapsed * 1_000_000.0) / row_narrow_iters as f64;
        println!(
            "  ROW  {num_cols:4} cols (2 projected):    {row_narrow_us_per_row:10.3} us/row ({row_narrow_iters} rows in {row_narrow_elapsed:.2} s)"
        );

        // PAGE prefix-compressed wide record: full projection with scratch reuse.
        let (ci_bytes, data_cd, page_bits) = build_wide_page_prefix_cd(num_cols);
        let ci = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_bytes,
            &page_bits,
            1,
            1,
            None,
            &mut anchor_scratch,
        )
        .expect("parse wide CI");
        let mut page_iters: u64 = 0;
        let start = Instant::now();
        while start.elapsed() < WIDE_CD_BENCH_DURATION {
            let parsed = parse_cd_record_page_into(
                black_box(&data_cd),
                &page_bits,
                1,
                1,
                1,
                None,
                &mut row_scratch,
            )
            .expect("parse page cd");
            for col in 0..num_cols {
                black_box(
                    resolve_page_cd_column_ref(parsed, ci, col, &mut sym_scratch)
                        .expect("page col"),
                );
            }
            page_iters += 1;
        }
        let page_elapsed = start.elapsed().as_secs_f64();
        let page_us_per_row = (page_elapsed * 1_000_000.0) / page_iters as f64;
        println!(
            "  PAGE {num_cols:4} cols (full):           {page_us_per_row:10.3} us/row ({page_iters} rows in {page_elapsed:.2} s)"
        );

        // PAGE prefix-compressed wide record: narrow projection (2 early columns: 0 symbol + 2 bit).
        let ci_narrow = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_bytes,
            &page_bits,
            1,
            1,
            Some(2),
            &mut anchor_scratch,
        )
        .expect("parse wide CI narrow");
        let mut page_narrow_iters: u64 = 0;
        let start = Instant::now();
        while start.elapsed() < WIDE_CD_BENCH_DURATION {
            let parsed = parse_cd_record_page_into(
                black_box(&data_cd),
                &page_bits,
                1,
                1,
                1,
                Some(2),
                &mut row_scratch,
            )
            .expect("parse page cd narrow");
            black_box(
                resolve_page_cd_column_ref(parsed, ci_narrow, 0, &mut sym_scratch)
                    .expect("page col 0"),
            );
            black_box(
                resolve_page_cd_column_ref(parsed, ci_narrow, 2, &mut sym_scratch)
                    .expect("page col 2"),
            );
            page_narrow_iters += 1;
        }
        let page_narrow_elapsed = start.elapsed().as_secs_f64();
        let page_narrow_us_per_row = (page_narrow_elapsed * 1_000_000.0) / page_narrow_iters as f64;
        println!(
            "  PAGE {num_cols:4} cols (2 projected):    {page_narrow_us_per_row:10.3} us/row ({page_narrow_iters} rows in {page_narrow_elapsed:.2} s)"
        );

        // PAGE dictionary-literal wide record: full projection with scratch reuse.
        let (dict_ci_bytes, dict_data_cd, dict_bits) = build_wide_page_dict_cd(num_cols);
        let dict_ci = PageCompressionInfoRef::parse_ci_bytes_into(
            &dict_ci_bytes,
            &dict_bits,
            1,
            1,
            None,
            &mut anchor_scratch,
        )
        .expect("parse wide dict CI");
        let mut dict_iters: u64 = 0;
        let start = Instant::now();
        while start.elapsed() < WIDE_CD_BENCH_DURATION {
            let parsed = parse_cd_record_page_into(
                black_box(&dict_data_cd),
                &dict_bits,
                1,
                1,
                1,
                None,
                &mut row_scratch,
            )
            .expect("parse page dict cd");
            for col in 0..num_cols {
                black_box(
                    resolve_page_cd_column_ref(parsed, dict_ci, col, &mut sym_scratch)
                        .expect("page dict col"),
                );
            }
            dict_iters += 1;
        }
        let dict_elapsed = start.elapsed().as_secs_f64();
        let dict_us_per_row = (dict_elapsed * 1_000_000.0) / dict_iters as f64;
        println!(
            "  PAGE-dict {num_cols:4} cols (full):      {dict_us_per_row:10.3} us/row ({dict_iters} rows in {dict_elapsed:.2} s)"
        );

        // PAGE dictionary-literal wide record: narrow projection (2 early columns: 0 symbol + 2 bit).
        let mut dict_narrow_iters: u64 = 0;
        let start = Instant::now();
        while start.elapsed() < WIDE_CD_BENCH_DURATION {
            let parsed = parse_cd_record_page_into(
                black_box(&dict_data_cd),
                &dict_bits,
                1,
                1,
                1,
                Some(2),
                &mut row_scratch,
            )
            .expect("parse page dict cd narrow");
            black_box(
                resolve_page_cd_column_ref(parsed, dict_ci, 0, &mut sym_scratch)
                    .expect("page dict col 0"),
            );
            black_box(
                resolve_page_cd_column_ref(parsed, dict_ci, 2, &mut sym_scratch)
                    .expect("page dict col 2"),
            );
            dict_narrow_iters += 1;
        }
        let dict_narrow_elapsed = start.elapsed().as_secs_f64();
        let dict_narrow_us_per_row = (dict_narrow_elapsed * 1_000_000.0) / dict_narrow_iters as f64;
        println!(
            "  PAGE-dict {num_cols:4} cols (2 proj):    {dict_narrow_us_per_row:10.3} us/row ({dict_narrow_iters} rows in {dict_narrow_elapsed:.2} s)"
        );
    }
}

fn resolve_xpress_bak() -> Option<PathBuf> {
    if let Ok(cache) = env::var("UNBAK_TESTDATA_CACHE") {
        let p = PathBuf::from(cache).join("p0").join("p0_xpress.bak");
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(home) = env::var("HOME") {
        let p = PathBuf::from(home)
            .join(".cache")
            .join("unbak-testdata")
            .join("p0")
            .join("p0_xpress.bak");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn build_synthetic_xpress_64k_rle_payload() -> Vec<u8> {
    // 1 literal 'A' (sym 65 -> code 0, 1 bit) followed by 3,855 RLE matches of 17 bytes
    // (sym 256 + 14 = 270 -> code 1, 1 bit, offset_bits = 0 => offset = 1):
    // 1 + 3,855 * 17 = 65,536 bytes exact.
    let mut table = [0u8; 256];
    table[65 / 2] |= 1 << 4; // sym 65 (odd): len 1 -> code 0
    table[270 / 2] |= 1; // sym 270 (even): len 1 -> code 1

    let mut payload = Vec::with_capacity(256 + 241 * 2 + 4);
    payload.extend_from_slice(&table);
    payload.extend_from_slice(&0x7FFFu16.to_le_bytes()); // 1 zero bit + 15 one bits
    for _ in 0..240 {
        payload.extend_from_slice(&0xFFFFu16.to_le_bytes()); // 240 * 16 = 3,840 one bits
    }
    payload.extend_from_slice(&[0u8; 4]);
    payload
}

fn build_synthetic_v2_multichunk(algorithm: CompressionAlgorithm, num_chunks: usize) -> Vec<u8> {
    const CHUNK_LEN: usize = 64 * 1024;
    const SECTOR_SIZE: usize = 512;
    const FLAG_COMPRESSED_CHUNK: u8 = 0x21;
    const FLAG_SEGMENT_END: u8 = 0x24;

    let comp_payload = match algorithm {
        CompressionAlgorithm::Xpress => build_synthetic_xpress_64k_rle_payload(),
        CompressionAlgorithm::Zstd => {
            let mut raw = Vec::with_capacity(CHUNK_LEN);
            for i in 0..(CHUNK_LEN / 8) {
                let v = u64::try_from(i % 256).expect("u64");
                raw.extend_from_slice(&v.to_le_bytes());
            }
            compress_to_vec(raw.as_slice(), CompressionLevel::Fastest)
        }
    };

    let algo_code: u32 = match algorithm {
        CompressionAlgorithm::Xpress => 3,
        CompressionAlgorithm::Zstd => 4,
    };
    let sectors_u32 = u32::try_from(CHUNK_LEN / SECTOR_SIZE).expect("sectors");
    let comp_len_u32 = u32::try_from(comp_payload.len()).expect("comp_len");
    let w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (sectors_u32 << 8) | (comp_len_u32 << 16);

    let mut bak = Vec::with_capacity(
        MSSQLBAK_HEADER_SIZE + num_chunks * (CHUNK_HEADER_SIZE + comp_payload.len()) + 4096,
    );
    bak.resize(MSSQLBAK_HEADER_SIZE, 0);
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    bak[12..16].copy_from_slice(&algo_code.to_le_bytes());

    for _ in 0..num_chunks {
        bak.extend_from_slice(&w0.to_le_bytes());
        bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        bak.extend_from_slice(&comp_payload);
    }
    bak.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
    bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
    let aligned = bak.len().next_multiple_of(4096);
    bak.resize(aligned, 0);
    bak
}

#[expect(clippy::cast_precision_loss)]
fn run_v2_multichunk_benchmarks() {
    println!("\n=== MSSQLBAK v2 multi-chunk decompression benchmark (64 x 64 KiB = 4 MiB) ===");
    for (label, algo) in [
        ("v2_xpress 64x64KiB", CompressionAlgorithm::Xpress),
        ("v2_zstd   64x64KiB", CompressionAlgorithm::Zstd),
    ] {
        let raw = build_synthetic_v2_multichunk(algo, 64);
        let container = BakContainer::parse(&raw).expect("parse synthetic v2");
        let uncomp_bytes = usize::try_from(container.total_uncompressed_bytes).expect("u64->usize");
        let mut xpress = XpressHuffmanDecoder::new();
        let mut zstd = None;
        let mut comp_scratch = Vec::new();
        let mut out = Vec::with_capacity(uncomp_bytes);

        // Warmup
        container
            .decompress_chunk_range_from_reader_with_cap(
                &SliceReader(&raw),
                0,
                container.chunks.len(),
                uncomp_bytes,
                DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                &mut xpress,
                &mut zstd,
                &mut comp_scratch,
                &mut out,
                None,
            )
            .expect("warmup");
        assert_eq!(out.len(), uncomp_bytes);

        let mut samples_ms = Vec::new();
        let bench_start = Instant::now();
        while bench_start.elapsed() < Duration::from_secs(1) || samples_ms.len() < 11 {
            let t0 = Instant::now();
            container
                .decompress_chunk_range_from_reader_with_cap(
                    &SliceReader(black_box(&raw)),
                    0,
                    container.chunks.len(),
                    uncomp_bytes,
                    DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                    &mut xpress,
                    &mut zstd,
                    &mut comp_scratch,
                    &mut out,
                    None,
                )
                .expect("decompress");
            black_box(out.as_slice());
            samples_ms.push(t0.elapsed().as_secs_f64() * 1_000.0);
        }
        samples_ms.sort_by(f64::total_cmp);
        let median_ms = samples_ms[samples_ms.len() / 2];
        let mb_per_sec = (uncomp_bytes as f64) / (1_000_000.0 * (median_ms / 1_000.0));
        println!(
            "  {label:<24} median={median_ms:7.3} ms  output={mb_per_sec:8.2} MB/s  ({} samples)",
            samples_ms.len()
        );
    }
}

#[expect(clippy::cast_precision_loss)]
fn main() {
    run_string_decode_benchmarks();
    run_wide_cd_benchmarks();
    run_v2_multichunk_benchmarks();

    let Some(bak_path) = resolve_xpress_bak() else {
        eprintln!(
            "\nSkipping p0_xpress.bak throughput benchmark: p0_xpress.bak not found \
             (set UNBAK_TESTDATA_CACHE or populate $HOME/.cache/unbak-testdata/p0)."
        );
        return;
    };

    let raw = fs::read(&bak_path).expect("read p0_xpress.bak");
    let container = BakContainer::parse(&raw).expect("parse MSSQLBAK v2 container");
    let compressed_bytes = raw.len();
    let uncompressed_bytes =
        usize::try_from(container.total_uncompressed_bytes).expect("u64->usize");
    let ratio = uncompressed_bytes as f64 / compressed_bytes as f64;

    println!("=== unbak P0 single-core decode throughput benchmark ===");
    println!(
        "Input: p0_xpress.bak ({compressed_bytes} B compressed -> {uncompressed_bytes} B MTF, \
         ratio {ratio:.2}x, {} chunks)",
        container.chunks.len()
    );

    // Warm-up + discover catalog once to obtain full-table projections.
    let mut decoder = XpressHuffmanDecoder::new();
    let mut zstd_decoder = None;
    let mut comp_scratch = Vec::new();
    let mut mtf_buf = Vec::with_capacity(uncompressed_bytes);
    container
        .decompress_chunk_range_from_reader_with_cap(
            &SliceReader(&raw),
            0,
            container.chunks.len(),
            uncompressed_bytes,
            DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
            &mut decoder,
            &mut zstd_decoder,
            &mut comp_scratch,
            &mut mtf_buf,
            None,
        )
        .expect("warmup decompress");
    let pages = extract_mqda_pages(&mtf_buf).expect("warmup mtf");
    let discovered = discover_catalog(&pages).expect("warmup catalog");

    let matrix_id = TableId::new("dbo", "p0_types_matrix");
    let matrix_cols: Vec<String> = discovered
        .catalog
        .table(&matrix_id)
        .expect("p0_types_matrix")
        .columns
        .iter()
        .map(|c| c.name.clone())
        .collect();
    let matrix_proj = Projection::for_table(&matrix_id, matrix_cols).expect("matrix proj");

    let patients_id = TableId::new("dbo", "p0_synthetic_patients");
    let patients_cols: Vec<String> = discovered
        .catalog
        .table(&patients_id)
        .expect("p0_synthetic_patients")
        .columns
        .iter()
        .map(|c| c.name.clone())
        .collect();
    let patients_proj = Projection::for_table(&patients_id, patients_cols).expect("patients proj");

    // 1) Pure single-core MS-XCA XPRESS decompression throughput.
    let mut xpress_iters: u64 = 0;
    let start = Instant::now();
    while start.elapsed() < MIN_BENCH_DURATION {
        container
            .decompress_chunk_range_from_reader_with_cap(
                &SliceReader(black_box(&raw)),
                0,
                container.chunks.len(),
                uncompressed_bytes,
                DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                &mut decoder,
                &mut zstd_decoder,
                &mut comp_scratch,
                &mut mtf_buf,
                None,
            )
            .expect("xpress decompress");
        black_box(mtf_buf.as_slice());
        xpress_iters += 1;
    }
    let xpress_elapsed = start.elapsed().as_secs_f64();
    let xpress_comp_mb_s =
        (xpress_iters as f64 * compressed_bytes as f64) / (1_000_000.0 * xpress_elapsed);
    let xpress_uncomp_mb_s =
        (xpress_iters as f64 * uncompressed_bytes as f64) / (1_000_000.0 * xpress_elapsed);
    let xpress_cores = (TARGET_THROUGHPUT_MB_PER_SEC / xpress_comp_mb_s).ceil();

    println!("\n[1] XPRESS Decompression Only ({xpress_iters} iters in {xpress_elapsed:.2} s):");
    println!("    Compressed input   : {xpress_comp_mb_s:8.2} MB/s per core");
    println!("    Decompressed output: {xpress_uncomp_mb_s:8.2} MB/s per core");
    println!("    Cores for 1.4 GB/s : {xpress_cores:.0} cores (compressed input)");

    // 2) Full end-to-end `.bak` XPRESS -> MTF -> Page -> Record -> Arrow (both tables).
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("bench-decode-throughput"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let matrix_sel = Selection::new(matrix_id, matrix_proj);
    let patients_sel = Selection::new(patients_id, patients_proj);
    let mut e2e_iters: u64 = 0;
    let mut total_rows_per_iter = 0usize;
    let start = Instant::now();
    while start.elapsed() < MIN_BENCH_DURATION {
        container
            .decompress_chunk_range_from_reader_with_cap(
                &SliceReader(black_box(&raw)),
                0,
                container.chunks.len(),
                uncompressed_bytes,
                DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                &mut decoder,
                &mut zstd_decoder,
                &mut comp_scratch,
                &mut mtf_buf,
                None,
            )
            .expect("e2e decompress");
        let (b1, b2) = rt.block_on(async {
            let source = MssqlBakSource::from_bytes(mtf_buf.clone());
            let matrix_plan = source.plan(&ctx, &matrix_sel).await.expect("plan matrix");
            let mut b1 = Vec::new();
            for part in &matrix_plan.partitions {
                let batches: Vec<RecordBatch> = source
                    .read(&ctx, part)
                    .await
                    .expect("read matrix")
                    .try_collect()
                    .await
                    .expect("collect matrix");
                b1.extend(batches);
            }
            let patients_plan = source
                .plan(&ctx, &patients_sel)
                .await
                .expect("plan patients");
            let mut b2 = Vec::new();
            for part in &patients_plan.partitions {
                let batches: Vec<RecordBatch> = source
                    .read(&ctx, part)
                    .await
                    .expect("read patients")
                    .try_collect()
                    .await
                    .expect("collect patients");
                b2.extend(batches);
            }
            (b1, b2)
        });
        total_rows_per_iter = b1.iter().map(RecordBatch::num_rows).sum::<usize>()
            + b2.iter().map(RecordBatch::num_rows).sum::<usize>();
        black_box((&b1, &b2));
        e2e_iters += 1;
    }
    let e2e_elapsed = start.elapsed().as_secs_f64();
    let e2e_comp_mb_s = (e2e_iters as f64 * compressed_bytes as f64) / (1_000_000.0 * e2e_elapsed);
    let e2e_uncomp_mb_s =
        (e2e_iters as f64 * uncompressed_bytes as f64) / (1_000_000.0 * e2e_elapsed);
    let e2e_cores = (TARGET_THROUGHPUT_MB_PER_SEC / e2e_comp_mb_s).ceil();

    println!(
        "\n[2] Full E2E XPRESS -> MTF -> Page -> Record -> Arrow ({e2e_iters} iters, \
         {total_rows_per_iter} rows/iter in {e2e_elapsed:.2} s):"
    );
    println!("    Compressed input   : {e2e_comp_mb_s:8.2} MB/s per core");
    println!("    Decompressed output: {e2e_uncomp_mb_s:8.2} MB/s per core");
    println!("    Cores for 1.4 GB/s : {e2e_cores:.0} cores (compressed input)");
}
