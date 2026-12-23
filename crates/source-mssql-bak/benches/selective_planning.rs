//! Synthetic selective-planning latency benchmark.
//!
//! Measures `locate_chunk_via_seek_index` and `AllocationIndex::chunks_for_extent_range_cancellable` on a
//! synthetic `MSSQLBAK` v2 container with 50,000 `0x2c` seek-index entries and 10,000 pages.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench selective_planning`

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]
#![allow(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::time::Instant;

use source_mssql_bak::{
    AllocationIndex, BakContainer, CompressedChunkDesc, CompressionAlgorithm, ContainerFormat,
    ExtentRange, PAGE_SIZE, PageId, PfsMap, SeekIndexEntry, container::ChunkKind,
    locate_chunk_via_seek_index,
};

const NUM_SEEK_ENTRIES: usize = 50_000;
const NUM_PAGES: usize = 10_000;
const CHUNK_UNCOMP_LEN: usize = 65_536;
const CHUNK_PAYLOAD_LEN: usize = 4_096;
const PAGES_PER_EXTENT: usize = 8;
const EXTENTS_PER_PARTITION: u64 = 16;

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
}
