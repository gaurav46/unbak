//! Comprehensive unit & integration tests for `xpress`, `zstd_codec`, `container`, `mtf`,
//! and `crypto`.
//!
//! Exercises MS-XCA secondary Huffman tables, extended match lengths (`u8`/`u16`/`u32`), non-zero
//! offset bits, ZSTD frame bomb caps, `MSSQLBAK` v2 framing/XPRESS/padding/cancellation, MTF
//! `SFMB` and stream errors, and AES-256-CBC/CTR & TDE error paths.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use source_mssql_bak::container::BakContainer;
use source_mssql_bak::crypto::{
    AES_256_KEY_LEN, AES_BLOCK_LEN, BackupCipherMode, BackupStreamDecryptor, TdePageDecryptor,
    compute_page_checksum, encrypt_tde_page, stamp_page_checksum,
};
use source_mssql_bak::error::BakError;
use source_mssql_bak::mtf::extract_mqda_pages;
use source_mssql_bak::page::PAGE_SIZE;
use source_mssql_bak::reader::SliceReader;
use source_mssql_bak::xpress::{
    MAX_XPRESS_CHUNK_OUTPUT, XpressHuffmanDecoder, decompress_xpress_huffman,
    decompress_xpress_huffman_budgeted,
};
use source_mssql_bak::zstd_codec::{
    MAX_ZSTD_CHUNK_OUTPUT, ZSTD_FRAME_MAGIC, ZstdChunkDecoder, decompress_zstd,
    decompress_zstd_budgeted,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Error as CoreError, SecretBytes};

/// Pack a 512-symbol MS-XCA Huffman length table (256 bytes, 4 bits per symbol).
fn pack_xpress_table(lengths: &[(usize, u8)]) -> [u8; 256] {
    let mut table = [0u8; 256];
    for &(sym, len) in lengths {
        let byte_idx = sym / 2;
        if sym % 2 == 0 {
            table[byte_idx] |= len & 0x0F;
        } else {
            table[byte_idx] |= (len & 0x0F) << 4;
        }
    }
    table
}

/// Helper to pack MSB-first bits into MS-XCA 16-bit LE words.
struct XpressBitWriter {
    words: Vec<u16>,
    cur: u16,
    bits_used: u8,
}

impl XpressBitWriter {
    fn new() -> Self {
        Self {
            words: Vec::new(),
            cur: 0,
            bits_used: 0,
        }
    }

    fn push_bits(&mut self, value: u32, count: u8) {
        for i in (0..count).rev() {
            let bit = u16::try_from((value >> i) & 1).expect("bit");
            self.cur = (self.cur << 1) | bit;
            self.bits_used += 1;
            if self.bits_used == 16 {
                self.words.push(self.cur);
                self.cur = 0;
                self.bits_used = 0;
            }
        }
    }

    fn finish(mut self) -> Vec<u8> {
        if self.bits_used > 0 {
            self.cur <<= 16 - self.bits_used;
            self.words.push(self.cur);
        }
        // Always ensure at least 2 words for the initial 32-bit MS-XCA bitbuf load.
        while self.words.len() < 2 {
            self.words.push(0);
        }
        let mut out = Vec::with_capacity(self.words.len() * 2);
        for w in self.words {
            out.extend_from_slice(&w.to_le_bytes());
        }
        out
    }
}

