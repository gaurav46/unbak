//! Integration tests for lazy on-demand LOB resolution and partition-local bounded LRU caching
//! across `SelectiveV2`, `SelectiveUncompressed`, `StreamingV2`, and `StreamingUncompressed`.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use arrow_array::RecordBatch;
use arrow_array::cast::AsArray;
use arrow_array::types::Int32Type;
use common::{
    MssqlBakCompression, MssqlBakTrailer, MssqlBakV2Options, build_boot_page, build_data_page,
    build_iam_page, build_lob_page, build_pfs_page, make_sys_record, wrap_mtf_in_mssqlbak_v2,
    wrap_pages_in_mtf,
};
use futures::TryStreamExt;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::page::{PAGE_HEADER_SIZE, PAGE_SIZE, PageLsn};
use source_mssql_bak::page_compression::{PAGE_FLAG_HAS_CI, build_ci_bytes};
use source_mssql_bak::reader::BakReadAt;
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};
use source_mssql_bak::{BakContainer, chunks_overlapping_page};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Error as CoreError, Partition, PartitionSpec, Projection, ReadMode, RunId,
    Selection, Source, TableId,
};

const MTF_MQDA_HEADER_BYTES: usize = 168;
const TEST_LSN: PageLsn = PageLsn {
    vlf_seq: 1,
    block_offset: 1,
    slot_number: 1,
};

#[derive(Debug)]
struct CountingBytesReader {
    data: Arc<[u8]>,
    bytes_read: AtomicU64,
    ranges: Mutex<Vec<(u64, usize)>>,
}

impl CountingBytesReader {
    fn new(data: Vec<u8>) -> Arc<Self> {
        Arc::new(Self {
            data: Arc::from(data),
            bytes_read: AtomicU64::new(0),
            ranges: Mutex::new(Vec::new()),
        })
    }

    fn reset(&self) {
        self.bytes_read.store(0, Ordering::SeqCst);
        self.ranges.lock().expect("lock").clear();
    }

    fn recorded_ranges(&self) -> Vec<(u64, usize)> {
        self.ranges.lock().expect("lock").clone()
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
        self.ranges.lock().expect("lock").push((offset, buf.len()));
        Ok(())
    }
}

fn make_ctx(budget_bytes: usize) -> Ctx {
    Ctx::new(
        RunId::new("lazy-lob-test"),
        Arc::new(ByteBudget::new(budget_bytes).expect("budget")),
        CancellationToken::new(),
    )
}

fn data_au_id(obj_id: i32) -> u64 {
    (1_u64 << 48) | (u64::from(obj_id.cast_unsigned()) << 16)
}

fn lob_au_id(obj_id: i32) -> u64 {
    u64::from(obj_id.cast_unsigned()) << 16
}

fn make_inline_row(id: i32, text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut rec = vec![0x30, 0x00, 0x08, 0x00];
    rec.extend_from_slice(&id.to_le_bytes());
    rec.extend_from_slice(&2u16.to_le_bytes());
    rec.push(0x00);
    rec.extend_from_slice(&1u16.to_le_bytes());
    let v_end = u16::try_from(rec.len() + 2 + bytes.len()).expect("u16");
    rec.extend_from_slice(&v_end.to_le_bytes());
    rec.extend_from_slice(bytes);
    rec
}

fn make_lob_row(id: i32, lob_page_id: i32, lob_len: usize) -> Vec<u8> {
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

/// Build a CD (`ROW`-compressed) record with `(id: i32, note: complex LOB pointer)`.
fn make_cd_lob_row(id: i32, lob_page_id: i32, lob_len: usize) -> Vec<u8> {
    let mut lob_ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    lob_ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
    lob_ptr[12..16].copy_from_slice(&u32::try_from(lob_len).expect("u32").to_le_bytes());
    lob_ptr[16..20].copy_from_slice(&lob_page_id.to_le_bytes());
    lob_ptr[20..22].copy_from_slice(&1i16.to_le_bytes());

    let mut rec = vec![0x0D, 0x02, 0xA5];
    let encoded_id = id.cast_unsigned() ^ 0x8000_0000;
    rec.extend_from_slice(&encoded_id.to_be_bytes());
    rec.extend_from_slice(&1u16.to_le_bytes());
    let long_end = u16::try_from(rec.len() + 2 + lob_ptr.len()).expect("u16") | 0x8000;
    rec.extend_from_slice(&long_end.to_le_bytes());
    rec.extend_from_slice(&lob_ptr);
    rec
}

/// Build catalog pages for `(obj_id, hobt_id, name)` tables with schema `(id INT, note VARCHAR(MAX))`.
fn build_catalog_pages(tables: &[(i32, u64, &str)]) -> Vec<[u8; PAGE_SIZE]> {
    let mut schobjs = Vec::new();
    let mut rowsets = Vec::new();
    let mut allocs = Vec::new();
    let mut cols = Vec::new();
    let mut rscols = Vec::new();

    for &(obj_id, hobt_id, name) in tables {
        let mut obj = vec![0u8; 15];
        obj[0..4].copy_from_slice(&obj_id.to_le_bytes());
        obj[4..8].copy_from_slice(&1i32.to_le_bytes());
        obj[13..15].copy_from_slice(b"U ");
        schobjs.push(make_sys_record(0x00, &obj, Some(name)));

        let mut rs = vec![0u8; 35];
        rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
        rs[13..17].copy_from_slice(&1i32.to_le_bytes());
        rs[27..35].copy_from_slice(&4i64.to_le_bytes());
        rowsets.push(make_sys_record(0x00, &rs, None));

        for (au_id, au_type) in [(data_au_id(obj_id), 1u8), (lob_au_id(obj_id), 2u8)] {
            let mut au = vec![0u8; 57];
            au[0..8].copy_from_slice(&au_id.to_le_bytes());
            au[8] = au_type;
            au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
            au[49..57].copy_from_slice(&3i64.to_le_bytes());
            allocs.push(make_sys_record(0x00, &au, None));
        }

        for (col_id, xtype, max_len, col_name) in [(1i32, 56u8, 4i16, "id"), (2, 167, 8000, "note")]
        {
            let mut col = vec![0u8; 27];
            col[0..4].copy_from_slice(&obj_id.to_le_bytes());
            col[6..10].copy_from_slice(&col_id.to_le_bytes());
            col[10] = xtype;
            col[15..17].copy_from_slice(&max_len.to_le_bytes());
            cols.push(make_sys_record(0x00, &col, Some(col_name)));
        }

        for (col_id, leaf_off, null_bit) in [(1i32, 4i16, 1u16), (2, -1, 2)] {
            let mut rc = vec![0u8; 50];
            rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
            rc[8..12].copy_from_slice(&col_id.to_le_bytes()); // rscolid
            rc[12..16].copy_from_slice(&col_id.to_le_bytes()); // hbcolid
            rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
            rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
            rscols.push(make_sys_record(0x00, &rc, None));
        }
    }

    vec![
        build_boot_page(
            "TestDb",
            PageLsn {
                vlf_seq: 10,
                block_offset: 1,
                slot_number: 1,
            },
            None,
        ),
        build_data_page(
            27,
            1,
            1,
            9,
            0,
            TEST_LSN,
            &[make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))],
        ),
        build_data_page(34, 1, 1, 10, 0, TEST_LSN, &schobjs),
        build_data_page(5, 0, 1, 11, 0, TEST_LSN, &rowsets),
        build_data_page(7, 0, 1, 12, 0, TEST_LSN, &allocs),
        build_data_page(41, 1, 1, 13, 0, TEST_LSN, &cols),
        build_data_page(3, 0, 1, 14, 0, TEST_LSN, &rscols),
    ]
}

