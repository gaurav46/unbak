//! Synthetic selective-planning latency benchmark.
//!
//! Measures `locate_chunk_via_seek_index` and `AllocationIndex::chunks_for_extent_range_cancellable` on a
//! synthetic `MSSQLBAK` v2 container with 50,000 `0x2c` seek-index entries and 10,000 pages.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench selective_planning`

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::HashSet;
use std::hint::black_box;
use std::io;
use std::sync::Arc;
use std::time::Instant;

use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use source_mssql_bak::{
    AllocationIndex, AllocationIndexBuilder, BakContainer, BakReadAt, CompressedChunkDesc,
    CompressionAlgorithm, ContainerFormat, ExtentRange, IamPage, PAGE_SIZE, Page, PageId, PfsMap,
    PfsPage, SeekIndexEntry,
    container::ChunkKind,
    locate_chunk_via_seek_index,
    selective::{PFS_FLAG_ALLOCATED, PFS_INTERVAL_PAGES, bench_plan_and_decompress_windows},
};
use unbak_core::ByteBudget;

const NUM_SEEK_ENTRIES: usize = 50_000;
const NUM_PAGES: usize = 10_000;
const INDEX_BENCH_PAGES: usize = 100_000;
const CHUNK_UNCOMP_LEN: usize = 65_536;
const CHUNK_PAYLOAD_LEN: usize = 4_096;
const PAGES_PER_EXTENT: usize = 8;
const EXTENTS_PER_PARTITION: u64 = 16;

const MULTI_TABLE_COUNT: usize = 2_000;
const IAM_PAGES_PER_TABLE: usize = 2;
const EXTENTS_PER_IAM_PAGE: u64 = 4;

const MULTI_WINDOW_CHUNKS: usize = 100_000;
const MULTI_WINDOW_COUNT: usize = 50;
const CHUNKS_PER_WINDOW: usize = 8;
const TIGHT_BUDGET_SHRINK_STEPS: usize = 6;
const BENCH_ITERATIONS: usize = 5;

/// Safe Linux minor page fault counter (`minflt`, field 10 of `/proc/self/stat`) as an indicator
/// of large `mmap`/`munmap` buffer churn.
fn read_minor_page_faults() -> Option<u64> {
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    let after_comm = stat.rsplit_once(") ")?.1;
    after_comm.split_whitespace().nth(7)?.parse().ok()
}

/// Build a valid `[MS-XCA]` XPRESS Huffman payload decoding to `len` zero bytes.
fn build_xpress_zero_payload(len: usize) -> Vec<u8> {
    let mut table = [0u8; 256];
    table[0] = 1;
    let mut payload = table.to_vec();
    payload.resize(table.len() + (len / 8) + 4, 0);
    payload
}

/// Virtual `BakReadAt` backed by a single repeated chunk payload so 100,000-chunk containers
/// require only a few KiB of fixture memory.
#[derive(Debug)]
struct RepeatingChunkReader {
    payload: Vec<u8>,
    total_len: u64,
}

impl RepeatingChunkReader {
    fn new(payload: Vec<u8>, num_chunks: usize) -> Self {
        let total_len = u64::try_from(payload.len())
            .expect("u64")
            .saturating_mul(u64::try_from(num_chunks).expect("u64"));
        Self { payload, total_len }
    }
}

impl BakReadAt for RepeatingChunkReader {
    fn len(&self) -> u64 {
        self.total_len
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        let plen = self.payload.len();
        if plen == 0 {
            return Ok(());
        }
        let mut cursor = usize::try_from(offset % u64::try_from(plen).expect("u64")).expect("rem");
        let mut dst_off = 0usize;
        while dst_off < buf.len() {
            let take = (buf.len() - dst_off).min(plen - cursor);
            buf[dst_off..dst_off + take].copy_from_slice(&self.payload[cursor..cursor + take]);
            dst_off += take;
            cursor = (cursor + take) % plen;
        }
        Ok(())
    }
}

