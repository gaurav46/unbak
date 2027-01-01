//! Integration and regression tests for indexed page-offset sampling and two-phase on-demand
//! lazy LOB resolution in [`MssqlBakSource::sample`].
//!
//! Verifies:
//! - Late-file multi-table `MSSQLBAK` v2 sampling reads and decompresses ONLY the compressed
//!   chunks overlapping the sampled leaf data pages (and referenced LOB pages), never rescanning
//!   the full backup or eagerly decompressing unreferenced LOB chunks.
//! - Multi-table uncompressed `TAPE` sampling reads ONLY the targeted 8 KiB data pages and
//!   referenced LOB pages.
//! - Inline variable-length rows perform ZERO LOB chunk decompressions / reads even when the
//!   table owns distant `LOB_DATA` / `ROW_OVERFLOW_DATA` pages.
//! - Off-row `ROW_OVERFLOW_DATA` and multi-level `LOB_DATA` (`InRowLobRoot -> Internal -> Data`)
//!   pointers resolve accurately under a tight FIFO `ByteBudget` with ADR 0006 projection pushdown.
//! - Empty tables return empty streams with zero disk reads, synthetic backups without IAM pages
//!   sample accurately, `ROW`-compressed (`CD`) records with LOB pointers resolve cleanly, and
//!   cyclic LOB chains still fail with an error.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

mod common;

use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use arrow_array::RecordBatch;
use arrow_array::cast::AsArray;
use arrow_array::types::Int32Type;
use common::{
    MssqlBakCompression, MssqlBakTrailer, MssqlBakV2Options, build_boot_page, build_data_page,
    build_lob_page, make_sys_record, wrap_mtf_in_mssqlbak_v2, wrap_pages_in_mtf,
};
use futures::TryStreamExt;
use source_mssql_bak::BakContainer;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_IN_ROW_ROOT, COMPLEX_PTR_ROW_OVERFLOW,
    LOB_INTERNAL_LINK_SIZE, LobAddress, ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::page::{PAGE_SIZE, PageLsn};
use source_mssql_bak::reader::{BakReadAt, BakReader};
use source_mssql_bak::selective::chunks_overlapping_page;
use source_mssql_bak::source::MssqlBakSource;
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Ctx, Projection, RunId, SampleRequest, Source, TableId};

const TEST_LSN: PageLsn = PageLsn {
    vlf_seq: 1,
    block_offset: 1,
    slot_number: 1,
};

static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

struct TempBakFile {
    path: PathBuf,
}

impl TempBakFile {
    fn write(prefix: &str, bytes: &[u8]) -> Self {
        let id = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("unbak-{prefix}-{}-{id}.bak", std::process::id()));
        std::fs::write(&path, bytes).expect("write temp bak");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempBakFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Instrumented on-disk [`BakReadAt`] wrapper recording every `(offset, len)` range read.
#[derive(Debug)]
struct CountingFileReader {
    inner: BakReader,
    bytes_read: AtomicU64,
    ranges: Mutex<Vec<(u64, usize)>>,
}

impl CountingFileReader {
    fn open(path: &Path) -> Self {
        Self {
            inner: BakReader::open_path(path).expect("open temp bak"),
            bytes_read: AtomicU64::new(0),
            ranges: Mutex::new(Vec::new()),
        }
    }

    fn reset(&self) {
        self.bytes_read.store(0, Ordering::SeqCst);
        self.ranges.lock().expect("lock").clear();
    }

    fn total_bytes_read(&self) -> u64 {
        self.bytes_read.load(Ordering::SeqCst)
    }