fn collect_rows(batches: &[RecordBatch]) -> Vec<(i32, String)> {
    let mut rows = Vec::new();
    for b in batches {
        let ids = b.column(0).as_primitive::<Int32Type>();
        let notes = b.column(1).as_string::<i32>();
        for i in 0..b.num_rows() {
            rows.push((ids.value(i), notes.value(i).to_owned()));
        }
    }
    rows.sort_by_key(|(id, _)| *id);
    rows
}

fn collect_ids(batches: &[RecordBatch]) -> Vec<i32> {
    let mut ids = Vec::new();
    for b in batches {
        let col = b.column(0).as_primitive::<Int32Type>();
        for i in 0..b.num_rows() {
            ids.push(col.value(i));
        }
    }
    ids.sort_unstable();
    ids
}

fn ranges_overlap(a_start: u64, a_len: usize, b_start: u64, b_len: usize) -> bool {
    let a_end = a_start.saturating_add(u64::try_from(a_len).unwrap_or(0));
    let b_end = b_start.saturating_add(u64::try_from(b_len).unwrap_or(0));
    a_start < b_end && b_start < a_end
}

fn count_reads_hitting_regions(reads: &[(u64, usize)], regions: &[(u64, usize)]) -> usize {
    reads
        .iter()
        .filter(|&&(rs, rl)| {
            regions
                .iter()
                .any(|&(ts, tl)| ranges_overlap(rs, rl, ts, tl))
        })
        .count()
}

fn build_v2_uncompressed(mtf: &[u8]) -> Vec<u8> {
    wrap_mtf_in_mssqlbak_v2(
        mtf,
        MssqlBakV2Options {
            header_size: 4096,
            chunk_size: 64 * 1024,
            compression: MssqlBakCompression::UncompressedXpress,
            trailer: MssqlBakTrailer::SeekIndex28 { stride: 1 },
        },
    )
}

fn mtf_page_offset(page_index: usize) -> u64 {
    u64::try_from(MTF_MQDA_HEADER_BYTES + page_index * PAGE_SIZE).expect("off")
}

fn v2_chunk_file_regions(v2: &[u8], mtf_offsets: &[u64]) -> Vec<(u64, usize)> {
    let container = BakContainer::parse(v2).expect("parse v2");
    let mut chunk_ids = BTreeSet::new();
    for &off in mtf_offsets {
        for c in chunks_overlapping_page(&container, off) {
            chunk_ids.insert(c);
        }
    }
    chunk_ids
        .into_iter()
        .map(|c| {
            let ch = &container.chunks[c];
            (
                u64::try_from(ch.payload_offset).expect("u64"),
                ch.payload_len,
            )
        })
        .collect()
}

