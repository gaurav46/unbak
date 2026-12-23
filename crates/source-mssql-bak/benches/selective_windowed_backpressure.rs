//! Bounded selective v2 window streaming vs full-partition replanning under backpressure.
//!
//! Compares compressed bytes read, chunk decompressions, peak `ByteBudget` usage, and wall-clock
//! duration on a multi-chunk selective `MSSQLBAK` v2 partition when downstream backpressure forces
//! repeated batch pauses.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench selective_windowed_backpressure`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::cast_precision_loss)]

#[path = "../tests/common/mod.rs"]
mod common;

use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use arrow_array::RecordBatch;
use common::{
    MssqlBakCompression, MssqlBakTrailer, MssqlBakV2Options, build_boot_page, build_data_page,
    build_iam_page, build_lob_page, build_pfs_page, make_sys_record, wrap_mtf_in_mssqlbak_v2,
    wrap_pages_in_mtf,
};
use futures::TryStreamExt;
use source_mssql_bak::BakContainer;
use source_mssql_bak::container::ChunkKind;
use source_mssql_bak::lob::{COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE};
use source_mssql_bak::mtf::iter_mqda_pages_with_offsets;
use source_mssql_bak::page::{PAGE_SIZE, Page, PageLsn, is_zeroed_page};
use source_mssql_bak::reader::{BakReadAt, BakReader};
use source_mssql_bak::selective::{
    AllocationIndexBuilder, ExtentRange, chunks_overlapping_page,
};
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};
use source_mssql_bak::xpress::XpressHuffmanDecoder;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, PartitionSpec, Projection, ReadMode, RunId, Selection, Source, TableId,
};

const CHUNK_SIZE: usize = 65_536;

#[derive(Debug)]
struct CountingFileReader {
    inner: BakReader,
    bytes_read: AtomicU64,
    chunk_reads: AtomicUsize,
}

impl CountingFileReader {
    fn open(path: &Path) -> Self {
        Self {
            inner: BakReader::open_path(path).expect("open temp bak file"),
            bytes_read: AtomicU64::new(0),
            chunk_reads: AtomicUsize::new(0),
        }
    }

    fn reset(&self) {
        self.bytes_read.store(0, Ordering::SeqCst);
        self.chunk_reads.store(0, Ordering::SeqCst);
    }

    fn total_bytes_read(&self) -> u64 {
        self.bytes_read.load(Ordering::SeqCst)
    }

    fn estimated_chunks_read(&self) -> usize {
        self.chunk_reads.load(Ordering::SeqCst)
    }
}

impl BakReadAt for CountingFileReader {
    fn len(&self) -> u64 {
        self.inner.len()
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        self.inner.read_exact_at(offset, buf)?;
        let len = buf.len();
        self.bytes_read
            .fetch_add(u64::try_from(len).unwrap_or(0), Ordering::SeqCst);
        // Each compressed/uncompressed chunk payload is CHUNK_SIZE bytes (coalesced reads span
        // whole multiples of CHUNK_SIZE).
        let chunks = len.div_ceil(CHUNK_SIZE);
        self.chunk_reads.fetch_add(chunks, Ordering::SeqCst);
        Ok(())
    }
}

fn make_ctx(run_id: &str, budget: Arc<ByteBudget>) -> Ctx {
    Ctx::new(RunId::new(run_id), budget, CancellationToken::new())
}

fn make_row_with_lob(id: i32, lob_page_id: i32, lob_len: usize) -> Vec<u8> {
    let mut lob_ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    lob_ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
    lob_ptr[12..16].copy_from_slice(&u32::try_from(lob_len).expect("u32").to_le_bytes());
    lob_ptr[16..20].copy_from_slice(&lob_page_id.to_le_bytes());
    lob_ptr[20..22].copy_from_slice(&1i16.to_le_bytes());

    let mut rec = vec![0x30, 0x00, 0x08, 0x00];
    rec.extend_from_slice(&id.to_le_bytes());
    rec.extend_from_slice(&2u16.to_le_bytes());
    rec.push(0x00);
    rec.extend_from_slice(&1u16.to_le_bytes());
    let v_end = u16::try_from(rec.len() + 2 + lob_ptr.len()).expect("u16") | 0x8000;
    rec.extend_from_slice(&v_end.to_le_bytes());
    rec.extend_from_slice(&lob_ptr);
    rec
}

struct SyntheticSelectiveBackup {
    v2_bak: Vec<u8>,
    mtf: Vec<u8>,
    table_id: TableId,
    expected_rows: usize,
}