fn build_multi_window_fixture(
    algorithm: CompressionAlgorithm,
) -> (BakContainer, RepeatingChunkReader, Vec<Vec<usize>>) {
    let payload = match algorithm {
        CompressionAlgorithm::Xpress => build_xpress_zero_payload(CHUNK_UNCOMP_LEN),
        CompressionAlgorithm::Zstd => {
            let zeros = vec![0u8; CHUNK_UNCOMP_LEN];
            compress_to_vec(zeros.as_slice(), CompressionLevel::Fastest)
        }
    };
    let payload_len = payload.len();
    let chunks: Vec<CompressedChunkDesc> = (0..MULTI_WINDOW_CHUNKS)
        .map(|i| CompressedChunkDesc {
            index: i,
            kind: ChunkKind::Compressed,
            payload_offset: i * payload_len,
            payload_len,
            uncompressed_offset: (i as u64) * (CHUNK_UNCOMP_LEN as u64),
            uncompressed_len: CHUNK_UNCOMP_LEN,
        })
        .collect();
    let container = BakContainer {
        format: ContainerFormat::MssqlBakV2 {
            version: 2,
            algorithm,
        },
        chunks,
        seek_index: Vec::new(),
        total_uncompressed_bytes: (MULTI_WINDOW_CHUNKS as u64) * (CHUNK_UNCOMP_LEN as u64),
    };
    let reader = RepeatingChunkReader::new(payload, MULTI_WINDOW_CHUNKS);
    let stride = MULTI_WINDOW_CHUNKS / MULTI_WINDOW_COUNT;
    let windows: Vec<Vec<usize>> = (0..MULTI_WINDOW_COUNT)
        .map(|w| {
            let base = w * stride;
            (0..CHUNKS_PER_WINDOW).map(|k| base + k).collect()
        })
        .collect();
    (container, reader, windows)
}

fn bench_multi_window_v2(
    label: &str,
    algorithm: CompressionAlgorithm,
    budget_capacity: Option<usize>,
    shrink_steps_per_window: usize,
) {
    let (container, reader, windows) = build_multi_window_fixture(algorithm);
    let max_output_bytes = CHUNKS_PER_WINDOW * CHUNK_UNCOMP_LEN;

    let mut durations_ms = Vec::with_capacity(BENCH_ITERATIONS);
    let mut minflt_deltas = Vec::with_capacity(BENCH_ITERATIONS);
    let mut last_metrics = None;

    for _ in 0..BENCH_ITERATIONS {
        let faults_before = read_minor_page_faults();
        let t0 = Instant::now();
        let metrics = bench_plan_and_decompress_windows(
            black_box(&reader),
            black_box(&container),
            black_box(&windows),
            max_output_bytes,
            budget_capacity,
            shrink_steps_per_window,
        )
        .expect("bench_plan_and_decompress_windows");
        let elapsed = t0.elapsed();
        let faults_after = read_minor_page_faults();
        durations_ms.push(elapsed.as_secs_f64() * 1_000.0);
        if let (Some(b), Some(a)) = (faults_before, faults_after) {
            minflt_deltas.push(a.saturating_sub(b));
        }
        last_metrics = Some(metrics);
    }

    durations_ms.sort_by(f64::total_cmp);
    minflt_deltas.sort_unstable();
    let median_ms = durations_ms[durations_ms.len() / 2];
    let median_minflt = minflt_deltas
        .get(minflt_deltas.len() / 2)
        .copied()
        .unwrap_or(0);
    let metrics = last_metrics.expect("at least one iteration");
    println!(
        "{label:<36} median={median_ms:7.3} ms ({:6.2} us/win)  scratch_allocs={:<4}  run_allocs={:<4}  chunks={}  median_minflt={median_minflt}",
        (median_ms * 1_000.0) / (MULTI_WINDOW_COUNT as f64),
        metrics.scratch_allocations,
        metrics.run_buffer_allocations,
        metrics.chunks_decompressed,
    );
}

