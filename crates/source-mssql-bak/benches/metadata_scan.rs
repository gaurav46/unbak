//! Multi-window metadata scan (`discover` / `ensure_metadata`) latency and allocation-churn
//! benchmark across compressed (`MSSQLBAK` v2 XPRESS & ZSTD) and uncompressed (`TAPE` MTF)
//! synthetic backups.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench metadata_scan`

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::HashSet;
use std::hint::black_box;
use std::io;
use std::sync::{Arc, Mutex};
use std::thread::ThreadId;
use std::time::Instant;

use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use source_mssql_bak::container::{CHUNK_HEADER_SIZE, CompressionAlgorithm, MSSQLBAK_HEADER_SIZE};
use source_mssql_bak::page::{PAGE_SIZE, PageLsn};
use source_mssql_bak::reader::BakReadAt;
use source_mssql_bak::selective::PFS_FLAG_ALLOCATED;
use source_mssql_bak::source::MssqlBakSource;
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Ctx, RunId, Source};

const SIXTY_FOUR_MIB: usize = 64 * 1024 * 1024;
const CHUNK_64K: usize = 64 * 1024;
const SECTOR_SIZE: usize = 512;
const FLAG_COMPRESSED_CHUNK: u8 = 0x21;
const FLAG_UNCOMPRESSED_CHUNK: u8 = 0x20;
const FLAG_SEGMENT_END: u8 = 0x24;
const ITERATIONS: usize = 5;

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
    page[1] = 1;
    page[3] = 0;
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

fn build_core_pages() -> Vec<[u8; PAGE_SIZE]> {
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

    let p_data = build_page_with_slots(
        inrow_au_obj,
        0,
        1,
        80,
        lsn,
        &[
            make_simple_row(1, "alpha"),
            make_simple_row(2, "beta"),
            make_simple_row(3, "gamma"),
        ],
    );
    let p_pfs = build_pfs_page(&[80]);
    let p_iam = build_iam_page(40, inrow_au_obj, 0, &[10]);
    let p_boot = build_boot_page("BenchDb", lsn);

    vec![
        p_boot, p_pfs, p_iam, p_owners, p_objs, p_rs, p_au, p_cols, p_rscols, p_data,
    ]
}

fn build_xpress_zero_payload(len: usize) -> Vec<u8> {
    let mut table = [0u8; 256];
    table[0] = 1;
    let mut payload = table.to_vec();
    payload.resize(table.len() + (len / 8) + 4, 0);
    payload
}

fn build_large_v2_container(
    algorithm: CompressionAlgorithm,
    core_pages: &[[u8; PAGE_SIZE]],
    filler_chunks: usize,
) -> Vec<u8> {
    let pages_per_chunk = CHUNK_64K / PAGE_SIZE;
    let total_mqda_pages = core_pages.len() + filler_chunks * pages_per_chunk;
    let mqda_len = u64::try_from(total_mqda_pages * PAGE_SIZE + 2).expect("u64");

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

    let mut mqda_hdr = [0u8; 22];
    mqda_hdr[0..4].copy_from_slice(b"MQDA");
    mqda_hdr[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    prefix.extend_from_slice(&mqda_hdr);
    prefix.extend_from_slice(&[0u8; 2]);
    for p in core_pages {
        prefix.extend_from_slice(p);
    }

    let prefix_aligned = prefix.len().next_multiple_of(CHUNK_64K);
    let extra_zeros_in_prefix = prefix_aligned - prefix.len();
    prefix.resize(prefix_aligned, 0);

    let total_filler_bytes = filler_chunks * PAGE_SIZE * pages_per_chunk;
    let remaining_filler_bytes = total_filler_bytes
        .checked_sub(extra_zeros_in_prefix)
        .expect("filler_chunks must cover prefix alignment");
    let full_zero_chunks = remaining_filler_bytes / CHUNK_64K;
    let tail_zero_bytes = remaining_filler_bytes % CHUNK_64K;

    let mut tail = vec![0u8; tail_zero_bytes];
    let after_spad = tail.len() + 22;
    let tail_aligned = after_spad.next_multiple_of(CHUNK_64K);
    let spad_len = u64::try_from(tail_aligned - after_spad).expect("u64");
    let mut spad2 = [0u8; 22];
    spad2[0..4].copy_from_slice(b"SPAD");
    spad2[8..16].copy_from_slice(&spad_len.to_le_bytes());
    tail.extend_from_slice(&spad2);
    tail.resize(tail_aligned, 0);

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

#[derive(Debug)]
struct VirtualTapeReader {
    prefix: Vec<u8>,
    total_len: u64,
    tail: Vec<u8>,
    worker_threads: Mutex<HashSet<ThreadId>>,
}

impl VirtualTapeReader {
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

        let mut mqda_hdr = [0u8; 22];
        mqda_hdr[0..4].copy_from_slice(b"MQDA");
        mqda_hdr[8..16].copy_from_slice(&mqda_len.to_le_bytes());
        prefix.extend_from_slice(&mqda_hdr);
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
            worker_threads: Mutex::new(HashSet::new()),
        }
    }

    fn reset_threads(&self) {
        self.worker_threads.lock().expect("lock").clear();
    }

    fn distinct_threads(&self) -> usize {
        self.worker_threads.lock().expect("lock").len()
    }
}