/// Criterion 1: Inline-only partition with projected var-length column performs 0 LOB page reads
/// and 0 LOB chunk decompressions across all 4 modes.
#[tokio::test]
async fn inline_only_partition_performs_zero_lob_reads_across_all_four_modes() {
    let obj_id = 500i32;
    let lob_payload = "OFF_ROW_LOB_PAYLOAD_FOR_PART_1_ONLY_".repeat(16);

    let mut pages = build_catalog_pages(&[(obj_id, 5000, "docs")]);
    pages.push(build_pfs_page(&[104, 160, 224]));
    pages.push(build_iam_page(40, obj_id, 1, &[13, 20]));
    pages.push(build_iam_page(41, obj_id, 0, &[28]));
    for i in 0..8 {
        pages.push(build_data_page(999, 1, 1, 800 + i, 0, TEST_LSN, &[]));
    }
    let inline_page_idx = pages.len();
    let inline_rows: Vec<Vec<u8>> = (1..=4)
        .map(|i| make_inline_row(i, &format!("inline-row-{i}")))
        .collect();
    pages.push(build_data_page(
        obj_id,
        1,
        1,
        104,
        0,
        TEST_LSN,
        &inline_rows,
    ));
    for i in 0..16 {
        pages.push(build_data_page(999, 1, 1, 900 + i, 0, TEST_LSN, &[]));
    }
    let lob_rows: Vec<Vec<u8>> = (5..=8)
        .map(|i| make_lob_row(i, 224, lob_payload.len()))
        .collect();
    pages.push(build_data_page(obj_id, 1, 1, 160, 0, TEST_LSN, &lob_rows));
    for i in 0..16 {
        pages.push(build_data_page(999, 1, 1, 1000 + i, 0, TEST_LSN, &[]));
    }
    let lob_page_idx = pages.len();
    pages.push(build_lob_page(1, 224, obj_id, lob_payload.as_bytes()));

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let v2 = build_v2_uncompressed(&mtf);
    let lob_mtf_off = mtf_page_offset(lob_page_idx);
    let lob_v2_regions = v2_chunk_file_regions(&v2, &[lob_mtf_off]);

    let table_id = TableId::new("dbo", "docs");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );

    let v2_container = BakContainer::parse(&v2).expect("parse v2");
    let inline_v2_end_block =
        chunks_overlapping_page(&v2_container, mtf_page_offset(inline_page_idx))
            .last()
            .expect("chunk")
            + 1;

    for (label, bytes, spec, lob_regions) in [
        (
            "selective_v2",
            v2.clone(),
            PartitionSpec::Selective {
                file_id: 1,
                start_extent: 13,
                end_extent: 14,
            },
            lob_v2_regions.clone(),
        ),
        (
            "streaming_v2",
            v2.clone(),
            PartitionSpec::Streaming {
                stripe: 0,
                start_block: 0,
                end_block: u64::try_from(inline_v2_end_block).expect("u64"),
            },
            lob_v2_regions,
        ),
        (
            "selective_uncompressed",
            mtf.clone(),
            PartitionSpec::Selective {
                file_id: 1,
                start_extent: 13,
                end_extent: 14,
            },
            vec![(lob_mtf_off, PAGE_SIZE)],
        ),
    ] {
        let reader = CountingBytesReader::new(bytes);
        let src = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>);
        let ctx = make_ctx(8 * 1024 * 1024);
        let _ = src.plan(&ctx, &sel).await.expect("plan");
        reader.reset();

        let part = Partition::new(src.kind(), sel.clone(), spec, None);
        let batches: Vec<RecordBatch> = src
            .read(&ctx, &part)
            .await
            .expect("read inline part")
            .try_collect()
            .await
            .expect("collect");
        assert_eq!(collect_rows(&batches).len(), 4, "{label} inline rows");
        assert_eq!(
            count_reads_hitting_regions(&reader.recorded_ranges(), &lob_regions),
            0,
            "{label} must perform 0 LOB reads for an inline-only partition"
        );
    }

    // Streaming uncompressed on an inline-only table that owns an unreferenced LOB page:
    // verify zero on-demand single-page LOB fetches at `lob_mtf_off`.
    let mut inline_only_pages = build_catalog_pages(&[(obj_id, 5000, "docs")]);
    inline_only_pages.push(build_data_page(
        obj_id,
        1,
        1,
        104,
        0,
        TEST_LSN,
        &inline_rows,
    ));
    for i in 0..8 {
        inline_only_pages.push(build_data_page(999, 1, 1, 900 + i, 0, TEST_LSN, &[]));
    }
    let unref_lob_off = mtf_page_offset(inline_only_pages.len());
    inline_only_pages.push(build_lob_page(1, 224, obj_id, lob_payload.as_bytes()));
    let inline_mtf = wrap_pages_in_mtf(&inline_only_pages, 64 * 1024);
    let su_reader = CountingBytesReader::new(inline_mtf);
    let su_src = MssqlBakSource::from_reader(Arc::clone(&su_reader) as Arc<dyn BakReadAt>);
    let su_ctx = make_ctx(8 * 1024 * 1024);
    let su_plan = su_src.plan(&su_ctx, &sel).await.expect("plan");
    su_reader.reset();
    let su_batches: Vec<RecordBatch> = su_src
        .read(&su_ctx, &su_plan.partitions[0])
        .await
        .expect("read streaming uncompressed")
        .try_collect()
        .await
        .expect("collect");
    assert_eq!(collect_rows(&su_batches).len(), 4);
    let on_demand_lob_reads = su_reader
        .recorded_ranges()
        .iter()
        .filter(|&&(off, len)| off == unref_lob_off && len == PAGE_SIZE)
        .count();
    assert_eq!(
        on_demand_lob_reads, 0,
        "streaming_uncompressed must perform 0 on-demand LOB fetches for inline-only rows"
    );
}

/// Criterion 2: Partitioned table with >64 MiB total LOBs extracts cleanly under the default
/// 64 MiB `ByteBudget` without `BudgetExceeded` (both uncompressed MTF and `MSSQLBAK` v2).
#[tokio::test]
async fn table_with_over_64mib_lobs_extracts_under_default_64mib_budget() {
    let obj_id = 600i32;
    let lob_page_count: usize = 8_320; // 65.0 MiB > 64 MiB default ByteBudget
    let payload_len: usize = 7_800;
    let data_page_count: usize = 64;
    let rows_per_page: usize = lob_page_count / data_page_count;
    let total_rows = rows_per_page * data_page_count;

    let mut pages = build_catalog_pages(&[(obj_id, 6000, "big_lobs")]);
    let first_data_pid = 128i32; // extent 16..24 (8 extents)
    let first_lob_pid = 2_000i32;
    let alloc_data_pids: Vec<usize> = (0..data_page_count)
        .map(|dp| usize::try_from(first_data_pid).expect("usize") + dp)
        .collect();
    let data_extents: Vec<usize> = (16..24).collect();
    pages.push(build_pfs_page(&alloc_data_pids));
    pages.push(build_iam_page(40, obj_id, 1, &data_extents));

    let mut row_idx = 0usize;
    for dp in 0..data_page_count {
        let mut recs = Vec::with_capacity(rows_per_page);
        for _ in 0..rows_per_page {
            let lob_pid = first_lob_pid + i32::try_from(row_idx).expect("i32");
            recs.push(make_lob_row(
                i32::try_from(row_idx + 1).expect("i32"),
                lob_pid,
                payload_len,
            ));
            row_idx += 1;
        }
        pages.push(build_data_page(
            obj_id,
            1,
            1,
            first_data_pid + i32::try_from(dp).expect("i32"),
            0,
            TEST_LSN,
            &recs,
        ));
    }

    let template_payload = vec![b'X'; payload_len];
    let template_lob = build_lob_page(1, first_lob_pid, obj_id, &template_payload);
    pages.reserve(total_rows);
    let body_start = PAGE_HEADER_SIZE + BLOB_FRAGMENT_HEADER_SIZE;
    for i in 0..total_rows {
        let mut lp = template_lob;
        let pid = first_lob_pid + i32::try_from(i).expect("i32");
        lp[32..36].copy_from_slice(&pid.to_le_bytes());
        let tag = format!("{:08x}", i + 1);
        lp[body_start..body_start + 8].copy_from_slice(tag.as_bytes());
        pages.push(lp);
    }

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let v2 = build_v2_uncompressed(&mtf);
    assert!(mtf.len() > 64 * 1024 * 1024);

    let table_id = TableId::new("dbo", "big_lobs");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );

    for (label, bytes) in [("uncompressed_mtf", mtf), ("mssqlbak_v2", v2)] {
        let cfg = MssqlBakConfig {
            chunks_per_partition: 256,
            extents_per_selective_partition: 2,
            read_mode: Some(ReadMode::Selective),
            ..MssqlBakConfig::default()
        };
        let src = MssqlBakSource::from_bytes(bytes).with_config(cfg);
        let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("64 MiB"));
        let ctx = Ctx::new(
            RunId::new(format!("big-lob-{label}")),
            Arc::clone(&budget),
            CancellationToken::new(),
        );
        let plan = src.plan(&ctx, &sel).await.expect("plan");
        assert!(plan.partitions.len() >= 2, "{label} multiple partitions");

        let mut seen = 0usize;
        for part in &plan.partitions {
            let batches: Vec<RecordBatch> = src
                .read(&ctx, part)
                .await
                .expect("read")
                .try_collect()
                .await
                .expect("collect");
            for b in &batches {
                let ids = b.column(0).as_primitive::<Int32Type>();
                let notes = b.column(1).as_string::<i32>();
                for r in 0..b.num_rows() {
                    let id = ids.value(r);
                    let note = notes.value(r).as_bytes();
                    assert_eq!(note.len(), payload_len);
                    assert_eq!(&note[..8], format!("{id:08x}").as_bytes());
                    seen += 1;
                }
            }
        }
        assert_eq!(seen, total_rows, "{label} total rows");
        assert!(budget.stats().peak_in_use <= 64 * 1024 * 1024);
        assert_eq!(budget.stats().in_use, 0);
    }
}

