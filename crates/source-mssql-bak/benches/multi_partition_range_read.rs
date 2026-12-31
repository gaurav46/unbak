//! Multi-partition streaming range-read vs full-file baseline benchmark.
//!
//! Compares bytes read, wall-clock duration, and peak `ByteBudget` usage across ~16 streaming
//! partitions on a ~4.2 MiB synthetic `MSSQLBAK` v2 container.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench multi_partition_range_read`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

#[path = "../tests/common/mod.rs"]
mod common;

use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use arrow_array::RecordBatch;
use common::{
    MssqlBakCompression, MssqlBakTrailer, MssqlBakV2Options, build_boot_page, build_data_page,
    build_iam_page, build_lob_page, build_pfs_page, make_sys_record, wrap_mtf_in_mssqlbak_v2,
    wrap_pages_in_mtf,
};
use futures::TryStreamExt;
use source_mssql_bak::container::DEFAULT_COALESCED_CHUNK_SPAN_BYTES;
use source_mssql_bak::lob::{COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE};
use source_mssql_bak::page::{PAGE_SIZE, PageLsn};
use source_mssql_bak::reader::{BakReadAt, BakReader, SliceReader};
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};
use source_mssql_bak::{BakContainer, XpressHuffmanDecoder};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Ctx, Projection, ReadMode, RunId, Selection, Source, TableId};

#[derive(Debug)]
struct CountingFileReader {
    inner: BakReader,
    bytes_read: AtomicU64,
}

impl CountingFileReader {
    fn open(path: &Path) -> Self {
        Self {
            inner: BakReader::open_path(path).expect("open temp bak file"),
            bytes_read: AtomicU64::new(0),
        }
    }

    fn reset(&self) {
        self.bytes_read.store(0, Ordering::SeqCst);
    }

    fn total_bytes_read(&self) -> u64 {
        self.bytes_read.load(Ordering::SeqCst)
    }
}

impl BakReadAt for CountingFileReader {
    fn len(&self) -> u64 {
        self.inner.len()
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        self.inner.read_exact_at(offset, buf)?;
        self.bytes_read
            .fetch_add(u64::try_from(buf.len()).unwrap_or(0), Ordering::SeqCst);
        Ok(())
    }
}

fn make_ctx(budget_bytes: usize) -> Ctx {
    Ctx::new(
        RunId::new("range-read-bench"),
        Arc::new(ByteBudget::new(budget_bytes).expect("budget")),
        CancellationToken::new(),
    )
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

struct SyntheticMultiChunkBackup {
    v2_bak: Vec<u8>,
    table_id: TableId,
    expected_rows: usize,
}

fn build_multi_chunk_backup(
    num_data_pages: usize,
    leading_filler_pages: usize,
    trailing_filler_pages: usize,
) -> SyntheticMultiChunkBackup {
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
    let lob_payload = "off-row-lob-payload";
    let lob_page_id = 400i32;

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
        rc[8..12].copy_from_slice(&colid.to_le_bytes()); // rscolid
        rc[12..16].copy_from_slice(&colid.to_le_bytes()); // hbcolid
        rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
        rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
        make_sys_record(0, &rc, None)
    };
    let p_rscols = build_data_page(3, 0, 1, 25, 0, lsn, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]);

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
    let p_boot = build_boot_page("range_db", lsn, None);
    let p_lob = build_lob_page(1, lob_page_id, lob_au_obj, lob_payload.as_bytes());

    let mut pages = vec![
        p_boot,
        p_pfs,
        p_owners,
        p_objs,
        p_rs,
        p_au,
        p_cols,
        p_rscols,
        p_iam_inrow,
        p_iam_lob,
    ];
    for _ in 0..leading_filler_pages {
        pages.push([0u8; PAGE_SIZE]);
    }
    pages.extend(data_pages);
    for _ in 0..trailing_filler_pages {
        pages.push([0u8; PAGE_SIZE]);
    }
    pages.push(p_lob);
    for _ in 0..16 {
        pages.push([0u8; PAGE_SIZE]);
    }

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let v2_bak = wrap_mtf_in_mssqlbak_v2(
        &mtf,
        MssqlBakV2Options {
            header_size: 4096,
            chunk_size: 65_536,
            compression: MssqlBakCompression::UncompressedXpress,
            trailer: MssqlBakTrailer::SeekIndex28 { stride: 1 },
        },
    );

    SyntheticMultiChunkBackup {
        v2_bak,
        table_id: TableId::new("dbo", "items"),
        expected_rows,
    }
}

