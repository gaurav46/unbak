//! Deterministic microbenchmark for SQL Server `RowOverflow` and multi-page `InRowLobRoot`
//! complex-column decoding through [`ProjectedBatchBuilder`].
//!
//! Decodes 10,000 `RowOverflow` cells and 10,000 multi-page `InRowLobRoot` (3-level `InRowLobRoot`
//! -> `Internal` -> `Data`) cells across multiple timed rounds and reports median elapsed time and
//! cells/sec.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench lob_decode`

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

#[path = "../tests/common/mod.rs"]
mod common;

use std::collections::BTreeSet;
use std::hint::black_box;
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use arrow_schema::{DataType, Field, Schema};
use common::{
    MssqlBakCompression, MssqlBakTrailer, MssqlBakV2Options, build_boot_page, build_data_page,
    build_iam_page, build_lob_page as build_mtf_lob_page, build_pfs_page, make_sys_record,
    wrap_mtf_in_mssqlbak_v2, wrap_pages_in_mtf,
};
use futures::TryStreamExt;
use source_mssql_bak::BakContainer;
use source_mssql_bak::arrow_builder::ProjectedBatchBuilder;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_IN_ROW_ROOT, COMPLEX_PTR_ROW_OVERFLOW,
    DEFAULT_MAX_LOB_BYTES, LOB_CHILD_LINK_SIZE, LOB_INTERNAL_LINK_SIZE, LobAddress, LobPageStore,
    ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::page::PageLsn;
use source_mssql_bak::reader::BakReadAt;
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};
use source_mssql_bak::{
    AddedColumnDefault, PAGE_SIZE, PhysicalColumn, chunks_overlapping_page, parse_record,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, PartitionSpec, Projection, ReadMode, RunId, Selection, Source, TableId,
};
use unbak_types::LogicalType;

const CELLS_PER_ROUND: usize = 10_000;
const BATCH_ROWS: usize = 1_000;
const ROUNDS: usize = 7;

fn build_lob_page(page_type: u8, file_id: i16, page_id: i32, slots: &[Vec<u8>]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = page_type;
    page[22..24].copy_from_slice(&(u16::try_from(slots.len()).expect("slots")).to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());

    let mut cursor = 96usize;
    for (idx, rec) in slots.iter().enumerate() {
        page[cursor..cursor + rec.len()].copy_from_slice(rec);
        let slot_pos = PAGE_SIZE - 2 * (idx + 1);
        page[slot_pos..slot_pos + 2]
            .copy_from_slice(&(u16::try_from(cursor).expect("off")).to_le_bytes());
        cursor += rec.len();
    }
    page
}

fn craft_data_fragment(blob_id: u64, payload: &[u8]) -> Vec<u8> {
    let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("len");
    let mut buf = Vec::with_capacity(usize::from(total_len));
    buf.push(0x08);
    buf.push(0x00);
    buf.extend_from_slice(&total_len.to_le_bytes());
    buf.extend_from_slice(&blob_id.to_le_bytes());
    buf.extend_from_slice(&3u16.to_le_bytes()); // Data
    buf.extend_from_slice(payload);
    buf
}

fn craft_internal_fragment(blob_id: u64, links: &[(u32, LobAddress)]) -> Vec<u8> {
    let body_len = 6 + links.len() * LOB_INTERNAL_LINK_SIZE;
    let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body_len).expect("len");
    let mut buf = Vec::with_capacity(usize::from(total_len));
    buf.push(0x08);
    buf.push(0x00);
    buf.extend_from_slice(&total_len.to_le_bytes());
    buf.extend_from_slice(&blob_id.to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes()); // Internal
    buf.extend_from_slice(&501u16.to_le_bytes()); // max_links
    let cnt = u16::try_from(links.len()).expect("links");
    buf.extend_from_slice(&cnt.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes());
    for &(size, addr) in links {
        buf.extend_from_slice(&u64::from(size).to_le_bytes());
        buf.extend_from_slice(&addr.page_id.to_le_bytes());
        buf.extend_from_slice(&addr.file_id.to_le_bytes());
        buf.extend_from_slice(&addr.slot.to_le_bytes());
    }
    buf
}