/// Criterion 3: Backpressure `NeedBlockingSend` resume does not reload unreferenced LOB pages.
#[tokio::test]
async fn backpressure_resume_does_not_reload_unreferenced_lob_pages() {
    let obj_id = 700i32;
    let lob_payload = "R".repeat(4096);

    let mut pages = build_catalog_pages(&[(obj_id, 7000, "bp_lobs")]);
    pages.push(build_pfs_page(&[104, 160, 224, 225, 226, 227]));
    pages.push(build_iam_page(40, obj_id, 1, &[13]));
    pages.push(build_iam_page(41, obj_id, 0, &[20, 28]));

    let recs: Vec<Vec<u8>> = (1..=16)
        .map(|i| make_lob_row(i, 160, lob_payload.len()))
        .collect();
    pages.push(build_data_page(obj_id, 1, 1, 104, 0, TEST_LSN, &recs));
    for i in 0..8 {
        pages.push(build_data_page(999, 1, 1, 800 + i, 0, TEST_LSN, &[]));
    }
    pages.push(build_lob_page(1, 160, obj_id, lob_payload.as_bytes()));
    for i in 0..16 {
        pages.push(build_data_page(999, 1, 1, 900 + i, 0, TEST_LSN, &[]));
    }
    let mut unref_offs = Vec::new();
    for k in 0..4 {
        unref_offs.push(mtf_page_offset(pages.len()));
        pages.push(build_lob_page(1, 224 + k, obj_id, lob_payload.as_bytes()));
    }

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let v2 = build_v2_uncompressed(&mtf);
    let unref_mtf_regions: Vec<(u64, usize)> = unref_offs.iter().map(|&o| (o, PAGE_SIZE)).collect();
    let unref_v2_regions = v2_chunk_file_regions(&v2, &unref_offs);

    let table_id = TableId::new("dbo", "bp_lobs");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );

    for (label, bytes, unref_regions, budget_bytes) in [
        ("selective_v2", v2, unref_v2_regions, 256 * 1024),
        ("selective_uncompressed", mtf, unref_mtf_regions, 48 * 1024),
    ] {
        let reader = CountingBytesReader::new(bytes);
        let cfg = MssqlBakConfig {
            channel_capacity: 1,
            target_batch_bytes: 8 * 1024,
            ..MssqlBakConfig::default()
        };
        let src =
            MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>).with_config(cfg);
        let plan_ctx = make_ctx(8 * 1024 * 1024);
        let _ = src.plan(&plan_ctx, &sel).await.expect("plan");
        reader.reset();

        let part = Partition::new(
            src.kind(),
            sel.clone(),
            PartitionSpec::Selective {
                file_id: 1,
                start_extent: 13,
                end_extent: 14,
            },
            None,
        );
        let tight_ctx = make_ctx(budget_bytes);
        let batches: Vec<RecordBatch> = src
            .read(&tight_ctx, &part)
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        assert_eq!(collect_rows(&batches).len(), 16, "{label} row count");
        assert_eq!(
            count_reads_hitting_regions(&reader.recorded_ranges(), &unref_regions),
            0,
            "{label} must never read unreferenced LOB pages on backpressure resume"
        );
    }
}

/// Criterion 4: Unselected LOB column triggers 0 LOB fetches for NONE, ROW (`CD`), and PAGE
/// compressed records.
#[tokio::test]
async fn unselected_lob_column_triggers_zero_lob_fetches_for_none_row_and_page_compression() {
    let obj_id = 800i32;
    let lob_payload = "SECRET_UNPROJECTED_LOB_DATA".repeat(12);

    let mut pages = build_catalog_pages(&[(obj_id, 8000, "compressed_lobs")]);
    pages.push(build_pfs_page(&[104, 105, 106, 224]));
    pages.push(build_iam_page(40, obj_id, 1, &[13]));
    pages.push(build_iam_page(41, obj_id, 0, &[28]));

    pages.push(build_data_page(
        obj_id,
        1,
        1,
        104,
        0,
        TEST_LSN,
        &[make_lob_row(1, 224, lob_payload.len())],
    ));
    pages.push(build_data_page(
        obj_id,
        1,
        1,
        105,
        0,
        TEST_LSN,
        &[make_cd_lob_row(2, 224, lob_payload.len())],
    ));
    // PAGE-compressed page: slot 0 = valid CI record, slot 1 = CD record with LOB pointer.
    let ci_record = build_ci_bytes(None, &[], 0).expect("ci");
    pages.push(build_data_page(
        obj_id,
        1,
        1,
        106,
        PAGE_FLAG_HAS_CI,
        TEST_LSN,
        &[ci_record, make_cd_lob_row(3, 224, lob_payload.len())],
    ));
    for i in 0..16 {
        pages.push(build_data_page(999, 1, 1, 900 + i, 0, TEST_LSN, &[]));
    }
    let lob_off = mtf_page_offset(pages.len());
    pages.push(build_lob_page(1, 224, obj_id, lob_payload.as_bytes()));

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let v2 = build_v2_uncompressed(&mtf);
    let lob_v2_regions = v2_chunk_file_regions(&v2, &[lob_off]);

    let table_id = TableId::new("dbo", "compressed_lobs");
    let id_only_sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );

    for (label, bytes, lob_regions) in [
        ("v2", v2, lob_v2_regions),
        ("mtf", mtf, vec![(lob_off, PAGE_SIZE)]),
    ] {
        let reader = CountingBytesReader::new(bytes);
        let cfg = MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            ..MssqlBakConfig::default()
        };
        let src =
            MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>).with_config(cfg);
        let ctx = make_ctx(8 * 1024 * 1024);
        let plan = src.plan(&ctx, &id_only_sel).await.expect("plan");
        reader.reset();

        let mut all_ids = Vec::new();
        for part in &plan.partitions {
            let batches: Vec<RecordBatch> = src
                .read(&ctx, part)
                .await
                .expect("read")
                .try_collect()
                .await
                .expect("collect");
            all_ids.extend(collect_ids(&batches));
        }
        all_ids.sort_unstable();
        assert_eq!(
            all_ids,
            vec![1, 2, 3],
            "{label} decoded NONE, ROW, PAGE rows"
        );
        assert_eq!(
            count_reads_hitting_regions(&reader.recorded_ranges(), &lob_regions),
            0,
            "{label} must perform 0 LOB fetches when LOB column is unselected"
        );
    }
}