#[tokio::test]
async fn xpress_secondary_huffman_table_match_extensions_and_error_paths() {
    let mut dec = XpressHuffmanDecoder::default();
    let mut out = Vec::new();

    // 1. expected_out_len == 0 -> Ok(())
    dec.decompress_into(&[], 0, &mut out).expect("zero len");
    assert!(out.is_empty());

    // 2. Bomb limits (> MAX_XPRESS_CHUNK_OUTPUT) both direct and budgeted
    assert!(matches!(
        dec.decompress_into(&[0u8; 260], MAX_XPRESS_CHUNK_OUTPUT + 1, &mut out),
        Err(BakError::DecompressionBomb { .. })
    ));
    let budget = ByteBudget::new(1024 * 1024).expect("budget");
    assert!(matches!(
        decompress_xpress_huffman_budgeted(
            &mut dec,
            &[0u8; 260],
            MAX_XPRESS_CHUNK_OUTPUT + 1,
            &budget,
        )
        .await,
        Err(BakError::DecompressionBomb { .. })
    ));

    // 3. Complete canonical Huffman tree with 12-bit secondary subtable codes:
    //    'A'->1, 'B'->2, ..., 'K'->11, 'L'->12 (0b1111_1111_1110), 'M'->12 (0b1111_1111_1111)
    let mut lens = Vec::new();
    for i in 0..11usize {
        lens.push((usize::from(b'A') + i, u8::try_from(i + 1).expect("len")));
    }
    lens.push((usize::from(b'L'), 12));
    lens.push((usize::from(b'M'), 12));
    let table_sec = pack_xpress_table(&lens);

    let mut bw = XpressBitWriter::new();
    // Emit 'L' (12 bits: 0xFFE), 'M' (12 bits: 0xFFF), 'A' (1 bit: 0), 'L' (12 bits: 0xFFE)
    // Total 37 bits -> forces multiple 16-bit refills (extra_bits < 0)!
    bw.push_bits(0xFFE, 12);
    bw.push_bits(0xFFF, 12);
    bw.push_bits(0, 1);
    bw.push_bits(0xFFE, 12);
    let mut stream_sec = table_sec.to_vec();
    stream_sec.extend_from_slice(&bw.finish());
    let decoded_sec = decompress_xpress_huffman(&stream_sec, 4).expect("secondary decode");
    assert_eq!(decoded_sec, b"LMAL");

    // 4. Unassigned Huffman code (entry == 0): only 'A' has len 1 (code 0); bitstream starts with 1
    let table_unassigned = pack_xpress_table(&[(usize::from(b'A'), 1)]);
    let mut stream_unassigned = table_unassigned.to_vec();
    stream_unassigned.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF]);
    assert!(matches!(
        decompress_xpress_huffman(&stream_unassigned, 1),
        Err(BakError::InvalidXpress { .. })
    ));

    // 5. Extended match lengths (u8 < 255, u16, u32) + non-zero offset_bits + non-overlapping copy
    //    4 equal-length 2-bit symbols:
    //    'X' (0x58) -> 00
    //    'Y' (0x59) -> 01
    //    match(offset_bits=1, len_nib=0 -> len=3)  sym = 256 + (1<<4) + 0 = 272 -> 10
    //    match(offset_bits=2, len_nib=15)          sym = 256 + (2<<4) + 15 = 303 -> 11
    let table_match = pack_xpress_table(&[
        (usize::from(b'X'), 2),
        (usize::from(b'Y'), 2),
        (272, 2),
        (303, 2),
    ]);

    // Case 5a: emit "XYXY" (4 bytes), then sym 272 (len=3, offset_bits=1, extra=1 -> offset=2+1=3,
    // non-overlapping copy of "YXY"!), then sym 303 with b=1 (len=15+1+3=19, offset_bits=2, extra=0 -> offset=4).
    // Bit layout:
    //   Initial 32 bits loaded from first 4 bytes (words 0 & 1):
    //   'X'(00) 'Y'(01) 'X'(00) 'Y'(01) -> 8 bits
    //   sym 272(10) + extra_bit(1)      -> 3 bits (11 bits total) -> copies "YXY" (total out 7 bytes: "XYXYYXY")
    //   sym 303(11)                     -> 2 bits (13 bits) -> reads 1 byte from `pos` (= 4) BEFORE reading offset_bits!
    //   offset_bits=2: extra(00)        -> 2 bits (15 bits) -> offset = 4, len = 1+15+3 = 19 -> total out 26 bytes!
    let mut bw_5a = XpressBitWriter::new();
    bw_5a.push_bits(0b00, 2); // X
    bw_5a.push_bits(0b01, 2); // Y
    bw_5a.push_bits(0b00, 2); // X
    bw_5a.push_bits(0b01, 2); // Y
    bw_5a.push_bits(0b10, 2); // sym 272 (offset_bits=1, len=3)
    bw_5a.push_bits(0b1, 1); // offset = (1<<1) + 1 = 3 >= 3 (non-overlapping!)
    bw_5a.push_bits(0b11, 2); // sym 303 (offset_bits=2, len_nib=15)
    bw_5a.push_bits(0b00, 2); // offset = (1<<2) + 0 = 4
    let mut s5a = table_match.to_vec();
    s5a.extend_from_slice(&bw_5a.finish());
    // Byte at `pos = 4` (right after initial 4-byte bitbuf load) is the u8 extra length byte = 1!
    s5a.push(1u8);
    let dec5a = decompress_xpress_huffman(&s5a, 26).expect("5a match u8");
    assert_eq!(&dec5a[..7], b"XYXYYXY");
    assert_eq!(dec5a.len(), 26);

    // Case 5b: sym 303 with b=255, ext16=20 (len = 20 + 3 = 23) + odd trailing byte (read_u16_padded odd path)
    let mut bw_5b = XpressBitWriter::new();
    bw_5b.push_bits(0b00, 2); // X
    bw_5b.push_bits(0b01, 2); // Y
    bw_5b.push_bits(0b00, 2); // X
    bw_5b.push_bits(0b01, 2); // Y
    bw_5b.push_bits(0b11, 2); // sym 303
    bw_5b.push_bits(0b00, 2); // offset = 4
    let mut s5b = table_match.to_vec();
    s5b.extend_from_slice(&bw_5b.finish());
    s5b.push(255u8);
    s5b.extend_from_slice(&20u16.to_le_bytes()); // ext16 = 20 -> match_len = 23
    let dec5b = decompress_xpress_huffman(&s5b, 27).expect("5b match u16");
    assert_eq!(dec5b.len(), 27);

    // Case 5c: sym 303 with b=255, ext16=0, ext32=25 (len = 25 + 3 = 28)
    let mut s5c = table_match.to_vec();
    let mut bw_5c = XpressBitWriter::new();
    bw_5c.push_bits(0b00, 2);
    bw_5c.push_bits(0b01, 2);
    bw_5c.push_bits(0b00, 2);
    bw_5c.push_bits(0b01, 2);
    bw_5c.push_bits(0b11, 2);
    bw_5c.push_bits(0b00, 2);
    s5c.extend_from_slice(&bw_5c.finish());
    s5c.push(255u8);
    s5c.extend_from_slice(&0u16.to_le_bytes());
    s5c.extend_from_slice(&25u32.to_le_bytes());
    let dec5c = decompress_xpress_huffman(&s5c, 32).expect("5c match u32");
    assert_eq!(dec5c.len(), 32);

    // Case 5d: odd-byte payload triggering read_u16_padded single-byte and 0-byte EOF fallback
    let mut s5d = table_match.to_vec();
    s5d.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00]); // 5 bytes (odd!) -> 16 'X's + refill hits 1-byte + 0-byte
    let dec5d = decompress_xpress_huffman(&s5d, 20).expect("5d odd padded");
    assert_eq!(dec5d, vec![b'X'; 20]);
}