fn build_catalog_pages(
    obj_id: i32,
    hobt_id: u64,
    inrow_auid: u64,
    lob_auid: u64,
    lsn: PageLsn,
) -> Vec<[u8; PAGE_SIZE]> {
    let p_owners = build_data_page(
        27,
        1,
        1,
        20,
        0,
        lsn,
        &[make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))],
    );
    let mut obj = vec![0u8; 15];
    obj[0..4].copy_from_slice(&obj_id.to_le_bytes());
    obj[4..8].copy_from_slice(&1i32.to_le_bytes());
    obj[13..15].copy_from_slice(b"U ");
    let p_objs = build_data_page(
        34,
        1,
        1,
        21,
        0,
        lsn,
        &[make_sys_record(0, &obj, Some("items"))],
    );
    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&4i64.to_le_bytes());
    let p_rs = build_data_page(5, 0, 1, 22, 0, lsn, &[make_sys_record(0, &rs, None)]);
    let make_au = |auid: u64, ty: u8| {
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&auid.to_le_bytes());
        au[8] = ty;
        au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
        au[49..57].copy_from_slice(&3i64.to_le_bytes());
        make_sys_record(0, &au, None)
    };
    let p_au = build_data_page(
        7,
        0,
        1,
        23,
        0,
        lsn,
        &[make_au(inrow_auid, 1), make_au(lob_auid, 3)],
    );
    let make_col = |colid: i32, xtype: u8, max_len: i16, name: &str| {
        let mut c = vec![0u8; 27];
        c[0..4].copy_from_slice(&obj_id.to_le_bytes());
        c[6..10].copy_from_slice(&colid.to_le_bytes());
        c[10] = xtype;
        c[15..17].copy_from_slice(&max_len.to_le_bytes());
        make_sys_record(0, &c, Some(name))
    };
    let p_cols = build_data_page(
        41,
        1,
        1,
        24,
        0,
        lsn,
        &[make_col(1, 56, 4, "id"), make_col(2, 167, 100, "note")],
    );
    let make_rc = |colid: i32, leaf_off: i16, null_bit: u16| {
        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rc[12..16].copy_from_slice(&colid.to_le_bytes());
        rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
        rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
        make_sys_record(0, &rc, None)
    };
    let p_rscols = build_data_page(3, 0, 1, 25, 0, lsn, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]);
    vec![p_owners, p_objs, p_rs, p_au, p_cols, p_rscols]
}

fn build_selective_backup(num_data_pages: usize, pad_between: usize) -> SyntheticSelectiveBackup {
    let lsn = PageLsn {
        vlf_seq: 1,
        block_offset: 1,
        slot_number: 1,
    };
    let obj_id = 7001i32;
    let hobt_id = 72_057_594_055_000_001u64;
    let inrow_au_obj = 710i32;
    let lob_au_obj = 711i32;
    let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;
    let lob_auid = u64::from(u32::from_ne_bytes(lob_au_obj.to_ne_bytes())) << 16;
    let lob_payload = "off-row-lob-payload-for-selective-window-benchmark";
    let lob_page_id = 400i32;

    let mut data_pages = Vec::with_capacity(num_data_pages);
    let mut allocated_pages = vec![usize::try_from(lob_page_id).expect("usize")];
    let mut data_extents = BTreeSet::new();
    let mut expected_rows = 0usize;
    let mut next_id = 1i32;

    for idx in 0..num_data_pages {
        let pid = 48 + i32::try_from(idx).expect("i32");
        allocated_pages.push(usize::try_from(pid).expect("usize"));
        data_extents.insert(usize::try_from(pid / 8).expect("usize"));
        let mut slots = Vec::with_capacity(4);
        for _ in 0..4 {
            slots.push(make_row_with_lob(next_id, lob_page_id, lob_payload.len()));
            expected_rows += 1;
            next_id += 1;
        }
        data_pages.push(build_data_page(inrow_au_obj, 0, 1, pid, 0, lsn, &slots));
    }

    let extents_vec: Vec<usize> = data_extents.into_iter().collect();
    let p_iam_inrow = build_iam_page(30, inrow_au_obj, 0, &extents_vec);
    let p_iam_lob = build_iam_page(31, lob_au_obj, 0, &[50]);
    let p_pfs = build_pfs_page(&allocated_pages);
    let p_boot = build_boot_page("sel_win_db", lsn, None);
    let p_lob = build_lob_page(1, lob_page_id, lob_au_obj, lob_payload.as_bytes());

    let mut pages = vec![p_boot, p_pfs];
    pages.extend(build_catalog_pages(
        obj_id, hobt_id, inrow_auid, lob_auid, lsn,
    ));
    pages.push(p_iam_inrow);
    pages.push(p_iam_lob);
    for page in data_pages {
        for _ in 0..pad_between {
            pages.push([0u8; PAGE_SIZE]);
        }
        pages.push(page);
    }
    for _ in 0..pad_between {
        pages.push([0u8; PAGE_SIZE]);
    }
    pages.push(p_lob);

    let mtf = wrap_pages_in_mtf(&pages, CHUNK_SIZE);
    let v2_bak = wrap_mtf_in_mssqlbak_v2(
        &mtf,
        MssqlBakV2Options {
            header_size: 4096,
            chunk_size: CHUNK_SIZE,
            compression: MssqlBakCompression::UncompressedXpress,
            trailer: MssqlBakTrailer::SeekIndex28 { stride: 1 },
        },
    );
    SyntheticSelectiveBackup {
        v2_bak,
        mtf,
        table_id: TableId::new("dbo", "items"),
        expected_rows,
    }
}