fn build_synthetic_fixture() -> (BakContainer, AllocationIndex, Vec<ExtentRange>) {
    let total_uncomp_bytes = (NUM_PAGES as u64) * (PAGE_SIZE as u64);
    let num_chunks = NUM_SEEK_ENTRIES;

    let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
        .map(|i| CompressedChunkDesc {
            index: i,
            kind: ChunkKind::Compressed,
            payload_offset: 0x1e0 + i * CHUNK_PAYLOAD_LEN,
            payload_len: CHUNK_PAYLOAD_LEN,
            uncompressed_offset: (i as u64) * (CHUNK_UNCOMP_LEN as u64),
            uncompressed_len: CHUNK_UNCOMP_LEN,
        })
        .collect();

    let seek_index: Vec<SeekIndexEntry> = (0..NUM_SEEK_ENTRIES)
        .map(|i| SeekIndexEntry {
            compressed_offset: (0x1e0 + i * CHUNK_PAYLOAD_LEN) as u64,
            uncompressed_offset: (i as u64) * (CHUNK_UNCOMP_LEN as u64),
        })
        .collect();

    let container = BakContainer {
        format: ContainerFormat::MssqlBakV2 {
            version: 2,
            algorithm: CompressionAlgorithm::Xpress,
        },
        chunks,
        seek_index,
        total_uncompressed_bytes: (num_chunks as u64) * (CHUNK_UNCOMP_LEN as u64),
    };

    // Spread 10,000 pages across the container's uncompressed space.
    let stride = (container.total_uncompressed_bytes / (NUM_PAGES as u64)).max(PAGE_SIZE as u64);
    let mut page_mtf_offsets = Vec::with_capacity(NUM_PAGES);
    for p in 0..NUM_PAGES {
        let pid = i32::try_from(p).expect("page_id fits i32");
        let off = ((p as u64) * stride) % (container.total_uncompressed_bytes - PAGE_SIZE as u64);
        page_mtf_offsets.push((PageId::new(1, pid), off));
    }

    let alloc_index = AllocationIndex::from_parts(Vec::new(), PfsMap::default(), page_mtf_offsets);

    let total_extents = (NUM_PAGES.div_ceil(PAGES_PER_EXTENT)) as u64;
    let mut extent_ranges = Vec::new();
    let mut start = 0u64;
    while start < total_extents {
        let end = (start + EXTENTS_PER_PARTITION).min(total_extents);
        extent_ranges.push(ExtentRange {
            file_id: 1,
            start_extent: start,
            end_extent: end,
        });
        start = end;
    }

    assert!(total_uncomp_bytes <= container.total_uncompressed_bytes);
    (container, alloc_index, extent_ranges)
}

/// Read Linux `VmRSS` in bytes from `/proc/self/status` when available.
fn read_rss_bytes() -> Option<usize> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let kb: usize = rest.split_whitespace().next()?.parse().ok()?;
            return Some(kb.saturating_mul(1024));
        }
    }
    None
}

fn craft_data_page(file_id: i16, page_id: i32, obj_id: i32, index_id: u16) -> [u8; PAGE_SIZE] {
    let mut raw = [0u8; PAGE_SIZE];
    raw[0] = 1; // header version
    raw[1] = 1; // PageType::Data
    raw[6..8].copy_from_slice(&index_id.to_le_bytes());
    raw[24..28].copy_from_slice(&obj_id.to_le_bytes());
    raw[32..36].copy_from_slice(&page_id.to_le_bytes());
    raw[36..38].copy_from_slice(&file_id.to_le_bytes());
    raw
}

fn craft_pfs_interval_page(file_id: i16, start_page_id: i32) -> [u8; PAGE_SIZE] {
    let pfs_page_id = if start_page_id == 0 { 1 } else { start_page_id };
    let mut raw = [0u8; PAGE_SIZE];
    raw[0] = 1;
    raw[1] = 11; // PageType::Pfs
    raw[22..24].copy_from_slice(&1u16.to_le_bytes());
    raw[32..36].copy_from_slice(&pfs_page_id.to_le_bytes());
    raw[36..38].copy_from_slice(&file_id.to_le_bytes());
    raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    raw[98..100].copy_from_slice(&8092u16.to_le_bytes());
    raw[100..100 + 8088].fill(PFS_FLAG_ALLOCATED);
    raw
}