#[test]
fn zstd_codec_debug_default_and_bomb_and_corrupt_paths() {
    let dec = ZstdChunkDecoder::default();
    assert!(format!("{dec:?}").contains("ZstdChunkDecoder"));

    // Budgeted expected_len > MAX_ZSTD_CHUNK_OUTPUT -> DecompressionBomb
    let budget = ByteBudget::new(1024 * 1024).expect("budget");
    assert!(matches!(
        decompress_zstd_budgeted(&ZSTD_FRAME_MAGIC, MAX_ZSTD_CHUNK_OUTPUT + 1, &budget),
        Err(BakError::DecompressionBomb { .. })
    ));

    // ZSTD frame with Single_Segment_Flag=1 (bit 5 = 0x20) and FCS_Field_Size=2 (bits 6..7 = 0x80 -> 4-byte FCS)
    // Declare FCS = MAX_ZSTD_CHUNK_OUTPUT + 100 -> DecompressionBomb!
    let mut bomb_fcs_max = Vec::new();
    bomb_fcs_max.extend_from_slice(&ZSTD_FRAME_MAGIC);
    bomb_fcs_max.push(0xA0); // FCS_Flag = 2 (4 bytes), Single_Segment = 1 (no Window_Descriptor)
    let big_fcs = u32::try_from(MAX_ZSTD_CHUNK_OUTPUT + 100).expect("u32");
    bomb_fcs_max.extend_from_slice(&big_fcs.to_le_bytes());
    bomb_fcs_max.extend_from_slice(&[0x01, 0x00, 0x00]); // empty last raw block
    assert!(matches!(
        decompress_zstd(&bomb_fcs_max, 16),
        Err(BakError::DecompressionBomb { .. })
    ));

    // Declare FCS = 1024 > expected_len = 16 (but <= MAX_ZSTD_CHUNK_OUTPUT) -> DecompressionBomb!
    let mut bomb_fcs_hdr = Vec::new();
    bomb_fcs_hdr.extend_from_slice(&ZSTD_FRAME_MAGIC);
    bomb_fcs_hdr.push(0xA0);
    bomb_fcs_hdr.extend_from_slice(&1024u32.to_le_bytes());
    bomb_fcs_hdr.extend_from_slice(&[0x01, 0x00, 0x00]);
    assert!(matches!(
        decompress_zstd(&bomb_fcs_hdr, 16),
        Err(BakError::DecompressionBomb { .. })
    ));

    // Corrupt compressed block inside valid ZSTD frame header -> InvalidZstd
    let mut corrupt_blk = Vec::new();
    corrupt_blk.extend_from_slice(&ZSTD_FRAME_MAGIC);
    corrupt_blk.push(0x20); // Single_Segment=1, FCS_Flag=0 (1-byte FCS)
    corrupt_blk.push(16); // FCS = 16
    // Block header: last=1, block_type=2 (Compressed), block_size=4 -> (4 << 3) | (2 << 1) | 1 = 0x25
    corrupt_blk.extend_from_slice(&[0x25, 0x00, 0x00]);
    corrupt_blk.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF]); // garbage compressed payload
    assert!(matches!(
        decompress_zstd(&corrupt_blk, 16),
        Err(BakError::InvalidZstd { .. })
    ));
}

