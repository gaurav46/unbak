//! Integration and regression tests for streaming container indexing and bounded-window metadata
//! scanning in [`MssqlBakSource`].

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::HashSet;
use std::io;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::ThreadId;

use arrow_array::RecordBatch;
use arrow_array::cast::AsArray;
use arrow_array::types::Int32Type;
use futures::TryStreamExt;
use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use source_mssql_bak::catalog::discover_catalog;
use source_mssql_bak::container::{
    BakContainer, CHUNK_HEADER_SIZE, CompressionAlgorithm, MAX_TOTAL_UNCOMPRESSED_BYTES,
    MSSQLBAK_HEADER_SIZE,
};
use source_mssql_bak::fuzzy::measure_fuzzy_backup;
use source_mssql_bak::mtf::extract_mqda_pages;
use source_mssql_bak::page::{PAGE_SIZE, PageLsn};
use source_mssql_bak::reader::BakReadAt;
use source_mssql_bak::selective::PFS_FLAG_ALLOCATED;
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Error as CoreError, Projection, RunId, SampleRequest, Selection, Source,
    TableId,
};

const SIXTY_FOUR_MIB: usize = 64 * 1024 * 1024;
const CHUNK_64K: usize = 64 * 1024;
const SECTOR_SIZE: usize = 512;
const FLAG_COMPRESSED_CHUNK: u8 = 0x21;
const FLAG_UNCOMPRESSED_CHUNK: u8 = 0x20;
const FLAG_SEGMENT_END: u8 = 0x24;