fn bench_index_and_extent_planning_100k() {
    let target_obj_id = 500i32;
    let target_index_id = 1u16;
    let other_obj_id = 501i32;
    let mut raw_target = craft_data_page(1, 0, target_obj_id, target_index_id);
    let mut raw_other = craft_data_page(1, 0, other_obj_id, target_index_id);
    let target_au = Page::parse(&raw_target)
        .expect("valid synthetic page")
        .header()
        .allocation_unit_id();
    let relevant_aus = HashSet::from([target_au]);

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("64 MiB budget"));
    let rss_before = read_rss_bytes();
    let t_obs = Instant::now();
    let mut builder = AllocationIndexBuilder::with_budget(Arc::clone(&budget));
    // Observe 100,000 pages in reverse-ish / interleaved order across 2 AUs (half relevant).
    for i in 0..INDEX_BENCH_PAGES {
        let pid = i32::try_from(INDEX_BENCH_PAGES - 1 - i).expect("i32");
        let off = (i as u64) * (PAGE_SIZE as u64);
        let raw = if i.is_multiple_of(2) {
            &mut raw_target
        } else {
            &mut raw_other
        };
        raw[32..36].copy_from_slice(&pid.to_le_bytes());
        let page = Page::parse(raw).expect("valid synthetic page");
        builder.observe_page(off, &page).expect("observe_page");
    }
    let observe_elapsed = t_obs.elapsed();

    let t_finish = Instant::now();
    let built_index = builder.finish(Some(&relevant_aus));
    let finish_elapsed = t_finish.elapsed();
    let rss_after = read_rss_bytes();
    let peak_budget_bytes = budget.stats().peak_in_use;
    assert_eq!(budget.stats().in_use, 0);

    // Populate IAM + PFS covering 100,000 pages (12,500 extents) for extent-planning benchmark.
    let num_extents = (INDEX_BENCH_PAGES / PAGES_PER_EXTENT) as u64;
    let iam_pages = vec![IamPage {
        allocation_unit_id: target_au,
        iam_page_id: PageId::new(1, 10),
        next_iam_page: None,
        start_page: PageId::new(1, 0),
        single_page_slots: vec![PageId::new(1, 3), PageId::new(1, 5)],
        allocated_extents: (1..=num_extents).collect(),
    }];
    let num_pfs = (i32::try_from(INDEX_BENCH_PAGES).expect("i32") + 16) / PFS_INTERVAL_PAGES + 1;
    let mut pfs_map = PfsMap::default();
    for k in 0..num_pfs {
        let raw_pfs = craft_pfs_interval_page(1, k * PFS_INTERVAL_PAGES);
        let pfs = PfsPage::parse(&Page::parse(&raw_pfs).expect("pfs page")).expect("parse pfs");
        pfs_map.insert(pfs);
    }
    let alloc_index =
        AllocationIndex::from_parts(iam_pages, pfs_map, built_index.page_mtf_offsets().to_vec());

    let t_pageset = Instant::now();
    let page_set = alloc_index.page_set_for_aus(black_box(&relevant_aus));
    let ranges_via_pageset = page_set.extent_ranges(black_box(EXTENTS_PER_PARTITION));
    let pageset_elapsed = t_pageset.elapsed();

    let t_direct = Instant::now();
    let ranges_direct = alloc_index
        .extent_ranges_for_aus(black_box(&relevant_aus), black_box(EXTENTS_PER_PARTITION));
    let direct_elapsed = t_direct.elapsed();
    assert_eq!(ranges_direct, ranges_via_pageset);
    black_box(&ranges_direct);

    println!();
    println!("=== 100,000-page AllocationIndexBuilder & extent planning benchmark ===");
    println!(
        "observe_page ({INDEX_BENCH_PAGES} pages): {:.3} ms (peak_budget={peak_budget_bytes} B)",
        observe_elapsed.as_secs_f64() * 1_000.0
    );
    println!(
        "AllocationIndexBuilder::finish ({INDEX_BENCH_PAGES} -> {} retained): {:.3} ms (rss_delta={:?} B)",
        alloc_index.page_mtf_offsets().len(),
        finish_elapsed.as_secs_f64() * 1_000.0,
        rss_before.zip(rss_after).map(|(b, a)| a.saturating_sub(b)),
    );
    println!(
        "PageSet::from_iam_and_pfs + extent_ranges ({num_extents} extents -> {} ranges): {:.3} ms",
        ranges_via_pageset.len(),
        pageset_elapsed.as_secs_f64() * 1_000.0
    );
    println!(
        "AllocationIndex::extent_ranges_for_aus    ({num_extents} extents -> {} ranges): {:.3} ms ({:.1}x faster)",
        ranges_direct.len(),
        direct_elapsed.as_secs_f64() * 1_000.0,
        pageset_elapsed.as_secs_f64() / direct_elapsed.as_secs_f64().max(1e-9),
    );
}