/// Build a synthetic `MSSQLBAK` v2 header (4096 bytes) for algorithm `algo` (3 = XPRESS, 4 = ZSTD).
fn make_mssqlbak_header(algo: u32) -> Vec<u8> {
    let mut buf = vec![0u8; 4096];
    buf[0..8].copy_from_slice(b"MSSQLBAK");
    buf[8..12].copy_from_slice(&2u32.to_le_bytes()); // version 2
    buf[12..16].copy_from_slice(&algo.to_le_bytes());
    buf
}

#[test]
fn container_mssqlbak_xpress_and_error_branches() {
    // 1. Truncated MSSQLBAK v2 header (< 4096 bytes)
    let mut short_hdr = vec![0u8; 32];
    short_hdr[0..8].copy_from_slice(b"MSSQLBAK");
    short_hdr[8..12].copy_from_slice(&2u32.to_le_bytes());
    short_hdr[12..16].copy_from_slice(&3u32.to_le_bytes());
    assert!(matches!(
        BakContainer::parse(&short_hdr),
        Err(BakError::UnexpectedEof { .. })
    ));

    // 2. Truncated SFMB block (< 4096 bytes)
    let mut trunc_sfmb = make_mssqlbak_header(3);
    trunc_sfmb.extend_from_slice(b"SFMB");
    assert!(matches!(
        BakContainer::parse(&trunc_sfmb),
        Err(BakError::UnexpectedEof { .. })
    ));

    // 3. Compressed chunk with uncomp_sectors == 0 -> DecompressionBomb
    let mut zero_comp = make_mssqlbak_header(3);
    let w0: u32 = 0x21 | (16 << 16);
    zero_comp.extend_from_slice(&w0.to_le_bytes());
    assert!(matches!(
        BakContainer::parse(&zero_comp),
        Err(BakError::DecompressionBomb { .. })
    ));

    // 4. Compressed chunk truncated past EOF -> UnexpectedEof
    let mut trunc_comp = make_mssqlbak_header(3);
    let w0: u32 = 0x21 | (1 << 8) | (500 << 16);
    trunc_comp.extend_from_slice(&w0.to_le_bytes());
    trunc_comp.extend_from_slice(&[0u8; 10]);
    assert!(matches!(
        BakContainer::parse(&trunc_comp),
        Err(BakError::UnexpectedEof { .. })
    ));

    // 5. Raw uncompressed chunk (0x20) with uncomp_sectors == 0 -> DecompressionBomb, and truncated -> UnexpectedEof
    let mut zero_raw = make_mssqlbak_header(3);
    zero_raw.extend_from_slice(&0x20u32.to_le_bytes());
    assert!(matches!(
        BakContainer::parse(&zero_raw),
        Err(BakError::DecompressionBomb { .. })
    ));
    let mut trunc_raw = make_mssqlbak_header(3);
    let w0_raw: u32 = 0x20 | (1 << 8);
    trunc_raw.extend_from_slice(&w0_raw.to_le_bytes());
    assert!(matches!(
        BakContainer::parse(&trunc_raw),
        Err(BakError::UnexpectedEof { .. })
    ));

    // 6. Zero control byte followed by valid zero padding vs non-zero byte
    let mut zero_pad_ok = make_mssqlbak_header(3);
    zero_pad_ok.resize(8192, 0);
    let c_pad = BakContainer::parse(&zero_pad_ok).expect("zero pad ok");
    assert!(c_pad.chunks.is_empty());

    let mut zero_pad_bad = make_mssqlbak_header(3);
    zero_pad_bad.resize(8192, 0);
    zero_pad_bad[4096 + 10] = 0xFF;
    assert!(matches!(
        BakContainer::parse(&zero_pad_bad),
        Err(BakError::InvalidContainer { .. })
    ));

    // 7. Unrecognized chunk control flag 0x77
    let mut bad_flag = make_mssqlbak_header(3);
    bad_flag.extend_from_slice(&0x77u32.to_le_bytes());
    assert!(matches!(
        BakContainer::parse(&bad_flag),
        Err(BakError::InvalidContainer { .. })
    ));

    // 8. Valid XPRESS MSSQLBAK v2 container -> exercises XPRESS path, bomb cap, and cancellation
    //    in decompress_chunk_range_from_reader!
    let table_a = pack_xpress_table(&[(usize::from(b'A'), 1)]);
    let mut xpress_payload = table_a.to_vec();
    // 512 'A's = 512 zero bits = 64 zero bytes
    xpress_payload.extend_from_slice(&[0u8; 68]);
    let mut xpress_bak = make_mssqlbak_header(3);
    let w0_xp = 0x21u32 | (1u32 << 8) | (u32::try_from(xpress_payload.len()).expect("u32") << 16);
    xpress_bak.extend_from_slice(&w0_xp.to_le_bytes());
    xpress_bak.extend_from_slice(&[0u8; 24]); // remaining 24 bytes of 28-byte chunk header
    xpress_bak.extend_from_slice(&xpress_payload);
    // Pad with 0x24 segment end
    xpress_bak.extend_from_slice(&0x24u32.to_le_bytes());

    let parsed_xp = BakContainer::parse(&xpress_bak).expect("parse xpress bak");
    assert_eq!(parsed_xp.chunks.len(), 1);

    // decompress_chunk_range_from_reader valid, bomb cap, and cancelled
    let mut dec = XpressHuffmanDecoder::new();
    let mut zstd_dec = None;
    let mut comp_scratch = Vec::new();
    let mut uncomp_scratch = Vec::new();
    let mut range_out = Vec::new();
    let cancel = CancellationToken::new();
    parsed_xp
        .decompress_chunk_range_from_reader(
            &SliceReader(&xpress_bak),
            0,
            1,
            4096,
            &mut dec,
            &mut zstd_dec,
            &mut comp_scratch,
            &mut uncomp_scratch,
            &mut range_out,
            Some(&cancel),
        )
        .expect("range xp");
    assert_eq!(range_out, vec![b'A'; 512]);
    assert!(matches!(
        parsed_xp.decompress_chunk_range_from_reader(
            &SliceReader(&xpress_bak),
            0,
            1,
            100,
            &mut dec,
            &mut zstd_dec,
            &mut comp_scratch,
            &mut uncomp_scratch,
            &mut range_out,
            Some(&cancel),
        ),
        Err(BakError::DecompressionBomb { .. })
    ));
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(matches!(
        parsed_xp.decompress_chunk_range_from_reader(
            &SliceReader(&xpress_bak),
            0,
            1,
            4096,
            &mut dec,
            &mut zstd_dec,
            &mut comp_scratch,
            &mut uncomp_scratch,
            &mut range_out,
            Some(&cancelled),
        ),
        Err(BakError::Core(CoreError::Cancelled))
    ));

    // 9. Calling decompress_chunk_range_from_reader on uncompressed MTF -> InvalidContainer
    let mut mtf_tape = vec![0u8; 64];
    mtf_tape[0..4].copy_from_slice(b"TAPE");
    let mtf_container = BakContainer::parse(&mtf_tape).expect("mtf");
    assert!(matches!(
        mtf_container.decompress_chunk_range_from_reader(
            &SliceReader(&mtf_tape),
            0,
            0,
            4096,
            &mut dec,
            &mut zstd_dec,
            &mut comp_scratch,
            &mut uncomp_scratch,
            &mut range_out,
            None,
        ),
        Err(BakError::InvalidContainer { .. })
    ));
}