fn craft_row_overflow_pointer(
    total_len: u32,
    target: LobAddress,
) -> [u8; ROW_OVERFLOW_POINTER_SIZE] {
    let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
    ptr[4..8].copy_from_slice(&1u32.to_le_bytes());
    ptr[12..16].copy_from_slice(&total_len.to_le_bytes());
    ptr[16..20].copy_from_slice(&target.page_id.to_le_bytes());
    ptr[20..22].copy_from_slice(&target.file_id.to_le_bytes());
    ptr[22..24].copy_from_slice(&target.slot.to_le_bytes());
    ptr
}

fn craft_in_row_lob_root_pointer(links: &[(u32, LobAddress)]) -> Vec<u8> {
    let mut ptr = Vec::with_capacity(12 + links.len() * LOB_CHILD_LINK_SIZE);
    ptr.push(COMPLEX_PTR_IN_ROW_ROOT);
    ptr.push(1); // level
    ptr.extend_from_slice(&[0, 0]);
    ptr.extend_from_slice(&42u32.to_le_bytes()); // timestamp
    let cnt = u16::try_from(links.len()).expect("links");
    ptr.extend_from_slice(&cnt.to_le_bytes()); // cur_links
    ptr.extend_from_slice(&cnt.to_le_bytes()); // max_links
    for &(size, addr) in links {
        ptr.extend_from_slice(&size.to_le_bytes());
        ptr.extend_from_slice(&addr.page_id.to_le_bytes());
        ptr.extend_from_slice(&addr.file_id.to_le_bytes());
        ptr.extend_from_slice(&addr.slot.to_le_bytes());
    }
    ptr
}

fn build_complex_record(id: i32, complex_ptr: &[u8]) -> Vec<u8> {
    let mut rec = Vec::new();
    rec.push(0x30); // Primary + NULL bitmap + variable columns
    rec.push(0x00);
    rec.extend_from_slice(&8u16.to_le_bytes()); // fixed_len = 8
    rec.extend_from_slice(&id.to_le_bytes());
    rec.extend_from_slice(&2u16.to_le_bytes()); // 2 cols
    rec.push(0x00); // neither NULL
    rec.extend_from_slice(&1u16.to_le_bytes()); // 1 var col
    let var_end = u16::try_from(rec.len() + 2 + complex_ptr.len()).expect("u16");
    rec.extend_from_slice(&(var_end | 0x8000).to_le_bytes());
    rec.extend_from_slice(complex_ptr);
    rec
}

fn bench_workload(
    label: &str,
    record_bytes: &[u8],
    store: &LobPageStore<'_>,
    schema: &Arc<Schema>,
    cols: &[PhysicalColumn],
    budget: &ByteBudget,
    reserved_bytes: usize,
) {
    let parsed = parse_record(record_bytes, 1, 100, 0).expect("parse record");
    let mut builder = ProjectedBatchBuilder::with_capacity_hint(
        Arc::clone(schema),
        cols,
        4 * 1024 * 1024,
        Some(BATCH_ROWS),
    )
    .expect("builder");

    // Warm-up round.
    for _ in 0..BATCH_ROWS {
        builder
            .append_record_with_lob_store(
                black_box(&parsed),
                store,
                DEFAULT_MAX_LOB_BYTES,
                Some(budget),
                reserved_bytes,
            )
            .expect("warmup append");
    }
    let _ = black_box(
        builder
            .finish_batch_with_next_capacity(4 * 1024 * 1024, Some(BATCH_ROWS))
            .expect("warmup finish"),
    );

    let mut elapsed_secs = Vec::with_capacity(ROUNDS);
    for _ in 0..ROUNDS {
        let t0 = Instant::now();
        let mut decoded = 0usize;
        while decoded < CELLS_PER_ROUND {
            let chunk = (CELLS_PER_ROUND - decoded).min(BATCH_ROWS);
            for _ in 0..chunk {
                builder
                    .append_record_with_lob_store(
                        black_box(&parsed),
                        store,
                        DEFAULT_MAX_LOB_BYTES,
                        Some(budget),
                        reserved_bytes,
                    )
                    .expect("append");
            }
            let batch = builder
                .finish_batch_with_next_capacity(4 * 1024 * 1024, Some(BATCH_ROWS))
                .expect("finish");
            black_box(batch);
            decoded += chunk;
        }
        elapsed_secs.push(t0.elapsed().as_secs_f64());
    }

    elapsed_secs.sort_by(f64::total_cmp);
    let median_s = elapsed_secs[ROUNDS / 2];
    let cells_per_sec = (CELLS_PER_ROUND as f64) / median_s;
    let us_per_cell = (median_s * 1_000_000.0) / (CELLS_PER_ROUND as f64);
    println!(
        "  {label:<36} median={:7.3} ms | {:10.0} cells/s | {:6.3} us/cell",
        median_s * 1_000.0,
        cells_per_sec,
        us_per_cell
    );
}

