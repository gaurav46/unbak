//! Integration tests for P1 Workstream W1.1 (`source-mssql-bak` v1):
//! 1. `ROW` data compression (`CD` records) across P0+P1 types + projection pushdown.
//! 2. Row-overflow & in-row LOB multi-chunk reassembly + cycle rejection + zero unselected fetches.
//! 3. `IAM`/`PFS` Selective mode with `0x2c` seek index skipping non-target compressed chunks.
//! 4. Fuzzy-backup page-LSN measurement and per-table attribution.
//! 5. Bounded `tokio::sync::mpsc` streaming channel with per-batch `ByteBudget` backpressure.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::panic, clippy::disallowed_methods)]

use std::env;
use std::path::PathBuf;
use std::sync::Arc;

use arrow_array::cast::AsArray;
use arrow_array::types::{
    Date32Type, Decimal128Type, Float32Type, Float64Type, Int32Type, Int64Type,
};
use arrow_array::{Array, RecordBatch};
use arrow_ipc::writer::StreamWriter;
use arrow_schema::{DataType, Field, Schema};
use futures::{StreamExt, TryStreamExt};
use source_mssql_bak::arrow_builder::ProjectedBatchBuilder;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, DEFAULT_MAX_LOB_BYTES,
    LOB_CHILD_LINK_SIZE, LobAddress, LobPageStore, ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::record_cd::{CD_FLAG_HAS_LONG_DATA, CD_TAG_PRIMARY, parse_cd_record};
use source_mssql_bak::selective::PFS_FLAG_ALLOCATED;
use source_mssql_bak::{MssqlBakConfig, MssqlBakSource, PAGE_SIZE, PageLsn, PhysicalColumn};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, PartitionSpec, Projection, ReadMode, RunId, Selection, Source, TableId,
};
use unbak_types::LogicalType;

// ---------------------------------------------------------------------------
// Synthetic SQL Server page / catalog / MTF / MSSQLBAK v2 builder helpers
// ---------------------------------------------------------------------------