fn encode_utf16le(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

fn make_sys_record(status_a: u8, fixed_payload: &[u8], var_name_utf16: Option<&str>) -> Vec<u8> {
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

fn make_simple_row(id: i32, note: &str) -> Vec<u8> {
    let note_bytes = note.as_bytes();
    let mut rec = vec![0x30, 0x00, 0x08, 0x00];
    rec.extend_from_slice(&id.to_le_bytes());
    rec.extend_from_slice(&2u16.to_le_bytes());
    rec.push(0x00);
    rec.extend_from_slice(&1u16.to_le_bytes());
    let v_end = u16::try_from(rec.len() + 2 + note_bytes.len()).expect("u16");
    rec.extend_from_slice(&v_end.to_le_bytes());
    rec.extend_from_slice(note_bytes);
    rec
}

fn build_page_with_slots(
    obj_id: i32,
    index_id: u16,
    file_id: i16,
    page_id: i32,
    lsn: PageLsn,
    slots: &[Vec<u8>],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 1; // Data
    page[3] = 0; // level 0
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&u16::try_from(slots.len()).expect("u16").to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
    page[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
    page[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());

    let mut cursor = 96usize;
    for (idx, rec) in slots.iter().enumerate() {
        let slot_pos = PAGE_SIZE - 2 * (idx + 1);
        page[cursor..cursor + rec.len()].copy_from_slice(rec);
        page[slot_pos..slot_pos + 2]
            .copy_from_slice(&u16::try_from(cursor).expect("u16").to_le_bytes());
        cursor += rec.len();
    }
    page
}

fn build_boot_page(db_name: &str, checkpt_lsn: PageLsn) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 13;
    page[22..24].copy_from_slice(&1u16.to_le_bytes());
    page[32..36].copy_from_slice(&9i32.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    let name_bytes = encode_utf16le(db_name);
    page[96 + 52..96 + 52 + name_bytes.len()].copy_from_slice(&name_bytes);
    page[96 + 348..96 + 352].copy_from_slice(&checkpt_lsn.vlf_seq.to_le_bytes());
    page[96 + 352..96 + 356].copy_from_slice(&checkpt_lsn.block_offset.to_le_bytes());
    page[96 + 356..96 + 358].copy_from_slice(&checkpt_lsn.slot_number.to_le_bytes());
    page
}

/// Pages below this id hold system tables and `IAM` chains in these fixtures. Real backups always
/// mark such pages as allocated.
const FIRST_USER_PAGE: usize = 48;

fn build_pfs_page(allocated_pages: &[usize]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 11;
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

fn build_iam_page(page_id: i32, obj_id: i32, index_id: u16, extents: &[usize]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 10;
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

/// Build the 9 core pages (boot, PFS, IAM, 5 catalog pages, 1 data page with 3 rows).
fn build_core_pages(
    boot_first: bool,
    data_lsn: PageLsn,
    checkpt_lsn: PageLsn,
) -> (Vec<[u8; PAGE_SIZE]>, TableId, Vec<(i32, String)>) {
    let lsn = PageLsn {
        vlf_seq: 1,
        block_offset: 1,
        slot_number: 1,
    };
    let obj_id = 8001i32;
    let hobt_id = 72_057_594_056_000_001u64;
    let inrow_au_obj = 810i32;
    let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;

    let p_owners = build_page_with_slots(
        27,
        1,
        1,
        20,
        lsn,
        &[make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))],
    );

    let mut obj = vec![0u8; 15];
    obj[0..4].copy_from_slice(&obj_id.to_le_bytes());
    obj[4..8].copy_from_slice(&1i32.to_le_bytes());
    obj[13..15].copy_from_slice(b"U ");
    let p_objs = build_page_with_slots(
        34,
        1,
        1,
        21,
        lsn,
        &[make_sys_record(0, &obj, Some("events"))],
    );

    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&3i64.to_le_bytes());
    let p_rs = build_page_with_slots(5, 0, 1, 22, lsn, &[make_sys_record(0, &rs, None)]);

    let mut au = vec![0u8; 57];
    au[0..8].copy_from_slice(&inrow_auid.to_le_bytes());
    au[8] = 1;
    au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
    au[49..57].copy_from_slice(&1i64.to_le_bytes());
    let p_au = build_page_with_slots(7, 0, 1, 23, lsn, &[make_sys_record(0, &au, None)]);

    let make_col = |colid: i32, xtype: u8, max_len: i16, name: &str| {
        let mut c = vec![0u8; 27];
        c[0..4].copy_from_slice(&obj_id.to_le_bytes());
        c[6..10].copy_from_slice(&colid.to_le_bytes());
        c[10] = xtype;
        c[15..17].copy_from_slice(&max_len.to_le_bytes());
        make_sys_record(0, &c, Some(name))
    };
    let p_cols = build_page_with_slots(
        41,
        1,
        1,
        24,
        lsn,
        &[make_col(1, 56, 4, "id"), make_col(2, 167, 100, "note")],
    );

    let make_rc = |colid: i32, leaf_off: i16, null_bit: u16| {
        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rc[8..12].copy_from_slice(&colid.to_le_bytes()); // rscolid
        rc[12..16].copy_from_slice(&colid.to_le_bytes()); // hbcolid
        rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
        rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
        make_sys_record(0, &rc, None)
    };
    let p_rscols = build_page_with_slots(3, 0, 1, 25, lsn, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]);

    let expected_rows = vec![
        (10, "alpha".to_owned()),
        (20, "beta".to_owned()),
        (30, "gamma".to_owned()),
    ];
    let data_slots: Vec<Vec<u8>> = expected_rows
        .iter()
        .map(|(id, note)| make_simple_row(*id, note))
        .collect();
    let p_data = build_page_with_slots(inrow_au_obj, 0, 1, 80, data_lsn, &data_slots);
    let p_pfs = build_pfs_page(&[80]);
    let p_iam = build_iam_page(40, inrow_au_obj, 0, &[10]); // extent 10 => pages 80..87
    let p_boot = build_boot_page("StreamingTestDb", checkpt_lsn);

    let pages = if boot_first {
        vec![
            p_boot, p_pfs, p_iam, p_owners, p_objs, p_rs, p_au, p_cols, p_rscols, p_data,
        ]
    } else {
        // Place user data page BEFORE boot page and catalog pages to test pre-boot streaming.
        vec![
            p_data, p_pfs, p_iam, p_rscols, p_cols, p_au, p_rs, p_objs, p_owners, p_boot,
        ]
    };

    (pages, TableId::new("dbo", "events"), expected_rows)
}

/// Build an XPRESS single-symbol canonical Huffman payload that decompresses to `len` zero bytes.
fn build_xpress_zero_payload(len: usize) -> Vec<u8> {
    let mut table = [0u8; 256];
    // Symbol 0 has 1-bit code `0`.
    table[0] = 1;
    let mut payload = table.to_vec();
    payload.resize(table.len() + (len / 8) + 4, 0);
    payload
}

/// Build a synthetic `MSSQLBAK` v2 container whose uncompressed MTF stream contains `core_pages`
/// followed by `filler_chunks` compressed 64 KiB chunks of zeroed pages (each chunk = 8 pages).
/// Total uncompressed size is `(core_chunks + filler_chunks + 1) * 64 KiB`.
fn build_large_v2_container(
    algorithm: CompressionAlgorithm,
    core_pages: &[[u8; PAGE_SIZE]],
    filler_chunks: usize,
) -> Vec<u8> {
    let pages_per_chunk = CHUNK_64K / PAGE_SIZE; // 8
    let total_mqda_pages = core_pages.len() + filler_chunks * pages_per_chunk;
    let mqda_len = u64::try_from(total_mqda_pages * PAGE_SIZE + 2).expect("u64");

    // Prefix: TAPE DBLK (60) + SPAD (24) + MSDA DBLK (60) + MQDA hdr (22) + 2-byte align = 168 B.
    let mut prefix = Vec::with_capacity(168 + core_pages.len() * PAGE_SIZE);
    let mut tape = vec![0u8; 60];
    tape[0..4].copy_from_slice(b"TAPE");
    tape[8..10].copy_from_slice(&60u16.to_le_bytes());
    prefix.extend_from_slice(&tape);
    let mut spad = [0u8; 22];
    spad[0..4].copy_from_slice(b"SPAD");
    prefix.extend_from_slice(&spad);
    prefix.extend_from_slice(&[0u8; 2]);

    let mut msda = vec![0u8; 60];
    msda[0..4].copy_from_slice(b"MSDA");
    msda[8..10].copy_from_slice(&60u16.to_le_bytes());
    prefix.extend_from_slice(&msda);

    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    prefix.extend_from_slice(&mqda);
    prefix.extend_from_slice(&[0u8; 2]);
    for p in core_pages {
        prefix.extend_from_slice(p);
    }

    // Pad prefix to a multiple of 64 KiB with zero bytes (part of the zeroed filler pages).
    // Note: those trailing zero bytes are still inside MQDA; compute how many whole filler 64 KiB
    // chunks remain plus a final chunk containing the trailing zero bytes + SPAD.
    let prefix_aligned = prefix.len().next_multiple_of(CHUNK_64K);
    let extra_zeros_in_prefix = prefix_aligned - prefix.len();
    prefix.resize(prefix_aligned, 0);

    // Total MQDA payload bytes after `168 + core_pages.len() * PAGE_SIZE`:
    let total_filler_bytes = filler_chunks * PAGE_SIZE * pages_per_chunk;
    let remaining_filler_bytes = total_filler_bytes
        .checked_sub(extra_zeros_in_prefix)
        .expect("filler_chunks must cover prefix alignment");
    let full_zero_chunks = remaining_filler_bytes / CHUNK_64K;
    let tail_zero_bytes = remaining_filler_bytes % CHUNK_64K;

    let mut tail = vec![0u8; tail_zero_bytes];
    // Append SPAD stream covering the rest of the final 64 KiB chunk.
    let after_spad = tail.len() + 22;
    let tail_aligned = after_spad.next_multiple_of(CHUNK_64K);
    let spad_len = u64::try_from(tail_aligned - after_spad).expect("u64");
    let mut spad2 = [0u8; 22];
    spad2[0..4].copy_from_slice(b"SPAD");
    spad2[8..16].copy_from_slice(&spad_len.to_le_bytes());
    tail.extend_from_slice(&spad2);
    tail.resize(tail_aligned, 0);

    // Pre-compress one 64 KiB zero chunk for the requested algorithm.
    let compressed_zero_chunk = match algorithm {
        CompressionAlgorithm::Xpress => build_xpress_zero_payload(CHUNK_64K),
        CompressionAlgorithm::Zstd => {
            let zeros = vec![0u8; CHUNK_64K];
            compress_to_vec(zeros.as_slice(), CompressionLevel::Fastest)
        }
    };
    let comp_len_u32 = u32::try_from(compressed_zero_chunk.len()).expect("comp len fits u16");
    let sectors_u32 = u32::try_from(CHUNK_64K / SECTOR_SIZE).expect("128 sectors");

    let algo_code: u32 = match algorithm {
        CompressionAlgorithm::Xpress => 3,
        CompressionAlgorithm::Zstd => 4,
    };

    let estimated_size = MSSQLBAK_HEADER_SIZE
        + prefix.len()
        + tail.len()
        + full_zero_chunks * (CHUNK_HEADER_SIZE + compressed_zero_chunk.len())
        + 4096;
    let mut bak = Vec::with_capacity(estimated_size);
    bak.resize(MSSQLBAK_HEADER_SIZE, 0);
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    bak[12..16].copy_from_slice(&algo_code.to_le_bytes());

    let push_uncomp_chunks = |out: &mut Vec<u8>, bytes: &[u8]| {
        for chunk in bytes.as_chunks::<CHUNK_64K>().0 {
            let w0: u32 = u32::from(FLAG_UNCOMPRESSED_CHUNK) | (sectors_u32 << 8);
            out.extend_from_slice(&w0.to_le_bytes());
            out.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            out.extend_from_slice(chunk);
        }
    };

    push_uncomp_chunks(&mut bak, &prefix);

    let comp_w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (sectors_u32 << 8) | (comp_len_u32 << 16);
    for _ in 0..full_zero_chunks {
        bak.extend_from_slice(&comp_w0.to_le_bytes());
        bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        bak.extend_from_slice(&compressed_zero_chunk);
    }

    push_uncomp_chunks(&mut bak, &tail);

    bak.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
    let aligned = bak.len().next_multiple_of(4096);
    bak.resize(aligned, 0);
    bak
}

fn collect_id_note_rows(batches: &[RecordBatch]) -> Vec<(i32, String)> {
    let mut out = Vec::new();
    for batch in batches {
        let ids = batch.column(0).as_primitive::<Int32Type>();
        let notes = batch.column(1).as_string::<i32>();
        for i in 0..batch.num_rows() {
            out.push((ids.value(i), notes.value(i).to_owned()));
        }
    }
    out
}

async fn run_full_lifecycle(
    source: &MssqlBakSource,
    budget: &Arc<ByteBudget>,
    table_id: &TableId,
    expected_rows: &[(i32, String)],
) {
    let ctx = Ctx::new(
        RunId::new("streaming-lifecycle"),
        Arc::clone(budget),
        CancellationToken::new(),
    );

    let catalog = source.discover(&ctx).await.expect("discover");
    assert!(catalog.table(table_id).is_some(), "table discovered");

    let proj =
        Projection::for_table(table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj");

    // Sample
    let sample_batches = source
        .sample(
            &ctx,
            SampleRequest {
                table: table_id.clone(),
                projection: proj.clone(),
                max_rows: 2,
            },
        )
        .await
        .expect("sample stream")
        .try_collect::<Vec<RecordBatch>>()
        .await
        .expect("sample collect");
    assert_eq!(collect_id_note_rows(&sample_batches), expected_rows[..2]);

    // Plan + Read
    let sel = Selection::new(table_id.clone(), proj);
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert!(!plan.partitions.is_empty());

    let mut read_batches = Vec::new();
    for part in &plan.partitions {
        let batches = source
            .read(&ctx, part)
            .await
            .expect("read stream")
            .try_collect::<Vec<RecordBatch>>()
            .await
            .expect("read collect");
        read_batches.extend(batches);
    }
    assert_eq!(collect_id_note_rows(&read_batches), expected_rows);
    assert_eq!(budget.stats().in_use, 0, "all permits released");
}

#[tokio::test]
async fn large_v2_xpress_and_zstd_backups_pass_lifecycle_under_64mib_budget() {
    let lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 10,
        slot_number: 1,
    };
    let (core_pages, table_id, expected_rows) = build_core_pages(true, lsn, lsn);

    // 1,088 filler 64 KiB chunks => ~68 MiB uncompressed (> 64 MiB ByteBudget).
    for (label, algo) in [
        ("XPRESS", CompressionAlgorithm::Xpress),
        ("ZSTD", CompressionAlgorithm::Zstd),
    ] {
        let bak = build_large_v2_container(algo, &core_pages, 1_088);
        let container = BakContainer::parse(&bak).expect("parse container");
        assert!(
            container.total_uncompressed_bytes > u64::try_from(SIXTY_FOUR_MIB).expect("u64"),
            "{label} uncompressed size must exceed 64 MiB"
        );

        let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("64 MiB budget"));
        let source = MssqlBakSource::from_bytes(bak);
        run_full_lifecycle(&source, &budget, &table_id, &expected_rows).await;

        let stats = budget.stats();
        assert_eq!(stats.in_use, 0, "{label} leaked budget");
        assert!(
            stats.peak_in_use <= 24 * 1024 * 1024,
            "{label} peak_in_use ({}) exceeded bounded window + scratch cap",
            stats.peak_in_use
        );
    }
}

