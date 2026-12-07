//! Comprehensive unit & integration tests for `catalog` and `source`.
//!
//! Exercises synthetic system catalog discovery edge cases (`bit` column sharing, LOB/overflow AUs,
//! unknown schemas, ghost/filtered system rows, all `system_type_id` names, empty/zero boot pages)
//! and full `MssqlBakSource` (`from_path`, `discover`, `sample`, `plan`, `read` in streaming &
//! selective modes, LOB selective fetch, `CD` + `PAGE` records, cancellation, and error paths).

#![forbid(unsafe_code)]
#![allow(clippy::expect_used)]

use std::sync::Arc;

use arrow_array::cast::AsArray;
use arrow_array::types::Int32Type;
use futures::TryStreamExt;
use source_mssql_bak::catalog::discover_catalog;
use source_mssql_bak::error::BakError;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::page::{PAGE_SIZE, PageLsn};
use source_mssql_bak::page_compression::{PAGE_FLAG_HAS_CI, build_ci_bytes};
use source_mssql_bak::record_cd::{CD_FLAG_GHOST, CD_TAG_PRIMARY};
use source_mssql_bak::selective::PFS_FLAG_ALLOCATED;
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource, decode_projected_from_mtf};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Error as CoreError, Partition, PartitionSpec, Projection, RunId,
    SampleRequest, Selection, Source, TableId,
};