struct BenchResult {
    bytes_read: u64,
    chunks_decompressed: usize,
    peak_budget: usize,
    elapsed: Duration,
}

fn merge_contiguous_runs(sorted_unique: &[usize]) -> Vec<(usize, usize)> {
    let Some((&first, rest)) = sorted_unique.split_first() else {
        return Vec::new();
    };
    let mut runs = Vec::new();
    let mut start = first;
    let mut end = first + 1;
    for &idx in rest {
        if idx == end {
            end += 1;
        } else {
            runs.push((start, end));
            start = idx;
            end = idx + 1;
        }
    }
    runs.push((start, end));
    runs
}

/// Simulate the BEFORE behavior: decompress all remaining suffix chunks of the selective partition
/// on each backpressure pause (`NeedBlockingSend` after every page).
fn run_before_full_partition_replan(
    counting: &CountingFileReader,
    container: &BakContainer,
    target_page_offsets: &[u64],
) -> BenchResult {
    let budget = ByteBudget::new(32 * 1024 * 1024).expect("budget");
    counting.reset();
    let start = Instant::now();
    let mut chunks_decompressed = 0usize;

    for page_idx in 0..target_page_offsets.len() {
        let mut chunk_set = BTreeSet::new();
        for &mtf_off in &target_page_offsets[page_idx..] {
            for c_idx in chunks_overlapping_page(container, mtf_off) {
                chunk_set.insert(c_idx);
            }
        }
        let suffix_chunks: Vec<usize> = chunk_set.into_iter().collect();
        let runs = merge_contiguous_runs(&suffix_chunks);
        let mut total_uncomp = 0usize;
        let mut max_comp_scratch = 0usize;
        let mut max_uncomp_scratch = 0usize;
        for &c_idx in &suffix_chunks {
            let chunk = &container.chunks[c_idx];
            total_uncomp += chunk.uncompressed_len;
            max_comp_scratch = max_comp_scratch.max(chunk.payload_len);
            if chunk.kind == ChunkKind::Compressed {
                max_uncomp_scratch = max_uncomp_scratch.max(chunk.uncompressed_len);
            }
        }
        let peak_bytes = total_uncomp + max_comp_scratch + max_uncomp_scratch;
        let permit = budget
            .try_acquire(peak_bytes)
            .expect("budget")
            .expect("sufficient baseline budget");
        let mut xpress = XpressHuffmanDecoder::new();
        let mut zstd = None;
        let mut comp_scratch = Vec::with_capacity(max_comp_scratch);
        let mut uncomp_scratch = Vec::with_capacity(max_uncomp_scratch);
        let mut run_bufs = Vec::with_capacity(runs.len());
        for (run_start, run_end) in runs {
            let mut out = Vec::new();
            container
                .decompress_chunk_range_from_reader(
                    counting,
                    run_start,
                    run_end,
                    64 * 1024 * 1024,
                    &mut xpress,
                    &mut zstd,
                    &mut comp_scratch,
                    &mut uncomp_scratch,
                    &mut out,
                    None,
                )
                .expect("before decompress");
            run_bufs.push(out);
            chunks_decompressed += run_end - run_start;
        }
        drop(run_bufs);
        drop(comp_scratch);
        drop(uncomp_scratch);
        drop(permit);
    }

    BenchResult {
        bytes_read: counting.total_bytes_read(),
        chunks_decompressed,
        peak_budget: budget.stats().peak_in_use,
        elapsed: start.elapsed(),
    }
}