/// Virtual uncompressed `TAPE` MTF reader serving > 64 MiB without holding 64 MiB on the heap.
#[derive(Debug)]
struct VirtualLargeTapeReader {
    prefix: Vec<u8>,
    total_len: u64,
    tail: Vec<u8>,
}

impl VirtualLargeTapeReader {
    fn new(core_pages: &[[u8; PAGE_SIZE]], filler_pages: usize) -> Self {
        let total_pages = core_pages.len() + filler_pages;
        let mqda_len = u64::try_from(total_pages * PAGE_SIZE + 2).expect("u64");

        let mut prefix = Vec::with_capacity(168 + core_pages.len() * PAGE_SIZE);
        let mut tape = vec![0u8; 60];
        tape[0..4].copy_from_slice(b"TAPE");
        tape[8..10].copy_from_slice(&60u16.to_le_bytes());
        prefix.extend_from_slice(&tape);
        let mut spad = [0u8; 22];
        spad[0..4].copy_from_slice(b"SPAD");
        prefix.extend_from_slice(&spad);
        prefix.extend_from_slice(&[0u8; 2]);

        let mut msda = vec![0u8; 60];
        msda[0..4].copy_from_slice(b"MSDA");
        msda[8..10].copy_from_slice(&60u16.to_le_bytes());
        prefix.extend_from_slice(&msda);

        let mut mqda = [0u8; 22];
        mqda[0..4].copy_from_slice(b"MQDA");
        mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
        prefix.extend_from_slice(&mqda);
        prefix.extend_from_slice(&[0u8; 2]);
        for p in core_pages {
            prefix.extend_from_slice(p);
        }

        let mut tail = vec![0u8; 24];
        tail[0..4].copy_from_slice(b"SPAD");
        let total_len =
            u64::try_from(prefix.len() + filler_pages * PAGE_SIZE + tail.len()).expect("total_len");

        Self {
            prefix,
            total_len,
            tail,
        }
    }
}