fn encode_utf16le(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

fn build_data_page(
    obj_id: i32,
    index_id: u16,
    file_id: i16,
    page_id: i32,
    lsn: PageLsn,
    records: &[Vec<u8>],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1; // header_version
    page[1] = 1; // PageType::Data
    page[3] = 0; // level 0
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&(u16::try_from(records.len()).expect("slots")).to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
    page[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
    page[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());

    let mut cursor = 96usize;
    for (idx, rec) in records.iter().enumerate() {
        assert!(cursor + rec.len() <= PAGE_SIZE - 2 * records.len());
        page[cursor..cursor + rec.len()].copy_from_slice(rec);
        let slot_pos = PAGE_SIZE - 2 * (idx + 1);
        page[slot_pos..slot_pos + 2]
            .copy_from_slice(&(u16::try_from(cursor).expect("slot off")).to_le_bytes());
        cursor += rec.len();
    }
    page
}

fn build_boot_page(db_name: &str, checkpt_lsn: PageLsn) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 13; // PageType::Boot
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

fn build_pfs_page(allocated_pages: &[usize]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 11; // PageType::Pfs
    page[22..24].copy_from_slice(&1u16.to_le_bytes());
    page[32..36].copy_from_slice(&1i32.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    page[98..100].copy_from_slice(&8092u16.to_le_bytes());
    for &p in allocated_pages {
        page[100 + p] = PFS_FLAG_ALLOCATED;
    }
    page
}

fn build_iam_page(page_id: i32, obj_id: i32, index_id: u16, extents: &[usize]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 10; // PageType::Iam
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&2u16.to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    page[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
    page[98..100].copy_from_slice(&94u16.to_le_bytes());
    // start_pg = (file_id: 1, page_id: 0) at slot0 + 40
    page[96 + 40..96 + 44].copy_from_slice(&0i32.to_le_bytes());
    page[96 + 44..96 + 46].copy_from_slice(&1i16.to_le_bytes());
    // slot 1 extent bitmap
    page[192..194].copy_from_slice(&7992u16.to_le_bytes());
    for &ext in extents {
        page[194 + ext / 8] |= 1u8 << (ext % 8);
    }
    page
}

fn make_sys_record(fixed_payload: &[u8], var_name_utf16: Option<&str>) -> Vec<u8> {
    let mut rec = Vec::new();
    let has_var = var_name_utf16.is_some();
    rec.push(if has_var { 0x30 } else { 0x10 });
    rec.push(0x00);
    let fixed_len = u16::try_from(4 + fixed_payload.len()).expect("fixed_len");
    rec.extend_from_slice(&fixed_len.to_le_bytes());
    rec.extend_from_slice(fixed_payload);
    // NULL bitmap: 1 column, non-null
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

struct SyntheticTableDef<'a> {
    object_id: i32,
    hobt_id: u64,
    au_obj_id: i32,
    au_index_id: u16,
    name: &'a str,
    row_count: i64,
}

fn build_catalog_pages(tables: &[SyntheticTableDef<'_>], lsn: PageLsn) -> Vec<[u8; PAGE_SIZE]> {
    // sys.sysowners: dbo (id = 1)
    let owner_rec = make_sys_record(&1i32.to_le_bytes(), Some("dbo"));
    let p_owners = build_data_page(27, 1, 1, 20, lsn, &[owner_rec]);

    let mut obj_recs = Vec::new();
    let mut rs_recs = Vec::new();
    let mut au_recs = Vec::new();
    let mut col_recs = Vec::new();
    let mut rscol_recs = Vec::new();

    for t in tables {
        // sys.sysschobjs: id(+4), nsid(+8)=1, nsclass(+12)=0, status(+13)=0, type(+17)="U "
        let mut o = vec![0u8; 15];
        o[0..4].copy_from_slice(&t.object_id.to_le_bytes());
        o[4..8].copy_from_slice(&1i32.to_le_bytes());
        o[8] = 0;
        o[9..13].copy_from_slice(&0i32.to_le_bytes());
        o[13..15].copy_from_slice(b"U ");
        obj_recs.push(make_sys_record(&o, Some(t.name)));

        // sys.sysrowsets: rsid(+4), idmajor(+13), idminor(+17)=1, rcrows(+31)
        let mut rs = vec![0u8; 35];
        rs[0..8].copy_from_slice(&t.hobt_id.to_le_bytes());
        rs[9..13].copy_from_slice(&t.object_id.to_le_bytes());
        rs[13..17].copy_from_slice(&1i32.to_le_bytes());
        rs[27..35].copy_from_slice(&t.row_count.to_le_bytes());
        rs_recs.push(make_sys_record(&rs, None));

        // sys.sysallocunits: auid(+4), type(+12)=1, ownerid(+13)=hobt_id, pcdata(+53)=1
        let obj_bits = u32::from_ne_bytes(t.au_obj_id.to_ne_bytes());
        let auid = (u64::from(t.au_index_id) << 48) | (u64::from(obj_bits) << 16);
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&auid.to_le_bytes());
        au[8] = 1; // IN_ROW_DATA
        au[9..17].copy_from_slice(&t.hobt_id.to_le_bytes());
        au[49..57].copy_from_slice(&1i64.to_le_bytes());
        au_recs.push(make_sys_record(&au, None));

        // Single column: `id` (int, xtype=56, len=4, fixed leaf_offset=4, leaf_null_bit=1, PK)
        let mut cp = vec![0u8; 27];
        cp[0..4].copy_from_slice(&t.object_id.to_le_bytes());
        cp[4..6].copy_from_slice(&0i16.to_le_bytes()); // number = 0
        cp[6..10].copy_from_slice(&1i32.to_le_bytes()); // colid = 1
        cp[10] = 56; // int
        cp[15..17].copy_from_slice(&4i16.to_le_bytes()); // max_length = 4
        cp[23..27].copy_from_slice(&1u32.to_le_bytes()); // NOT NULL
        col_recs.push(make_sys_record(&cp, Some("id")));

        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&t.hobt_id.to_le_bytes());
        rc[12..16].copy_from_slice(&1i32.to_le_bytes()); // hbcolid = 1
        rc[32..34].copy_from_slice(&1u16.to_le_bytes()); // ordkey = 1 (PK)
        rc[40..42].copy_from_slice(&4i16.to_le_bytes()); // leaf_offset = 4
        rc[44..46].copy_from_slice(&1u16.to_le_bytes()); // leaf_null_bit = 1
        rscol_recs.push(make_sys_record(&rc, None));
    }

    vec![
        p_owners,
        build_data_page(34, 1, 1, 21, lsn, &obj_recs),
        build_data_page(5, 0, 1, 22, lsn, &rs_recs),
        build_data_page(7, 0, 1, 23, lsn, &au_recs),
        build_data_page(41, 1, 1, 24, lsn, &col_recs),
        build_data_page(3, 0, 1, 25, lsn, &rscol_recs),
    ]
}

fn make_int_record(val: i32) -> Vec<u8> {
    let mut rec = Vec::new();
    rec.push(0x10);
    rec.push(0x00);
    rec.extend_from_slice(&8u16.to_le_bytes());
    rec.extend_from_slice(&val.to_le_bytes());
    rec.extend_from_slice(&1u16.to_le_bytes());
    rec.push(0x00);
    rec
}

fn wrap_pages_in_mtf(pages: &[[u8; PAGE_SIZE]]) -> Vec<u8> {
    let mut mtf = Vec::new();
    // TAPE header DBLK (52 + 8 = 60 bytes -> SPAD to 4096)
    let mut tape = vec![0u8; 60];
    tape[0..4].copy_from_slice(b"TAPE");
    tape[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&tape);
    let mut spad = [0u8; 22];
    spad[0..4].copy_from_slice(b"SPAD");
    spad[8..16].copy_from_slice(&0u64.to_le_bytes());
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]); // 4-byte align

    // MSDA DBLK + MQDA stream carrying all 8 KiB pages
    let mut dblk = vec![0u8; 60];
    dblk[0..4].copy_from_slice(b"MSDA");
    dblk[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&dblk);

    let mqda_len = (pages.len() * PAGE_SIZE + 2) as u64;
    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    mtf.extend_from_slice(&mqda);
    mtf.extend_from_slice(&[0u8; 2]);
    for p in pages {
        mtf.extend_from_slice(p);
    }

    // Pad with SPAD to an exact multiple of 65536 (so MSSQLBAK v2 chunks split cleanly!)
    let after_spad = mtf.len() + 22;
    let target = after_spad.div_ceil(65536) * 65536;
    let spad_len = (target - after_spad) as u64;
    let mut spad2 = [0u8; 22];
    spad2[0..4].copy_from_slice(b"SPAD");
    spad2[8..16].copy_from_slice(&spad_len.to_le_bytes());
    mtf.extend_from_slice(&spad2);
    mtf.resize(target, 0);
    mtf
}

fn wrap_mtf_in_mssqlbak_v2_chunks(mtf: &[u8], chunk_size: usize) -> Vec<u8> {
    assert!(mtf.len().is_multiple_of(chunk_size));
    assert!(chunk_size.is_multiple_of(512) && chunk_size <= 65536);
    let sectors = u32::try_from(chunk_size / 512).expect("sectors");

    let mut bak = vec![0u8; 0x1e0];
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    bak[12..16].copy_from_slice(&3u32.to_le_bytes());

    let mut seek_entries = Vec::new();
    for (idx, chunk) in mtf.chunks_exact(chunk_size).enumerate() {
        let comp_off = bak.len() as u64;
        let uncomp_off = (idx * chunk_size) as u64;
        if idx % 4 == 0 {
            seek_entries.push((uncomp_off, comp_off));
        }
        // Uncompressed chunk frame (flags = 0x20)
        let w0 = 0x20u32 | (sectors << 8);
        bak.extend_from_slice(&w0.to_le_bytes());
        bak.extend_from_slice(&[0u8; 24]);
        bak.extend_from_slice(chunk);
    }

    // Emit a valid 0x2c seek-index segment trailer!
    let mut trailer_hdr = [0u8; 40];
    trailer_hdr[0] = 0x2c;
    trailer_hdr[28..32]
        .copy_from_slice(&(u32::try_from(seek_entries.len()).expect("cnt")).to_le_bytes());
    bak.extend_from_slice(&trailer_hdr);
    for (uo, co) in seek_entries {
        bak.extend_from_slice(&uo.to_le_bytes());
        bak.extend_from_slice(&co.to_le_bytes());
    }
    let aligned = bak.len().div_ceil(4096) * 4096;
    bak.resize(aligned, 0);
    bak
}

fn make_ctx(budget_bytes: usize) -> Ctx {
    let budget = Arc::new(ByteBudget::new(budget_bytes).expect("budget"));
    Ctx::new(RunId::new("w1.1-test"), budget, CancellationToken::new())
}

fn resolve_p0_xpress_bak() -> Option<PathBuf> {
    if let Ok(cache) = env::var("UNBAK_TESTDATA_CACHE") {
        let p = PathBuf::from(cache).join("p0").join("p0_xpress.bak");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn serialize_batches_to_ipc(batches: &[RecordBatch]) -> Vec<u8> {
    if batches.is_empty() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    let mut writer = StreamWriter::try_new(&mut buf, &batches[0].schema()).expect("ipc writer");
    for b in batches {
        writer.write(b).expect("ipc write");
    }
    writer.finish().expect("ipc finish");
    buf
}

// ---------------------------------------------------------------------------
// Test 1: ROW compression (CD) across P0+P1 types + complex LOB projection pushdown
// ---------------------------------------------------------------------------

#[test]
fn cd_row_compression_decodes_all_types_and_enforces_zero_unselected_lob_fetches() {
    // Prepare multi-chunk LOB pages for an off-row nvarchar value ("Hello 🚀 LOB!")
    let full_text = "Hello 🚀 LOB!";
    let full_utf16 = encode_utf16le(full_text);
    let mid = full_utf16.len() / 2 - (full_utf16.len() / 2) % 2;
    let c0 = &full_utf16[..mid];
    let c1 = &full_utf16[mid..];

    let make_data_frag = |payload: &[u8]| {
        let total = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("len");
        let mut v = Vec::new();
        v.push(0x08);
        v.push(0x00);
        v.extend_from_slice(&total.to_le_bytes());
        v.extend_from_slice(&77u64.to_le_bytes());
        v.extend_from_slice(&3u16.to_le_bytes()); // Data
        v.extend_from_slice(payload);
        v
    };

    let make_lob_page = |ptype: u8, pid: i32, rec: &[u8]| {
        let mut p = [0u8; PAGE_SIZE];
        p[0] = 1;
        p[1] = ptype;
        p[22..24].copy_from_slice(&1u16.to_le_bytes());
        p[32..36].copy_from_slice(&pid.to_le_bytes());
        p[36..38].copy_from_slice(&1i16.to_le_bytes());
        p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        p[96..96 + rec.len()].copy_from_slice(rec);
        p
    };

    let lob_p1 = make_lob_page(3, 801, &make_data_frag(c0));
    let lob_p2 = make_lob_page(3, 802, &make_data_frag(c1));

    // LargeRoot on TextTree (1:803) pointing to (1:801:0) + (1:802:0)
    let mut root_frag = Vec::new();
    let root_total =
        u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + 6 + 2 * LOB_CHILD_LINK_SIZE).expect("len");
    root_frag.push(0x08);
    root_frag.push(0x00);
    root_frag.extend_from_slice(&root_total.to_le_bytes());
    root_frag.extend_from_slice(&77u64.to_le_bytes());
    root_frag.extend_from_slice(&5u16.to_le_bytes()); // LargeRoot
    root_frag.extend_from_slice(&2u16.to_le_bytes()); // max_links
    root_frag.extend_from_slice(&2u16.to_le_bytes()); // cur_links
    root_frag.extend_from_slice(&1u16.to_le_bytes()); // level
    for (sz, addr) in [
        (
            c0.len(),
            LobAddress {
                file_id: 1,
                page_id: 801,
                slot: 0,
            },
        ),
        (
            full_utf16.len(),
            LobAddress {
                file_id: 1,
                page_id: 802,
                slot: 0,
            },
        ),
    ] {
        root_frag.extend_from_slice(&(u32::try_from(sz).expect("u32")).to_le_bytes());
        root_frag.extend_from_slice(&addr.page_id.to_le_bytes());
        root_frag.extend_from_slice(&addr.file_id.to_le_bytes());
        root_frag.extend_from_slice(&addr.slot.to_le_bytes());
    }
    let lob_root = make_lob_page(4, 803, &root_frag);
    let lob_store = LobPageStore::from_pages(&[&lob_p1, &lob_p2, &lob_root]).expect("lob store");

    // Craft a CD record with 10 columns covering diverse P0+P1 types:
    // 0: int = -7          (1 byte: 0x80 ^ 0xF9 = 0x79 -> CD 0x2)
    // 1: bigint = 0        (0 bytes -> CD 0x1)
    // 2: bit = true        (0 bytes -> CD 0x2)
    // 3: decimal(10,2) = +55.25 (3 bytes: [1, 0x95, 0x15] -> CD 0x4)
    // 4: real = 1.5f32     (4 bytes LE -> CD 0x5)
    // 5: float = 2.25f64   (8 bytes LE -> CD 0x9)
    // 6: char(5) = "AB"    (2 bytes -> CD 0x3, re-padded to "AB   ")
    // 7: date = 1970-01-01 (3 bytes: 719_162 -> CD 0x4)
    // 8: int = NULL        (0 bytes -> CD 0x0)
    // 9: nvarchar(4000) = complex 24-byte RowOverflowPointer -> (1:803:0) (CD 0xA + 0x8000)
    let nibbles = [0x2u8, 0x1, 0x2, 0x4, 0x5, 0x9, 0x3, 0x4, 0x0, 0xa];
    let mut cd_arr = vec![0u8; nibbles.len().div_ceil(2)];
    for (i, &n) in nibbles.iter().enumerate() {
        if i % 2 == 0 {
            cd_arr[i / 2] |= n;
        } else {
            cd_arr[i / 2] |= n << 4;
        }
    }

    let mut rec = Vec::new();
    rec.push(CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA);
    rec.push(10u8);
    rec.extend_from_slice(&cd_arr);
    // Short data:
    rec.push(0x79); // -7 (col 0)
    // col 1 (0) and col 2 (bit=true) consume 0 bytes
    rec.extend_from_slice(&[1, 0x95, 0x15]); // +5525 (col 3)
    rec.extend_from_slice(&1.5f32.to_le_bytes()); // col 4
    rec.extend_from_slice(&2.25f64.to_le_bytes()); // col 5
    rec.extend_from_slice(b"AB"); // col 6
    let days_1970 = 719_162u32.to_le_bytes();
    rec.extend_from_slice(&days_1970[0..3]); // col 7
    // Long data (1 complex column):
    let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
    ptr[12..16].copy_from_slice(&(u32::try_from(full_utf16.len()).expect("u32")).to_le_bytes());
    ptr[16..20].copy_from_slice(&803i32.to_le_bytes());
    ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
    ptr[22..24].copy_from_slice(&0u16.to_le_bytes());

    rec.extend_from_slice(&1u16.to_le_bytes());
    let long_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16");
    rec.extend_from_slice(&(long_end | 0x8000).to_le_bytes());
    rec.extend_from_slice(&ptr);

    let bit_mask = [
        false, false, true, false, false, false, false, false, false, false,
    ];
    let parsed_cd = parse_cd_record(&rec, &bit_mask, 1, 50, 0).expect("parse CD");

    let mk = |name: &str, ord: usize, xtype: u8, sql: &str, lt: LogicalType, max_len: i16| {
        PhysicalColumn {
            name: name.to_owned(),
            column_id: i32::try_from(ord + 1).expect("i32"),
            system_type_id: xtype,
            sql_type: sql.to_owned(),
            logical_type: lt,
            nullable: true,
            max_length: max_len,
            precision: 10,
            scale: 2,
            leaf_offset: if ord == 9 { -1 } else { 4 },
            leaf_null_bit: u16::try_from(ord + 1).expect("u16"),
            leaf_bit_position: 0,
            cd_ordinal: ord,
        }
    };

    let cols = vec![
        mk("c_int", 0, 56, "int", LogicalType::Int32, 4),
        mk("c_big", 1, 127, "bigint", LogicalType::Int64, 8),
        mk("c_bit", 2, 104, "bit", LogicalType::Boolean, 1),
        mk(
            "c_dec",
            3,
            106,
            "decimal",
            LogicalType::Decimal {
                precision: 10,
                scale: 2,
            },
            9,
        ),
        mk("c_real", 4, 59, "real", LogicalType::Float32, 4),
        mk("c_float", 5, 62, "float", LogicalType::Float64, 8),
        mk("c_char", 6, 175, "char", LogicalType::Utf8, 5),
        mk("c_date", 7, 40, "date", LogicalType::Date32, 3),
        mk("c_null", 8, 56, "int", LogicalType::Int32, 4),
        mk("c_lob", 9, 231, "nvarchar", LogicalType::Utf8, 4000),
    ];

    // Projection WITHOUT `c_lob` -> MUST perform 0 LOB fetches (ADR 0006)!
    let sub_schema = Arc::new(Schema::new(vec![
        Field::new("c_int", DataType::Int32, true),
        Field::new("c_char", DataType::Utf8, true),
    ]));
    let mut sub_builder =
        ProjectedBatchBuilder::new(sub_schema, &[cols[0].clone(), cols[6].clone()]).expect("b");
    sub_builder
        .append_cd_record_with_lob(&parsed_cd, Some(&lob_store), DEFAULT_MAX_LOB_BYTES, None)
        .expect("append sub");
    assert_eq!(lob_store.fetch_count(), 0);
    let sub_batch = sub_builder.finish_batch().expect("finish sub");
    assert_eq!(sub_batch.column(0).as_primitive::<Int32Type>().value(0), -7);
    assert_eq!(sub_batch.column(1).as_string::<i32>().value(0), "AB   ");

    // Full projection INCLUDING `c_lob` -> resolves multi-chunk UTF-16LE LOB cleanly!
    let full_fields: Vec<Field> = cols
        .iter()
        .map(|c| c.logical_type.to_arrow_field(&c.name, true).expect("field"))
        .collect();
    let full_schema = Arc::new(Schema::new(full_fields));
    let mut full_builder = ProjectedBatchBuilder::new(full_schema, &cols).expect("full b");
    full_builder
        .append_cd_record_with_lob(&parsed_cd, Some(&lob_store), DEFAULT_MAX_LOB_BYTES, None)
        .expect("append full");
    assert_eq!(lob_store.fetch_count(), 3); // root + 2 leaf chunks
    let batch = full_builder.finish_batch().expect("finish full");

    assert_eq!(batch.column(0).as_primitive::<Int32Type>().value(0), -7);
    assert_eq!(batch.column(1).as_primitive::<Int64Type>().value(0), 0);
    assert!(batch.column(2).as_boolean().value(0));
    assert_eq!(
        batch.column(3).as_primitive::<Decimal128Type>().value(0),
        5525
    );
    assert!((batch.column(4).as_primitive::<Float32Type>().value(0) - 1.5).abs() < f32::EPSILON);
    assert!((batch.column(5).as_primitive::<Float64Type>().value(0) - 2.25).abs() < f64::EPSILON);
    assert_eq!(batch.column(6).as_string::<i32>().value(0), "AB   ");
    assert_eq!(batch.column(7).as_primitive::<Date32Type>().value(0), 0);
    assert!(batch.column(8).is_null(0));
    assert_eq!(batch.column(9).as_string::<i32>().value(0), full_text);
}

// ---------------------------------------------------------------------------
// Test 2: Self-contained Selective Mode skipping >90% of chunks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn synthetic_selective_mode_skips_non_target_chunks_and_reads_exact_rows() {
    let base_lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 100,
        slot_number: 1,
    };
    let tables = [
        SyntheticTableDef {
            object_id: 1001,
            hobt_id: 72_057_594_040_000_001,
            au_obj_id: 301,
            au_index_id: 256,
            name: "target_tbl",
            row_count: 3,
        },
        SyntheticTableDef {
            object_id: 1002,
            hobt_id: 72_057_594_040_000_002,
            au_obj_id: 302,
            au_index_id: 256,
            name: "huge_other_tbl",
            row_count: 500,
        },
    ];

    let mut pages = Vec::new();
    // Page 1: PFS marking extent 20 (page 160) and catalog pages allocated.
    let mut allocated: Vec<usize> = (0..165).collect();
    allocated.push(160);
    pages.push(build_pfs_page(&allocated));
    pages.push(build_boot_page("synthetic_selective_db", base_lsn));
    pages.extend(build_catalog_pages(&tables, base_lsn));
    // IAM page for target_tbl -> ONLY extent 20 (pages 160..167)!
    pages.push(build_iam_page(30, 301, 256, &[20]));
    // IAM page for huge_other_tbl -> extents 5..19 (pages 40..159)
    pages.push(build_iam_page(31, 302, 256, &(5..20).collect::<Vec<_>>()));

    // Pad with 145 filler data pages belonging to huge_other_tbl (spanning ~19 chunks of 64 KiB!)
    for p in 40..160i32 {
        pages.push(build_data_page(
            302,
            256,
            1,
            p,
            base_lsn,
            &[make_int_record(p)],
        ));
    }

    // Target table data page (1:160) inside extent 20!
    pages.push(build_data_page(
        301,
        256,
        1,
        160,
        base_lsn,
        &[
            make_int_record(111),
            make_int_record(222),
            make_int_record(333),
        ],
    ));

    let mtf = wrap_pages_in_mtf(&pages);
    let bak = wrap_mtf_in_mssqlbak_v2_chunks(&mtf, 65536);

    let ctx = make_ctx(64 * 1024 * 1024);
    let source = MssqlBakSource::from_bytes(bak);
    assert!(source.capabilities().selective_read);

    let table_id = TableId::new("dbo", "target_tbl");
    let proj = Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj");
    let sel = Selection::new(table_id, proj);

    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert_eq!(plan.mode, ReadMode::Selective);
    assert_eq!(plan.partitions.len(), 1);
    assert_eq!(
        plan.partitions[0].spec,
        PartitionSpec::Selective {
            file_id: 1,
            start_extent: 20,
            end_extent: 21,
        }
    );

    let stats = source
        .selective_read_stats(&ctx, &plan.partitions[0])
        .await
        .expect("stats");
    assert!(
        stats.total_chunks >= 15,
        "expected >= 15 chunks, got {}",
        stats.total_chunks
    );
    assert!(
        stats.chunks_decompressed <= 2,
        "selective mode should decompress at most 2 chunks, got {}",
        stats.chunks_decompressed
    );
    assert!(
        stats.chunk_fraction() <= 0.15,
        "expected small chunk fraction, got {:.3}",
        stats.chunk_fraction()
    );

    let batches: Vec<RecordBatch> = source
        .read(&ctx, &plan.partitions[0])
        .await
        .expect("read selective")
        .try_collect()
        .await
        .expect("collect");
    let mut vals = Vec::new();
    for b in batches {
        let arr = b.column(0).as_primitive::<Int32Type>();
        for i in 0..b.num_rows() {
            vals.push(arr.value(i));
        }
    }
    assert_eq!(vals, vec![111, 222, 333]);
    assert_eq!(ctx.budget().stats().in_use, 0);
}