fn build_schema_and_cols() -> (Arc<Schema>, Vec<PhysicalColumn>) {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int32, true),
        Field::new("payload", DataType::Utf8, true),
    ]));
    let cols = vec![
        PhysicalColumn {
            name: "id".to_owned(),
            column_id: 1,
            system_type_id: 56,
            sql_type: "int".to_owned(),
            logical_type: LogicalType::Int32,
            max_length: 4,
            precision: 0,
            scale: 0,
            nullable: true,
            leaf_offset: 4,
            leaf_null_bit: 1,
            leaf_bit_position: 0,
            cd_ordinal: 0,
            added_default: AddedColumnDefault::default(),
        },
        PhysicalColumn {
            name: "payload".to_owned(),
            column_id: 2,
            system_type_id: 167,
            sql_type: "varchar".to_owned(),
            logical_type: LogicalType::Utf8,
            max_length: 8000,
            precision: 0,
            scale: 0,
            nullable: true,
            leaf_offset: -1,
            leaf_null_bit: 2,
            leaf_bit_position: 0,
            cd_ordinal: 1,
            added_default: AddedColumnDefault::default(),
        },
    ];
    (schema, cols)
}

fn lob_addr(page_id: i32, slot: u16) -> LobAddress {
    LobAddress {
        file_id: 1,
        page_id,
        slot,
    }
}

fn build_fixtures() -> (Vec<[u8; PAGE_SIZE]>, Vec<u8>, Vec<u8>) {
    // 1) RowOverflow workload: single 2 KiB off-row fragment on TextMix page (1:700).
    let ro_payload = vec![b'A'; 2048];
    let p700 = build_lob_page(3, 1, 700, &[craft_data_fragment(1, &ro_payload)]);
    let ro_ptr = craft_row_overflow_pointer(
        u32::try_from(ro_payload.len()).expect("u32"),
        lob_addr(700, 0),
    );
    let ro_rec = build_complex_record(1, &ro_ptr);

    // 2) Multi-page InRowLobRoot workload: InRowLobRoot -> 2 Internal nodes -> 4 Data leaves (4 KiB total).
    let leaf_chunk = vec![b'B'; 1024];
    let p800 = build_lob_page(3, 1, 800, &[craft_data_fragment(2, &leaf_chunk)]);
    let p801 = build_lob_page(3, 1, 801, &[craft_data_fragment(2, &leaf_chunk)]);
    let p802 = build_lob_page(3, 1, 802, &[craft_data_fragment(2, &leaf_chunk)]);
    let p803 = build_lob_page(3, 1, 803, &[craft_data_fragment(2, &leaf_chunk)]);
    let int_left =
        craft_internal_fragment(2, &[(1024, lob_addr(800, 0)), (2048, lob_addr(801, 0))]);
    let int_right =
        craft_internal_fragment(2, &[(3072, lob_addr(802, 0)), (4096, lob_addr(803, 0))]);
    let p804 = build_lob_page(4, 1, 804, &[int_left, int_right]);
    let inrow_ptr =
        craft_in_row_lob_root_pointer(&[(2048, lob_addr(804, 0)), (4096, lob_addr(804, 1))]);
    let inrow_rec = build_complex_record(2, &inrow_ptr);

    (vec![p700, p800, p801, p802, p803, p804], ro_rec, inrow_rec)
}

const MTF_MQDA_HEADER_BYTES: usize = 168;
const BENCH_LSN: PageLsn = PageLsn {
    vlf_seq: 1,
    block_offset: 1,
    slot_number: 1,
};

#[derive(Debug)]
struct LobChunkCountingReader {
    data: Arc<[u8]>,
    lob_chunk_payloads: BTreeSet<(u64, usize)>,
    lob_chunks_read: AtomicUsize,
}

impl LobChunkCountingReader {
    fn new(data: Vec<u8>, lob_chunk_payloads: BTreeSet<(u64, usize)>) -> Arc<Self> {
        Arc::new(Self {
            data: Arc::from(data),
            lob_chunk_payloads,
            lob_chunks_read: AtomicUsize::new(0),
        })
    }