impl BakReadAt for VirtualLargeTapeReader {
    fn len(&self) -> u64 {
        self.total_len
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        let end = offset
            .checked_add(u64::try_from(buf.len()).unwrap_or(u64::MAX))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "overflow"))?;
        if end > self.total_len {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "eof"));
        }
        buf.fill(0);

        let prefix_len = u64::try_from(self.prefix.len()).unwrap_or(u64::MAX);
        if offset < prefix_len {
            let copy_end = end.min(prefix_len);
            let src_start = usize::try_from(offset).unwrap_or(0);
            let src_end = usize::try_from(copy_end).unwrap_or(0);
            buf[..(src_end - src_start)].copy_from_slice(&self.prefix[src_start..src_end]);
        }

        let tail_start = self.total_len - u64::try_from(self.tail.len()).unwrap_or(0);
        if end > tail_start {
            let copy_start = offset.max(tail_start);
            let dst_start = usize::try_from(copy_start - offset).unwrap_or(0);
            let src_start = usize::try_from(copy_start - tail_start).unwrap_or(0);
            let len = usize::try_from(end - copy_start).unwrap_or(0);
            buf[dst_start..dst_start + len].copy_from_slice(&self.tail[src_start..src_start + len]);
        }
        Ok(())
    }
}

#[tokio::test]
async fn large_uncompressed_tape_backup_passes_lifecycle_under_64mib_budget() {
    let lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 10,
        slot_number: 1,
    };
    let (core_pages, table_id, expected_rows) = build_core_pages(true, lsn, lsn);

    // 8,704 filler pages = 68 MiB uncompressed TAPE backup (> 64 MiB ByteBudget).
    let reader = Arc::new(VirtualLargeTapeReader::new(&core_pages, 8_704));
    assert!(reader.len() > u64::try_from(SIXTY_FOUR_MIB).expect("u64"));

    let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("64 MiB budget"));
    let source = MssqlBakSource::from_reader(reader);
    run_full_lifecycle(&source, &budget, &table_id, &expected_rows).await;

    let stats = budget.stats();
    assert_eq!(stats.in_use, 0);
    assert!(
        stats.peak_in_use <= 8 * 1024 * 1024,
        "uncompressed TAPE peak_in_use ({}) exceeded bounded window + scratch cap",
        stats.peak_in_use
    );
}

#[tokio::test]
async fn mssqlbak_v2_over_512mib_succeeds_and_oversized_single_chunk_fails_bomb() {
    let lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 10,
        slot_number: 1,
    };
    let (core_pages, table_id, expected_rows) = build_core_pages(true, lsn, lsn);

    // 8,250 filler 64 KiB ZSTD chunks => ~515.6 MiB uncompressed (> MAX_TOTAL_UNCOMPRESSED_BYTES).
    let bak = build_large_v2_container(CompressionAlgorithm::Zstd, &core_pages, 8_250);
    let container = BakContainer::parse(&bak).expect("parse >512 MiB container");
    assert!(
        container.total_uncompressed_bytes
            > u64::try_from(MAX_TOTAL_UNCOMPRESSED_BYTES).expect("u64"),
        "expected > 512 MiB uncompressed, got {}",
        container.total_uncompressed_bytes
    );

    let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("64 MiB budget"));
    let source = MssqlBakSource::from_bytes(bak).with_config(MssqlBakConfig::default());
    run_full_lifecycle(&source, &budget, &table_id, &expected_rows).await;

    let stats = budget.stats();
    assert_eq!(stats.in_use, 0);
    assert!(
        stats.peak_in_use <= 24 * 1024 * 1024,
        ">512 MiB v2 peak_in_use ({}) exceeded bounded window + scratch cap",
        stats.peak_in_use
    );

    // Oversized single chunk: claim 1 sector (512 B) for a ZSTD chunk that decompresses to 8 KiB.
    let plain_8k = vec![0x5Au8; 8 * 1024];
    let comp = compress_to_vec(plain_8k.as_slice(), CompressionLevel::Fastest);
    let comp_len = u32::try_from(comp.len()).expect("comp len fits u16");
    let mut bomb = vec![0u8; MSSQLBAK_HEADER_SIZE];
    bomb[0..8].copy_from_slice(b"MSSQLBAK");
    bomb[8..12].copy_from_slice(&2u32.to_le_bytes());
    bomb[12..16].copy_from_slice(&4u32.to_le_bytes()); // ZSTD
    let lie_w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (1u32 << 8) | (comp_len << 16);
    bomb.extend_from_slice(&lie_w0.to_le_bytes());
    bomb.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
    bomb.extend_from_slice(&comp);
    bomb.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
    let aligned = bomb.len().next_multiple_of(4096);
    bomb.resize(aligned, 0);

    let bomb_source = MssqlBakSource::from_bytes(bomb);
    let ctx = Ctx::new(
        RunId::new("bomb-check"),
        Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget")),
        CancellationToken::new(),
    );
    let err = bomb_source.discover(&ctx).await.expect_err("must fail");
    assert!(
        matches!(err, CoreError::InvalidInput { .. })
            && err.to_string().contains("decompression limit exceeded"),
        "expected DecompressionBomb error, got {err:?}"
    );
}

#[derive(Debug)]
struct CountingCancellingReader {
    data: Vec<u8>,
    read_calls: AtomicUsize,
    max_single_read: AtomicUsize,
    bytes_read: AtomicU64,
    cancel: Option<(CancellationToken, usize)>,
}

impl BakReadAt for CountingCancellingReader {
    fn len(&self) -> u64 {
        u64::try_from(self.data.len()).unwrap_or(u64::MAX)
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        let n = self.read_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some((ref tok, trigger)) = self.cancel
            && n == trigger
        {
            tok.cancel();
        }
        self.max_single_read.fetch_max(buf.len(), Ordering::SeqCst);
        self.bytes_read
            .fetch_add(u64::try_from(buf.len()).unwrap_or(0), Ordering::SeqCst);
        let start = usize::try_from(offset)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "offset"))?;
        let end = start
            .checked_add(buf.len())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "overflow"))?;
        let slice = self
            .data
            .get(start..end)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "eof"))?;
        buf.copy_from_slice(slice);
        Ok(())
    }
}