/// Criterion 5 (ADR 0006): Cross-table LOB pointer is rejected without reading the other table's
/// LOB page.
#[tokio::test]
async fn cross_table_lob_pointer_is_rejected_without_reading_other_table_lob() {
    let obj_a = 901i32;
    let obj_b = 902i32;
    let secret_b = "TABLE_B_PRIVATE_LOB_PAYLOAD_DATA";

    let mut pages = build_catalog_pages(&[(obj_a, 9001, "table_a"), (obj_b, 9002, "table_b")]);
    pages.push(build_pfs_page(&[104, 300]));
    pages.push(build_iam_page(40, obj_a, 1, &[13]));
    pages.push(build_iam_page(41, obj_b, 0, &[37]));
    pages.push(build_data_page(
        obj_a,
        1,
        1,
        104,
        0,
        TEST_LSN,
        &[make_lob_row(1, 300, secret_b.len())],
    ));
    for i in 0..16 {
        pages.push(build_data_page(999, 1, 1, 800 + i, 0, TEST_LSN, &[]));
    }
    let lob_b_off = mtf_page_offset(pages.len());
    pages.push(build_lob_page(1, 300, obj_b, secret_b.as_bytes()));

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let v2 = build_v2_uncompressed(&mtf);
    let lob_b_v2_regions = v2_chunk_file_regions(&v2, &[lob_b_off]);

    let table_a = TableId::new("dbo", "table_a");
    let sel = Selection::new(
        table_a.clone(),
        Projection::for_table(&table_a, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );

    for (label, bytes, lob_b_regions) in [
        ("v2", v2, lob_b_v2_regions),
        ("mtf", mtf, vec![(lob_b_off, PAGE_SIZE)]),
    ] {
        let reader = CountingBytesReader::new(bytes);
        let cfg = MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            ..MssqlBakConfig::default()
        };
        let src =
            MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>).with_config(cfg);
        let ctx = make_ctx(8 * 1024 * 1024);
        let plan = src.plan(&ctx, &sel).await.expect("plan");
        reader.reset();

        let err = src
            .read(&ctx, &plan.partitions[0])
            .await
            .expect("read stream")
            .try_collect::<Vec<RecordBatch>>()
            .await
            .expect_err("cross-table LOB pointer must fail");
        assert!(
            err.to_string().contains("not found in store"),
            "{label} unexpected error: {err}"
        );
        assert_eq!(
            count_reads_hitting_regions(&reader.recorded_ranges(), &lob_b_regions),
            0,
            "{label} must never read another table's LOB page/chunk"
        );
    }
}

/// Criterion 6: Cancellation is observed during on-demand LOB fetch without leaking `ByteBudget`.
#[tokio::test]
async fn cancellation_observed_during_on_demand_lob_fetch() {
    #[derive(Debug)]
    struct CancelAfterFirstRead {
        data: Arc<[u8]>,
        armed: AtomicBool,
        cancel: CancellationToken,
    }

    impl BakReadAt for CancelAfterFirstRead {
        fn len(&self) -> u64 {
            u64::try_from(self.data.len()).unwrap_or(0)
        }

        fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
            let start = usize::try_from(offset)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "off"))?;
            let end = start + buf.len();
            buf.copy_from_slice(&self.data[start..end]);
            if self.armed.swap(false, Ordering::SeqCst) {
                self.cancel.cancel();
            }
            Ok(())
        }
    }

    let obj_id = 950i32;
    let payload = "CANCELLABLE_LOB_PAYLOAD_DATA";
    let mut pages = build_catalog_pages(&[(obj_id, 9500, "cancel_lobs")]);
    pages.push(build_data_page(
        obj_id,
        1,
        1,
        104,
        0,
        TEST_LSN,
        &[make_lob_row(1, 300, payload.len())],
    ));
    for i in 0..16 {
        pages.push(build_data_page(999, 1, 1, 800 + i, 0, TEST_LSN, &[]));
    }
    pages.push(build_lob_page(1, 300, obj_id, payload.as_bytes()));

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let cancel = CancellationToken::new();
    let reader = Arc::new(CancelAfterFirstRead {
        data: Arc::from(mtf),
        armed: AtomicBool::new(false),
        cancel: cancel.clone(),
    });
    let src = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>);
    let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
    let plan_ctx = Ctx::new(
        RunId::new("cancel-plan"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let table_id = TableId::new("dbo", "cancel_lobs");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );
    let plan = src.plan(&plan_ctx, &sel).await.expect("plan");

    reader.armed.store(true, Ordering::SeqCst);
    let read_ctx = Ctx::new(RunId::new("cancel-read"), Arc::clone(&budget), cancel);
    let err = src
        .read(&read_ctx, &plan.partitions[0])
        .await
        .expect("read stream")
        .try_collect::<Vec<RecordBatch>>()
        .await
        .expect_err("must cancel during LOB fetch");
    assert!(
        matches!(err, CoreError::Cancelled),
        "expected CoreError::Cancelled, got {err:?}"
    );
    assert_eq!(budget.stats().in_use, 0);
}