#[test]
fn mtf_sfmb_and_error_paths() {
    // 1. Trailing zero bytes (< 52 bytes) -> clean EOF
    let pages = extract_mqda_pages(&[0u8; 16]).expect("trailing zeros");
    assert!(pages.is_empty());

    // 2. Trailing non-zero bytes (< 52 bytes) -> UnexpectedEof
    assert!(matches!(
        extract_mqda_pages(b"TAPE"),
        Err(BakError::UnexpectedEof { .. })
    ));

    // 3. SFMB block with offset_to_first_stream == 0 (uses 4096 default) followed by clean EOF
    let mut sfmb_default = vec![0u8; 4096];
    sfmb_default[0..4].copy_from_slice(b"SFMB");
    assert!(
        extract_mqda_pages(&sfmb_default)
            .expect("sfmb 4096")
            .is_empty()
    );

    // 4. SFMB block with explicit offset_to_first_stream = 512
    let mut sfmb_explicit = vec![0u8; 512];
    sfmb_explicit[0..4].copy_from_slice(b"SFMB");
    sfmb_explicit[8..10].copy_from_slice(&512u16.to_le_bytes());
    assert!(
        extract_mqda_pages(&sfmb_explicit)
            .expect("sfmb 512")
            .is_empty()
    );

    // 5. SFMB block with offset_to_first_stream < 52 -> InvalidMtf
    let mut sfmb_small = vec![0u8; 512];
    sfmb_small[0..4].copy_from_slice(b"SFMB");
    sfmb_small[8..10].copy_from_slice(&16u16.to_le_bytes());
    assert!(matches!(
        extract_mqda_pages(&sfmb_small),
        Err(BakError::InvalidMtf { .. })
    ));

    // 6. SFMB block extending past EOF -> UnexpectedEof
    let mut sfmb_eof = vec![0u8; 64];
    sfmb_eof[0..4].copy_from_slice(b"SFMB");
    assert!(matches!(
        extract_mqda_pages(&sfmb_eof),
        Err(BakError::UnexpectedEof { .. })
    ));

    // 7. Block whose offset_to_first_stream exceeds buffer -> UnexpectedEof
    let mut dblk_eof = vec![0u8; 64];
    dblk_eof[0..4].copy_from_slice(b"TAPE");
    dblk_eof[8..10].copy_from_slice(&500u16.to_le_bytes());
    assert!(matches!(
        extract_mqda_pages(&dblk_eof),
        Err(BakError::UnexpectedEof { .. })
    ));

    // 8. Non-printable stream tag -> InvalidMtf
    let mut bad_stream_tag = vec![0u8; 512];
    bad_stream_tag[0..4].copy_from_slice(b"TAPE");
    bad_stream_tag[8..10].copy_from_slice(&52u16.to_le_bytes());
    bad_stream_tag[52..56].copy_from_slice(&[0x01, 0x02, 0x03, 0x04]);
    assert!(matches!(
        extract_mqda_pages(&bad_stream_tag),
        Err(BakError::InvalidMtf { .. })
    ));

    // 9. Stream with non-zero compression_algorithm -> UnsupportedFeature
    let mut comp_stream = vec![0u8; 512];
    comp_stream[0..4].copy_from_slice(b"TAPE");
    comp_stream[8..10].copy_from_slice(&52u16.to_le_bytes());
    comp_stream[52..56].copy_from_slice(b"MQDA");
    comp_stream[52 + 18..52 + 20].copy_from_slice(&1u16.to_le_bytes()); // compression_algorithm = 1
    assert!(matches!(
        extract_mqda_pages(&comp_stream),
        Err(BakError::UnsupportedFeature { .. })
    ));

    // 10. Block ending cleanly at exact stream boundary without SPAD (covers Ok(s_off))
    let mut exact_end = vec![0u8; 52 + 22];
    exact_end[0..4].copy_from_slice(b"TAPE");
    exact_end[8..10].copy_from_slice(&52u16.to_le_bytes());
    exact_end[52..56].copy_from_slice(b"MQCI");
    // length = 0, so s_off advances to 52 + 22 == exact_end.len()!
    assert!(
        extract_mqda_pages(&exact_end)
            .expect("exact end")
            .is_empty()
    );
}