#[tokio::test]
async fn ensure_metadata_never_reads_full_file_at_once_and_observes_cancellation_mid_scan() {
    let lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 10,
        slot_number: 1,
    };
    let (core_pages, table_id, _) = build_core_pages(true, lsn, lsn);
    // 320 filler 64 KiB ZSTD chunks => ~20 MiB uncompressed, spanning multiple 8 MiB scan windows.
    let bak = build_large_v2_container(CompressionAlgorithm::Zstd, &core_pages, 320);

    // 1. Full scan: assert no single read equals the full file size.
    let full_reader = Arc::new(CountingCancellingReader {
        data: bak.clone(),
        read_calls: AtomicUsize::new(0),
        max_single_read: AtomicUsize::new(0),
        bytes_read: AtomicU64::new(0),
        cancel: None,
    });
    let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("no-full-read"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let source = MssqlBakSource::from_reader(Arc::clone(&full_reader) as Arc<dyn BakReadAt>);
    let cat = source.discover(&ctx).await.expect("discover");
    assert!(cat.table(&table_id).is_some());
    assert_eq!(budget.stats().in_use, 0);

    let full_reads = full_reader.read_calls.load(Ordering::SeqCst);
    let max_single = full_reader.max_single_read.load(Ordering::SeqCst);
    assert!(
        u64::try_from(max_single).unwrap_or(u64::MAX) < full_reader.len(),
        "ensure_metadata read {max_single} bytes in one call (file len = {})",
        full_reader.len()
    );
    assert!(
        full_reads > 1,
        "expected multiple bounded reads, got {full_reads}"
    );

    // 2. Deterministic mid-scan cancellation halfway through the bounded reads (zero sleeps).
    let cancel_on_read = (full_reads / 2).max(1);
    let cancel = CancellationToken::new();
    let cancel_reader = Arc::new(CountingCancellingReader {
        data: bak,
        read_calls: AtomicUsize::new(0),
        max_single_read: AtomicUsize::new(0),
        bytes_read: AtomicU64::new(0),
        cancel: Some((cancel.clone(), cancel_on_read)),
    });
    let cancel_ctx = Ctx::new(RunId::new("mid-scan-cancel"), Arc::clone(&budget), cancel);
    let cancel_source =
        MssqlBakSource::from_reader(Arc::clone(&cancel_reader) as Arc<dyn BakReadAt>);
    let err = cancel_source
        .discover(&cancel_ctx)
        .await
        .expect_err("must cancel");
    assert!(
        matches!(err, CoreError::Cancelled),
        "expected CoreError::Cancelled, got {err:?}"
    );
    assert_eq!(
        budget.stats().in_use,
        0,
        "budget must be clean after cancel"
    );
    let cancel_reads = cancel_reader.read_calls.load(Ordering::SeqCst);
    assert!(
        cancel_reads < full_reads,
        "cancelled scan ({cancel_reads} reads) should stop well before full scan ({full_reads} reads)"
    );
}

#[tokio::test]
async fn pre_boot_and_out_of_order_pages_match_full_buffer_reference() {
    let checkpt_lsn = PageLsn {
        vlf_seq: 100,
        block_offset: 500,
        slot_number: 1,
    };
    let fuzzy_data_lsn = PageLsn {
        vlf_seq: 100,
        block_offset: 900,
        slot_number: 2,
    };
    // boot_first = false places user data page BEFORE boot page (1:9) and catalog pages.
    let (pages, table_id, expected_rows) = build_core_pages(false, fuzzy_data_lsn, checkpt_lsn);

    // Wrap in an uncompressed TAPE MTF buffer.
    let mut mtf = Vec::new();
    let mut tape = vec![0u8; 60];
    tape[0..4].copy_from_slice(b"TAPE");
    tape[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&tape);
    let mut spad = [0u8; 22];
    spad[0..4].copy_from_slice(b"SPAD");
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]);

    let mut msda = vec![0u8; 60];
    msda[0..4].copy_from_slice(b"MSDA");
    msda[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&msda);
    let mqda_len = u64::try_from(pages.len() * PAGE_SIZE + 2).expect("u64");
    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    mtf.extend_from_slice(&mqda);
    mtf.extend_from_slice(&[0u8; 2]);
    for p in &pages {
        mtf.extend_from_slice(p);
    }
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]);

    // Reference full-buffer results.
    let ref_pages = extract_mqda_pages(&mtf).expect("ref pages");
    let ref_discovered = discover_catalog(&ref_pages).expect("ref catalog");
    let ref_fuzzy = measure_fuzzy_backup(&ref_pages, &ref_discovered, None).expect("ref fuzzy");
    assert!(ref_fuzzy.is_fuzzy());
    assert_eq!(ref_fuzzy.affected_tables, vec![table_id.clone()]);

    let proj =
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj");

    // Streaming MssqlBakSource results.
    let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("pre-boot-equiv"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let source = MssqlBakSource::from_bytes(mtf);
    let streamed_catalog = source.discover(&ctx).await.expect("streamed catalog");
    assert_eq!(streamed_catalog, ref_discovered.catalog);

    let streamed_fuzzy = source.measure_fuzzy_backup(&ctx).await.expect("fuzzy");
    assert_eq!(streamed_fuzzy, ref_fuzzy);

    let sel = Selection::new(table_id.clone(), proj);
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert!(
        plan.warnings.iter().any(|w| w.contains("fuzzy backup")),
        "expected fuzzy warning in ReadPlan, got {:?}",
        plan.warnings
    );

    let mut streamed_batches = Vec::new();
    for part in &plan.partitions {
        let batches = source
            .read(&ctx, part)
            .await
            .expect("read")
            .try_collect::<Vec<RecordBatch>>()
            .await
            .expect("collect");
        streamed_batches.extend(batches);
    }
    assert_eq!(collect_id_note_rows(&streamed_batches), expected_rows);
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn metadata_scan_rejects_single_chunk_exceeding_window_cap_as_decompression_bomb() {
    // A single 64 KiB chunk (128 sectors) must fail with DecompressionBomb when the configured
    // per-window cap (`max_uncompressed_bytes`) is smaller than the chunk (32 KiB).
    let mut bak = vec![0u8; MSSQLBAK_HEADER_SIZE];
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    bak[12..16].copy_from_slice(&3u32.to_le_bytes()); // XPRESS
    let w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (128u32 << 8) | (16u32 << 16);
    bak.extend_from_slice(&w0.to_le_bytes());
    bak.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
    bak.extend_from_slice(&[0u8; 16]);
    bak.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
    let aligned = bak.len().next_multiple_of(4096);
    bak.resize(aligned, 0);

    let source = MssqlBakSource::from_bytes(bak).with_config(MssqlBakConfig {
        max_uncompressed_bytes: 32 * 1024,
        ..MssqlBakConfig::default()
    });
    let ctx = Ctx::new(
        RunId::new("window-bomb-check"),
        Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget")),
        CancellationToken::new(),
    );
    let err = source
        .discover(&ctx)
        .await
        .expect_err("chunk exceeding per-window cap must fail");
    assert!(
        matches!(err, CoreError::InvalidInput { .. })
            && err.to_string().contains("decompression limit exceeded"),
        "expected DecompressionBomb error, got {err:?}"
    );
}

/// Reader wrapper that records the set of OS thread IDs executing Phase 2 reads (excluding the
/// initial container header probe at offset 0).
#[derive(Debug)]
struct ThreadTrackingReader {
    inner: Arc<dyn BakReadAt>,
    header_reads_to_skip: usize,
    read_count: AtomicUsize,
    phase2_threads: Mutex<HashSet<ThreadId>>,
}

impl ThreadTrackingReader {
    fn new(inner: Arc<dyn BakReadAt>, header_reads_to_skip: usize) -> Self {
        Self {
            inner,
            header_reads_to_skip,
            read_count: AtomicUsize::new(0),
            phase2_threads: Mutex::new(HashSet::new()),
        }
    }

    fn phase2_thread_ids(&self) -> HashSet<ThreadId> {
        self.phase2_threads.lock().expect("lock").clone()
    }
}

impl BakReadAt for ThreadTrackingReader {
    fn len(&self) -> u64 {
        self.inner.len()
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        if self.read_count.fetch_add(1, Ordering::SeqCst) >= self.header_reads_to_skip {
            self.phase2_threads
                .lock()
                .expect("lock")
                .insert(std::thread::current().id());
        }
        self.inner.read_exact_at(offset, buf)
    }
}

fn build_uncompressed_mtf_bytes(pages: &[[u8; PAGE_SIZE]]) -> Vec<u8> {
    let mut mtf = Vec::with_capacity(192 + pages.len() * PAGE_SIZE);
    let mut tape = vec![0u8; 60];
    tape[0..4].copy_from_slice(b"TAPE");
    tape[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&tape);
    let mut spad = [0u8; 22];
    spad[0..4].copy_from_slice(b"SPAD");
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]);

    let mut msda = vec![0u8; 60];
    msda[0..4].copy_from_slice(b"MSDA");
    msda[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&msda);

    let mqda_len = u64::try_from(pages.len() * PAGE_SIZE + 2).expect("u64");
    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    mtf.extend_from_slice(&mqda);
    mtf.extend_from_slice(&[0u8; 2]);
    for p in pages {
        mtf.extend_from_slice(p);
    }
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]);
    mtf
}