// ---------------------------------------------------------------------------
// Test 3: Fuzzy-backup Page-LSN Measurement & per-table attribution
// ---------------------------------------------------------------------------

#[tokio::test]
async fn synthetic_fuzzy_backup_detection_flags_modified_pages_and_warns_in_plan() {
    let checkpoint = PageLsn {
        vlf_seq: 42,
        block_offset: 500,
        slot_number: 1,
    };
    let clean_lsn = PageLsn {
        vlf_seq: 42,
        block_offset: 200,
        slot_number: 4,
    };
    let dirty_lsn = PageLsn {
        vlf_seq: 42,
        block_offset: 900,
        slot_number: 9,
    };

    let tables = [
        SyntheticTableDef {
            object_id: 2001,
            hobt_id: 72_057_594_041_000_001,
            au_obj_id: 401,
            au_index_id: 256,
            name: "clean_tbl",
            row_count: 1,
        },
        SyntheticTableDef {
            object_id: 2002,
            hobt_id: 72_057_594_041_000_002,
            au_obj_id: 402,
            au_index_id: 256,
            name: "dirty_tbl",
            row_count: 2,
        },
    ];

    let mut pages = vec![build_boot_page("fuzzy_test_db", checkpoint)];
    pages.extend(build_catalog_pages(&tables, clean_lsn));
    pages.push(build_data_page(
        401,
        256,
        1,
        50,
        clean_lsn,
        &[make_int_record(1)],
    ));
    pages.push(build_data_page(
        402,
        256,
        1,
        60,
        dirty_lsn,
        &[make_int_record(2)],
    ));
    pages.push(build_data_page(
        402,
        256,
        1,
        61,
        dirty_lsn,
        &[make_int_record(3)],
    ));

    let mtf = wrap_pages_in_mtf(&pages);
    let ctx = make_ctx(32 * 1024 * 1024);
    let source = MssqlBakSource::from_bytes(mtf);

    let report = source
        .measure_fuzzy_backup(&ctx)
        .await
        .expect("fuzzy report");
    assert!(report.is_fuzzy());
    assert_eq!(report.checkpoint_lsn, Some(checkpoint));
    assert_eq!(report.pages_modified_during_backup, 2);
    assert_eq!(report.min_lsn, Some(clean_lsn));
    assert_eq!(report.max_lsn, Some(dirty_lsn));
    assert_eq!(
        report.affected_tables,
        vec![TableId::new("dbo", "dirty_tbl")]
    );

    // Plan for dirty_tbl emits a fuzzy warning; plan for clean_tbl does not.
    let dirty_id = TableId::new("dbo", "dirty_tbl");
    let dirty_plan = source
        .plan(
            &ctx,
            &Selection::new(
                dirty_id.clone(),
                Projection::for_table(&dirty_id, vec!["id".to_owned()]).expect("p"),
            ),
        )
        .await
        .expect("dirty plan");
    assert!(
        dirty_plan.warnings.iter().any(|w| w.contains("fuzzy")),
        "expected fuzzy warning in plan: {:?}",
        dirty_plan.warnings
    );

    let clean_id = TableId::new("dbo", "clean_tbl");
    let clean_plan = source
        .plan(
            &ctx,
            &Selection::new(
                clean_id.clone(),
                Projection::for_table(&clean_id, vec!["id".to_owned()]).expect("p"),
            ),
        )
        .await
        .expect("clean plan");
    assert!(clean_plan.warnings.is_empty());
}