fn bench_multi_table_iam_planning() {
    let total_iam_pages = MULTI_TABLE_COUNT * IAM_PAGES_PER_TABLE;
    let mut iam_pages = Vec::with_capacity(total_iam_pages);
    let mut table_aus = Vec::with_capacity(MULTI_TABLE_COUNT);

    // Interleave IAM pages across tables in reverse AU order to simulate unsorted backup scans.
    for chain_idx in 0..IAM_PAGES_PER_TABLE {
        for table_idx in (0..MULTI_TABLE_COUNT).rev() {
            let au_id = (table_idx as u64 + 1) * 1_000 + 1;
            if chain_idx == 0 {
                table_aus.push(HashSet::from([au_id]));
            }
            let base_ext =
                ((table_idx * IAM_PAGES_PER_TABLE + chain_idx) as u64) * EXTENTS_PER_IAM_PAGE + 1;
            let iam_pid = i32::try_from(table_idx * IAM_PAGES_PER_TABLE + chain_idx + 10)
                .expect("iam page id fits i32");
            iam_pages.push(IamPage {
                allocation_unit_id: au_id,
                iam_page_id: PageId::new(1, iam_pid),
                next_iam_page: None,
                start_page: PageId::new(1, 0),
                single_page_slots: Vec::new(),
                allocated_extents: (base_ext..base_ext + EXTENTS_PER_IAM_PAGE).collect(),
            });
        }
    }

    let max_page = i32::try_from(
        (total_iam_pages as u64 * EXTENTS_PER_IAM_PAGE + 2) * (PAGES_PER_EXTENT as u64),
    )
    .expect("max page fits i32");
    let num_pfs = max_page / PFS_INTERVAL_PAGES + 1;
    let mut pfs_map = PfsMap::default();
    for k in 0..num_pfs {
        let raw_pfs = craft_pfs_interval_page(1, k * PFS_INTERVAL_PAGES);
        let pfs = PfsPage::parse(&Page::parse(&raw_pfs).expect("pfs page")).expect("parse pfs");
        pfs_map.insert(pfs);
    }

    let alloc_index = AllocationIndex::from_parts(iam_pages, pfs_map, Vec::new());

    let t_ranges = Instant::now();
    let mut total_ranges = 0usize;
    for aus in &table_aus {
        let ranges =
            alloc_index.extent_ranges_for_aus(black_box(aus), black_box(EXTENTS_PER_PARTITION));
        total_ranges += ranges.len();
    }
    let ranges_elapsed = t_ranges.elapsed();
    assert_eq!(total_ranges, MULTI_TABLE_COUNT);

    let t_combined = Instant::now();
    let mut combined_ranges = 0usize;
    let mut combined_pages = 0usize;
    for aus in &table_aus {
        let (ranges, pages) = alloc_index
            .extent_ranges_and_page_count_for_aus(black_box(aus), black_box(EXTENTS_PER_PARTITION));
        combined_ranges += ranges.len();
        combined_pages += pages;
    }
    let combined_elapsed = t_combined.elapsed();
    assert_eq!(combined_ranges, MULTI_TABLE_COUNT);
    assert_eq!(
        combined_pages,
        total_iam_pages * usize::try_from(EXTENTS_PER_IAM_PAGE).expect("usize") * PAGES_PER_EXTENT
    );

    let t_has_iam = Instant::now();
    let mut has_count = 0usize;
    for aus in &table_aus {
        for &au in aus {
            if alloc_index.has_iam_for_au(black_box(au)) {
                has_count += 1;
            }
        }
    }
    let has_iam_elapsed = t_has_iam.elapsed();
    assert_eq!(has_count, MULTI_TABLE_COUNT);

    println!();
    println!(
        "=== multi-table IAM planning benchmark ({MULTI_TABLE_COUNT} tables, {total_iam_pages} IAM pages) ==="
    );
    println!(
        "extent_ranges_for_aus                ({MULTI_TABLE_COUNT} tables -> {total_ranges} ranges): {:.3} ms ({:.2} us/table)",
        ranges_elapsed.as_secs_f64() * 1_000.0,
        (ranges_elapsed.as_secs_f64() * 1_000_000.0) / (MULTI_TABLE_COUNT as f64),
    );
    println!(
        "extent_ranges_and_page_count_for_aus ({MULTI_TABLE_COUNT} tables -> {combined_ranges} ranges, {combined_pages} pages): {:.3} ms ({:.2} us/table)",
        combined_elapsed.as_secs_f64() * 1_000.0,
        (combined_elapsed.as_secs_f64() * 1_000_000.0) / (MULTI_TABLE_COUNT as f64),
    );
    println!(
        "has_iam_for_au                       ({MULTI_TABLE_COUNT} lookups): {:.3} ms ({:.1} ns/lookup)",
        has_iam_elapsed.as_secs_f64() * 1_000.0,
        (has_iam_elapsed.as_nanos() as f64) / (MULTI_TABLE_COUNT as f64),
    );
}