async fn run_benchmark() {
    // ~4.2 MiB synthetic backup (~64 chunks), ~16 streaming partitions (4 chunks each).
    let backup = build_multi_chunk_backup(160, 160, 160);
    let file_size = backup.v2_bak.len();
    let tmp_path =
        std::env::temp_dir().join(format!("unbak_bench_multi_part_{}.bak", std::process::id()));
    std::fs::write(&tmp_path, &backup.v2_bak).expect("write bench bak");

    let counting = Arc::new(CountingFileReader::open(&tmp_path));
    let source = MssqlBakSource::from_reader(Arc::clone(&counting) as Arc<dyn BakReadAt>)
        .with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Streaming),
            chunks_per_partition: 4,
            ..MssqlBakConfig::default()
        });

    let plan_ctx = make_ctx(32 * 1024 * 1024);
    let sel = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );
    let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
    let num_parts = plan.partitions.len();

    // Baseline simulation: full-file read + parse + full decompress + scan per partition.
    let before_budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    let before_ctx = Ctx::new(
        RunId::new("bench-baseline"),
        Arc::clone(&before_budget),
        cancel.clone(),
    );
    let before_start = Instant::now();
    let mut before_bytes_read = 0u64;
    let mut xpress = XpressHuffmanDecoder::new();
    let mut zstd = None;
    let mut comp_scratch = Vec::new();
    let mut mtf = Vec::new();
    for _ in 0..num_parts {
        let raw = std::fs::read(&tmp_path).expect("full read");
        before_bytes_read += u64::try_from(raw.len()).expect("u64");
        let raw_permit = before_budget.acquire(raw.len()).await.expect("permit");
        let container = BakContainer::parse(&raw).expect("parse");
        let mtf_bytes = usize::try_from(container.total_uncompressed_bytes).expect("u64->usize");
        let mtf_permit = before_budget.acquire(mtf_bytes).await.expect("mtf permit");
        container
            .decompress_chunk_range_from_reader_with_cap(
                &SliceReader(&raw),
                0,
                container.chunks.len(),
                64 * 1024 * 1024,
                DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                &mut xpress,
                &mut zstd,
                &mut comp_scratch,
                &mut mtf,
                Some(&cancel),
            )
            .expect("decompress");
        drop(raw);
        drop(raw_permit);
        let baseline_source = MssqlBakSource::from_bytes(std::mem::take(&mut mtf));
        let baseline_plan = baseline_source
            .plan(&before_ctx, &sel)
            .await
            .expect("baseline plan");
        for part in &baseline_plan.partitions {
            let _batches: Vec<RecordBatch> = baseline_source
                .read(&before_ctx, part)
                .await
                .expect("baseline read")
                .try_collect()
                .await
                .expect("baseline collect");
        }
        drop(baseline_source);
        drop(mtf_permit);
    }
    let before_elapsed = before_start.elapsed();
    let before_peak = before_budget.stats().peak_in_use;

    // Range-read MssqlBakSource::read across all partitions.
    let after_ctx = make_ctx(32 * 1024 * 1024);
    counting.reset();
    let after_start = Instant::now();
    let mut after_rows = 0usize;
    for part in &plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&after_ctx, part)
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        after_rows += batches.iter().map(RecordBatch::num_rows).sum::<usize>();
    }
    let after_elapsed = after_start.elapsed();
    let after_bytes_read = counting.total_bytes_read();
    let after_peak = after_ctx.budget().stats().peak_in_use;

    let _ = std::fs::remove_file(&tmp_path);

    assert_eq!(after_rows, backup.expected_rows);
    println!(
        "MULTI-PARTITION STREAMING BENCH ({num_parts} partitions, file={file_size} B, rows={after_rows}):"
    );
    println!(
        "  BEFORE (full-file per part): bytes_read={before_bytes_read} B, time={before_elapsed:?}, peak_budget={before_peak} B"
    );
    println!(
        "  AFTER  (range-read)        : bytes_read={after_bytes_read} B, time={after_elapsed:?}, peak_budget={after_peak} B"
    );

    assert!(
        after_bytes_read < before_bytes_read / 4,
        "range-read bytes ({after_bytes_read}) should be < 25% of full-file baseline ({before_bytes_read})"
    );
    // Streaming range-read pre-reserves a bounded batch permit pool (up to
    // DEFAULT_STREAMING_WINDOW_BYTES = 4 MiB in `compute_batch_reserve_bytes`) alongside window
    // working permits, so peak budget stays strictly below the full-file baseline rather than
    // below 25% of a ~8.4 MiB synthetic baseline.
    assert!(
        after_peak < before_peak,
        "range-read peak budget ({after_peak}) should stay below full-file baseline ({before_peak})"
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