    fn reset(&self) {
        self.lob_chunks_read.store(0, Ordering::SeqCst);
    }

    fn lob_chunks_read(&self) -> usize {
        self.lob_chunks_read.load(Ordering::SeqCst)
    }
}

impl BakReadAt for LobChunkCountingReader {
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
        if self.lob_chunk_payloads.contains(&(offset, buf.len())) {
            self.lob_chunks_read.fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }
}

fn build_v2_catalog_pages(
    obj_id: i32,
    hobt_id: u64,
    inrow_au: u64,
    lob_au: u64,
) -> Vec<[u8; PAGE_SIZE]> {
    let p_owners = build_data_page(
        27,
        1,
        1,
        20,
        0,
        BENCH_LSN,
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
        BENCH_LSN,
        &[make_sys_record(0, &obj, Some("docs"))],
    );
    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&4i64.to_le_bytes());
    let p_rs = build_data_page(5, 0, 1, 22, 0, BENCH_LSN, &[make_sys_record(0, &rs, None)]);

    let mut au_recs = Vec::new();
    for (au_id, au_type) in [(inrow_au, 1u8), (lob_au, 3u8)] {
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&au_id.to_le_bytes());
        au[8] = au_type;
        au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
        au[49..57].copy_from_slice(&3i64.to_le_bytes());
        au_recs.push(make_sys_record(0, &au, None));
    }
    let p_au = build_data_page(7, 0, 1, 23, 0, BENCH_LSN, &au_recs);

    let mut col_recs = Vec::new();
    for (col_id, xtype, max_len, name) in [(1i32, 56u8, 4i16, "id"), (2, 167, 8000, "note")] {
        let mut col = vec![0u8; 27];
        col[0..4].copy_from_slice(&obj_id.to_le_bytes());
        col[6..10].copy_from_slice(&col_id.to_le_bytes());
        col[10] = xtype;
        col[15..17].copy_from_slice(&max_len.to_le_bytes());
        col_recs.push(make_sys_record(0, &col, Some(name)));
    }
    let p_cols = build_data_page(41, 1, 1, 24, 0, BENCH_LSN, &col_recs);

    let mut rscol_recs = Vec::new();
    for (col_id, leaf_off, null_bit) in [(1i32, 4i16, 1u16), (2, -1, 2)] {
        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rc[8..12].copy_from_slice(&col_id.to_le_bytes()); // rscolid
        rc[12..16].copy_from_slice(&col_id.to_le_bytes()); // hbcolid
        rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
        rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
        rscol_recs.push(make_sys_record(0, &rc, None));
    }
    let p_rscols = build_data_page(3, 0, 1, 25, 0, BENCH_LSN, &rscol_recs);
    vec![p_owners, p_objs, p_rs, p_au, p_cols, p_rscols]
}