fn main() {
    let (container, alloc_index, extent_ranges) = build_synthetic_fixture();

    // 1. Direct `locate_chunk_via_seek_index` across all 10,000 page offsets.
    let offsets: Vec<u64> = alloc_index
        .page_mtf_offsets()
        .iter()
        .map(|&(_, off)| off)
        .collect();
    let t0 = Instant::now();
    let mut found = 0usize;
    for &off in &offsets {
        if locate_chunk_via_seek_index(black_box(&container), black_box(off)).is_some() {
            found += 1;
        }
    }
    let locate_elapsed = t0.elapsed();
    assert_eq!(found, NUM_PAGES);

    // 2. Full extent-range planning (`chunks_for_extent_range_cancellable` across all extent ranges).
    let t1 = Instant::now();
    let mut total_chunk_refs = 0usize;
    for &range in &extent_ranges {
        let chunks = alloc_index
            .chunks_for_extent_range_cancellable(black_box(&container), black_box(range), None)
            .expect("chunks_for_extent_range_cancellable");
        total_chunk_refs += chunks.len();
    }
    let plan_elapsed = t1.elapsed();
    black_box(total_chunk_refs);

    println!("=== selective_planning benchmark ===");
    println!(
        "container: {} chunks, {} seek_index entries, {} pages, {} extent ranges",
        container.chunks.len(),
        container.seek_index.len(),
        NUM_PAGES,
        extent_ranges.len()
    );
    println!(
        "locate_chunk_via_seek_index (10,000 lookups): {:.3} ms ({:.2} ns/lookup)",
        locate_elapsed.as_secs_f64() * 1_000.0,
        (locate_elapsed.as_nanos() as f64) / (NUM_PAGES as f64)
    );
    println!(
        "chunks_for_extent_range_cancellable ({} ranges, 10,000 pages): {:.3} ms ({total_chunk_refs} chunk refs)",
        extent_ranges.len(),
        plan_elapsed.as_secs_f64() * 1_000.0,
    );

    bench_index_and_extent_planning_100k();
    bench_multi_table_iam_planning();

    println!();
    println!(
        "=== selective_v2 multi-window benchmark ({MULTI_WINDOW_CHUNKS} chunks, {MULTI_WINDOW_COUNT} windows, {CHUNKS_PER_WINDOW} chunks/window) ==="
    );
    bench_multi_window_v2("xpress_50_windows", CompressionAlgorithm::Xpress, None, 0);
    bench_multi_window_v2("zstd_50_windows", CompressionAlgorithm::Zstd, None, 0);
    bench_multi_window_v2(
        "xpress_50_windows_tight_shrink",
        CompressionAlgorithm::Xpress,
        Some(512 * 1024),
        TIGHT_BUDGET_SHRINK_STEPS,
    );
    bench_multi_window_v2(
        "zstd_50_windows_tight_shrink",
        CompressionAlgorithm::Zstd,
        Some(512 * 1024),
        TIGHT_BUDGET_SHRINK_STEPS,
    );
}