#[tokio::test]
async fn multi_window_v2_and_uncompressed_metadata_equivalence_on_single_blocking_thread() {
    let checkpt_lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 100,
        slot_number: 1,
    };
    let fuzzy_lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 250,
        slot_number: 2,
    };
    let (core_pages, table_id, expected_rows) = build_core_pages(false, fuzzy_lsn, checkpt_lsn);
    let ref_mtf = build_uncompressed_mtf_bytes(&core_pages);
    let ref_pages = extract_mqda_pages(&ref_mtf).expect("ref pages");
    let ref_discovered = discover_catalog(&ref_pages).expect("ref catalog");
    let ref_fuzzy = measure_fuzzy_backup(&ref_pages, &ref_discovered, None).expect("ref fuzzy");

    let async_thread = std::thread::current().id();
    let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget"));

    // 1. Multi-window uncompressed TAPE (> 4 MiB => >= 5 windows of 1 MiB).
    let tape_inner = Arc::new(VirtualLargeTapeReader::new(&core_pages, 512));
    let tape_tracker = Arc::new(ThreadTrackingReader::new(tape_inner, 1));
    let tape_source = MssqlBakSource::from_reader(Arc::clone(&tape_tracker) as Arc<dyn BakReadAt>);
    let ctx = Ctx::new(
        RunId::new("equiv-uncomp"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    assert_eq!(
        tape_source.discover(&ctx).await.expect("discover tape"),
        ref_discovered.catalog
    );
    let tape_threads = tape_tracker.phase2_thread_ids();
    assert_eq!(
        tape_threads.len(),
        1,
        "all uncompressed Phase 2 windows must execute on one blocking thread"
    );
    assert!(
        !tape_threads.contains(&async_thread),
        "Phase 2 must not execute on the async worker thread"
    );
    assert_eq!(
        tape_source
            .measure_fuzzy_backup(&ctx)
            .await
            .expect("fuzzy tape"),
        ref_fuzzy
    );
    run_full_lifecycle(&tape_source, &budget, &table_id, &expected_rows).await;

    // 2. Multi-window compressed MSSQLBAK v2 (XPRESS and ZSTD, > 16 MiB => >= 3 windows of 8 MiB).
    for algo in [CompressionAlgorithm::Xpress, CompressionAlgorithm::Zstd] {
        let bak = build_large_v2_container(algo, &core_pages, 280);
        let source = MssqlBakSource::from_bytes(bak);
        let ctx_v2 = Ctx::new(
            RunId::new("equiv-v2"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        assert_eq!(
            source.discover(&ctx_v2).await.expect("discover v2"),
            ref_discovered.catalog
        );
        assert_eq!(
            source
                .measure_fuzzy_backup(&ctx_v2)
                .await
                .expect("fuzzy v2"),
            ref_fuzzy
        );
        run_full_lifecycle(&source, &budget, &table_id, &expected_rows).await;
    }
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn uncompressed_mtf_observes_cancellation_mid_scan_and_under_budget_wait() {
    let lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 10,
        slot_number: 1,
    };
    let (core_pages, _, _) = build_core_pages(true, lsn, lsn);
    // ~6 MiB uncompressed TAPE backup => 6 windows of 1 MiB.
    let mut padded_pages = core_pages;
    padded_pages.resize(768, [0u8; PAGE_SIZE]);
    let mtf = build_uncompressed_mtf_bytes(&padded_pages);

    let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget"));

    // Part A: Mid-scan cancellation on read #3 stops well before reading all windows.
    let cancel = CancellationToken::new();
    let cancel_reader = Arc::new(CountingCancellingReader {
        data: mtf.clone(),
        read_calls: AtomicUsize::new(0),
        max_single_read: AtomicUsize::new(0),
        bytes_read: AtomicU64::new(0),
        cancel: Some((cancel.clone(), 3)),
    });
    let ctx = Ctx::new(RunId::new("uncomp-mid-cancel"), Arc::clone(&budget), cancel);
    let source = MssqlBakSource::from_reader(Arc::clone(&cancel_reader) as Arc<dyn BakReadAt>);
    let err = source.discover(&ctx).await.expect_err("must cancel");
    assert!(
        matches!(err, CoreError::Cancelled),
        "expected CoreError::Cancelled, got {err:?}"
    );
    assert_eq!(budget.stats().in_use, 0);
    assert!(
        cancel_reader.read_calls.load(Ordering::SeqCst) <= 4,
        "cancelled uncompressed scan should stop promptly"
    );

    // Part B: Cancellation while waiting on a contended ByteBudget exits cleanly without deadlock.
    let tight_budget = Arc::new(ByteBudget::new(2 * 1024 * 1024).expect("2 MiB budget"));
    let blocker = tight_budget
        .acquire(1_800_000)
        .await
        .expect("hold most of budget");
    let wait_cancel = CancellationToken::new();
    let header_done = Arc::new(tokio::sync::Notify::new());
    let wait_reader = Arc::new(NotifyOnFinalReadReader {
        data: mtf,
        final_read_notified: Arc::clone(&header_done),
        phase2_threads: Mutex::new(HashSet::new()),
        header_skipped: AtomicUsize::new(0),
        notify_on_first_read: true,
    });
    let wait_ctx = Ctx::new(
        RunId::new("uncomp-budget-wait-cancel"),
        Arc::clone(&tight_budget),
        wait_cancel.clone(),
    );
    let wait_source = MssqlBakSource::from_reader(wait_reader as Arc<dyn BakReadAt>);

    let discover_handle = tokio::spawn(async move { wait_source.discover(&wait_ctx).await });
    header_done.notified().await;
    wait_cancel.cancel();

    let wait_err = discover_handle
        .await
        .expect("task join")
        .expect_err("must cancel");
    assert!(
        matches!(wait_err, CoreError::Cancelled),
        "expected CoreError::Cancelled, got {wait_err:?}"
    );
    drop(blocker);
    assert_eq!(tight_budget.stats().in_use, 0);
}

#[tokio::test]
async fn concurrent_metadata_scans_under_tight_budget_are_deadlock_free() {
    let lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 10,
        slot_number: 1,
    };
    let (core_pages, table_id, _) = build_core_pages(true, lsn, lsn);
    // ~20 MiB uncompressed ZSTD v2 => 3 windows of 8 MiB.
    let v2_bak = build_large_v2_container(CompressionAlgorithm::Zstd, &core_pages, 320);
    // ~4 MiB uncompressed TAPE => 5 windows of 1 MiB.
    let tape_reader = Arc::new(VirtualLargeTapeReader::new(&core_pages, 512));

    // Tight 10 MiB budget: fits one 8 MiB v2 window at a time, forcing contention across
    // concurrent scans so any hold-and-wait deadlock would hang.
    let tight_budget = Arc::new(ByteBudget::new(10 * 1024 * 1024).expect("10 MiB budget"));

    let mut handles = Vec::new();
    for i in 0..2 {
        let bak_clone = v2_bak.clone();
        let budget_clone = Arc::clone(&tight_budget);
        let tid = table_id.clone();
        handles.push(tokio::spawn(async move {
            let src = MssqlBakSource::from_bytes(bak_clone);
            let ctx = Ctx::new(
                RunId::new(format!("contend-v2-{i}")),
                budget_clone,
                CancellationToken::new(),
            );
            let cat = src.discover(&ctx).await.expect("contended v2 discover");
            assert!(cat.table(&tid).is_some());
        }));
    }
    for i in 0..2 {
        let reader_clone = Arc::clone(&tape_reader);
        let budget_clone = Arc::clone(&tight_budget);
        let tid = table_id.clone();
        handles.push(tokio::spawn(async move {
            let src = MssqlBakSource::from_reader(reader_clone as Arc<dyn BakReadAt>);
            let ctx = Ctx::new(
                RunId::new(format!("contend-tape-{i}")),
                budget_clone,
                CancellationToken::new(),
            );
            let cat = src.discover(&ctx).await.expect("contended tape discover");
            assert!(cat.table(&tid).is_some());
        }));
    }

    for h in handles {
        h.await.expect("worker task panicked");
    }

    let stats = tight_budget.stats();
    assert_eq!(
        stats.in_use, 0,
        "all permits released after contended scans"
    );
    assert!(
        stats.peak_in_use <= tight_budget.capacity(),
        "peak_in_use ({}) exceeded budget capacity ({})",
        stats.peak_in_use,
        tight_budget.capacity()
    );
}

/// Reader wrapper that notifies an async listener when the final read range reaches EOF
/// (immediately preceding Phase 3 `mtf_parser.finish()` and `acc.finish()`).
#[derive(Debug)]
struct NotifyOnFinalReadReader {
    data: Vec<u8>,
    final_read_notified: Arc<tokio::sync::Notify>,
    phase2_threads: Mutex<HashSet<ThreadId>>,
    header_skipped: AtomicUsize,
    notify_on_first_read: bool,
}

impl BakReadAt for NotifyOnFinalReadReader {
    fn len(&self) -> u64 {
        u64::try_from(self.data.len()).unwrap_or(u64::MAX)
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        let call_idx = self.header_skipped.fetch_add(1, Ordering::SeqCst);
        if call_idx >= 1 {
            self.phase2_threads
                .lock()
                .expect("lock")
                .insert(std::thread::current().id());
        }
        let start = usize::try_from(offset)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "offset"))?;
        let end = start
            .checked_add(buf.len())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "overflow"))?;
        let slice = self
            .data
            .get(start..end)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "eof"))?;
        buf.copy_from_slice(slice);
        if (self.notify_on_first_read && call_idx == 0)
            || (!self.notify_on_first_read && end == self.data.len())
        {
            self.final_read_notified.notify_one();
        }
        Ok(())
    }
}