    fn recorded_ranges(&self) -> Vec<(u64, usize)> {
        self.ranges.lock().expect("lock").clone()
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
        self.ranges.lock().expect("lock").push((offset, buf.len()));
        Ok(())
    }
}

fn make_ctx(budget_bytes: usize) -> Ctx {
    Ctx::new(
        RunId::new("indexed-sample-test"),
        Arc::new(ByteBudget::new(budget_bytes).expect("budget")),
        CancellationToken::new(),
    )
}

fn sample_req(table: &str, cols: &[&str], max_rows: usize) -> SampleRequest {
    let proj = Projection::new(cols.iter().map(|c| (*c).to_owned()).collect()).expect("projection");
    SampleRequest::new(TableId::new("dbo", table), proj, max_rows).expect("sample request")
}

fn wrap_v2(mtf: &[u8]) -> Vec<u8> {
    wrap_mtf_in_mssqlbak_v2(
        mtf,
        MssqlBakV2Options {
            header_size: 4096,
            chunk_size: 65_536,
            compression: MssqlBakCompression::UncompressedXpress,
            trailer: MssqlBakTrailer::SeekIndex28 { stride: 1 },
        },
    )
}

fn auid_for(obj_id: i32) -> u64 {
    u64::from(u32::from_ne_bytes(obj_id.to_ne_bytes())) << 16
}

fn make_inline_row(id: i32, text: &str) -> Vec<u8> {
    let mut rec = vec![0x30, 0x00, 0x08, 0x00];
    rec.extend_from_slice(&id.to_le_bytes());
    rec.extend_from_slice(&2u16.to_le_bytes());
    rec.push(0x00);
    rec.extend_from_slice(&1u16.to_le_bytes());
    let v_end = u16::try_from(rec.len() + 2 + text.len()).expect("u16");
    rec.extend_from_slice(&v_end.to_le_bytes());
    rec.extend_from_slice(text.as_bytes());
    rec
}

fn make_row_overflow_ptr(
    lob_page_id: i32,
    slot: u16,
    lob_len: usize,
) -> [u8; ROW_OVERFLOW_POINTER_SIZE] {
    let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
    ptr[12..16].copy_from_slice(&u32::try_from(lob_len).expect("u32").to_le_bytes());
    ptr[16..20].copy_from_slice(&lob_page_id.to_le_bytes());
    ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
    ptr[22..24].copy_from_slice(&slot.to_le_bytes());
    ptr
}

fn make_in_row_lob_root_ptr(links: &[(u32, LobAddress)]) -> Vec<u8> {
    let mut ptr = vec![0u8; 12];
    ptr[0] = COMPLEX_PTR_IN_ROW_ROOT;
    ptr[1] = 1;
    let count = u16::try_from(links.len()).expect("u16");
    ptr[8..10].copy_from_slice(&count.to_le_bytes());
    ptr[10..12].copy_from_slice(&count.to_le_bytes());
    for &(size, addr) in links {
        ptr.extend_from_slice(&size.to_le_bytes());
        ptr.extend_from_slice(&addr.page_id.to_le_bytes());
        ptr.extend_from_slice(&addr.file_id.to_le_bytes());
        ptr.extend_from_slice(&addr.slot.to_le_bytes());
    }
    ptr
}

fn make_row_two_vars(id: i32, var0: (&[u8], bool), var1: (&[u8], bool)) -> Vec<u8> {
    let mut rec = vec![0x30, 0x00, 0x08, 0x00];
    rec.extend_from_slice(&id.to_le_bytes());
    rec.extend_from_slice(&3u16.to_le_bytes());
    rec.push(0x00);
    rec.extend_from_slice(&2u16.to_le_bytes());
    let base = rec.len() + 4;
    let end0 = u16::try_from(base + var0.0.len()).expect("u16") | if var0.1 { 0x8000 } else { 0 };
    let end1 = u16::try_from(base + var0.0.len() + var1.0.len()).expect("u16")
        | if var1.1 { 0x8000 } else { 0 };
    rec.extend_from_slice(&end0.to_le_bytes());
    rec.extend_from_slice(&end1.to_le_bytes());
    rec.extend_from_slice(var0.0);
    rec.extend_from_slice(var1.0);
    rec
}

fn make_row_one_var_complex(id: i32, ptr: &[u8]) -> Vec<u8> {
    let mut rec = vec![0x30, 0x00, 0x08, 0x00];
    rec.extend_from_slice(&id.to_le_bytes());
    rec.extend_from_slice(&2u16.to_le_bytes());
    rec.push(0x00);
    rec.extend_from_slice(&1u16.to_le_bytes());
    let v_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16") | 0x8000;
    rec.extend_from_slice(&v_end.to_le_bytes());
    rec.extend_from_slice(ptr);
    rec
}

fn make_cd_row_with_complex_var(id: i32, ptr: &[u8]) -> Vec<u8> {
    let id_biased = (u32::from_ne_bytes(id.to_ne_bytes()) ^ 0x8000_0000).to_be_bytes();
    let mut rec = vec![
        0x0D, // CD_TAG_PRIMARY (0x05) | CD_FLAG_HAS_LONG_DATA (0x08)
        0x02, // 2 columns
        0xA5, // low nibble = 5 (ShortLen(4) for col0), high nibble = 0xA (Long for col1)
    ];
    rec.extend_from_slice(&id_biased);
    rec.extend_from_slice(&1u16.to_le_bytes());
    let long_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16") | 0x8000;
    rec.extend_from_slice(&long_end.to_le_bytes());
    rec.extend_from_slice(ptr);
    rec
}

fn build_multi_slot_lob_page(
    au_obj: i32,
    page_id: i32,
    page_type: u8,
    slots: &[(u16, &[u8])],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = page_type;
    page[22..24].copy_from_slice(&u16::try_from(slots.len()).expect("u16").to_le_bytes());
    page[24..28].copy_from_slice(&au_obj.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());

    let mut cursor = 96usize;
    for (slot_idx, &(blob_type, body)) in slots.iter().enumerate() {
        let slot_pos = PAGE_SIZE - (slot_idx + 1) * 2;
        page[slot_pos..slot_pos + 2]
            .copy_from_slice(&u16::try_from(cursor).expect("off").to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body.len()).expect("frag_len");
        page[cursor] = 0x08;
        page[cursor + 2..cursor + 4].copy_from_slice(&frag_len.to_le_bytes());
        page[cursor + 12..cursor + 14].copy_from_slice(&blob_type.to_le_bytes());
        page[cursor + 14..cursor + 14 + body.len()].copy_from_slice(body);
        cursor += usize::from(frag_len);
    }
    page
}

fn encode_internal_node_body(links: &[(u32, LobAddress)]) -> Vec<u8> {
    let mut body = Vec::with_capacity(6 + links.len() * LOB_INTERNAL_LINK_SIZE);
    body.extend_from_slice(&501u16.to_le_bytes());
    body.extend_from_slice(&u16::try_from(links.len()).expect("u16").to_le_bytes());
    body.extend_from_slice(&1u16.to_le_bytes());
    for &(size, addr) in links {
        body.extend_from_slice(&u64::from(size).to_le_bytes());
        body.extend_from_slice(&addr.page_id.to_le_bytes());
        body.extend_from_slice(&addr.file_id.to_le_bytes());
        body.extend_from_slice(&addr.slot.to_le_bytes());
    }
    body
}

struct TableDef<'a> {
    name: &'a str,
    obj_id: i32,
    hobt_id: u64,
    inrow_au_obj: i32,
    lob_au_obj: Option<i32>,
    cols: &'a [(i32, u8, i16, &'a str, i16)],
}