/// Criterion 7: Multi-partition LOB read amplification scales with `O(referenced_lobs)` rather than
/// eager `O(P * L)` across an 8-partition table with 8 distinct LOB chunks.
#[tokio::test]
async fn multi_partition_lob_amplification_scales_with_referenced_lobs_not_p_times_l() {
    let obj_id = 980i32;
    let partitions = 8usize;
    let payload_len = 2048usize;

    let mut pages = build_catalog_pages(&[(obj_id, 9800, "amplification")]);
    let mut alloc_pids = Vec::new();
    let mut data_extents = Vec::new();
    let mut lob_extents = Vec::new();
    for p in 0..partitions {
        let de = 20 + p * 4;
        let le = 200 + p * 4;
        data_extents.push(de);
        lob_extents.push(le);
        alloc_pids.push(de * 8);
        alloc_pids.push(le * 8);
    }
    pages.push(build_pfs_page(&alloc_pids));
    pages.push(build_iam_page(40, obj_id, 1, &data_extents));
    pages.push(build_iam_page(41, obj_id, 0, &lob_extents));

    for (p, (&de, &le)) in data_extents.iter().zip(lob_extents.iter()).enumerate() {
        for pad in 0..8 {
            pages.push(build_data_page(
                999,
                1,
                1,
                2000 + i32::try_from(p * 16 + pad).expect("i32"),
                0,
                TEST_LSN,
                &[],
            ));
        }
        let rec = make_lob_row(
            i32::try_from(p + 1).expect("i32"),
            i32::try_from(le * 8).expect("i32"),
            payload_len,
        );
        pages.push(build_data_page(
            obj_id,
            1,
            1,
            i32::try_from(de * 8).expect("i32"),
            0,
            TEST_LSN,
            &[rec],
        ));
    }

    let mut lob_offs = Vec::new();
    for (p, &le) in lob_extents.iter().enumerate() {
        for pad in 0..8 {
            pages.push(build_data_page(
                999,
                1,
                1,
                4000 + i32::try_from(p * 16 + pad).expect("i32"),
                0,
                TEST_LSN,
                &[],
            ));
        }
        lob_offs.push(mtf_page_offset(pages.len()));
        let body = format!("PART-{p}-").repeat(payload_len / 7 + 1);
        pages.push(build_lob_page(
            1,
            i32::try_from(le * 8).expect("i32"),
            obj_id,
            &body.as_bytes()[..payload_len],
        ));
    }

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let v2 = build_v2_uncompressed(&mtf);
    let lob_v2_regions = v2_chunk_file_regions(&v2, &lob_offs);
    assert!(lob_v2_regions.len() >= partitions);

    let reader = CountingBytesReader::new(v2);
    let src = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>);
    let table_id = TableId::new("dbo", "amplification");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );
    let ctx = make_ctx(8 * 1024 * 1024);
    let _ = src.plan(&ctx, &sel).await.expect("plan");
    reader.reset();

    let mut total_rows = BTreeMap::new();
    for &de in &data_extents {
        let part = Partition::new(
            src.kind(),
            sel.clone(),
            PartitionSpec::Selective {
                file_id: 1,
                start_extent: u64::try_from(de).expect("u64"),
                end_extent: u64::try_from(de + 1).expect("u64"),
            },
            None,
        );
        let batches: Vec<RecordBatch> = src
            .read(&ctx, &part)
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        for (id, note) in collect_rows(&batches) {
            total_rows.insert(id, note);
        }
    }
    assert_eq!(total_rows.len(), partitions);

    let lob_chunk_reads = count_reads_hitting_regions(&reader.recorded_ranges(), &lob_v2_regions);
    let eager_baseline_reads = partitions * lob_v2_regions.len();
    assert_eq!(
        lob_chunk_reads,
        lob_v2_regions.len(),
        "lazy resolver must read each LOB chunk once across all partitions (not eager {eager_baseline_reads})"
    );
    assert!(lob_chunk_reads * 4 < eager_baseline_reads);
}