#[tokio::test(flavor = "current_thread")]
async fn single_threaded_runtime_makes_progress_during_large_page_set_finalization() {
    let lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 10,
        slot_number: 1,
    };
    let (mut pages, table_id, _) = build_core_pages(true, lsn, lsn);

    // Append 2,000 non-zero data pages belonging to the table's allocation unit (`inrow_au_obj = 810`)
    // so Phase 3 `AllocationIndexBuilder::finish` builds a large BTreeMap across multiple windows.
    let inrow_au_obj = 810i32;
    for i in 0..2_000i32 {
        let page_id = 100 + i;
        let row = make_simple_row(1000 + i, "payload");
        pages.push(build_page_with_slots(
            inrow_au_obj,
            0,
            1,
            page_id,
            lsn,
            &[row],
        ));
    }
    let mtf = build_uncompressed_mtf_bytes(&pages);

    let main_thread = std::thread::current().id();
    let final_read_notified = Arc::new(tokio::sync::Notify::new());
    let reader = Arc::new(NotifyOnFinalReadReader {
        data: mtf,
        final_read_notified: Arc::clone(&final_read_notified),
        phase2_threads: Mutex::new(HashSet::new()),
        header_skipped: AtomicUsize::new(0),
        notify_on_first_read: false,
    });

    let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("single-thread-progress"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let source = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>);

    let async_ticks = Arc::new(AtomicUsize::new(0));
    let ticks_bg = Arc::clone(&async_ticks);
    let bg_task = tokio::spawn(async move {
        final_read_notified.notified().await;
        for _ in 0..16 {
            ticks_bg.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
        }
    });

    let cat = source.discover(&ctx).await.expect("discover large set");
    bg_task.await.expect("bg task");

    assert!(cat.table(&table_id).is_some());
    assert_eq!(async_ticks.load(Ordering::SeqCst), 16);
    assert_eq!(budget.stats().in_use, 0);

    let threads = reader.phase2_threads.lock().expect("lock").clone();
    assert_eq!(
        threads.len(),
        1,
        "Phase 2 reads should run on a single blocking worker thread"
    );
    assert!(
        !threads.contains(&main_thread),
        "Phase 2 and Phase 3 must run off the single-threaded Tokio async worker thread"
    );
}