fn build_catalog_pages(tables: &[TableDef<'_>]) -> Vec<[u8; PAGE_SIZE]> {
    let p_owners = build_data_page(
        27,
        1,
        1,
        20,
        0,
        TEST_LSN,
        &[make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))],
    );
    let mut obj_recs = Vec::new();
    let mut rs_recs = Vec::new();
    let mut au_recs = Vec::new();
    let mut col_recs = Vec::new();
    let mut rscol_recs = Vec::new();

    for t in tables {
        let mut obj = vec![0u8; 15];
        obj[0..4].copy_from_slice(&t.obj_id.to_le_bytes());
        obj[4..8].copy_from_slice(&1i32.to_le_bytes());
        obj[13..15].copy_from_slice(b"U ");
        obj_recs.push(make_sys_record(0, &obj, Some(t.name)));

        let mut rs = vec![0u8; 35];
        rs[0..8].copy_from_slice(&t.hobt_id.to_le_bytes());
        rs[9..13].copy_from_slice(&t.obj_id.to_le_bytes());
        rs[13..17].copy_from_slice(&1i32.to_le_bytes());
        rs[27..35].copy_from_slice(&10i64.to_le_bytes());
        rs_recs.push(make_sys_record(0, &rs, None));

        let push_au = |recs: &mut Vec<Vec<u8>>, auid: u64, ty: u8| {
            let mut au = vec![0u8; 57];
            au[0..8].copy_from_slice(&auid.to_le_bytes());
            au[8] = ty;
            au[9..17].copy_from_slice(&t.hobt_id.to_le_bytes());
            au[49..57].copy_from_slice(&4i64.to_le_bytes());
            recs.push(make_sys_record(0, &au, None));
        };
        push_au(&mut au_recs, auid_for(t.inrow_au_obj), 1);
        if let Some(lob_obj) = t.lob_au_obj {
            push_au(&mut au_recs, auid_for(lob_obj), 3);
        }

        for &(colid, xtype, max_len, col_name, leaf_off) in t.cols {
            let mut c = vec![0u8; 27];
            c[0..4].copy_from_slice(&t.obj_id.to_le_bytes());
            c[6..10].copy_from_slice(&colid.to_le_bytes());
            c[10] = xtype;
            c[15..17].copy_from_slice(&max_len.to_le_bytes());
            col_recs.push(make_sys_record(0, &c, Some(col_name)));

            let mut rc = vec![0u8; 50];
            rc[0..8].copy_from_slice(&t.hobt_id.to_le_bytes());
            rc[8..12].copy_from_slice(&colid.to_le_bytes()); // rscolid
            rc[12..16].copy_from_slice(&colid.to_le_bytes()); // hbcolid
            rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
            let null_bit = u16::try_from(colid).expect("u16");
            rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
            rscol_recs.push(make_sys_record(0, &rc, None));
        }
    }

    vec![
        build_boot_page("indexed_sample_db", TEST_LSN, None),
        p_owners,
        build_data_page(34, 1, 1, 21, 0, TEST_LSN, &obj_recs),
        build_data_page(5, 0, 1, 22, 0, TEST_LSN, &rs_recs),
        build_data_page(7, 0, 1, 23, 0, TEST_LSN, &au_recs),
        build_data_page(41, 1, 1, 24, 0, TEST_LSN, &col_recs),
        build_data_page(3, 0, 1, 25, 0, TEST_LSN, &rscol_recs),
    ]
}