fn encode_utf16le(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

fn make_sys_record(status_a: u8, fixed_payload: &[u8], var_name_utf16: Option<&str>) -> Vec<u8> {
    let mut rec = Vec::new();
    let has_var = var_name_utf16.is_some();
    rec.push(status_a | if has_var { 0x30 } else { 0x10 });
    rec.push(0x00);
    let fixed_len = u16::try_from(4 + fixed_payload.len()).expect("fixed_len");
    rec.extend_from_slice(&fixed_len.to_le_bytes());
    rec.extend_from_slice(fixed_payload);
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

fn build_page_with_slots(
    obj_id: i32,
    index_id: u16,
    file_id: i16,
    page_id: i32,
    flag_bits: u16,
    lsn: PageLsn,
    slots: &[Option<Vec<u8>>],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 1; // Data
    page[3] = 0; // level 0
    page[4..6].copy_from_slice(&flag_bits.to_le_bytes());
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&u16::try_from(slots.len()).expect("u16").to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
    page[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
    page[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());

    let mut cursor = 96usize;
    for (idx, maybe_rec) in slots.iter().enumerate() {
        let slot_pos = PAGE_SIZE - 2 * (idx + 1);
        if let Some(rec) = maybe_rec {
            page[cursor..cursor + rec.len()].copy_from_slice(rec);
            page[slot_pos..slot_pos + 2]
                .copy_from_slice(&u16::try_from(cursor).expect("u16").to_le_bytes());
            cursor += rec.len();
        }
        // None leaves slot offset == 0 (empty slot)
    }
    page
}

fn build_boot_page(db_name: &str, checkpt_lsn: PageLsn) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 13;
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
    page[1] = 11;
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
    page[1] = 10;
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&2u16.to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    page[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
    page[98..100].copy_from_slice(&94u16.to_le_bytes());
    page[96 + 40..96 + 44].copy_from_slice(&0i32.to_le_bytes());
    page[96 + 44..96 + 46].copy_from_slice(&1i16.to_le_bytes());
    page[192..194].copy_from_slice(&7992u16.to_le_bytes());
    for &ext in extents {
        page[194 + ext / 8] |= 1u8 << (ext % 8);
    }
    page
}

fn build_lob_page(file_id: i16, page_id: i32, obj_id: i32, payload: &[u8]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 3; // TextMix
    page[22..24].copy_from_slice(&1u16.to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("u16");
    page[96] = 0x08;
    page[98..100].copy_from_slice(&frag_len.to_le_bytes());
    page[108..110].copy_from_slice(&3u16.to_le_bytes()); // Data
    page[110..110 + payload.len()].copy_from_slice(payload);
    page
}

fn wrap_pages_in_mtf(pages: &[[u8; PAGE_SIZE]]) -> Vec<u8> {
    let mut mtf = Vec::new();
    let mut tape = vec![0u8; 60];
    tape[0..4].copy_from_slice(b"TAPE");
    tape[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&tape);
    let mut spad = [0u8; 22];
    spad[0..4].copy_from_slice(b"SPAD");
    mtf.extend_from_slice(&spad);
    mtf.extend_from_slice(&[0u8; 2]);

    let mut dblk = vec![0u8; 60];
    dblk[0..4].copy_from_slice(b"MSDA");
    dblk[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&dblk);

    let mqda_len = u64::try_from(pages.len() * PAGE_SIZE + 2).expect("u64");
    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    mtf.extend_from_slice(&mqda);
    mtf.extend_from_slice(&[0u8; 2]);
    for p in pages {
        mtf.extend_from_slice(p);
    }

    let after_spad = mtf.len() + 22;
    let target = after_spad.div_ceil(65536) * 65536;
    let spad_len = u64::try_from(target - after_spad).expect("u64");
    let mut spad2 = [0u8; 22];
    spad2[0..4].copy_from_slice(b"SPAD");
    spad2[8..16].copy_from_slice(&spad_len.to_le_bytes());
    mtf.extend_from_slice(&spad2);
    mtf.resize(target, 0);
    mtf
}

/// Wrap an MTF stream (multiple of 65536 bytes) in an `MSSQLBAK` v2 container using uncompressed
/// `0x20` chunks (128 sectors = 64 KiB each) plus a `0x2c` seek index trailer.
fn wrap_mtf_in_mssqlbak_v2(mtf: &[u8]) -> Vec<u8> {
    assert_eq!(mtf.len() % 65536, 0);
    let mut bak = vec![0u8; 4096];
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    bak[12..16].copy_from_slice(&3u32.to_le_bytes()); // XPRESS algorithm header

    let mut index_entries: Vec<(u64, u64)> = Vec::new();
    for (idx, chunk) in mtf.as_chunks::<65536>().0.iter().enumerate() {
        let comp_off = u64::try_from(bak.len()).expect("u64");
        let uncomp_off = u64::try_from(idx * 65536).expect("u64");
        index_entries.push((uncomp_off, comp_off));
        // 0x20 uncompressed chunk: 128 sectors (128 * 512 = 65536)
        let w0: u32 = 0x20 | (128u32 << 8);
        bak.extend_from_slice(&w0.to_le_bytes());
        bak.extend_from_slice(&[0u8; 24]); // 28-byte chunk header
        bak.extend_from_slice(chunk);
    }

    // 0x2c seek-index trailer
    let w_end: u32 = 0x2c;
    bak.extend_from_slice(&w_end.to_le_bytes());
    bak.extend_from_slice(&[0u8; 24]);
    let entry_count = u32::try_from(index_entries.len()).expect("u32");
    bak.extend_from_slice(&entry_count.to_le_bytes());
    for (uncomp, comp) in index_entries {
        bak.extend_from_slice(&uncomp.to_le_bytes());
        bak.extend_from_slice(&comp.to_le_bytes());
    }
    let aligned = bak.len().div_ceil(4096) * 4096;
    bak.resize(aligned, 0);
    bak
}

#[test]
fn catalog_discovery_covers_bit_sharing_lob_aus_filtered_rows_and_boot_edge_cases() {
    let lsn = PageLsn {
        vlf_seq: 1,
        block_offset: 1,
        slot_number: 1,
    };

    // Edge-case boot pages: zero slots, empty name & zero LSN
    let mut boot_no_slots = [0u8; PAGE_SIZE];
    boot_no_slots[0] = 1;
    boot_no_slots[1] = 13;
    boot_no_slots[32..36].copy_from_slice(&9i32.to_le_bytes());
    boot_no_slots[36..38].copy_from_slice(&1i16.to_le_bytes());
    let boot_empty_vals = build_boot_page(
        "",
        PageLsn {
            vlf_seq: 0,
            block_offset: 0,
            slot_number: 0,
        },
    );
    let _ = discover_catalog(&[&boot_no_slots, &boot_empty_vals]);

    // Build rich system catalog pages:
    // - zeroed page skipped
    // - valid boot page
    // - sysowners: empty slot, ghost record, valid dbo (1)
    let ghost_flag = 0x0C; // GhostData (type 6 << 1 = 12 = 0x0C)
    let p_owners = build_page_with_slots(
        27,
        1,
        1,
        20,
        0,
        lsn,
        &[
            None,
            Some(make_sys_record(
                ghost_flag,
                &1i32.to_le_bytes(),
                Some("ghost"),
            )),
            Some(make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))),
        ],
    );

    // sysschobjs:
    //  - empty slot
    //  - ghost record
    //  - non-"U " ("S ")
    //  - nsclass != 0
    //  - STATUS_IS_MS_SHIPPED (0x01)
    //  - SYS_SCHEMA_ID (4)
    //  - empty name
    //  - valid table 500 in unknown schema 99 (no rowsets -> skipped)
    //  - valid table 501 in unknown schema 99 (rowset with only LOB AU, no IN_ROW -> skipped)
    //  - valid table 502 in unknown schema 99 (IN_ROW + LOB AU + 2 shared BIT cols + int col)
    let make_obj = |id: i32, nsid: i32, nsclass: u8, status: i32, ty: &[u8; 2], name: &str| {
        let mut o = vec![0u8; 15];
        o[0..4].copy_from_slice(&id.to_le_bytes());
        o[4..8].copy_from_slice(&nsid.to_le_bytes());
        o[8] = nsclass;
        o[9..13].copy_from_slice(&status.to_le_bytes());
        o[13..15].copy_from_slice(ty);
        make_sys_record(0, &o, Some(name))
    };
    let p_objs = build_page_with_slots(
        34,
        1,
        1,
        21,
        0,
        lsn,
        &[
            None,
            Some(make_sys_record(ghost_flag, &[0u8; 15], Some("g"))),
            Some(make_obj(10, 1, 0, 0, b"S ", "sys_t")),
            Some(make_obj(11, 1, 1, 0, b"U ", "ns_t")),
            Some(make_obj(12, 1, 0, 1, b"U ", "ms_t")),
            Some(make_obj(13, 4, 0, 0, b"U ", "sys_s")),
            Some(make_obj(14, 1, 0, 0, b"U ", "")),
            Some(make_obj(500, 99, 0, 0, b"U ", "no_rowsets")),
            Some(make_obj(501, 99, 0, 0, b"U ", "no_inrow")),
            Some(make_obj(502, 99, 0, 0, b"U ", "rich_tbl")),
        ],
    );

    // sysrowsets
    let make_rs = |hobt: u64, obj: i32, idx: i32, rows: i64| {
        let mut rs = vec![0u8; 35];
        rs[0..8].copy_from_slice(&hobt.to_le_bytes());
        rs[9..13].copy_from_slice(&obj.to_le_bytes());
        rs[13..17].copy_from_slice(&idx.to_le_bytes());
        rs[27..35].copy_from_slice(&rows.to_le_bytes());
        make_sys_record(0, &rs, None)
    };
    let p_rs = build_page_with_slots(
        5,
        0,
        1,
        22,
        0,
        lsn,
        &[
            None,
            Some(make_sys_record(ghost_flag, &[0u8; 35], None)),
            Some(make_rs(1001, 501, 1, 5)),
            Some(make_rs(1002, 502, 1, 10)),
            // Non-clustered secondary index rowset (index_id = 2) on 502
            Some(make_rs(1003, 502, 2, 10)),
        ],
    );

    // sysallocunits: empty slot, ghost, alloc_type=0 (ignored), LOB-only for 501, IN_ROW+LOB+OVERFLOW for 502
    let make_au = |auid: u64, ty: u8, owner: u64, pages: i64| {
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&auid.to_le_bytes());
        au[8] = ty;
        au[9..17].copy_from_slice(&owner.to_le_bytes());
        au[49..57].copy_from_slice(&pages.to_le_bytes());
        make_sys_record(0, &au, None)
    };
    let p_au = build_page_with_slots(
        7,
        0,
        1,
        23,
        0,
        lsn,
        &[
            None,
            Some(make_sys_record(ghost_flag, &[0u8; 57], None)),
            Some(make_au(1, 0, 1002, 1)), // dropped AU type 0 -> skipped
            Some(make_au(501u64 << 16, 2, 1001, 1)), // LOB only for 501
            Some(make_au(502u64 << 16, 1, 1002, 2)), // IN_ROW for 502
            Some(make_au(503u64 << 16, 2, 1002, 1)), // LOB_DATA for 502
            Some(make_au(504u64 << 16, 3, 1002, 1)), // ROW_OVERFLOW_DATA for 502
        ],
    );

    // syscolpars: empty slot, ghost, number != 0, empty name, 2 shared BIT cols + 1 int col on 502
    let make_colpar = |obj: i32, num: i16, colid: i32, xtype: u8, len: i16, name: &str| {
        let mut cp = vec![0u8; 27];
        cp[0..4].copy_from_slice(&obj.to_le_bytes());
        cp[4..6].copy_from_slice(&num.to_le_bytes());
        cp[6..10].copy_from_slice(&colid.to_le_bytes());
        cp[10] = xtype;
        cp[15..17].copy_from_slice(&len.to_le_bytes());
        make_sys_record(0, &cp, Some(name))
    };
    let p_cols = build_page_with_slots(
        41,
        1,
        1,
        24,
        0,
        lsn,
        &[
            None,
            Some(make_sys_record(ghost_flag, &[0u8; 27], Some("g"))),
            Some(make_colpar(502, 1, 99, 56, 4, "param")), // number != 0 -> skipped
            Some(make_colpar(502, 0, 98, 56, 4, "")),      // empty name -> skipped
            Some(make_colpar(502, 0, 1, 104, 1, "b1")),    // bit 0
            Some(make_colpar(502, 0, 2, 104, 1, "b2")),    // bit 1 sharing byte @ offset 4
            Some(make_colpar(502, 0, 3, 56, 4, "id")),     // int
        ],
    );

    // sysrscols: empty slot, ghost, and physical descriptors for cols 1, 2 (both at leaf_offset=4, bit_pos=0), 3
    let make_rscol = |hobt: u64, colid: i32, leaf_off: i16, null_bit: u16| {
        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&hobt.to_le_bytes());
        rc[12..16].copy_from_slice(&colid.to_le_bytes());
        rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
        rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
        make_sys_record(0, &rc, None)
    };
    let p_rscols = build_page_with_slots(
        3,
        0,
        1,
        25,
        0,
        lsn,
        &[
            None,
            Some(make_sys_record(ghost_flag, &[0u8; 50], None)),
            Some(make_rscol(1002, 1, 4, 1)),
            Some(make_rscol(1002, 2, 4, 2)),
            Some(make_rscol(1002, 3, 5, 3)),
        ],
    );

    let zero = [0u8; PAGE_SIZE];
    let boot = build_boot_page("richdb", lsn);
    let discovered = discover_catalog(&[
        &zero, &boot, &p_owners, &p_objs, &p_rs, &p_au, &p_cols, &p_rscols,
    ])
    .expect("discover");

    let tid = TableId::new("schema_99", "rich_tbl");
    let layout = discovered.layouts.get(&tid).expect("schema_99.rich_tbl");
    assert_eq!(layout.lob_allocation_unit_ids.len(), 2);
    assert_eq!(layout.columns[0].leaf_bit_position, 0);
    assert_eq!(layout.columns[1].leaf_bit_position, 1);
    assert_eq!(layout.cd_bit_column_mask(), vec![true, true, false]);

    // Also test exotic/unsupported xtypes (datetimeoffset=43, xml=241, image=34, text=35, ntext=99, unknown=255)
    for bad_xtype in [43u8, 241, 34, 35, 99, 255] {
        let p_bad_col = build_page_with_slots(
            41,
            1,
            1,
            24,
            0,
            lsn,
            &[Some(make_colpar(502, 0, 1, bad_xtype, 8, "exotic"))],
        );
        let p_bad_rs =
            build_page_with_slots(3, 0, 1, 25, 0, lsn, &[Some(make_rscol(1002, 1, 4, 1))]);
        let _ = discover_catalog(&[
            &boot, &p_owners, &p_objs, &p_rs, &p_au, &p_bad_col, &p_bad_rs,
        ]);
    }
}