// ---------------------------------------------------------------------------
// Test 4: Bounded mpsc streaming channel backpressure & early drop cleanup
// ---------------------------------------------------------------------------

#[tokio::test]
async fn bounded_streaming_channel_enforces_backpressure_and_releases_permits_on_early_drop() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 10,
        slot_number: 1,
    };
    let tables = [SyntheticTableDef {
        object_id: 3001,
        hobt_id: 72_057_594_042_000_001,
        au_obj_id: 501,
        au_index_id: 256,
        name: "stream_tbl",
        row_count: 200,
    }];

    let mut pages = vec![build_boot_page("stream_db", lsn)];
    pages.extend(build_catalog_pages(&tables, lsn));
    let recs: Vec<Vec<u8>> = (1..=200i32).map(make_int_record).collect();
    pages.push(build_data_page(501, 256, 1, 80, lsn, &recs));

    let mtf = wrap_pages_in_mtf(&pages);
    let ctx = make_ctx(8 * 1024 * 1024);

    // Force tiny target_batch_bytes (32 bytes -> ~8 rows/batch => ~25 batches) over capacity-4 channel!
    let source = MssqlBakSource::from_bytes(mtf).with_config(MssqlBakConfig {
        target_batch_bytes: 32,
        channel_capacity: 4,
        ..MssqlBakConfig::default()
    });

    let table_id = TableId::new("dbo", "stream_tbl");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");

    let batches: Vec<RecordBatch> = source
        .read(&ctx, &plan.partitions[0])
        .await
        .expect("read")
        .try_collect()
        .await
        .expect("collect");

    assert!(
        batches.len() >= 10,
        "expected many small batches through bounded channel, got {}",
        batches.len()
    );
    let mut ids = Vec::new();
    for b in batches {
        let arr = b.column(0).as_primitive::<Int32Type>();
        for i in 0..b.num_rows() {
            ids.push(arr.value(i));
        }
    }
    assert_eq!(ids, (1..=200).collect::<Vec<i32>>());
    assert_eq!(ctx.budget().stats().in_use, 0);

    // Early consumer drop after 1 batch must cleanly stop producer and release 100% of permits.
    {
        let mut stream = source
            .read(&ctx, &plan.partitions[0])
            .await
            .expect("read 2");
        let first = stream.next().await.expect("first batch").expect("ok");
        assert!(first.num_rows() > 0);
        // Drop stream early while producer still has ~24 batches remaining!
    }
    // Give the spawn_blocking producer thread a brief window to wake from closed channel and drop permits.
    for _ in 0..500 {
        if ctx.budget().stats().in_use == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(
        ctx.budget().stats().in_use,
        0,
        "early stream drop must release all ByteBudget permits"
    );
}