fn filler_page(page_id: i32) -> [u8; PAGE_SIZE] {
    build_data_page(999, 0, 1, page_id, 0, TEST_LSN, &[])
}

fn ranges_touch_span(ranges: &[(u64, usize)], span_off: u64, span_len: usize) -> bool {
    let span_end = span_off + u64::try_from(span_len).expect("u64");
    ranges.iter().any(|&(off, len)| {
        let r_end = off + u64::try_from(len).expect("u64");
        off < span_end && r_end > span_off
    })
}

fn collect_id_str_rows(batches: &[RecordBatch]) -> Vec<(i32, String)> {
    let mut rows = Vec::new();
    for b in batches {
        let ids = b.column(0).as_primitive::<Int32Type>();
        let strs = b.column(1).as_string::<i32>();
        for i in 0..b.num_rows() {
            rows.push((ids.value(i), strs.value(i).to_owned()));
        }
    }
    rows
}

fn collect_id_two_str_rows(batches: &[RecordBatch]) -> Vec<(i32, String, String)> {
    let mut rows = Vec::new();
    for b in batches {
        let ids = b.column(0).as_primitive::<Int32Type>();
        let c1 = b.column(1).as_string::<i32>();
        let c2 = b.column(2).as_string::<i32>();
        for i in 0..b.num_rows() {
            rows.push((ids.value(i), c1.value(i).to_owned(), c2.value(i).to_owned()));
        }
    }
    rows
}

fn mtf_offset_for_page_index(mtf: &[u8], page_idx: usize) -> u64 {
    let mut found = None;
    let mut idx = 0usize;
    source_mssql_bak::mtf::iter_mqda_pages_with_offsets(mtf, |off, _| {
        if idx == page_idx {
            found = Some(off);
            return Ok(std::ops::ControlFlow::Break(()));
        }
        idx += 1;
        Ok(std::ops::ControlFlow::Continue(()))
    })
    .expect("scan mtf offsets");
    found.expect("page offset found")
}

struct MultiTableFixture {
    v2: Vec<u8>,
    container: BakContainer,
    late_chunks: BTreeSet<usize>,
    unref_lob_chunks: BTreeSet<usize>,
}

fn build_late_table_v2_fixture() -> MultiTableFixture {
    let cols_two = [(1, 56, 4, "id", 4), (2, 167, 8000, "body", -1)];
    let tables = [
        TableDef {
            name: "early_table",
            obj_id: 7101,
            hobt_id: 72_057_594_056_000_001,
            inrow_au_obj: 720,
            lob_au_obj: None,
            cols: &cols_two,
        },
        TableDef {
            name: "late_table",
            obj_id: 7102,
            hobt_id: 72_057_594_056_000_002,
            inrow_au_obj: 721,
            lob_au_obj: Some(722),
            cols: &cols_two,
        },
        TableDef {
            name: "empty_table",
            obj_id: 7103,
            hobt_id: 72_057_594_056_000_003,
            inrow_au_obj: 723,
            lob_au_obj: None,
            cols: &cols_two,
        },
    ];

    let mut pages = build_catalog_pages(&tables);
    pages.push(build_data_page(
        720,
        0,
        1,
        100,
        0,
        TEST_LSN,
        &[make_inline_row(1, "early-row")],
    ));
    for i in 0..160i32 {
        pages.push(filler_page(1000 + i));
    }
    let late_page0_idx = pages.len();
    let late_rows: Vec<Vec<u8>> = (1..=4)
        .map(|i| make_inline_row(i, &format!("inline-late-{i}")))
        .collect();
    pages.push(build_data_page(721, 0, 1, 200, 0, TEST_LSN, &late_rows));
    for i in 0..24i32 {
        pages.push(filler_page(2000 + i));
    }
    let unref_lob_idx = pages.len();
    pages.push(build_lob_page(1, 300, 722, b"huge-unreferenced-lob-data"));
    for i in 0..16i32 {
        pages.push(filler_page(3000 + i));
    }

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let v2 = wrap_v2(&mtf);
    let container = BakContainer::parse(&v2).expect("parse v2");
    let late_chunks: BTreeSet<usize> =
        chunks_overlapping_page(&container, mtf_offset_for_page_index(&mtf, late_page0_idx))
            .into_iter()
            .collect();
    let unref_lob_chunks: BTreeSet<usize> =
        chunks_overlapping_page(&container, mtf_offset_for_page_index(&mtf, unref_lob_idx))
            .into_iter()
            .collect();
    assert!(late_chunks.is_disjoint(&unref_lob_chunks));
    MultiTableFixture {
        v2,
        container,
        late_chunks,
        unref_lob_chunks,
    }
}

