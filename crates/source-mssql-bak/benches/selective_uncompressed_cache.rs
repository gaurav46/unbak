//! Multi-batch uncompressed selective decode benchmark with off-row LOB columns.
//!
//! Measures wall-clock decode throughput, total bytes read, read call count, LOB page disk reads,
//! LOB cache hits, and peak `ByteBudget` usage for `SelectiveUncompressedSource`.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench selective_uncompressed_cache`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

#[path = "../tests/common/mod.rs"]
mod common;

use std::collections::BTreeSet;
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use arrow_array::RecordBatch;
use common::{
    build_boot_page, build_data_page, build_iam_page, build_lob_page, build_pfs_page,
    make_sys_record, wrap_pages_in_mtf,
};
use futures::TryStreamExt;
use source_mssql_bak::lob::{COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE};
use source_mssql_bak::page::{PAGE_SIZE, PageLsn};
use source_mssql_bak::reader::BakReadAt;
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Ctx, Projection, ReadMode, RunId, Selection, Source, TableId};

const CHUNK_SIZE: usize = 65_536;
const NUM_DATA_PAGES: usize = 512;
const ROWS_PER_PAGE: usize = 16;
const NUM_LOB_PAGES: usize = 4;
const TARGET_BATCH_BYTES: usize = 64 * 1024;
const BENCH_BUDGET_BYTES: usize = 4 * 1024 * 1024;
const TIGHT_BUDGET_BYTES: usize = 192 * 1024;
const ITERATIONS: usize = 20;

#[derive(Debug)]
struct CountingBytesReader {
    data: Arc<[u8]>,
    lob_offset_start: u64,
    bytes_read: AtomicU64,
    read_calls: AtomicUsize,
    lob_page_reads: AtomicUsize,
}

impl CountingBytesReader {
    fn new(data: Vec<u8>, lob_offset_start: u64) -> Arc<Self> {
        Arc::new(Self {
            data: Arc::from(data),
            lob_offset_start,
            bytes_read: AtomicU64::new(0),
            read_calls: AtomicUsize::new(0),
            lob_page_reads: AtomicUsize::new(0),
        })
    }

    fn reset(&self) {
        self.bytes_read.store(0, Ordering::SeqCst);
        self.read_calls.store(0, Ordering::SeqCst);
        self.lob_page_reads.store(0, Ordering::SeqCst);
    }

    fn total_bytes_read(&self) -> u64 {
        self.bytes_read.load(Ordering::SeqCst)
    }

    fn total_read_calls(&self) -> usize {
        self.read_calls.load(Ordering::SeqCst)
    }

    fn total_lob_page_reads(&self) -> usize {
        self.lob_page_reads.load(Ordering::SeqCst)
    }
}

impl BakReadAt for CountingBytesReader {
    fn len(&self) -> u64 {
        u64::try_from(self.data.len()).unwrap_or(0)
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        let start = usize::try_from(offset)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "offset overflow"))?;
        let end = start
            .checked_add(buf.len())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "end overflow"))?;
        let slice = self
            .data
            .get(start..end)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "eof"))?;
        buf.copy_from_slice(slice);
        self.bytes_read
            .fetch_add(u64::try_from(buf.len()).unwrap_or(0), Ordering::SeqCst);
        self.read_calls.fetch_add(1, Ordering::SeqCst);
        if offset >= self.lob_offset_start {
            let pages = buf.len().div_ceil(PAGE_SIZE);
            self.lob_page_reads.fetch_add(pages, Ordering::SeqCst);
        }
        Ok(())
    }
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
        &[make_col(1, 56, 4, "id"), make_col(2, 167, 200, "note")],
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
    let p_rscols = build_data_page(3, 0, 1, 25, 0, lsn, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]);
    vec![p_owners, p_objs, p_rs, p_au, p_cols, p_rscols]
}

struct SyntheticUncompressedFixture {
    mtf: Vec<u8>,
    lob_offset_start: u64,
    table_id: TableId,
    expected_rows: usize,
}