// ---------------------------------------------------------------------------
// Test 5: Real SQL Server 2022 XPRESS backup selective mode + fuzzy LSN check
// ---------------------------------------------------------------------------

#[tokio::test]
async fn real_xpress_backup_selective_mode_matches_streaming_and_skips_non_target_chunks() {
    let Some(bak_path) = resolve_p0_xpress_bak() else {
        return;
    };

    let ctx = make_ctx(64 * 1024 * 1024);
    let selective_src = MssqlBakSource::from_path(&bak_path);
    let streaming_src = MssqlBakSource::from_path(&bak_path).with_config(MssqlBakConfig {
        read_mode: Some(ReadMode::Streaming),
        ..MssqlBakConfig::default()
    });

    // Fuzzy-backup LSN measurement on quiescent SQL Server 2022 factory backup.
    let fuzzy = selective_src
        .measure_fuzzy_backup(&ctx)
        .await
        .expect("fuzzy report");
    assert!(fuzzy.checkpoint_lsn.is_some());
    assert!(fuzzy.min_lsn.is_some());
    assert!(fuzzy.max_lsn.is_some());
    assert!(fuzzy.total_pages > 100);
    assert!(!fuzzy.is_fuzzy());
    assert_eq!(fuzzy.pages_modified_during_backup, 0);

    // Plan single table -> must automatically pick ReadMode::Selective and read <= 5% of chunks!
    let table_id = TableId::new("dbo", "p0_synthetic_patients");
    let proj = Projection::for_table(
        &table_id,
        vec![
            "patient_id".to_owned(),
            "first_name".to_owned(),
            "last_name".to_owned(),
        ],
    )
    .expect("proj");
    let sel = Selection::new(table_id, proj);

    let sel_plan = selective_src
        .plan(&ctx, &sel)
        .await
        .expect("selective plan");
    assert_eq!(sel_plan.mode, ReadMode::Selective);
    assert_eq!(sel_plan.partitions.len(), 1);
    assert!(matches!(
        sel_plan.partitions[0].spec,
        PartitionSpec::Selective { .. }
    ));

    let stats = selective_src
        .selective_read_stats(&ctx, &sel_plan.partitions[0])
        .await
        .expect("selective stats");
    assert_eq!(stats.total_chunks, 59);
    assert_eq!(stats.chunks_decompressed, 1);
    assert!(
        stats.chunk_fraction() < 0.05,
        "expected <5% of chunks read, got {:.3}",
        stats.chunk_fraction()
    );

    let sel_batches: Vec<RecordBatch> = selective_src
        .read(&ctx, &sel_plan.partitions[0])
        .await
        .expect("read selective")
        .try_collect()
        .await
        .expect("collect selective");

    let str_plan = streaming_src
        .plan(&ctx, &sel)
        .await
        .expect("streaming plan");
    assert_eq!(str_plan.mode, ReadMode::Streaming);
    let str_batches: Vec<RecordBatch> = streaming_src
        .read(&ctx, &str_plan.partitions[0])
        .await
        .expect("read streaming")
        .try_collect()
        .await
        .expect("collect streaming");

    // Selective mode must produce byte-identical Arrow IPC output to Streaming mode!
    assert_eq!(
        serialize_batches_to_ipc(&sel_batches),
        serialize_batches_to_ipc(&str_batches)
    );
    assert_eq!(ctx.budget().stats().in_use, 0);
}