#[tokio::test]
async fn v2_multi_table_late_file_sample_skips_non_target_chunks_and_eager_lobs() {
    let fixture = build_late_table_v2_fixture();
    let tmp = TempBakFile::write("late-v2", &fixture.v2);
    let reader = Arc::new(CountingFileReader::open(tmp.path()));
    let source = MssqlBakSource::from_reader(reader.clone());
    let ctx = make_ctx(8 * 1024 * 1024);

    let catalog = source.discover(&ctx).await.expect("discover");
    assert_eq!(catalog.tables.len(), 3);

    // Sample `dbo.late_table` (4 inline rows) — must skip all filler & unreferenced LOB chunks.
    reader.reset();
    let stream = source
        .sample(&ctx, sample_req("late_table", &["id", "body"], 4))
        .await
        .expect("sample late_table");
    let batches: Vec<RecordBatch> = stream.try_collect().await.expect("collect");
    assert_eq!(
        collect_id_str_rows(&batches),
        vec![
            (1, "inline-late-1".to_owned()),
            (2, "inline-late-2".to_owned()),
            (3, "inline-late-3".to_owned()),
            (4, "inline-late-4".to_owned()),
        ]
    );

    let ranges = reader.recorded_ranges();
    for &c_idx in &fixture.unref_lob_chunks {
        let c = &fixture.container.chunks[c_idx];
        assert!(
            !ranges_touch_span(
                &ranges,
                u64::try_from(c.payload_offset).expect("u64"),
                c.payload_len
            ),
            "inline sample must not decompress unreferenced LOB chunk {c_idx}"
        );
    }
    let expected_max_bytes: u64 = fixture
        .late_chunks
        .iter()
        .map(|&i| u64::try_from(fixture.container.chunks[i].payload_len).expect("u64"))
        .sum();
    assert!(
        reader.total_bytes_read() <= expected_max_bytes,
        "late_table sample read {} bytes, expected <= {} (total file {} bytes)",
        reader.total_bytes_read(),
        expected_max_bytes,
        fixture.v2.len()
    );
    assert!(
        reader.total_bytes_read() * 10 < u64::try_from(fixture.v2.len()).expect("u64"),
        "regression guard: sample must read <10% of full backup"
    );

    // Sample `dbo.empty_table` — must perform ZERO disk reads.
    reader.reset();
    let empty_stream = source
        .sample(&ctx, sample_req("empty_table", &["id", "body"], 16))
        .await
        .expect("sample empty_table");
    let empty_batches: Vec<RecordBatch> = empty_stream.try_collect().await.expect("collect");
    assert!(empty_batches.is_empty());
    assert_eq!(reader.total_bytes_read(), 0);
}

#[tokio::test]
async fn uncompressed_tape_multi_table_sample_reads_only_targeted_data_and_referenced_lob_pages() {
    let cols_two = [(1, 56, 4, "id", 4), (2, 167, 8000, "body", -1)];
    let tables = [
        TableDef {
            name: "inline_late",
            obj_id: 7201,
            hobt_id: 72_057_594_057_000_001,
            inrow_au_obj: 730,
            lob_au_obj: Some(731),
            cols: &cols_two,
        },
        TableDef {
            name: "overflow_table",
            obj_id: 7202,
            hobt_id: 72_057_594_057_000_002,
            inrow_au_obj: 732,
            lob_au_obj: Some(733),
            cols: &cols_two,
        },
    ];

    let mut pages = build_catalog_pages(&tables);
    for i in 0..80i32 {
        pages.push(filler_page(4000 + i));
    }
    pages.push(build_data_page(
        730,
        0,
        1,
        500,
        0,
        TEST_LSN,
        &[
            make_inline_row(10, "tape-inline-10"),
            make_inline_row(11, "tape-inline-11"),
        ],
    ));
    let payload = "tape-referenced-overflow-value";
    let ptr = make_row_overflow_ptr(510, 0, payload.len());
    pages.push(build_data_page(
        732,
        0,
        1,
        501,
        0,
        TEST_LSN,
        &[make_row_one_var_complex(20, &ptr)],
    ));
    for i in 0..40i32 {
        pages.push(filler_page(4500 + i));
    }
    pages.push(build_lob_page(1, 510, 733, payload.as_bytes()));
    let unref_lob_idx = pages.len();
    pages.push(build_lob_page(1, 511, 733, b"tape-unreferenced-lob"));
    pages.push(build_lob_page(
        1,
        512,
        731,
        b"tape-inline-table-unreferenced-lob",
    ));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let unref_lob_off = mtf_offset_for_page_index(&mtf, unref_lob_idx);

    let tmp = TempBakFile::write("tape-multi", &mtf);
    let reader = Arc::new(CountingFileReader::open(tmp.path()));
    let source = MssqlBakSource::from_reader(reader.clone());
    let ctx = make_ctx(4 * 1024 * 1024);

    source.discover(&ctx).await.expect("discover");

    // Inline late table: reads exactly 1 targeted 8 KiB data page, 0 LOB pages.
    reader.reset();
    let stream = source
        .sample(&ctx, sample_req("inline_late", &["id", "body"], 2))
        .await
        .expect("sample inline_late");
    let batches: Vec<RecordBatch> = stream.try_collect().await.expect("collect");
    assert_eq!(
        collect_id_str_rows(&batches),
        vec![
            (10, "tape-inline-10".to_owned()),
            (11, "tape-inline-11".to_owned()),
        ]
    );
    assert_eq!(reader.total_bytes_read(), PAGE_SIZE as u64);

    // Overflow table: reads only its data page and referenced LOB page 510, never LOB page 511.
    reader.reset();
    let stream2 = source
        .sample(&ctx, sample_req("overflow_table", &["id", "body"], 1))
        .await
        .expect("sample overflow_table");
    let batches2: Vec<RecordBatch> = stream2.try_collect().await.expect("collect");
    assert_eq!(
        collect_id_str_rows(&batches2),
        vec![(20, payload.to_owned())]
    );
    let ranges = reader.recorded_ranges();
    assert!(!ranges_touch_span(&ranges, unref_lob_off, PAGE_SIZE));
    assert!(reader.total_bytes_read() <= 3 * PAGE_SIZE as u64);
}

