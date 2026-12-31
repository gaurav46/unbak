//! Shared synthetic SQL Server page, catalog, MTF, and `MSSQLBAK` v2 container builders for
//! `source-mssql-bak` integration tests.

#![expect(dead_code, clippy::expect_used)]

use std::borrow::Cow;

use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use source_mssql_bak::container::CHUNK_HEADER_SIZE;
use source_mssql_bak::lob::BLOB_FRAGMENT_HEADER_SIZE;
use source_mssql_bak::page::{PAGE_HEADER_SIZE, PAGE_SIZE, PageLsn};
use source_mssql_bak::selective::PFS_FLAG_ALLOCATED;

/// Boot page `(file_id = 1, page_id = 9)` offset of `dbi_checkptLSN` relative to slot 0.
const BOOT_CHECKPT_LSN_OFFSET: usize = 348;

/// Boot page `(file_id = 1, page_id = 9)` offset of `dbi_diffBaseLSN` relative to slot 0.
const BOOT_DIFF_BASE_LSN_OFFSET: usize = 372;

/// Encode a UTF-8 string as little-endian UTF-16 bytes.
pub fn encode_utf16le(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

/// Build a synthetic SQL Server system-table record with optional UTF-16LE variable-length name.
pub fn make_sys_record(
    status_a: u8,
    fixed_payload: &[u8],
    var_name_utf16: Option<&str>,
) -> Vec<u8> {
    let mut rec = Vec::new();
    let has_var = var_name_utf16.is_some();
    rec.push(status_a | if has_var { 0x30 } else { 0x10 });
    rec.push(0x00);
    let fixed_len = u16::try_from(4 + fixed_payload.len()).expect("fixed_len");
    rec.extend_from_slice(&fixed_len.to_le_bytes());
    rec.extend_from_slice(fixed_payload);
    rec.extend_from_slice(&1u16.to_le_bytes());
    rec.push(0x00);
    if let Some(name) = var_name_utf16 {
        let name_bytes = encode_utf16le(name);
        rec.extend_from_slice(&1u16.to_le_bytes());
        let end = u16::try_from(rec.len() + 2 + name_bytes.len()).expect("var end");
        rec.extend_from_slice(&end.to_le_bytes());
        rec.extend_from_slice(&name_bytes);
    }
    rec
}

fn build_page_from_slots<'a>(
    obj_id: i32,
    index_id: u16,
    file_id: i16,
    page_id: i32,
    flag_bits: u16,
    lsn: PageLsn,
    slots: impl ExactSizeIterator<Item = Option<&'a [u8]>>,
) -> [u8; PAGE_SIZE] {
    let slot_count = slots.len();
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1; // header_version
    page[1] = 1; // PageType::Data
    page[3] = 0; // level 0
    page[4..6].copy_from_slice(&flag_bits.to_le_bytes());
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&u16::try_from(slot_count).expect("slots").to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
    page[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
    page[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());

    let slot_array_start = PAGE_SIZE - 2 * slot_count;
    let mut cursor = PAGE_HEADER_SIZE;
    for (idx, maybe_rec) in slots.enumerate() {
        let slot_pos = PAGE_SIZE - 2 * (idx + 1);
        if let Some(rec) = maybe_rec {
            assert!(cursor + rec.len() <= slot_array_start);
            page[cursor..cursor + rec.len()].copy_from_slice(rec);
            page[slot_pos..slot_pos + 2]
                .copy_from_slice(&u16::try_from(cursor).expect("slot off").to_le_bytes());
            cursor += rec.len();
        }
        // None leaves slot offset == 0 (empty slot)
    }
    page
}

/// Build an 8 KiB SQL Server data page whose slot array may contain `None` (empty) slots.
pub fn build_page_with_optional_slots(
    obj_id: i32,
    index_id: u16,
    file_id: i16,
    page_id: i32,
    flag_bits: u16,
    lsn: PageLsn,
    slots: &[Option<Vec<u8>>],
) -> [u8; PAGE_SIZE] {
    build_page_from_slots(
        obj_id,
        index_id,
        file_id,
        page_id,
        flag_bits,
        lsn,
        slots.iter().map(|s| s.as_deref()),
    )
}

/// Build an 8 KiB SQL Server data page containing contiguous populated slots.
pub fn build_data_page(
    obj_id: i32,
    index_id: u16,
    file_id: i16,
    page_id: i32,
    flag_bits: u16,
    lsn: PageLsn,
    records: &[Vec<u8>],
) -> [u8; PAGE_SIZE] {
    build_page_from_slots(
        obj_id,
        index_id,
        file_id,
        page_id,
        flag_bits,
        lsn,
        records.iter().map(|r| Some(r.as_slice())),
    )
}

/// Build an 8 KiB SQL Server boot page (`m_type == 13`, page 9) with checkpoint LSN and optional
/// `dbi_diffBaseLSN`.
pub fn build_boot_page(
    db_name: &str,
    checkpt_lsn: PageLsn,
    diff_base_lsn: Option<PageLsn>,
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 13; // PageType::Boot
    page[22..24].copy_from_slice(&1u16.to_le_bytes());
    page[32..36].copy_from_slice(&9i32.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());

    let name_bytes = encode_utf16le(db_name);
    page[96 + 52..96 + 52 + name_bytes.len()].copy_from_slice(&name_bytes);
    page[96 + BOOT_CHECKPT_LSN_OFFSET..96 + BOOT_CHECKPT_LSN_OFFSET + 4]
        .copy_from_slice(&checkpt_lsn.vlf_seq.to_le_bytes());
    page[96 + BOOT_CHECKPT_LSN_OFFSET + 4..96 + BOOT_CHECKPT_LSN_OFFSET + 8]
        .copy_from_slice(&checkpt_lsn.block_offset.to_le_bytes());
    page[96 + BOOT_CHECKPT_LSN_OFFSET + 8..96 + BOOT_CHECKPT_LSN_OFFSET + 10]
        .copy_from_slice(&checkpt_lsn.slot_number.to_le_bytes());
    if let Some(diff_lsn) = diff_base_lsn {
        page[96 + BOOT_DIFF_BASE_LSN_OFFSET..96 + BOOT_DIFF_BASE_LSN_OFFSET + 4]
            .copy_from_slice(&diff_lsn.vlf_seq.to_le_bytes());
        page[96 + BOOT_DIFF_BASE_LSN_OFFSET + 4..96 + BOOT_DIFF_BASE_LSN_OFFSET + 8]
            .copy_from_slice(&diff_lsn.block_offset.to_le_bytes());
        page[96 + BOOT_DIFF_BASE_LSN_OFFSET + 8..96 + BOOT_DIFF_BASE_LSN_OFFSET + 10]
            .copy_from_slice(&diff_lsn.slot_number.to_le_bytes());
    }
    page
}

/// Pages below this id hold system tables and `IAM` chains in these fixtures. Real backups always
/// mark such pages as allocated.
const FIRST_USER_PAGE: usize = 48;

/// Build an 8 KiB PFS page (`m_type == 11`, page 1) marking `allocated_pages` as allocated.
pub fn build_pfs_page(allocated_pages: &[usize]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 11; // PageType::Pfs
    page[22..24].copy_from_slice(&1u16.to_le_bytes());
    page[32..36].copy_from_slice(&1i32.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    page[98..100].copy_from_slice(&8092u16.to_le_bytes());
    page[100..100 + FIRST_USER_PAGE].fill(PFS_FLAG_ALLOCATED);
    for &p in allocated_pages {
        page[100 + p] = PFS_FLAG_ALLOCATED;
    }
    page
}

/// Build an 8 KiB IAM page (`m_type == 10`) marking the given uniform `extents` as allocated.
pub fn build_iam_page(
    page_id: i32,
    obj_id: i32,
    index_id: u16,
    extents: &[usize],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 10; // PageType::Iam
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&2u16.to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    page[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
    page[98..100].copy_from_slice(&94u16.to_le_bytes());
    page[96 + 40..96 + 44].copy_from_slice(&0i32.to_le_bytes());
    page[96 + 44..96 + 46].copy_from_slice(&1i16.to_le_bytes());
    page[192..194].copy_from_slice(&7992u16.to_le_bytes());
    for &ext in extents {
        page[194 + ext / 8] |= 1u8 << (ext % 8);
    }
    page
}

/// Build an 8 KiB `TextMix` LOB page (`m_type == 3`) containing a single `Data` fragment.
pub fn build_lob_page(file_id: i16, page_id: i32, obj_id: i32, payload: &[u8]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 3; // TextMix
    page[22..24].copy_from_slice(&1u16.to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("u16");
    page[96] = 0x08;
    page[98..100].copy_from_slice(&frag_len.to_le_bytes());
    page[108..110].copy_from_slice(&3u16.to_le_bytes()); // Data
    page[110..110 + payload.len()].copy_from_slice(payload);
    page
}

/// Build a single-column non-null `INT` fixed-length data record.
pub fn make_int_record(val: i32) -> Vec<u8> {
    let mut rec = Vec::new();
    rec.push(0x10);
    rec.push(0x00);
    rec.extend_from_slice(&8u16.to_le_bytes());
    rec.extend_from_slice(&val.to_le_bytes());
    rec.extend_from_slice(&1u16.to_le_bytes());
    rec.push(0x00);
    rec
}

/// Wrap raw 8 KiB pages into a synthetic MTF stream padded via `SPAD` to a multiple of
/// `align_bytes` (typically `65_536` or `32_768`).
pub fn wrap_pages_in_mtf(pages: &[[u8; PAGE_SIZE]], align_bytes: usize) -> Vec<u8> {
    assert!(align_bytes > 0);
    let mut mtf = Vec::new();
    let mut tape = vec![0u8; 60];
    tape[0..4].copy_from_slice(b"TAPE");
    tape[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&tape);
    let mut spad = [0u8; 22];
    spad[0..4].copy_from_slice(b"SPAD");
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]);

    let mut dblk = vec![0u8; 60];
    dblk[0..4].copy_from_slice(b"MSDA");
    dblk[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&dblk);

    let mqda_len = u64::try_from(pages.len() * PAGE_SIZE + 2).expect("u64");
    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    mtf.extend_from_slice(&mqda);
    mtf.extend_from_slice(&[0u8; 2]);
    for p in pages {
        mtf.extend_from_slice(p);
    }

    let after_spad = mtf.len() + 22;
    let target = after_spad.next_multiple_of(align_bytes);
    let spad_len = u64::try_from(target - after_spad).expect("u64");
    let mut spad2 = [0u8; 22];
    spad2[0..4].copy_from_slice(b"SPAD");
    spad2[8..16].copy_from_slice(&spad_len.to_le_bytes());
    mtf.extend_from_slice(&spad2);
    mtf.resize(target, 0);
    mtf
}

/// Chunk compression mode for [`wrap_mtf_in_mssqlbak_v2`].
#[derive(Clone, Copy, Debug)]
pub enum MssqlBakCompression {
    /// Header algorithm = 3 (XPRESS), chunks stored uncompressed (`0x20`).
    UncompressedXpress,
    /// Header algorithm = 4 (ZSTD), chunks compressed with ZSTD (`0x21`) with `0x20` fallback.
    Zstd,
}

/// Container trailer layout for [`wrap_mtf_in_mssqlbak_v2`].
#[derive(Clone, Copy, Debug)]
pub enum MssqlBakTrailer {
    /// 4-byte `0x24` end marker.
    EndMarker,
    /// 28-byte `0x2c` header followed immediately by `u32` entry count and `(uncomp, comp)` pairs.
    SeekIndex28 {
        /// Record every `stride`-th chunk in the seek index (e.g. `1` for every chunk).
        stride: usize,
    },
    /// 40-byte `0x2c` header (`entry_count` at bytes `28..32`) followed by `(uncomp, comp)` pairs.
    SeekIndex40 {
        /// Record every `stride`-th chunk in the seek index (e.g. `4` for every fourth chunk).
        stride: usize,
    },
}

/// Options controlling `MSSQLBAK` v2 container synthesis in [`wrap_mtf_in_mssqlbak_v2`].
#[derive(Clone, Copy, Debug)]
pub struct MssqlBakV2Options {
    /// Leading container header size in bytes (e.g. `4096` or `MSSQLBAK_HEADER_SIZE`).
    pub header_size: usize,
    /// Uncompressed chunk size in bytes (multiple of 512, `<= 65_536`).
    pub chunk_size: usize,
    /// Compression algorithm and chunk encoding.
    pub compression: MssqlBakCompression,
    /// Container trailer encoding.
    pub trailer: MssqlBakTrailer,
}

/// Wrap an MTF byte stream in a synthetic `MSSQLBAK` v2 container.
pub fn wrap_mtf_in_mssqlbak_v2(mtf: &[u8], opts: MssqlBakV2Options) -> Vec<u8> {
    assert!(opts.header_size >= 16);
    assert!(opts.chunk_size > 0 && opts.chunk_size.is_multiple_of(512) && opts.chunk_size <= 65536);
    if matches!(opts.compression, MssqlBakCompression::UncompressedXpress) {
        assert!(mtf.len().is_multiple_of(opts.chunk_size));
    }

    let mut bak = vec![0u8; opts.header_size];
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    let alg: u32 = match opts.compression {
        MssqlBakCompression::UncompressedXpress => 3,
        MssqlBakCompression::Zstd => 4,
    };
    bak[12..16].copy_from_slice(&alg.to_le_bytes());

    let stride = match opts.trailer {
        MssqlBakTrailer::EndMarker => None,
        MssqlBakTrailer::SeekIndex28 { stride } | MssqlBakTrailer::SeekIndex40 { stride } => {
            assert!(stride > 0);
            Some(stride)
        }
    };

    let mut index_entries: Vec<(u64, u64)> = Vec::new();
    for (idx, chunk) in mtf.chunks(opts.chunk_size).enumerate() {
        if let Some(s) = stride
            && idx.is_multiple_of(s)
        {
            let comp_off = u64::try_from(bak.len()).expect("u64");
            let uncomp_off = u64::try_from(idx * opts.chunk_size).expect("u64");
            index_entries.push((uncomp_off, comp_off));
        }

        let data: Cow<'_, [u8]> = if chunk.len().is_multiple_of(512) {
            Cow::Borrowed(chunk)
        } else {
            let mut padded = chunk.to_vec();
            padded.resize(padded.len().next_multiple_of(512), 0);
            Cow::Owned(padded)
        };
        let sectors = u32::try_from(data.len() / 512).expect("sectors");

        match opts.compression {
            MssqlBakCompression::UncompressedXpress => {
                let w0: u32 = 0x20 | (sectors << 8);
                bak.extend_from_slice(&w0.to_le_bytes());
                bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
                bak.extend_from_slice(&data);
            }
            MssqlBakCompression::Zstd => {
                let comp = compress_to_vec(data.as_ref(), CompressionLevel::Fastest);
                if comp.len() < data.len() {
                    let comp_len_u32 = u32::try_from(comp.len()).expect("comp len");
                    let w0: u32 = 0x21 | (sectors << 8) | (comp_len_u32 << 16);
                    bak.extend_from_slice(&w0.to_le_bytes());
                    bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
                    bak.extend_from_slice(&comp);
                } else {
                    let w0: u32 = 0x20 | (sectors << 8);
                    bak.extend_from_slice(&w0.to_le_bytes());
                    bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
                    bak.extend_from_slice(&data);
                }
            }
        }
    }

    match opts.trailer {
        MssqlBakTrailer::EndMarker => {
            bak.extend_from_slice(&0x24u32.to_le_bytes());
        }
        MssqlBakTrailer::SeekIndex28 { .. } => {
            let w_end: u32 = 0x2c;
            bak.extend_from_slice(&w_end.to_le_bytes());
            bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            let entry_count = u32::try_from(index_entries.len()).expect("u32");
            bak.extend_from_slice(&entry_count.to_le_bytes());
            for (uncomp, comp) in index_entries {
                bak.extend_from_slice(&uncomp.to_le_bytes());
                bak.extend_from_slice(&comp.to_le_bytes());
            }
        }
        MssqlBakTrailer::SeekIndex40 { .. } => {
            let mut trailer_hdr = [0u8; 40];
            trailer_hdr[0] = 0x2c;
            let entry_count = u32::try_from(index_entries.len()).expect("u32");
            trailer_hdr[28..32].copy_from_slice(&entry_count.to_le_bytes());
            bak.extend_from_slice(&trailer_hdr);
            for (uncomp, comp) in index_entries {
                bak.extend_from_slice(&uncomp.to_le_bytes());
                bak.extend_from_slice(&comp.to_le_bytes());
            }
        }
    }

    let aligned = bak.len().next_multiple_of(4096);
    bak.resize(aligned, 0);
    bak
}