impl BakReadAt for VirtualTapeReader {
    fn len(&self) -> u64 {
        self.total_len
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        self.worker_threads
            .lock()
            .expect("lock")
            .insert(std::thread::current().id());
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

/// Read Linux process minor page faults (`minflt`, field 10 of `/proc/self/stat`) as a safe
/// indicator of large `mmap`/`munmap` buffer allocation churn.
fn read_minor_page_faults() -> Option<u64> {
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    let after_comm = stat.rsplit_once(") ")?.1;
    // After ") ", field 3 is index 0, so field 10 (minflt) is index 7.
    after_comm.split_whitespace().nth(7)?.parse().ok()
}

fn bench_v2(rt: &tokio::runtime::Runtime, label: &str, bak: &[u8], uncomp_mib: f64) {
    let mut durations_ms = Vec::with_capacity(ITERATIONS);
    let mut minflt_deltas = Vec::with_capacity(ITERATIONS);
    let mut peak_bytes = 0usize;

    for _ in 0..ITERATIONS {
        let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("metadata-scan-bench"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let source = MssqlBakSource::from_bytes(bak.to_vec());
        let faults_before = read_minor_page_faults();
        let t0 = Instant::now();
        let catalog = rt.block_on(source.discover(&ctx)).expect("discover");
        let elapsed = t0.elapsed();
        let faults_after = read_minor_page_faults();
        black_box(catalog);

        durations_ms.push(elapsed.as_secs_f64() * 1_000.0);
        if let (Some(b), Some(a)) = (faults_before, faults_after) {
            minflt_deltas.push(a.saturating_sub(b));
        }
        peak_bytes = peak_bytes.max(budget.stats().peak_in_use);
        assert_eq!(budget.stats().in_use, 0);
    }

    durations_ms.sort_by(f64::total_cmp);
    minflt_deltas.sort_unstable();
    let median_ms = durations_ms[durations_ms.len() / 2];
    let median_minflt = minflt_deltas
        .get(minflt_deltas.len() / 2)
        .copied()
        .unwrap_or(0);
    let throughput_mibs = uncomp_mib / (median_ms / 1_000.0);

    println!(
        "{label:<28} median={median_ms:7.2} ms  throughput={throughput_mibs:7.1} MiB/s  peak_budget={:.2} MiB  median_minflt={median_minflt}",
        (peak_bytes as f64) / (1024.0 * 1024.0),
    );
}

fn bench_uncompressed(
    rt: &tokio::runtime::Runtime,
    label: &str,
    reader: &Arc<VirtualTapeReader>,
    uncomp_mib: f64,
) {
    let mut durations_ms = Vec::with_capacity(ITERATIONS);
    let mut minflt_deltas = Vec::with_capacity(ITERATIONS);
    let mut peak_bytes = 0usize;
    let mut last_threads = 0usize;

    for _ in 0..ITERATIONS {
        reader.reset_threads();
        let budget = Arc::new(ByteBudget::new(SIXTY_FOUR_MIB).expect("budget"));
        let ctx = Ctx::new(
            RunId::new("metadata-scan-bench"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let source = MssqlBakSource::from_reader(Arc::clone(reader) as Arc<dyn BakReadAt>);
        let faults_before = read_minor_page_faults();
        let t0 = Instant::now();
        let catalog = rt.block_on(source.discover(&ctx)).expect("discover");
        let elapsed = t0.elapsed();
        let faults_after = read_minor_page_faults();
        black_box(catalog);

        durations_ms.push(elapsed.as_secs_f64() * 1_000.0);
        if let (Some(b), Some(a)) = (faults_before, faults_after) {
            minflt_deltas.push(a.saturating_sub(b));
        }
        peak_bytes = peak_bytes.max(budget.stats().peak_in_use);
        last_threads = reader.distinct_threads();
        assert_eq!(budget.stats().in_use, 0);
    }

    durations_ms.sort_by(f64::total_cmp);
    minflt_deltas.sort_unstable();
    let median_ms = durations_ms[durations_ms.len() / 2];
    let median_minflt = minflt_deltas
        .get(minflt_deltas.len() / 2)
        .copied()
        .unwrap_or(0);
    let throughput_mibs = uncomp_mib / (median_ms / 1_000.0);

    println!(
        "{label:<28} median={median_ms:7.2} ms  throughput={throughput_mibs:7.1} MiB/s  peak_budget={:.2} MiB  median_minflt={median_minflt}  worker_threads={last_threads}",
        (peak_bytes as f64) / (1024.0 * 1024.0),
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("tokio runtime");

    let core_pages = build_core_pages();

    // 1,088 filler 64 KiB chunks => ~68 MiB uncompressed (~9 windows of 8 MiB).
    let xpress_v2 = build_large_v2_container(CompressionAlgorithm::Xpress, &core_pages, 1_088);
    let zstd_v2 = build_large_v2_container(CompressionAlgorithm::Zstd, &core_pages, 1_088);

    // 8,704 filler 8 KiB pages => ~68 MiB uncompressed (~69 windows of 1 MiB).
    let tape_reader = Arc::new(VirtualTapeReader::new(&core_pages, 8_704));

    println!("=== metadata_scan benchmark ({ITERATIONS} iterations, 68 MiB uncompressed) ===");
    bench_v2(&rt, "v2_xpress (68 MiB, 9 win)", &xpress_v2, 68.0);
    bench_v2(&rt, "v2_zstd   (68 MiB, 9 win)", &zstd_v2, 68.0);
    bench_uncompressed(&rt, "mtf_uncomp (68 MiB, 69 win)", &tape_reader, 68.0);
}