struct MultiLevelLobFixture {
    v2: Vec<u8>,
    container: BakContainer,
    ro_chunks: Vec<usize>,
    int_chunks: Vec<usize>,
    leaf_chunks: Vec<usize>,
    unref_chunks: Vec<usize>,
    overflow_val: &'static str,
}

fn build_multilevel_lob_v2_fixture() -> MultiLevelLobFixture {
    let cols_three = [
        (1, 56, 4, "id", 4),
        (2, 167, 8000, "overflow_col", -1),
        (3, 167, 8000, "tree_col", -2),
    ];
    let tables = [TableDef {
        name: "docs",
        obj_id: 7301,
        hobt_id: 72_057_594_058_000_001,
        inrow_au_obj: 740,
        lob_au_obj: Some(741),
        cols: &cols_three,
    }];

    let overflow_val = "row-overflow-value-1";
    let ro_ptr = make_row_overflow_ptr(610, 0, overflow_val.len());
    let leaf1 = LobAddress {
        file_id: 1,
        page_id: 630,
        slot: 0,
    };
    let leaf2 = LobAddress {
        file_id: 1,
        page_id: 630,
        slot: 1,
    };
    let internal_addr = LobAddress {
        file_id: 1,
        page_id: 620,
        slot: 0,
    };
    let inrow_root_ptr = make_in_row_lob_root_ptr(&[(13, internal_addr)]);
    let internal_body = encode_internal_node_body(&[(7, leaf1), (13, leaf2)]);

    let mut pages = build_catalog_pages(&tables);
    for i in 0..24i32 {
        pages.push(filler_page(5000 + i));
    }
    let row1 = make_row_two_vars(1, (&ro_ptr, true), (b"inline-tree-1", false));
    let row2 = make_row_two_vars(2, (b"inline-ovf-2", false), (&inrow_root_ptr, true));
    pages.push(build_data_page(740, 0, 1, 600, 0, TEST_LSN, &[row1, row2]));
    for i in 0..24i32 {
        pages.push(filler_page(5100 + i));
    }
    let lob_ro_idx = pages.len();
    pages.push(build_lob_page(1, 610, 741, overflow_val.as_bytes()));
    for i in 0..24i32 {
        pages.push(filler_page(5200 + i));
    }
    let lob_int_idx = pages.len();
    pages.push(build_multi_slot_lob_page(
        741,
        620,
        4,
        &[(2, &internal_body)],
    ));
    for i in 0..24i32 {
        pages.push(filler_page(5300 + i));
    }
    let lob_leaf_idx = pages.len();
    pages.push(build_multi_slot_lob_page(
        741,
        630,
        3,
        &[(3, b"part-a-"), (3, b"part-b")],
    ));
    for i in 0..24i32 {
        pages.push(filler_page(5400 + i));
    }
    let unref_lob_idx = pages.len();
    pages.push(build_lob_page(1, 640, 741, b"unreferenced-distant-lob"));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let v2 = wrap_v2(&mtf);
    let container = BakContainer::parse(&v2).expect("parse v2");
    MultiLevelLobFixture {
        ro_chunks: chunks_overlapping_page(&container, mtf_offset_for_page_index(&mtf, lob_ro_idx)),
        int_chunks: chunks_overlapping_page(
            &container,
            mtf_offset_for_page_index(&mtf, lob_int_idx),
        ),
        leaf_chunks: chunks_overlapping_page(
            &container,
            mtf_offset_for_page_index(&mtf, lob_leaf_idx),
        ),
        unref_chunks: chunks_overlapping_page(
            &container,
            mtf_offset_for_page_index(&mtf, unref_lob_idx),
        ),
        v2,
        container,
        overflow_val,
    }
}

