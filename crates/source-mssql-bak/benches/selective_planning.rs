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

use std::collections::BTreeMap;
use std::hint::black_box;
use std::io;
use std::time::Instant;

use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use source_mssql_bak::{
    AllocationIndex, BakContainer, BakReadAt, CompressedChunkDesc, CompressionAlgorithm,
    ContainerFormat, ExtentRange, PAGE_SIZE, PageId, PfsMap, SeekIndexEntry, container::ChunkKind,
    locate_chunk_via_seek_index, selective::bench_plan_and_decompress_windows,
};

const NUM_SEEK_ENTRIES: usize = 50_000;
const NUM_PAGES: usize = 10_000;
const CHUNK_UNCOMP_LEN: usize = 65_536;
const CHUNK_PAYLOAD_LEN: usize = 4_096;
const PAGES_PER_EXTENT: usize = 8;
const EXTENTS_PER_PARTITION: u64 = 16;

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
        "{label:<36} median={median_ms:7.3} ms ({:6.2} us/win)  scratch_allocs={:<4}  chunks={}  median_minflt={median_minflt}",
        (median_ms * 1_000.0) / (MULTI_WINDOW_COUNT as f64),
        metrics.scratch_allocations,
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
    let mut page_mtf_offsets = BTreeMap::new();
    for p in 0..NUM_PAGES {
        let pid = i32::try_from(p).expect("page_id fits i32");
        let off = ((p as u64) * stride) % (container.total_uncompressed_bytes - PAGE_SIZE as u64);
        page_mtf_offsets.insert(PageId::new(1, pid), off);
    }

    let alloc_index = AllocationIndex {
        iam_pages: Vec::new(),
        pfs_map: PfsMap::default(),
        page_mtf_offsets,
    };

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

fn main() {
    let (container, alloc_index, extent_ranges) = build_synthetic_fixture();

    // 1. Direct `locate_chunk_via_seek_index` across all 10,000 page offsets.
    let offsets: Vec<u64> = alloc_index.page_mtf_offsets.values().copied().collect();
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