fn build_v2_multiwindow_lob_backup() -> (Vec<u8>, TableId, BTreeSet<(u64, usize)>) {
    let obj_id = 501i32;
    let hobt_id = 50_001u64;
    let inrow_au_obj = 710i32;
    let lob_au_obj = 711i32;
    let inrow_au = u64::from(inrow_au_obj.cast_unsigned()) << 16;
    let lob_au = u64::from(lob_au_obj.cast_unsigned()) << 16;

    let p_boot = build_boot_page("lob_bench_db", BENCH_LSN, None);

    // 32 distinct LOB pages packed sequentially into ~4 compressed 64 KiB ZSTD chunks.
    let lob_count = 32usize;
    let first_lob_page_id = 400i32;
    let first_data_page_id = 600i32;
    let spacer_pages_between_data = 16usize;

    let mut allocated_pages = Vec::new();
    let mut data_extents = BTreeSet::new();
    let mut lob_extents = BTreeSet::new();
    for i in 0..lob_count {
        let lob_pid = first_lob_page_id + i32::try_from(i).expect("i32");
        allocated_pages.push(usize::try_from(lob_pid).expect("usize"));
        lob_extents.insert(usize::try_from(lob_pid / 8).expect("usize"));
        let data_pid = first_data_page_id + i32::try_from(i).expect("i32");
        allocated_pages.push(usize::try_from(data_pid).expect("usize"));
        data_extents.insert(usize::try_from(data_pid / 8).expect("usize"));
    }
    let data_extents_vec: Vec<usize> = data_extents.into_iter().collect();
    let lob_extents_vec: Vec<usize> = lob_extents.into_iter().collect();
    let p_pfs = build_pfs_page(&allocated_pages);
    let p_iam_inrow = build_iam_page(30, inrow_au_obj, 0, &data_extents_vec);
    let p_iam_lob = build_iam_page(31, lob_au_obj, 0, &lob_extents_vec);

    let mut pages = vec![p_boot, p_pfs];
    pages.extend(build_v2_catalog_pages(obj_id, hobt_id, inrow_au, lob_au));
    pages.push(p_iam_inrow);
    pages.push(p_iam_lob);

    // Add 32 distinct LOB pages packed sequentially into ~4 compressed chunks.
    let mut lob_page_indices = Vec::with_capacity(lob_count);
    for i in 0..lob_count {
        let lob_page_id = first_lob_page_id + i32::try_from(i).expect("i32");
        let payload = format!("multiwindow-lob-payload-{i:04}-{}", "X".repeat(2048));
        lob_page_indices.push(pages.len());
        pages.push(build_mtf_lob_page(
            1,
            lob_page_id,
            lob_au_obj,
            payload.as_bytes(),
        ));
    }

    // Emit 32 data pages separated by spacer pages so each data page falls in its own window
    // while referencing sequential LOB pages within the same compressed LOB chunks.
    for i in 0..lob_count {
        for _ in 0..spacer_pages_between_data {
            pages.push([0u8; PAGE_SIZE]);
        }
        let lob_page_id = first_lob_page_id + i32::try_from(i).expect("i32");
        let payload_len = format!("multiwindow-lob-payload-{i:04}-{}", "X".repeat(2048)).len();
        let ptr = craft_row_overflow_pointer(
            u32::try_from(payload_len).expect("u32"),
            lob_addr(lob_page_id, 0),
        );
        let rec = build_complex_record(i32::try_from(i + 1).expect("i32"), &ptr);
        let data_pid = first_data_page_id + i32::try_from(i).expect("i32");
        pages.push(build_data_page(
            inrow_au_obj,
            0,
            1,
            data_pid,
            0,
            BENCH_LSN,
            &[rec],
        ));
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

    let container = BakContainer::parse(&v2).expect("parse v2 container");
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

    (v2, TableId::new("dbo", "docs"), lob_chunk_payloads)
}

fn bench_v2_multiwindow_lob() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let (v2_bytes, table_id, lob_chunk_payloads) = build_v2_multiwindow_lob_backup();
    let reader = LobChunkCountingReader::new(v2_bytes, lob_chunk_payloads);
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("projection"),
    );

    // Budget sized so each window holds several chunks across the 32 spaced data pages while
    // leaving uncontended headroom for LazyLobResolver's LRU cache and retained
    // decomp_scratch_permit in both Selective and Streaming modes.
    let window_budget_bytes = 1024 * 1024;

    rt.block_on(async {
        for (label, mode) in [
            ("V2 multi-window LOB (Selective)", ReadMode::Selective),
            ("V2 multi-window LOB (Streaming)", ReadMode::Streaming),
        ] {
            let source = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>)
                .with_config(MssqlBakConfig {
                    read_mode: Some(mode),
                    chunks_per_partition: 10_000,
                    lob_cache_bytes: 32 * 1024,
                    ..MssqlBakConfig::default()
                });
            let plan_ctx = Ctx::new(
                RunId::new("lob-bench-plan"),
                Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("plan budget")),
                CancellationToken::new(),
            );
            let mut plan = source.plan(&plan_ctx, &sel).await.expect("plan");
            assert_eq!(plan.partitions.len(), 1);
            let part = plan.partitions.remove(0);
            if mode == ReadMode::Selective {
                assert!(matches!(part.spec, PartitionSpec::Selective { .. }));
            }

            let mut elapsed_secs = Vec::with_capacity(ROUNDS);
            let mut last_lob_chunks = 0usize;
            for _ in 0..ROUNDS {
                reader.reset();
                let budget = Arc::new(ByteBudget::new(window_budget_bytes).expect("budget"));
                let ctx = Ctx::new(
                    RunId::new("lob-bench-run"),
                    Arc::clone(&budget),
                    CancellationToken::new(),
                );
                let t0 = Instant::now();
                let stream = source.read(&ctx, &part).await.expect("read");
                let batches: Vec<_> = stream.try_collect().await.expect("collect");
                elapsed_secs.push(t0.elapsed().as_secs_f64());
                let rows: usize = batches.iter().map(arrow_array::RecordBatch::num_rows).sum();
                assert_eq!(rows, 32);
                assert_eq!(budget.stats().in_use, 0);
                last_lob_chunks = reader.lob_chunks_read();
                black_box(batches);
            }

            elapsed_secs.sort_by(f64::total_cmp);
            let median_ms = elapsed_secs[ROUNDS / 2] * 1_000.0;
            println!(
                "  {label:<36} median={median_ms:7.3} ms | lob_chunks_decompressed={last_lob_chunks}"
            );
        }
    });
}