#[test]
fn crypto_accessors_and_error_paths() {
    let make_key = || SecretBytes::new(vec![0x42u8; AES_256_KEY_LEN]);
    let iv = [0x11u8; AES_BLOCK_LEN];

    // BackupStreamDecryptor::mode() + invalid CBC ciphertext lengths
    let cbc_dec = BackupStreamDecryptor::from_secret_bytes(make_key(), BackupCipherMode::Aes256Cbc)
        .expect("cbc");
    assert_eq!(cbc_dec.mode(), BackupCipherMode::Aes256Cbc);
    assert!(matches!(
        cbc_dec.decrypt_stream(&[], &iv, None),
        Err(BakError::Crypto { .. })
    ));
    assert!(matches!(
        cbc_dec.decrypt_stream(&[1, 2, 3], &iv, None),
        Err(BakError::Crypto { .. })
    ));

    // Checksum / TDE wrong page size -> InvalidPage
    let mut short_page = [0u8; 64];
    assert!(matches!(
        compute_page_checksum(&short_page),
        Err(BakError::InvalidPage { .. })
    ));
    assert!(matches!(
        stamp_page_checksum(&mut short_page),
        Err(BakError::InvalidPage { .. })
    ));
    let tde_dec =
        TdePageDecryptor::from_secret_bytes(make_key(), BackupCipherMode::Aes256Cbc).expect("tde");
    assert!(matches!(
        tde_dec.decrypt_page(&short_page, None),
        Err(BakError::InvalidPage { .. })
    ));
    let key_for_enc = make_key();
    assert!(matches!(
        encrypt_tde_page(&short_page, &key_for_enc, BackupCipherMode::Aes256Cbc, None),
        Err(BakError::InvalidPage { .. })
    ));

    // TDE page whose decrypted slot offset is corrupt -> BakError::Crypto
    let mut bad_slot_page = [0u8; PAGE_SIZE];
    bad_slot_page[0] = 1;
    bad_slot_page[1] = 1;
    bad_slot_page[22..24].copy_from_slice(&1u16.to_le_bytes());
    bad_slot_page[32..36].copy_from_slice(&10i32.to_le_bytes());
    bad_slot_page[36..38].copy_from_slice(&1i16.to_le_bytes());
    bad_slot_page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&10u16.to_le_bytes());
    let enc_bad_slot = encrypt_tde_page(
        &bad_slot_page,
        &key_for_enc,
        BackupCipherMode::Aes256Cbc,
        None,
    )
    .expect("enc");
    assert!(matches!(
        tde_dec.decrypt_page(&enc_bad_slot, None),
        Err(BakError::Crypto { .. })
    ));
}