fn build_fixture() -> SyntheticUncompressedFixture {
    let lsn = PageLsn {
        vlf_seq: 1,
        block_offset: 1,
        slot_number: 1,
    };
    let obj_id = 7201i32;
    let hobt_id = 72_057_594_056_000_001u64;
    let inrow_au_obj = 720i32;
    let lob_au_obj = 721i32;
    let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;
    let lob_auid = u64::from(u32::from_ne_bytes(lob_au_obj.to_ne_bytes())) << 16;

    let lob_base_pid = 800i32;
    let lob_payload = "off-row-lob-payload-value-repeated-across-multi-batch-uncompressed-selective-bench-payload-0123456789abcdef";

    let mut allocated_pages = Vec::new();
    let mut lob_pages = Vec::with_capacity(NUM_LOB_PAGES);
    let mut lob_extents = BTreeSet::new();
    for i in 0..NUM_LOB_PAGES {
        let pid = lob_base_pid + i32::try_from(i).expect("i32");
        allocated_pages.push(usize::try_from(pid).expect("usize"));
        lob_extents.insert(usize::try_from(pid / 8).expect("usize"));
        lob_pages.push(build_lob_page(1, pid, lob_au_obj, lob_payload.as_bytes()));
    }

    let mut data_pages = Vec::with_capacity(NUM_DATA_PAGES);
    let mut data_extents = BTreeSet::new();
    let mut expected_rows = 0usize;
    let mut next_id = 1i32;
    for idx in 0..NUM_DATA_PAGES {
        let pid = 64 + i32::try_from(idx).expect("i32");
        allocated_pages.push(usize::try_from(pid).expect("usize"));
        data_extents.insert(usize::try_from(pid / 8).expect("usize"));
        let mut slots = Vec::with_capacity(ROWS_PER_PAGE);
        for r in 0..ROWS_PER_PAGE {
            let lob_pid = lob_base_pid + i32::try_from((idx + r) % NUM_LOB_PAGES).expect("i32");
            slots.push(make_row_with_lob(next_id, lob_pid, lob_payload.len()));
            expected_rows += 1;
            next_id += 1;
        }
        data_pages.push(build_data_page(inrow_au_obj, 0, 1, pid, 0, lsn, &slots));
    }

    let data_extents_vec: Vec<usize> = data_extents.into_iter().collect();
    let lob_extents_vec: Vec<usize> = lob_extents.into_iter().collect();
    let p_iam_inrow = build_iam_page(30, inrow_au_obj, 0, &data_extents_vec);
    let p_iam_lob = build_iam_page(31, lob_au_obj, 0, &lob_extents_vec);
    let p_pfs = build_pfs_page(&allocated_pages);
    let p_boot = build_boot_page("sel_uncomp_bench", lsn, None);

    let mut pages = vec![p_boot, p_pfs];
    pages.extend(build_catalog_pages(
        obj_id, hobt_id, inrow_auid, lob_auid, lsn,
    ));
    pages.push(p_iam_inrow);
    pages.push(p_iam_lob);
    pages.extend(data_pages);
    let pages_before_lob = pages.len();
    pages.extend(lob_pages);

    let mtf = wrap_pages_in_mtf(&pages, CHUNK_SIZE);
    // Locate the MTF offset of the first LOB page: wrap_pages_in_mtf writes a single MQDA block
    // preceded by MTF headers, so the LOB pages occupy the final `NUM_LOB_PAGES * PAGE_SIZE` bytes
    // before the trailing MTF end-of-tape padding. Find the exact byte offset of the first LOB page
    // header by scanning page-aligned offsets starting at the end of the data pages.
    let lob_offset_start = mtf
        .windows(PAGE_SIZE)
        .position(|w| w == pages[pages_before_lob])
        .expect("locate first LOB page in MTF");
    SyntheticUncompressedFixture {
        mtf,
        lob_offset_start: u64::try_from(lob_offset_start).expect("u64"),
        table_id: TableId::new("dbo", "items"),
        expected_rows,
    }
}