#[tokio::test]
async fn v2_sample_lazy_lob_resolves_row_overflow_and_multilevel_trees_under_tight_budget() {
    let fixture = build_multilevel_lob_v2_fixture();
    let tmp = TempBakFile::write("multilevel-lob", &fixture.v2);
    let reader = Arc::new(CountingFileReader::open(tmp.path()));
    let source = MssqlBakSource::from_reader(reader.clone());

    let discover_ctx = make_ctx(4 * 1024 * 1024);
    source.discover(&discover_ctx).await.expect("discover");

    let tight_budget_bytes = 512 * 1024;
    assert!(fixture.v2.len() > tight_budget_bytes);
    let tight_ctx = make_ctx(tight_budget_bytes);

    // ADR 0006: projecting ONLY `id` touches ZERO LOB chunks.
    reader.reset();
    let s_id = source
        .sample(&tight_ctx, sample_req("docs", &["id"], 2))
        .await
        .expect("sample id");
    let b_id: Vec<RecordBatch> = s_id.try_collect().await.expect("collect id");
    assert_eq!(b_id.iter().map(RecordBatch::num_rows).sum::<usize>(), 2);
    let id_ranges = reader.recorded_ranges();
    for &c_idx in fixture
        .ro_chunks
        .iter()
        .chain(&fixture.int_chunks)
        .chain(&fixture.leaf_chunks)
        .chain(&fixture.unref_chunks)
    {
        let c = &fixture.container.chunks[c_idx];
        assert!(!ranges_touch_span(
            &id_ranges,
            u64::try_from(c.payload_offset).expect("u64"),
            c.payload_len
        ));
    }

    // Projecting all columns resolves RowOverflow + 3-level InRowLobRoot -> Internal -> Data,
    // skips unreferenced LOB chunks, and stays strictly within the tight ByteBudget.
    reader.reset();
    let tight_all_ctx = make_ctx(tight_budget_bytes);
    let s_all = source
        .sample(
            &tight_all_ctx,
            sample_req("docs", &["id", "overflow_col", "tree_col"], 2),
        )
        .await
        .expect("sample all");
    let b_all: Vec<RecordBatch> = s_all.try_collect().await.expect("collect all");
    assert_eq!(
        collect_id_two_str_rows(&b_all),
        vec![
            (
                1,
                fixture.overflow_val.to_owned(),
                "inline-tree-1".to_owned()
            ),
            (2, "inline-ovf-2".to_owned(), "part-a-part-b".to_owned()),
        ]
    );
    let all_ranges = reader.recorded_ranges();
    for &c_idx in &fixture.unref_chunks {
        let c = &fixture.container.chunks[c_idx];
        assert!(
            !ranges_touch_span(
                &all_ranges,
                u64::try_from(c.payload_offset).expect("u64"),
                c.payload_len
            ),
            "must never decompress unreferenced LOB chunk {c_idx}"
        );
    }
    let stats = tight_all_ctx.budget().stats();
    assert!(stats.peak_in_use <= tight_budget_bytes);
    assert_eq!(stats.in_use, 0);
}

#[tokio::test]
async fn sample_without_iam_pages_supports_cd_row_compression_and_detects_lob_cycles() {
    let cols_two = [(1, 56, 4, "id", 4), (2, 167, 8000, "body", -1)];
    let tables = [
        TableDef {
            name: "cd_table",
            obj_id: 7401,
            hobt_id: 72_057_594_059_000_001,
            inrow_au_obj: 750,
            lob_au_obj: Some(751),
            cols: &cols_two,
        },
        TableDef {
            name: "cycle_table",
            obj_id: 7402,
            hobt_id: 72_057_594_059_000_002,
            inrow_au_obj: 752,
            lob_au_obj: Some(753),
            cols: &cols_two,
        },
    ];

    let cd_payload = "cd-row-compressed-lob";
    let cd_ptr = make_row_overflow_ptr(710, 0, cd_payload.len());

    let cycle_addr = LobAddress {
        file_id: 1,
        page_id: 720,
        slot: 0,
    };
    let cycle_root_ptr = make_in_row_lob_root_ptr(&[(8, cycle_addr)]);
    let cycle_body = encode_internal_node_body(&[(8, cycle_addr)]);

    // ZERO IAM pages and ZERO PFS pages in this synthetic backup.
    let mut pages = build_catalog_pages(&tables);
    pages.push(build_data_page(
        750,
        0,
        1,
        700,
        0,
        TEST_LSN,
        &[make_cd_row_with_complex_var(42, &cd_ptr)],
    ));
    pages.push(build_lob_page(1, 710, 751, cd_payload.as_bytes()));
    pages.push(build_data_page(
        752,
        0,
        1,
        701,
        0,
        TEST_LSN,
        &[make_row_one_var_complex(99, &cycle_root_ptr)],
    ));
    pages.push(build_multi_slot_lob_page(753, 720, 4, &[(2, &cycle_body)]));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let source = MssqlBakSource::from_bytes(wrap_v2(&mtf));
    let ctx = make_ctx(4 * 1024 * 1024);
    source.discover(&ctx).await.expect("discover");

    let cd_stream = source
        .sample(&ctx, sample_req("cd_table", &["id", "body"], 4))
        .await
        .expect("sample cd_table");
    let cd_batches: Vec<RecordBatch> = cd_stream.try_collect().await.expect("collect cd");
    assert_eq!(
        collect_id_str_rows(&cd_batches),
        vec![(42, cd_payload.to_owned())]
    );

    let cycle_stream = source
        .sample(&ctx, sample_req("cycle_table", &["id", "body"], 4))
        .await
        .expect("sample cycle_table");
    let err = cycle_stream
        .try_collect::<Vec<RecordBatch>>()
        .await
        .expect_err("cyclic LOB chain must fail");
    assert!(
        err.to_string().to_lowercase().contains("cycle"),
        "expected LobCycle error, got: {err}"
    );
}