#[tokio::test]
async fn source_from_path_sample_streaming_selective_lob_cd_page_and_errors() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 1,
        slot_number: 1,
    };
    let tid = TableId::new("dbo", "items");
    let obj_id = 600i32;
    let hobt_id = 6000u64;
    let inrow_au_obj = 601i32;
    let lob_au_obj = 602i32;
    let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;
    let lob_auid = u64::from(u32::from_ne_bytes(lob_au_obj.to_ne_bytes())) << 16;

    // Catalog pages for dbo.items(id int, note varchar)
    let p_owners = build_page_with_slots(
        27,
        1,
        1,
        20,
        0,
        lsn,
        &[Some(make_sys_record(0, &1i32.to_le_bytes(), Some("dbo")))],
    );
    let mut o = vec![0u8; 15];
    o[0..4].copy_from_slice(&obj_id.to_le_bytes());
    o[4..8].copy_from_slice(&1i32.to_le_bytes());
    o[13..15].copy_from_slice(b"U ");
    let p_objs = build_page_with_slots(
        34,
        1,
        1,
        21,
        0,
        lsn,
        &[Some(make_sys_record(0, &o, Some("items")))],
    );
    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&4i64.to_le_bytes());
    let p_rs = build_page_with_slots(5, 0, 1, 22, 0, lsn, &[Some(make_sys_record(0, &rs, None))]);

    let make_au = |auid: u64, ty: u8| {
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&auid.to_le_bytes());
        au[8] = ty;
        au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
        au[49..57].copy_from_slice(&3i64.to_le_bytes());
        make_sys_record(0, &au, None)
    };
    let p_au = build_page_with_slots(
        7,
        0,
        1,
        23,
        0,
        lsn,
        &[Some(make_au(inrow_auid, 1)), Some(make_au(lob_auid, 2))],
    );

    let make_cp = |colid: i32, xtype: u8, len: i16, name: &str| {
        let mut cp = vec![0u8; 27];
        cp[0..4].copy_from_slice(&obj_id.to_le_bytes());
        cp[6..10].copy_from_slice(&colid.to_le_bytes());
        cp[10] = xtype;
        cp[15..17].copy_from_slice(&len.to_le_bytes());
        make_sys_record(0, &cp, Some(name))
    };
    let p_cols = build_page_with_slots(
        41,
        1,
        1,
        24,
        0,
        lsn,
        &[
            Some(make_cp(1, 56, 4, "id")),
            Some(make_cp(2, 167, 100, "note")),
        ],
    );
    let make_rc = |colid: i32, leaf_off: i16, null_bit: u16| {
        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rc[12..16].copy_from_slice(&colid.to_le_bytes());
        rc[40..42].copy_from_slice(&leaf_off.to_le_bytes());
        rc[44..46].copy_from_slice(&null_bit.to_le_bytes());
        make_sys_record(0, &rc, None)
    };
    let p_rscols = build_page_with_slots(
        3,
        0,
        1,
        25,
        0,
        lsn,
        &[Some(make_rc(1, 4, 1)), Some(make_rc(2, -1, 2))],
    );

    // LOB page (1:80 = extent 10) holding "off-row-val"
    let lob_payload = b"off-row-val";
    let p_lob = build_lob_page(1, 80, lob_au_obj, lob_payload);
    let mut lob_ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    lob_ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
    lob_ptr[12..16].copy_from_slice(&u32::try_from(lob_payload.len()).expect("u32").to_le_bytes());
    lob_ptr[16..20].copy_from_slice(&80i32.to_le_bytes());
    lob_ptr[20..22].copy_from_slice(&1i16.to_le_bytes());

    // Data page 1 (extent 6, page 48): uncompressed live row (id=1, complex lob_ptr), uncompressed ghost row, empty slot
    let mut rec_uncomp = vec![0x30, 0x00, 0x08, 0x00];
    rec_uncomp.extend_from_slice(&1i32.to_le_bytes());
    rec_uncomp.extend_from_slice(&2u16.to_le_bytes());
    rec_uncomp.push(0x00);
    rec_uncomp.extend_from_slice(&1u16.to_le_bytes());
    let v_end = u16::try_from(rec_uncomp.len() + 2 + lob_ptr.len()).expect("u16") | 0x8000;
    rec_uncomp.extend_from_slice(&v_end.to_le_bytes());
    rec_uncomp.extend_from_slice(&lob_ptr);
    let mut rec_ghost = vec![0x1C, 0x00, 0x08, 0x00]; // GhostData + NULL bitmap
    rec_ghost.extend_from_slice(&999i32.to_le_bytes());
    rec_ghost.extend_from_slice(&2u16.to_le_bytes());
    rec_ghost.push(0x02);
    let p_data_uncomp = build_page_with_slots(
        inrow_au_obj,
        0,
        1,
        48,
        0,
        lsn,
        &[None, Some(rec_ghost), Some(rec_uncomp)],
    );

    // Data page 2 (extent 6, page 49): ROW-compressed CD live row (id=2, note="cd") + CD ghost row
    let cd_live = vec![CD_TAG_PRIMARY, 0x02, 0x32, 0x82, b'c', b'd']; // col0=ShortLen(1)->0x82(+2), col1=ShortLen(2)->"cd"
    let cd_ghost = vec![CD_TAG_PRIMARY | CD_FLAG_GHOST, 0x02, 0x22, 0x89, b'x'];
    let p_data_cd = build_page_with_slots(
        inrow_au_obj,
        0,
        1,
        49,
        0,
        lsn,
        &[Some(cd_ghost), Some(cd_live)],
    );

    // Data page 3 (extent 6, page 50): PAGE-compressed CI slot 0 + PAGE CD ghost slot 1 + PAGE CD live slot 2 (id=3, note="pg")
    let ci_slot0 = build_ci_bytes(None, &[b"pg"], 1).expect("ci");
    let page_cd_live = vec![CD_TAG_PRIMARY, 0x02, 0x32, 0x83, b'p', b'g'];
    let page_cd_ghost = vec![CD_TAG_PRIMARY | CD_FLAG_GHOST, 0x02, 0x22, 0x89, b'z'];
    let p_data_page = build_page_with_slots(
        inrow_au_obj,
        0,
        1,
        50,
        PAGE_FLAG_HAS_CI,
        lsn,
        &[Some(ci_slot0), Some(page_cd_ghost), Some(page_cd_live)],
    );

    // IAM pages for IN_ROW (extent 6) and LOB (extent 10) + PFS page marking pages 48, 49, 50, 80 allocated
    let p_iam_inrow = build_iam_page(30, inrow_au_obj, 0, &[6]);
    let p_iam_lob = build_iam_page(31, lob_au_obj, 0, &[10]);
    let p_pfs = build_pfs_page(&[48, 49, 50, 80]);
    let p_boot = build_boot_page("srcdb", lsn);

    // Put data/LOB pages in separate 64 KiB chunks so selective mode exercises multi-chunk LOB + data!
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
    // Pad with dummy pages to push data pages into chunk 2 and LOB page into chunk 3
    let filler = [0u8; PAGE_SIZE];
    while pages.len() < 16 {
        pages.push(filler);
    }
    pages.push(p_data_uncomp);
    pages.push(p_data_cd);
    pages.push(p_data_page);
    while pages.len() < 24 {
        pages.push(filler);
    }
    pages.push(p_lob);

    let mtf = wrap_pages_in_mtf(&pages);
    let compressed_bak = wrap_mtf_in_mssqlbak_v2(&mtf);

    // 1. Test MssqlBakSource::from_path on a real temporary file!
    let tmp_path =
        std::env::temp_dir().join(format!("unbak_source_cov_{}.bak", std::process::id()));
    std::fs::write(&tmp_path, &mtf).expect("write temp bak");
    let file_src = MssqlBakSource::from_path(&tmp_path);

    let budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("run-cov-1"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let cat = file_src.discover(&ctx).await.expect("discover from path");
    assert!(cat.table(&tid).is_some());

    // Cancelled ctx in discover() and read()
    let cancel_tok = CancellationToken::new();
    cancel_tok.cancel();
    let cancelled_ctx = Ctx::new(
        RunId::new("run-cov-cancel"),
        Arc::clone(&budget),
        cancel_tok,
    );
    let uncached_src = MssqlBakSource::from_path(&tmp_path);
    assert!(matches!(
        uncached_src.discover(&cancelled_ctx).await,
        Err(CoreError::Cancelled)
    ));

    // Source::sample() with max_rows = 2
    let proj_both = Projection::new(vec!["id".to_owned(), "note".to_owned()]).expect("proj");
    let sample_req = SampleRequest::new(tid.clone(), proj_both.clone(), 2).expect("sample req");
    let sample_batches: Vec<_> = file_src
        .sample(&ctx, sample_req)
        .await
        .expect("sample")
        .try_collect()
        .await
        .expect("collect sample");
    let sample_rows: usize = sample_batches.iter().map(|b| b.num_rows()).sum();
    assert_eq!(sample_rows, 2);

    // Source::plan() unknown table -> error
    let unknown_sel = Selection::new(TableId::new("dbo", "missing"), proj_both.clone());
    assert!(file_src.plan(&ctx, &unknown_sel).await.is_err());

    // Source::read() error paths on uncompressed MTF
    let sel = Selection::new(tid.clone(), proj_both.clone());
    assert!(matches!(
        file_src
            .read(
                &cancelled_ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Streaming {
                        stripe: 0,
                        start_block: 0,
                        end_block: 1,
                    },
                    None,
                ),
            )
            .await,
        Err(CoreError::Cancelled)
    ));
    assert!(
        file_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    unknown_sel,
                    PartitionSpec::Streaming {
                        stripe: 0,
                        start_block: 0,
                        end_block: 1,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );
    // stripe > 0
    assert!(
        file_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Streaming {
                        stripe: 1,
                        start_block: 0,
                        end_block: 1,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );
    // inverted streaming block range
    assert!(
        file_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Streaming {
                        stripe: 0,
                        start_block: 1,
                        end_block: 1,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );
    // out-of-bounds streaming block range on uncompressed MTF
    assert!(
        file_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Streaming {
                        stripe: 0,
                        start_block: 0,
                        end_block: 2,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );
    // inverted selective extent range on uncompressed MTF
    assert!(
        file_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Selective {
                        file_id: 1,
                        start_extent: 6,
                        end_extent: 6,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );
    // valid selective extent range on uncompressed MTF (both matching extent 6 and non-matching extent 99)
    let sel_part_hit = Partition::new(
        "mssql-bak",
        sel.clone(),
        PartitionSpec::Selective {
            file_id: 1,
            start_extent: 6,
            end_extent: 7,
        },
        None,
    );
    let hit_batches: Vec<_> = file_src
        .read(&ctx, &sel_part_hit)
        .await
        .expect("read sel mtf")
        .try_collect()
        .await
        .expect("collect sel mtf");
    assert_eq!(hit_batches.iter().map(|b| b.num_rows()).sum::<usize>(), 3);

    let sel_part_miss = Partition::new(
        "mssql-bak",
        sel.clone(),
        PartitionSpec::Selective {
            file_id: 1,
            start_extent: 99,
            end_extent: 100,
        },
        None,
    );
    let miss_batches: Vec<_> = file_src
        .read(&ctx, &sel_part_miss)
        .await
        .expect("read sel mtf miss")
        .try_collect()
        .await
        .expect("collect sel mtf miss");
    assert_eq!(miss_batches.iter().map(|b| b.num_rows()).sum::<usize>(), 0);

    // Unsupported PartitionSpec::Columnstore on MssqlBakSource::read
    assert!(
        file_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Columnstore {
                        start_rowgroup: 0,
                        end_rowgroup: 1,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );

    // 2. Compressed MSSQLBAK v2 source: selective LOB read + streaming chunk errors + chunks_for_partition
    let comp_src =
        MssqlBakSource::from_bytes(Arc::<[u8]>::from(compressed_bak)).with_config(MssqlBakConfig {
            target_batch_bytes: 1, // force flush on every row!
            ..MssqlBakConfig::default()
        });
    let comp_plan = comp_src.plan(&ctx, &sel).await.expect("comp plan");
    assert!(!comp_plan.partitions.is_empty());

    // Execute selective partition with projected LOB column!
    let mut total_comp_rows = 0usize;
    let mut notes = Vec::new();
    for part in &comp_plan.partitions {
        let batches: Vec<_> = comp_src
            .read(&ctx, part)
            .await
            .expect("comp selective read")
            .try_collect()
            .await
            .expect("collect comp");
        for b in batches {
            total_comp_rows += b.num_rows();
            let s_arr = b.column(1).as_string::<i32>();
            for r in 0..b.num_rows() {
                notes.push(s_arr.value(r).to_owned());
            }
        }
    }
    assert_eq!(total_comp_rows, 3);
    assert!(notes.contains(&"off-row-val".to_owned()));
    assert!(notes.contains(&"cd".to_owned()));
    assert!(notes.contains(&"pg".to_owned()));

    // selective_read_stats on Streaming & unsupported variant
    let stream_part = Partition::new(
        "mssql-bak",
        sel.clone(),
        PartitionSpec::Streaming {
            stripe: 0,
            start_block: 0,
            end_block: 2,
        },
        None,
    );
    let st_stream = comp_src
        .selective_read_stats(&ctx, &stream_part)
        .await
        .expect("stream stats");
    assert_eq!(st_stream.chunks_decompressed, 2);

    let col_part = Partition::new(
        "mssql-bak",
        sel.clone(),
        PartitionSpec::Columnstore {
            start_rowgroup: 0,
            end_rowgroup: 1,
        },
        None,
    );
    let st_col = comp_src
        .selective_read_stats(&ctx, &col_part)
        .await
        .expect("unsupported stats");
    assert_eq!(st_col.chunks_decompressed, 0);

    // Compressed source error paths: inverted selective range & out-of-bounds streaming block range
    assert!(
        comp_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Selective {
                        file_id: 1,
                        start_extent: 6,
                        end_extent: 6,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );
    assert!(
        comp_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Streaming {
                        stripe: 0,
                        start_block: 999,
                        end_block: 1000,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );
    assert!(
        comp_src
            .read(
                &ctx,
                &Partition::new(
                    "mssql-bak",
                    sel.clone(),
                    PartitionSpec::Streaming {
                        stripe: 0,
                        start_block: 0,
                        end_block: 999,
                    },
                    None,
                ),
            )
            .await
            .is_err()
    );

    // 3. Direct decode_projected_from_mtf covering CD + PAGE + LOB + batch flush + max_rows + errors
    let mtf_pages: Vec<&[u8]> = pages.iter().map(|p| p.as_slice()).collect();
    let discovered = discover_catalog(&mtf_pages).expect("disc");
    let cancel_ok = CancellationToken::new();

    // Decode all 3 rows with small target_batch_bytes=1 (flushes multiple batches)
    let all_batches =
        decode_projected_from_mtf(&mtf, &discovered, &tid, &proj_both, 1, None, &cancel_ok)
            .expect("decode all");
    let mut ids = Vec::new();
    for b in &all_batches {
        let a = b.column(0).as_primitive::<Int32Type>();
        for r in 0..b.num_rows() {
            ids.push(a.value(r));
        }
    }
    assert_eq!(ids, vec![1, 2, 3]);

    // max_rows = 2
    let limited = decode_projected_from_mtf(
        &mtf,
        &discovered,
        &tid,
        &proj_both,
        1024 * 1024,
        Some(2),
        &cancel_ok,
    )
    .expect("limited");
    assert_eq!(limited.iter().map(|b| b.num_rows()).sum::<usize>(), 2);

    // Error paths: unknown table, unknown column, cancelled
    assert!(matches!(
        decode_projected_from_mtf(
            &mtf,
            &discovered,
            &TableId::new("dbo", "nope"),
            &proj_both,
            1024,
            None,
            &cancel_ok,
        ),
        Err(BakError::UnknownTable { .. })
    ));
    let bad_proj = Projection::new(vec!["no_such_col".to_owned()]).expect("proj");
    assert!(matches!(
        decode_projected_from_mtf(&mtf, &discovered, &tid, &bad_proj, 1024, None, &cancel_ok,),
        Err(BakError::Core(CoreError::UnknownColumn { .. }))
    ));
    let cancelled2 = CancellationToken::new();
    cancelled2.cancel();
    assert!(matches!(
        decode_projected_from_mtf(&mtf, &discovered, &tid, &proj_both, 1024, None, &cancelled2,),
        Err(BakError::Core(CoreError::Cancelled))
    ));

    let _ = std::fs::remove_file(&tmp_path);
}