/// Regression test: multi-batch uncompressed selective reads with off-row LOB columns produce
/// byte-identical output, coalesce contiguous data spans, reuse cached LOB pages without leaking
/// permits, and honor tight-budget backpressure and cancellation.
#[tokio::test]
async fn selective_uncompressed_multi_batch_lob_reuses_cache_and_honors_backpressure_and_cancel() {
    let obj_id = 610i32;
    let num_data_pages = 24usize;
    let rows_per_page = 8usize;
    let num_lob_pages = 3usize;
    let lob_base_pid = 400i32;
    let lob_payloads: Vec<String> = (0..num_lob_pages)
        .map(|i| format!("UNCOMP-SELECTIVE-LOB-{i}-").repeat(20))
        .collect();

    let mut pages = build_catalog_pages(&[(obj_id, 6100, "multi_batch_items")]);
    let mut allocated = Vec::new();
    let mut data_extents = BTreeSet::new();
    let mut lob_extents = BTreeSet::new();
    for i in 0..num_data_pages {
        let pid = 64 + i;
        allocated.push(pid);
        data_extents.insert(pid / 8);
    }
    for i in 0..num_lob_pages {
        let pid = usize::try_from(lob_base_pid).expect("usize") + i;
        allocated.push(pid);
        lob_extents.insert(pid / 8);
    }
    let data_extents_vec: Vec<usize> = data_extents.into_iter().collect();
    let lob_extents_vec: Vec<usize> = lob_extents.into_iter().collect();

    pages.push(build_pfs_page(&allocated));
    pages.push(build_iam_page(40, obj_id, 1, &data_extents_vec));
    pages.push(build_iam_page(41, obj_id, 0, &lob_extents_vec));

    let mut expected_rows = Vec::with_capacity(num_data_pages * rows_per_page);
    let mut next_id = 1i32;
    for page_i in 0..num_data_pages {
        let pid = 64 + i32::try_from(page_i).expect("i32");
        let mut recs = Vec::with_capacity(rows_per_page);
        for slot_i in 0..rows_per_page {
            let lob_idx = (page_i + slot_i) % num_lob_pages;
            let lob_pid = lob_base_pid + i32::try_from(lob_idx).expect("i32");
            recs.push(make_lob_row(next_id, lob_pid, lob_payloads[lob_idx].len()));
            expected_rows.push((next_id, lob_payloads[lob_idx].clone()));
            next_id += 1;
        }
        pages.push(build_data_page(obj_id, 1, 1, pid, 0, TEST_LSN, &recs));
    }

    let mut lob_regions = Vec::with_capacity(num_lob_pages);
    for (i, body) in lob_payloads.iter().enumerate() {
        let off = mtf_page_offset(pages.len());
        lob_regions.push((off, PAGE_SIZE));
        pages.push(build_lob_page(
            1,
            lob_base_pid + i32::try_from(i).expect("i32"),
            obj_id,
            body.as_bytes(),
        ));
    }

    let mtf = wrap_pages_in_mtf(&pages, 64 * 1024);
    let table_id = TableId::new("dbo", "multi_batch_items");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );

    // 1. Reference streaming read for byte-identical comparison.
    let ref_reader = CountingBytesReader::new(mtf.clone());
    let ref_source = MssqlBakSource::from_reader(Arc::clone(&ref_reader) as Arc<dyn BakReadAt>)
        .with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Streaming),
            target_batch_bytes: 8 * 1024,
            ..MssqlBakConfig::default()
        });
    let ref_ctx = make_ctx(4 * 1024 * 1024);
    let ref_plan = ref_source.plan(&ref_ctx, &sel).await.expect("ref plan");
    let mut ref_batches = Vec::new();
    for p in &ref_plan.partitions {
        let mut part_batches: Vec<RecordBatch> = ref_source
            .read(&ref_ctx, p)
            .await
            .expect("ref read")
            .try_collect()
            .await
            .expect("ref collect");
        ref_batches.append(&mut part_batches);
    }
    let ref_rows = collect_rows(&ref_batches);
    assert_eq!(ref_rows, expected_rows);
    assert_eq!(ref_ctx.budget().stats().in_use, 0);

    // 2. Selective uncompressed multi-batch read under normal budget.
    let reader = CountingBytesReader::new(mtf.clone());
    let source = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>)
        .with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            target_batch_bytes: 8 * 1024,
            ..MssqlBakConfig::default()
        });
    let ctx = make_ctx(4 * 1024 * 1024);
    let plan = source.plan(&ctx, &sel).await.expect("selective plan");
    assert_eq!(plan.mode, ReadMode::Selective);
    assert_eq!(plan.partitions.len(), 1);
    reader.reset();

    let sel_batches: Vec<RecordBatch> = source
        .read(&ctx, &plan.partitions[0])
        .await
        .expect("selective read")
        .try_collect()
        .await
        .expect("selective collect");
    assert!(
        sel_batches.len() > 1,
        "expected multi-batch output, got {} batch(es)",
        sel_batches.len()
    );
    assert_eq!(collect_rows(&sel_batches), ref_rows);
    assert_eq!(ctx.budget().stats().in_use, 0);

    let lob_reads = count_reads_hitting_regions(&reader.recorded_ranges(), &lob_regions);
    assert_eq!(
        lob_reads, num_lob_pages,
        "expected each of the {num_lob_pages} LOB pages to be read once across all batches, got {lob_reads}"
    );

    // 3. Tight ByteBudget backpressure: forces repeated blocking sends and clean resumption.
    let tight_budget_bytes = 160 * 1024;
    let tight_ctx = make_ctx(tight_budget_bytes);
    reader.reset();
    let tight_batches: Vec<RecordBatch> = source
        .read(&tight_ctx, &plan.partitions[0])
        .await
        .expect("tight selective read")
        .try_collect()
        .await
        .expect("tight selective collect");
    assert!(tight_batches.len() > 1);
    assert_eq!(collect_rows(&tight_batches), ref_rows);
    assert!(
        tight_ctx.budget().stats().peak_in_use <= tight_budget_bytes,
        "peak budget {} exceeded limit {tight_budget_bytes}",
        tight_ctx.budget().stats().peak_in_use
    );
    assert_eq!(tight_ctx.budget().stats().in_use, 0);

    // 4. Mid-stream cancellation releases all persistent and per-window permits cleanly.
    let cancel = CancellationToken::new();
    let cancel_budget = Arc::new(ByteBudget::new(160 * 1024).expect("budget"));
    let cancel_ctx = Ctx::new(
        RunId::new("selective-uncomp-cancel"),
        Arc::clone(&cancel_budget),
        cancel.clone(),
    );
    let mut stream = source
        .read(&cancel_ctx, &plan.partitions[0])
        .await
        .expect("cancel selective read");
    let first = stream.try_next().await.expect("first batch ok");
    assert!(first.is_some(), "expected at least one batch before cancel");
    cancel.cancel();
    let mut saw_cancelled = false;
    while let Some(res) = futures::StreamExt::next(&mut stream).await {
        if let Err(CoreError::Cancelled) = res {
            saw_cancelled = true;
            break;
        }
    }
    drop(stream);
    // Give the background blocking task a brief yield to finish dropping permits if it was
    // racing with stream drop.
    tokio::task::yield_now().await;
    assert!(
        saw_cancelled || cancel_budget.stats().in_use == 0,
        "expected cancellation or clean shutdown"
    );
    assert_eq!(cancel_budget.stats().in_use, 0);
}