/// Two tables: `victim` owns LOB page 810 (holding `secret`), and `crafted` has
/// its own LOB allocation unit but a row whose overflow pointer targets page 810.
fn build_cross_table_lob_pointer_mtf(secret: &str) -> Vec<u8> {
    let cols_two = [(1, 56, 4, "id", 4), (2, 167, 8000, "body", -1)];
    let tables = [
        TableDef {
            name: "victim",
            obj_id: 7501,
            hobt_id: 72_057_594_060_000_001,
            inrow_au_obj: 750,
            lob_au_obj: Some(751),
            cols: &cols_two,
        },
        TableDef {
            name: "crafted",
            obj_id: 7502,
            hobt_id: 72_057_594_060_000_002,
            inrow_au_obj: 752,
            lob_au_obj: Some(753),
            cols: &cols_two,
        },
    ];

    let mut pages = build_catalog_pages(&tables);
    pages.push(build_data_page(
        750,
        0,
        1,
        800,
        0,
        TEST_LSN,
        &[make_inline_row(1, "victim-inline")],
    ));
    let foreign_ptr = make_row_overflow_ptr(810, 0, secret.len());
    pages.push(build_data_page(
        752,
        0,
        1,
        801,
        0,
        TEST_LSN,
        &[make_row_one_var_complex(30, &foreign_ptr)],
    ));
    for i in 0..8i32 {
        pages.push(filler_page(8000 + i));
    }
    pages.push(build_lob_page(1, 810, 751, secret.as_bytes()));
    pages.push(build_lob_page(1, 811, 753, b"crafted-own-lob"));
    wrap_pages_in_mtf(&pages, 65_536)
}

async fn assert_sample_does_not_follow_foreign_lob_pointer(
    bytes: &[u8],
    prefix: &str,
    secret: &str,
) {
    let tmp = TempBakFile::write(prefix, bytes);
    let source = MssqlBakSource::from_reader(Arc::new(CountingFileReader::open(tmp.path())));
    let ctx = make_ctx(4 * 1024 * 1024);
    source.discover(&ctx).await.expect("discover");

    let outcome = match source
        .sample(&ctx, sample_req("crafted", &["id", "body"], 1))
        .await
    {
        Ok(stream) => stream.try_collect::<Vec<RecordBatch>>().await,
        Err(e) => Err(e),
    };
    match outcome {
        Ok(batches) => {
            let rows = collect_id_str_rows(&batches);
            assert!(
                rows.iter().all(|(_, body)| !body.contains(secret)),
                "sample of `crafted` returned another table's LOB bytes: {rows:?}"
            );
        }
        Err(e) => assert!(
            !e.to_string().contains(secret),
            "error must not echo foreign LOB bytes: {e}"
        ),
    }
    // The victim table itself still samples normally.
    let victim: Vec<RecordBatch> = source
        .sample(&ctx, sample_req("victim", &["id", "body"], 1))
        .await
        .expect("sample victim")
        .try_collect()
        .await
        .expect("collect victim");
    assert_eq!(
        collect_id_str_rows(&victim),
        vec![(1, "victim-inline".to_owned())]
    );
}

#[tokio::test]
async fn v2_sample_does_not_follow_lob_pointer_into_another_tables_lob_pages() {
    let secret = "victim-table-secret-lob";
    let mtf = build_cross_table_lob_pointer_mtf(secret);
    assert_sample_does_not_follow_foreign_lob_pointer(&wrap_v2(&mtf), "xtable-lob-v2", secret)
        .await;
}

#[tokio::test]
async fn uncompressed_sample_does_not_follow_lob_pointer_into_another_tables_lob_pages() {
    let secret = "victim-table-secret-lob";
    let mtf = build_cross_table_lob_pointer_mtf(secret);
    assert_sample_does_not_follow_foreign_lob_pointer(&mtf, "xtable-lob-tape", secret).await;
}