fn build_v2_colocated_and_out_of_window_lob_backup() -> (Vec<u8>, TableId, BTreeSet<(u64, usize)>) {
    let obj_id = 520_i32;
    let hobt_id = 520_000_u64;
    let inrow_au_obj = 520_i32;
    let inrow_auid = u64::from(inrow_au_obj.cast_unsigned()) << 16;
    let lob_au_obj = 521_i32;
    let lob_auid = u64::from(lob_au_obj.cast_unsigned()) << 16;

    let mut pages = build_v2_catalog_pages(obj_id, hobt_id, inrow_auid, lob_auid);

    // Place 2 shared out-of-window LOB pages early in the backup (separate chunks from data pages).
    let shared_lob_ids = [200_i32, 201_i32];
    let mut out_of_window_page_indices = Vec::new();
    let mut shared_payload_lens = Vec::new();
    for (idx, &lob_pid) in shared_lob_ids.iter().enumerate() {
        let payload = format!("shared-oow-lob-{idx:02}-{}", "O".repeat(2048));
        shared_payload_lens.push(payload.len());
        out_of_window_page_indices.push(pages.len());
        pages.push(build_mtf_lob_page(
            1,
            lob_pid,
            lob_au_obj,
            payload.as_bytes(),
        ));
    }

    // Separate the shared out-of-window LOB pages from the data windows by > 1 chunk (64 KiB).
    for _ in 0..16 {
        pages.push([0u8; PAGE_SIZE]);
    }

    // Emit 32 data pages, each co-located in the same chunk/window with 4 unique in-window LOB
    // pages while also referencing both shared out-of-window LOB pages. With a 2-page LRU cache,
    // caching in-window LOB pages would evict the shared out-of-window pages on every data page.
    let window_groups = 32_usize;
    let colocated_per_group = 4_usize;
    let first_colocated_lob_id = 400_i32;
    let first_data_page_id = 1000_i32;

    for g in 0..window_groups {
        let mut recs = Vec::with_capacity(colocated_per_group + shared_lob_ids.len());
        let base_row_id =
            i32::try_from(g * (colocated_per_group + shared_lob_ids.len())).expect("i32");

        for c in 0..colocated_per_group {
            let lob_pid =
                first_colocated_lob_id + i32::try_from(g * colocated_per_group + c).expect("i32");
            let payload = format!("colocated-lob-{g:03}-{c:02}-{}", "C".repeat(1024));
            pages.push(build_mtf_lob_page(
                1,
                lob_pid,
                lob_au_obj,
                payload.as_bytes(),
            ));
            let ptr = craft_row_overflow_pointer(
                u32::try_from(payload.len()).expect("u32"),
                lob_addr(lob_pid, 0),
            );
            recs.push(build_complex_record(
                base_row_id + i32::try_from(c + 1).expect("i32"),
                &ptr,
            ));
        }

        for (s_idx, (&lob_pid, &payload_len)) in
            shared_lob_ids.iter().zip(&shared_payload_lens).enumerate()
        {
            let ptr = craft_row_overflow_pointer(
                u32::try_from(payload_len).expect("u32"),
                lob_addr(lob_pid, 0),
            );
            recs.push(build_complex_record(
                base_row_id + i32::try_from(colocated_per_group + s_idx + 1).expect("i32"),
                &ptr,
            ));
        }

        let data_pid = first_data_page_id + i32::try_from(g).expect("i32");
        pages.push(build_data_page(
            inrow_au_obj,
            0,
            1,
            data_pid,
            0,
            BENCH_LSN,
            &recs,
        ));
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

    let container = BakContainer::parse(&v2).expect("parse v2 container");
    let mut oow_chunk_payloads = BTreeSet::new();
    for page_idx in out_of_window_page_indices {
        let mtf_off = u64::try_from(MTF_MQDA_HEADER_BYTES + page_idx * PAGE_SIZE).expect("u64");
        for c_idx in chunks_overlapping_page(&container, mtf_off) {
            let chunk = &container.chunks[c_idx];
            oow_chunk_payloads.insert((
                u64::try_from(chunk.payload_offset).expect("u64"),
                chunk.payload_len,
            ));
        }
    }

    (v2, TableId::new("dbo", "docs"), oow_chunk_payloads)
}

fn bench_v2_colocated_and_out_of_window_lob() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let (v2_bytes, table_id, oow_chunk_payloads) =
        build_v2_colocated_and_out_of_window_lob_backup();
    let reader = LobChunkCountingReader::new(v2_bytes, oow_chunk_payloads);
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("projection"),
    );

    // 2-page LRU cache fits both shared out-of-window LOB pages unless co-located in-window LOB
    // pages pollute the cache and evict them.
    let window_budget_bytes = 512 * 1024;
    let expected_rows = 32 * 6;

    rt.block_on(async {
        let source = MssqlBakSource::from_reader(Arc::clone(&reader) as Arc<dyn BakReadAt>)
            .with_config(MssqlBakConfig {
                read_mode: Some(ReadMode::Streaming),
                chunks_per_partition: 10_000,
                lob_cache_bytes: 2 * PAGE_SIZE,
                ..MssqlBakConfig::default()
            });
        let plan_ctx = Ctx::new(
            RunId::new("lob-bench-colocated-plan"),
            Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("plan budget")),
            CancellationToken::new(),
        );
        let mut plan = source.plan(&plan_ctx, &sel).await.expect("plan");
        assert_eq!(plan.partitions.len(), 1);
        let part = plan.partitions.remove(0);

        let mut elapsed_secs = Vec::with_capacity(ROUNDS);
        let mut last_oow_chunks = 0usize;
        for _ in 0..ROUNDS {
            reader.reset();
            let budget = Arc::new(ByteBudget::new(window_budget_bytes).expect("budget"));
            let ctx = Ctx::new(
                RunId::new("lob-bench-colocated-run"),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let t0 = Instant::now();
            let stream = source.read(&ctx, &part).await.expect("read");
            let batches: Vec<_> = stream.try_collect().await.expect("collect");
            elapsed_secs.push(t0.elapsed().as_secs_f64());
            let rows: usize = batches.iter().map(arrow_array::RecordBatch::num_rows).sum();
            assert_eq!(rows, expected_rows);
            assert_eq!(budget.stats().in_use, 0);
            last_oow_chunks = reader.lob_chunks_read();
            black_box(batches);
        }

        elapsed_secs.sort_by(f64::total_cmp);
        let median_ms = elapsed_secs[ROUNDS / 2] * 1_000.0;
        let label = "V2 colocated+OOW LOB (Streaming)";
        println!("  {label:<36} median={median_ms:7.3} ms | oow_lob_chunk_reads={last_oow_chunks}");
    });
}

fn main() {
    let (schema, cols) = build_schema_and_cols();
    let (pages, ro_rec, inrow_rec) = build_fixtures();
    let page_refs: Vec<&[u8]> = pages.iter().map(<[u8; PAGE_SIZE]>::as_slice).collect();
    let store = LobPageStore::from_pages(&page_refs).expect("store");
    let budget = ByteBudget::new(64 * 1024 * 1024).expect("budget");
    let reserved_bytes = 64 * 1024;
    let _reserve_permit = budget
        .try_acquire(reserved_bytes)
        .expect("try_acquire")
        .expect("reserve permit");

    println!(
        "=== LOB decode benchmark ({CELLS_PER_ROUND} cells/round, median of {ROUNDS} rounds) ==="
    );
    bench_workload(
        "RowOverflow (2 KiB, 1 page)",
        &ro_rec,
        &store,
        &schema,
        &cols,
        &budget,
        reserved_bytes,
    );
    bench_workload(
        "InRowLobRoot (4 KiB, 2 Int + 4 Data)",
        &inrow_rec,
        &store,
        &schema,
        &cols,
        &budget,
        reserved_bytes,
    );
    bench_v2_multiwindow_lob();
    bench_v2_colocated_and_out_of_window_lob();
}