fn main() {
    let fixture = build_fixture();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let reader = CountingBytesReader::new(fixture.mtf, fixture.lob_offset_start);
    let reader_dyn: Arc<dyn BakReadAt> = Arc::clone(&reader) as Arc<dyn BakReadAt>;
    let source = MssqlBakSource::from_reader(reader_dyn).with_config(MssqlBakConfig {
        read_mode: Some(ReadMode::Selective),
        target_batch_bytes: TARGET_BATCH_BYTES,
        ..MssqlBakConfig::default()
    });

    let selection = Selection::new(
        fixture.table_id.clone(),
        Projection::for_table(&fixture.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("projection"),
    );

    let plan_ctx = Ctx::new(
        RunId::new("bench-plan"),
        Arc::new(ByteBudget::new(BENCH_BUDGET_BYTES).expect("budget")),
        CancellationToken::new(),
    );
    let plan = rt
        .block_on(source.plan(&plan_ctx, &selection))
        .expect("plan");
    assert_eq!(plan.mode, ReadMode::Selective);
    assert_eq!(plan.partitions.len(), 1);

    // Warmup run (also populates metadata cache).
    reader.reset();
    let warmup_ctx = Ctx::new(
        RunId::new("bench-warmup"),
        Arc::new(ByteBudget::new(BENCH_BUDGET_BYTES).expect("budget")),
        CancellationToken::new(),
    );
    let warmup_batches: Vec<RecordBatch> = rt.block_on(async {
        source
            .read(&warmup_ctx, &plan.partitions[0])
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect")
    });
    let warmup_rows: usize = warmup_batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(warmup_rows, fixture.expected_rows);
    assert!(
        warmup_batches.len() > 1,
        "expected multi-batch output, got {} batch(es)",
        warmup_batches.len()
    );
    assert_eq!(warmup_ctx.budget().stats().in_use, 0);

    for (label, budget_bytes) in [
        ("uncontended", BENCH_BUDGET_BYTES),
        ("tight_budget", TIGHT_BUDGET_BYTES),
    ] {
        let mut durations = Vec::with_capacity(ITERATIONS);
        let mut last_bytes_read = 0u64;
        let mut last_read_calls = 0usize;
        let mut last_lob_reads = 0usize;
        let mut last_peak_budget = 0usize;
        let mut last_batches = 0usize;

        for iter in 0..ITERATIONS {
            reader.reset();
            let budget = Arc::new(ByteBudget::new(budget_bytes).expect("budget"));
            let ctx = Ctx::new(
                RunId::new(format!("bench-{label}-{iter}")),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let start = Instant::now();
            let batches: Vec<RecordBatch> = rt.block_on(async {
                source
                    .read(&ctx, &plan.partitions[0])
                    .await
                    .expect("read")
                    .try_collect()
                    .await
                    .expect("collect")
            });
            let elapsed = start.elapsed();
            let rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
            assert_eq!(rows, fixture.expected_rows);
            assert_eq!(budget.stats().in_use, 0);

            durations.push(elapsed);
            last_bytes_read = reader.total_bytes_read();
            last_read_calls = reader.total_read_calls();
            last_lob_reads = reader.total_lob_page_reads();
            last_peak_budget = budget.stats().peak_in_use;
            last_batches = batches.len();
        }

        durations.sort();
        let median: Duration = durations[durations.len() / 2];
        let mean_secs =
            durations.iter().map(Duration::as_secs_f64).sum::<f64>() / durations.len() as f64;
        let data_mib = (NUM_DATA_PAGES * PAGE_SIZE) as f64 / (1024.0 * 1024.0);
        let mib_per_sec = data_mib / median.as_secs_f64();
        let rows_per_sec = fixture.expected_rows as f64 / median.as_secs_f64();
        let lob_cache_hits = fixture.expected_rows.saturating_sub(last_lob_reads);

        println!("=== selective_uncompressed_cache [{label}] ({ITERATIONS} iterations) ===");
        println!(
            "rows={} batches={} data_pages={} lob_pages={}",
            fixture.expected_rows, last_batches, NUM_DATA_PAGES, NUM_LOB_PAGES
        );
        println!(
            "median={:.3} ms  mean={:.3} ms  throughput={:.1} MiB/s ({:.0} rows/s)",
            median.as_secs_f64() * 1000.0,
            mean_secs * 1000.0,
            mib_per_sec,
            rows_per_sec
        );
        println!(
            "bytes_read={} read_calls={} lob_page_reads={} lob_cache_hits={} peak_budget={}",
            last_bytes_read, last_read_calls, last_lob_reads, lob_cache_hits, last_peak_budget
        );
    }
}