#[tokio::test]
async fn crafted_aliased_catalog_and_dense_iam_backups_fail_within_4mib_budget() {
    const FOUR_MIB: usize = 4 * 1024 * 1024;

    // 1. 16 SYS_SEOBJVALUES_AU (m_objId=9, m_indexId=1) pages with 1,900 slots aliasing offset 96.
    let mut aliased_pages = Vec::new();
    for i in 0..16i32 {
        let mut buf = [0u8; PAGE_SIZE];
        buf[0] = 1; // header_version
        buf[1] = 1; // PageType::Data
        buf[6..8].copy_from_slice(&1u16.to_le_bytes()); // m_indexId = 1
        buf[22..24].copy_from_slice(&1900u16.to_le_bytes()); // m_slotCnt = 1900
        buf[24..28].copy_from_slice(&9i32.to_le_bytes()); // m_objId = 9 (SYS_SEOBJVALUES_AU)
        buf[32..36].copy_from_slice(&(100 + i).to_le_bytes());
        buf[36..38].copy_from_slice(&1i16.to_le_bytes());
        for slot in 0..1900usize {
            let pos = PAGE_SIZE - (slot + 1) * 2;
            buf[pos..pos + 2].copy_from_slice(&96u16.to_le_bytes());
        }
        aliased_pages.push(buf);
    }
    let aliased_mtf = build_uncompressed_mtf_bytes(&aliased_pages);
    let budget = Arc::new(ByteBudget::new(FOUR_MIB).expect("4 MiB budget"));
    let ctx = Ctx::new(
        RunId::new("crafted-aliased-slots"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let err = MssqlBakSource::from_bytes(aliased_mtf)
        .discover(&ctx)
        .await
        .expect_err("aliased slot offsets must fail discovery");
    assert!(
        err.to_string().contains("duplicate non-zero slot offset"),
        "expected duplicate slot error, got: {err:?}"
    );
    assert_eq!(budget.stats().in_use, 0, "all permits released on error");
    assert!(budget.stats().peak_in_use <= FOUR_MIB);

    // 2. 16 PageType::Iam (m_type=10) pages with 7,988-byte 0xFF extent bitmaps (~511 KiB each).
    let mut dense_iam_pages = Vec::new();
    for i in 0..16i32 {
        let mut buf = [0u8; PAGE_SIZE];
        buf[0] = 1; // header_version
        buf[1] = 10; // PageType::Iam
        buf[6..8].copy_from_slice(&256u16.to_le_bytes());
        buf[22..24].copy_from_slice(&2u16.to_le_bytes()); // 2 slots
        buf[24..28].copy_from_slice(&222i32.to_le_bytes());
        buf[32..36].copy_from_slice(&(200 + i * 2).to_le_bytes());
        buf[36..38].copy_from_slice(&1i16.to_le_bytes());
        // Slot 0 @ 96 (94-byte IAM header with start_page = (1:0))
        buf[96 + 40..96 + 44].copy_from_slice(&0i32.to_le_bytes());
        buf[96 + 44..96 + 46].copy_from_slice(&1i16.to_le_bytes());
        // Slot 1 @ 190 (4-byte header + 7,988-byte 0xFF bitmap)
        buf[190 + 2..190 + 4].copy_from_slice(&(4u16 + 7988u16).to_le_bytes());
        buf[194..194 + 7988].fill(0xFF);
        buf[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        buf[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
        dense_iam_pages.push(buf);
    }
    let iam_mtf = build_uncompressed_mtf_bytes(&dense_iam_pages);
    let iam_budget = Arc::new(ByteBudget::new(FOUR_MIB).expect("4 MiB budget"));
    let iam_ctx = Ctx::new(
        RunId::new("crafted-dense-iam"),
        Arc::clone(&iam_budget),
        CancellationToken::new(),
    );
    let err = MssqlBakSource::from_bytes(iam_mtf)
        .discover(&iam_ctx)
        .await
        .expect_err("16 dense IAM pages must exceed 4 MiB budget");
    assert!(
        matches!(err, CoreError::BudgetExceeded { .. }),
        "expected CoreError::BudgetExceeded, got: {err:?}"
    );
    assert_eq!(
        iam_budget.stats().in_use,
        0,
        "all permits released on IAM BudgetExceeded"
    );
    assert!(iam_budget.stats().peak_in_use <= FOUR_MIB);
}