// ---------------------------------------------------------------------------
// Test 6 & 7: Blocking #1 regression tests (full-channel cancel & budget fail-fast)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cancellation_unblocks_full_bounded_channel_and_releases_all_budget() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 10,
        slot_number: 1,
    };
    let tables = [SyntheticTableDef {
        object_id: 4001,
        hobt_id: 72_057_594_043_000_001,
        au_obj_id: 601,
        au_index_id: 256,
        name: "cancel_tbl",
        row_count: 200,
    }];

    let mut pages = vec![build_boot_page("cancel_db", lsn)];
    pages.extend(build_catalog_pages(&tables, lsn));
    let recs: Vec<Vec<u8>> = (1..=200i32).map(make_int_record).collect();
    pages.push(build_data_page(601, 256, 1, 80, lsn, &recs));

    let mtf = wrap_pages_in_mtf(&pages);
    let ctx = make_ctx(8 * 1024 * 1024);

    let source = MssqlBakSource::from_bytes(mtf).with_config(MssqlBakConfig {
        target_batch_bytes: 24,
        channel_capacity: 2,
        ..MssqlBakConfig::default()
    });

    let table_id = TableId::new("dbo", "cancel_tbl");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");

    let mut stream = source.read(&ctx, &plan.partitions[0]).await.expect("read");
    // Pull 1 batch, then leave stream alive without polling so the capacity-2 channel fills up
    // and the blocking producer parks waiting on `tx.send(...)`.
    let first = stream.next().await.expect("first batch").expect("ok");
    assert!(first.num_rows() > 0);
    std::thread::sleep(std::time::Duration::from_millis(25));
    let in_use_while_parked = ctx.budget().stats().in_use;
    assert!(
        in_use_while_parked >= PAGE_SIZE,
        "producer should still hold its bounded read-window permit while blocked on full channel (in_use={in_use_while_parked})"
    );

    // Cancel WITHOUT dropping `stream`: producer must immediately unblock and release its window permit!
    ctx.cancel().cancel();
    for _ in 0..500 {
        if ctx.budget().stats().in_use < PAGE_SIZE {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(
        ctx.budget().stats().in_use < PAGE_SIZE,
        "cancellation must unblock full channel and release producer window permit (in_use={})",
        ctx.budget().stats().in_use
    );

    // Dropping the stream releases the remaining queued per-batch permits -> 0 bytes in use!
    drop(stream);
    for _ in 0..500 {
        if ctx.budget().stats().in_use == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(ctx.budget().stats().in_use, 0);
}

#[tokio::test]
async fn tight_budget_fails_fast_with_budget_exceeded_instead_of_self_deadlocking() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 10,
        slot_number: 1,
    };
    let tables = [SyntheticTableDef {
        object_id: 5001,
        hobt_id: 72_057_594_044_000_001,
        au_obj_id: 701,
        au_index_id: 256,
        name: "tight_tbl",
        row_count: 10,
    }];

    let mut pages = vec![build_boot_page("tight_db", lsn)];
    pages.extend(build_catalog_pages(&tables, lsn));
    let recs: Vec<Vec<u8>> = (1..=10i32).map(make_int_record).collect();
    pages.push(build_data_page(701, 256, 1, 80, lsn, &recs));

    let mtf = wrap_pages_in_mtf(&pages);
    let plan_ctx = make_ctx(8 * 1024 * 1024);

    // 1. Read budget = `PAGE_SIZE + 8`: can hold a single 8 KiB page read window plus only 8 bytes
    //    (smaller than any Arrow `RecordBatch`), yet `batch_bytes <= budget.capacity()`. Instead of
    //    failing prematurely with `BudgetExceeded` or self-deadlocking, `decode_page_slots_to_channel`
    //    routes to `NeedBlockingSend`, drops working permits, and `send_batch_blocking` emits all rows.
    let tight_ok_ctx = make_ctx(PAGE_SIZE + 8);
    let source = MssqlBakSource::from_bytes(mtf).with_config(MssqlBakConfig {
        target_batch_bytes: 16,
        channel_capacity: 2,
        ..MssqlBakConfig::default()
    });

    let table_id = TableId::new("dbo", "tight_tbl");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&plan_ctx, &sel).await.expect("plan");

    let batches: Vec<RecordBatch> = source
        .read(&tight_ok_ctx, &plan.partitions[0])
        .await
        .expect("read starts")
        .try_collect()
        .await
        .expect("batch_bytes <= budget.capacity() must succeed via NeedBlockingSend");
    let total_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(total_rows, 10);
    assert!(tight_ok_ctx.budget().stats().peak_in_use <= PAGE_SIZE + 8);
    assert_eq!(tight_ok_ctx.budget().stats().in_use, 0);

    // 2. Read budget strictly smaller than a single 8 KiB page must fail fast with BudgetExceeded
    //    instead of self-deadlocking.
    let too_small_ctx = make_ctx(PAGE_SIZE - 1);
    let err = source
        .read(&too_small_ctx, &plan.partitions[0])
        .await
        .expect("read starts")
        .try_collect::<Vec<RecordBatch>>()
        .await
        .expect_err("budget smaller than one page must fail fast with BudgetExceeded");
    assert!(
        matches!(err, unbak_core::Error::BudgetExceeded { .. }),
        "expected BudgetExceeded, got {err:?}"
    );

    for _ in 0..500 {
        if too_small_ctx.budget().stats().in_use == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(too_small_ctx.budget().stats().in_use, 0);
}