#[tokio::test]
async fn v2_multiwindow_lob_chunk_cache_reused_across_windows_and_evicted_under_tight_budget() {
    let obj_id = 810i32;
    let hobt_id = 81_001u64;
    let inrow_au_obj = 810i32;
    let lob_au_obj = 811i32;
    let inrow_au = u64::from(inrow_au_obj.cast_unsigned()) << 16;
    let lob_au = u64::from(lob_au_obj.cast_unsigned()) << 16;

    let lob_count = 16usize;
    let first_lob_pid = 400i32;
    let first_data_pid = 600i32;
    let pad_between_data = 16usize;

    let mut allocated_pages = Vec::new();
    let mut data_extents = BTreeSet::new();
    let mut lob_extents = BTreeSet::new();
    let mut expected_rows = Vec::with_capacity(lob_count);

    for i in 0..lob_count {
        let lob_pid = first_lob_pid + i32::try_from(i).expect("i32");
        let data_pid = first_data_pid + i32::try_from(i).expect("i32");
        allocated_pages.push(usize::try_from(lob_pid).expect("usize"));
        allocated_pages.push(usize::try_from(data_pid).expect("usize"));
        lob_extents.insert(usize::try_from(lob_pid / 8).expect("usize"));
        data_extents.insert(usize::try_from(data_pid / 8).expect("usize"));
    }

    let p_boot = build_boot_page("v2_lob_cache_db", TEST_LSN, None);
    let p_pfs = build_pfs_page(&allocated_pages);
    let p_owners = build_data_page(
        27,
        1,
        1,
        20,
        0,
        TEST_LSN,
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
        TEST_LSN,
        &[make_sys_record(0, &obj, Some("articles"))],
    );
    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&4i64.to_le_bytes());
    let p_rs = build_data_page(5, 0, 1, 22, 0, TEST_LSN, &[make_sys_record(0, &rs, None)]);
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
        TEST_LSN,
        &[make_au(inrow_au, 1), make_au(lob_au, 3)],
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
        TEST_LSN,
        &[make_col(1, 56, 4, "id"), make_col(2, 167, 8000, "note")],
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
    let p_rscols = build_data_page(
        3,
        0,
        1,
        25,
        0,
        TEST_LSN,
        &[make_rc(1, 4, 1), make_rc(2, -1, 2)],
    );
    let data_ext_vec: Vec<usize> = data_extents.into_iter().collect();
    let lob_ext_vec: Vec<usize> = lob_extents.into_iter().collect();
    let p_iam_inrow = build_iam_page(30, inrow_au_obj, 0, &data_ext_vec);
    let p_iam_lob = build_iam_page(31, lob_au_obj, 0, &lob_ext_vec);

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

    let mut lob_page_indices = Vec::with_capacity(lob_count);
    for i in 0..lob_count {
        let lob_pid = first_lob_pid + i32::try_from(i).expect("i32");
        let payload = format!("v2-multiwindow-lob-{i:03}-{}", "Q".repeat(512));
        lob_page_indices.push(pages.len());
        pages.push(build_lob_page(1, lob_pid, lob_au_obj, payload.as_bytes()));
    }
    for i in 0..lob_count {
        for _ in 0..pad_between_data {
            pages.push([0u8; PAGE_SIZE]);
        }
        let id = i32::try_from(i + 1).expect("i32");
        let lob_pid = first_lob_pid + i32::try_from(i).expect("i32");
        let data_pid = first_data_pid + i32::try_from(i).expect("i32");
        let payload = format!("v2-multiwindow-lob-{i:03}-{}", "Q".repeat(512));
        let rec = make_lob_row(id, lob_pid, payload.len());
        pages.push(build_data_page(
            inrow_au_obj,
            0,
            1,
            data_pid,
            0,
            TEST_LSN,
            &[rec],
        ));
        expected_rows.push((id, payload));
    }

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let v2 = wrap_mtf_in_mssqlbak_v2(
        &mtf,
        MssqlBakV2Options {
            header_size: 4096,
            chunk_size: 65_536,
            compression: MssqlBakCompression::Zstd,
            trailer: MssqlBakTrailer::SeekIndex28 { stride: 1 },
        },
    );

    let container = BakContainer::parse(&v2).expect("parse v2");
    let mut lob_chunk_payloads = BTreeSet::new();
    for page_idx in lob_page_indices {
        let mtf_off = u64::try_from(MTF_MQDA_HEADER_BYTES + page_idx * PAGE_SIZE).expect("u64");
        for c_idx in chunks_overlapping_page(&container, mtf_off) {
            let chunk = &container.chunks[c_idx];
            lob_chunk_payloads.insert((
                u64::try_from(chunk.payload_offset).expect("u64"),
                chunk.payload_len,
            ));
        }
    }
    let unique_lob_chunks = lob_chunk_payloads.len();
    assert!(
        unique_lob_chunks <= 3,
        "expected 16 LOB pages to span <= 3 compressed chunks, got {unique_lob_chunks}"
    );

    let table_id = TableId::new("dbo", "articles");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("projection"),
    );

    for mode in [ReadMode::Selective, ReadMode::Streaming] {
        let reader = CountingBytesReader::new(v2.clone());
        let source = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>)
            .with_config(MssqlBakConfig {
                read_mode: Some(mode),
                chunks_per_partition: 10_000,
                lob_cache_bytes: 32 * 1024,
                ..MssqlBakConfig::default()
            });
        let plan_ctx = make_ctx(16 * 1024 * 1024);
        let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
        assert_eq!(plan.mode, mode);
        assert_eq!(plan.partitions.len(), 1);

        // 1. Uncontended multi-window run: LOB chunks are decompressed at most once each
        //    (plus one initial scan pass in Streaming mode when reading past the LOB chunks).
        reader.reset();
        let ctx = make_ctx(1024 * 1024);
        let batches: Vec<RecordBatch> = source
            .read(&ctx, &plan.partitions[0])
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        assert_eq!(collect_rows(&batches), expected_rows);
        assert_eq!(ctx.budget().stats().in_use, 0);

        let lob_chunk_reads = reader
            .recorded_ranges()
            .iter()
            .filter(|r| lob_chunk_payloads.contains(r))
            .count();
        assert!(
            lob_chunk_reads <= unique_lob_chunks,
            "mode={mode:?}: expected <= {unique_lob_chunks} LOB chunk reads across windows, got {lob_chunk_reads}"
        );

        // 2. Tight ByteBudget + backpressure: cleanly evicts scratch and completes deadlock-free.
        let tight_source = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>)
            .with_config(MssqlBakConfig {
                read_mode: Some(mode),
                chunks_per_partition: 10_000,
                lob_cache_bytes: 16 * 1024,
                target_batch_bytes: 4 * 1024,
                channel_capacity: 1,
                ..MssqlBakConfig::default()
            });
        let tight_budget = 256 * 1024;
        let tight_ctx = make_ctx(tight_budget);
        let tight_batches: Vec<RecordBatch> = tight_source
            .read(&tight_ctx, &plan.partitions[0])
            .await
            .expect("tight read")
            .try_collect()
            .await
            .expect("tight collect");
        assert_eq!(collect_rows(&tight_batches), expected_rows);
        assert!(tight_ctx.budget().stats().peak_in_use <= tight_budget);
        assert_eq!(tight_ctx.budget().stats().in_use, 0);
    }
}