async fn run_benchmark() {
    // 32 data pages separated by 8 pad pages each -> 32 distinct 64 KiB data chunks (~2 MiB of
    // selective data) in 1 selective partition, 4 rows/page = 128 rows with off-row LOBs.
    let backup = build_selective_backup(32, 8);
    let file_size = backup.v2_bak.len();
    let tmp_path = std::env::temp_dir().join(format!(
        "unbak_bench_selective_windowed_{}.bak",
        std::process::id()
    ));
    std::fs::write(&tmp_path, &backup.v2_bak).expect("write bench bak");

    let counting = Arc::new(CountingFileReader::open(&tmp_path));
    let source = MssqlBakSource::from_reader(Arc::clone(&counting) as Arc<dyn BakReadAt>)
        .with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            extents_per_selective_partition: 64,
            target_batch_bytes: 1,
            channel_capacity: 1,
            ..MssqlBakConfig::default()
        });

    let plan_budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("plan budget"));
    let plan_ctx = make_ctx("selective-bench-plan", plan_budget);
    let sel = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );
    let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
    assert_eq!(plan.mode, ReadMode::Selective);
    assert_eq!(plan.partitions.len(), 1);

    let container = BakContainer::parse(&backup.v2_bak).expect("parse container");
    let mut alloc_builder = AllocationIndexBuilder::new();
    iter_mqda_pages_with_offsets(&backup.mtf, |off, raw_page| {
        if raw_page.len() == PAGE_SIZE && !is_zeroed_page(raw_page) {
            let page = Page::parse(raw_page)?;
            alloc_builder.observe_page(off, &page)?;
        }
        Ok(std::ops::ControlFlow::Continue(()))
    })
    .expect("iter mtf pages");
    let alloc_index = alloc_builder.finish(None);
    let range = match plan.partitions[0].spec {
        PartitionSpec::Selective {
            file_id,
            start_extent,
            end_extent,
        } => Some(ExtentRange {
            file_id,
            start_extent,
            end_extent,
        }),
        _ => None,
    }
    .expect("expected Selective partition");
    let target_page_offsets: Vec<u64> = alloc_index
        .page_mtf_offsets
        .iter()
        .filter(|(pid, _)| {
            u16::try_from(pid.file_id).ok() == Some(range.file_id)
                && pid
                    .extent_id()
                    .is_some_and(|e| e >= range.start_extent && e < range.end_extent)
        })
        .map(|(_, &off)| off)
        .collect();

    let before = run_before_full_partition_replan(&counting, &container, &target_page_offsets);

    // AFTER: bounded selective window streaming under a tight 512 KiB ByteBudget (< 2 MiB partition).
    let tight_budget = Arc::new(ByteBudget::new(512 * 1024).expect("tight budget"));
    let after_ctx = make_ctx("selective-bench-after", Arc::clone(&tight_budget));
    counting.reset();
    let after_start = Instant::now();
    let batches: Vec<RecordBatch> = source
        .read(&after_ctx, &plan.partitions[0])
        .await
        .expect("selective read")
        .try_collect()
        .await
        .expect("selective collect");
    let after = BenchResult {
        bytes_read: counting.total_bytes_read(),
        chunks_decompressed: counting.estimated_chunks_read(),
        peak_budget: tight_budget.stats().peak_in_use,
        elapsed: after_start.elapsed(),
    };
    let after_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
    let _ = std::fs::remove_file(&tmp_path);

    assert_eq!(after_rows, backup.expected_rows);
    assert_eq!(tight_budget.stats().in_use, 0);

    println!(
        "SELECTIVE WINDOWED BACKPRESSURE BENCH (file={file_size} B, pages={}, rows={after_rows}, batches={}):",
        target_page_offsets.len(),
        batches.len()
    );
    println!(
        "  BEFORE (full-partition replan): bytes_read={} B, chunks_decompressed={}, peak_budget={} B, time={:?}",
        before.bytes_read, before.chunks_decompressed, before.peak_budget, before.elapsed
    );
    println!(
        "  AFTER  (bounded windows)      : bytes_read={} B, chunks_decompressed={}, peak_budget={} B, time={:?}",
        after.bytes_read, after.chunks_decompressed, after.peak_budget, after.elapsed
    );

    assert!(
        after.bytes_read < before.bytes_read / 4,
        "bounded windows bytes_read ({}) should be < 25% of full-partition replan ({})",
        after.bytes_read,
        before.bytes_read
    );
    assert!(
        after.chunks_decompressed < before.chunks_decompressed / 4,
        "bounded windows chunks ({}) should be < 25% of full-partition replan ({})",
        after.chunks_decompressed,
        before.chunks_decompressed
    );
    assert!(
        after.peak_budget < before.peak_budget / 2,
        "bounded windows peak_budget ({}) should be < 50% of full-partition replan ({})",
        after.peak_budget,
        before.peak_budget
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
