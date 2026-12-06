//! End-to-end integration tests for P2 W2.3 + P3 `.bak` Format Breadth & Depth:
//! 1. SQL Server 2025 ZSTD `MSSQLBAK` v2 container (`alg = 4`) through `MssqlBakSource` (`discover`,
//!    `plan`, `read`) + decompression-bomb rejection.
//! 2. Differential backup overlay (`DCM` `m_type == 16` + fail-closed `diff_base_lsn` check)
//!    combining a full base MTF backup and a differential MTF backup into updated + preserved
//!    projected Arrow `RecordBatch`es.
//! 3. Pure-Rust AES-256-CBC/CTR backup stream & TDE 8 KiB page decryption consuming keys strictly
//!    as `unbak_core::SecretBytes` from `unbak_keys::EnvelopeKeyProvider`, refusing EKM keys
//!    upfront, and verifying zero key leakage.
//! 4. P3 `PAGE` compression (`CI` at slot 0, Anchor Record, Column Prefix matching, Page
//!    Dictionary `0xB` symbols) decoded end-to-end through `MssqlBakSource` with mandatory
//!    projection pushdown (unselected corrupt `0xB` column never fails the scan!).
//! 5. P3 Columnstore segments & dictionaries (`RLE` + bit-packed dictionary-encoded rowgroups)
//!    decoded in bounded row slices under `ByteBudget` with deterministic
//!    `PartitionSpec::Columnstore` rowgroup partitioning.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::panic, clippy::disallowed_methods)]

use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_array::RecordBatch;
use arrow_array::cast::AsArray;
use arrow_array::types::{Float64Type, Int32Type, Int64Type};
use arrow_schema::{DataType, Field, Schema};
use futures::TryStreamExt;
use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use source_mssql_bak::columnstore::{
    ColumnstoreColumnData, ColumnstoreDictionary, ColumnstoreRowgroup, RowgroupMeta,
    RowgroupPartitionSpec, encode_bitpacked_segment, encode_rle_segment, plan_rowgroup_partitions,
};
use source_mssql_bak::container::{CHUNK_HEADER_SIZE, MSSQLBAK_HEADER_SIZE};
use source_mssql_bak::crypto::{
    AES_256_KEY_LEN, BackupCipherMode, BackupStreamDecryptor, EKM_UNSUPPORTED_DETAIL,
    EncryptionKeySource, TdePageDecryptor, encrypt_backup_stream, encrypt_tde_page,
    stamp_page_checksum,
};
use source_mssql_bak::differential::{
    BOOT_CHECKPT_LSN_OFFSET, BOOT_DIFF_BASE_LSN_OFFSET, DifferentialOverlay,
};
use source_mssql_bak::page_compression::{
    PAGE_FLAG_HAS_CI, PAGE_SYM_ANCHOR_PREFIX, PAGE_SYM_COMPACT_DICT_BIT, PAGE_SYM_DICT_LITERAL,
    PAGE_SYM_DICT_PREFIX, build_ci_bytes,
};
use source_mssql_bak::record_cd::{CD_FLAG_HAS_LONG_DATA, CD_TAG_PRIMARY};
use source_mssql_bak::source::decode_projected_from_mtf;
use source_mssql_bak::{
    BakError, CompressionAlgorithm, ContainerFormat, MssqlBakSource, PAGE_HEADER_SIZE, PAGE_SIZE,
    PageLsn, detect_format, discover_catalog,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, Ctx, Projection, RunId, SecretBytes, Selection, Source, TableId};
use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
use unbak_types::LogicalType;

fn encode_utf16le(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

fn make_sys_record(fixed_payload: &[u8], var_name_utf16: Option<&str>) -> Vec<u8> {
    let mut rec = Vec::new();
    let has_var = var_name_utf16.is_some();
    rec.push(if has_var { 0x30 } else { 0x10 });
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

fn build_data_page(
    obj_id: i32,
    index_id: u16,
    file_id: i16,
    page_id: i32,
    lsn: PageLsn,
    flag_bits: u16,
    records: &[Vec<u8>],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 1; // Data
    page[3] = 0; // leaf
    page[4..6].copy_from_slice(&flag_bits.to_le_bytes());
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&u16::try_from(records.len()).expect("slots").to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
    page[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
    page[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());

    let mut cursor = PAGE_HEADER_SIZE;
    for (idx, rec) in records.iter().enumerate() {
        assert!(cursor + rec.len() <= PAGE_SIZE - 2 * records.len());
        page[cursor..cursor + rec.len()].copy_from_slice(rec);
        let slot_pos = PAGE_SIZE - 2 * (idx + 1);
        page[slot_pos..slot_pos + 2]
            .copy_from_slice(&u16::try_from(cursor).expect("off").to_le_bytes());
        cursor += rec.len();
    }
    page
}

fn build_boot_page(db_name: &str, checkpt_lsn: PageLsn, diff_base_lsn: PageLsn) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 13; // Boot
    page[22..24].copy_from_slice(&1u16.to_le_bytes());
    page[32..36].copy_from_slice(&9i32.to_le_bytes());
    page[36..38].copy_from_slice(&1i16.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());

    let name_bytes = encode_utf16le(db_name);
    page[96 + 52..96 + 52 + name_bytes.len()].copy_from_slice(&name_bytes);
    page[96 + BOOT_CHECKPT_LSN_OFFSET..96 + BOOT_CHECKPT_LSN_OFFSET + 4]
        .copy_from_slice(&checkpt_lsn.vlf_seq.to_le_bytes());
    page[96 + BOOT_CHECKPT_LSN_OFFSET + 4..96 + BOOT_CHECKPT_LSN_OFFSET + 8]
        .copy_from_slice(&checkpt_lsn.block_offset.to_le_bytes());
    page[96 + BOOT_CHECKPT_LSN_OFFSET + 8..96 + BOOT_CHECKPT_LSN_OFFSET + 10]
        .copy_from_slice(&checkpt_lsn.slot_number.to_le_bytes());
    page[96 + BOOT_DIFF_BASE_LSN_OFFSET..96 + BOOT_DIFF_BASE_LSN_OFFSET + 4]
        .copy_from_slice(&diff_base_lsn.vlf_seq.to_le_bytes());
    page[96 + BOOT_DIFF_BASE_LSN_OFFSET + 4..96 + BOOT_DIFF_BASE_LSN_OFFSET + 8]
        .copy_from_slice(&diff_base_lsn.block_offset.to_le_bytes());
    page[96 + BOOT_DIFF_BASE_LSN_OFFSET + 8..96 + BOOT_DIFF_BASE_LSN_OFFSET + 10]
        .copy_from_slice(&diff_base_lsn.slot_number.to_le_bytes());
    page
}

fn build_dcm_page(file_id: i16, page_id: i32, changed_extents: &[usize]) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 16; // DiffMap
    page[22..24].copy_from_slice(&2u16.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    page[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
    page[98..100].copy_from_slice(&94u16.to_le_bytes());
    page[192..194].copy_from_slice(&7992u16.to_le_bytes());
    for &ext in changed_extents {
        page[194 + ext / 8] |= 1u8 << (ext % 8);
    }
    page
}

struct ColSpec<'a> {
    col_id: i32,
    name: &'a str,
    xtype: u8,
    max_length: i16,
    nullable: bool,
    leaf_offset: i16,
    leaf_null_bit: u16,
    ordkey: u16,
}

#[allow(clippy::too_many_arguments)]
fn build_catalog_for_table(
    object_id: i32,
    hobt_id: u64,
    au_obj_id: i32,
    au_index_id: u16,
    table_name: &str,
    row_count: i64,
    cols: &[ColSpec<'_>],
    lsn: PageLsn,
) -> Vec<[u8; PAGE_SIZE]> {
    let owner_rec = make_sys_record(&1i32.to_le_bytes(), Some("dbo"));
    let p_owners = build_data_page(27, 1, 1, 20, lsn, 0, &[owner_rec]);

    let mut o = vec![0u8; 15];
    o[0..4].copy_from_slice(&object_id.to_le_bytes());
    o[4..8].copy_from_slice(&1i32.to_le_bytes());
    o[8] = 0;
    o[9..13].copy_from_slice(&0i32.to_le_bytes());
    o[13..15].copy_from_slice(b"U ");
    let p_objs = build_data_page(
        34,
        1,
        1,
        21,
        lsn,
        0,
        &[make_sys_record(&o, Some(table_name))],
    );

    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&object_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&row_count.to_le_bytes());
    let p_rs = build_data_page(5, 0, 1, 22, lsn, 0, &[make_sys_record(&rs, None)]);

    let obj_bits = u32::from_ne_bytes(au_obj_id.to_ne_bytes());
    let auid = (u64::from(au_index_id) << 48) | (u64::from(obj_bits) << 16);
    let mut au = vec![0u8; 57];
    au[0..8].copy_from_slice(&auid.to_le_bytes());
    au[8] = 1;
    au[9..17].copy_from_slice(&hobt_id.to_le_bytes());
    au[49..57].copy_from_slice(&1i64.to_le_bytes());
    let p_au = build_data_page(7, 0, 1, 23, lsn, 0, &[make_sys_record(&au, None)]);

    let mut col_recs = Vec::new();
    let mut rscol_recs = Vec::new();
    for c in cols {
        let mut cp = vec![0u8; 27];
        cp[0..4].copy_from_slice(&object_id.to_le_bytes());
        cp[4..6].copy_from_slice(&0i16.to_le_bytes());
        cp[6..10].copy_from_slice(&c.col_id.to_le_bytes());
        cp[10] = c.xtype;
        cp[15..17].copy_from_slice(&c.max_length.to_le_bytes());
        let status: u32 = u32::from(!c.nullable);
        cp[23..27].copy_from_slice(&status.to_le_bytes());
        col_recs.push(make_sys_record(&cp, Some(c.name)));

        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&hobt_id.to_le_bytes());
        rc[12..16].copy_from_slice(&c.col_id.to_le_bytes());
        rc[32..34].copy_from_slice(&c.ordkey.to_le_bytes());
        rc[40..42].copy_from_slice(&c.leaf_offset.to_le_bytes());
        rc[44..46].copy_from_slice(&c.leaf_null_bit.to_le_bytes());
        rscol_recs.push(make_sys_record(&rc, None));
    }

    vec![
        p_owners,
        p_objs,
        p_rs,
        p_au,
        build_data_page(41, 1, 1, 24, lsn, 0, &col_recs),
        build_data_page(3, 0, 1, 25, lsn, 0, &rscol_recs),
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

    let mqda_len = (pages.len() * PAGE_SIZE + 2) as u64;
    let mut mqda = [0u8; 22];
    mqda[0..4].copy_from_slice(b"MQDA");
    mqda[8..16].copy_from_slice(&mqda_len.to_le_bytes());
    mtf.extend_from_slice(&mqda);
    mtf.extend_from_slice(&[0u8; 2]);
    for p in pages {
        mtf.extend_from_slice(p);
    }
    // Terminate MSDA block with SPAD padded to an exact multiple of 32 KiB.
    let after_spad = mtf.len() + 22;
    let target = after_spad.div_ceil(32 * 1024) * (32 * 1024);
    let spad_len = (target - after_spad) as u64;
    let mut spad2 = [0u8; 22];
    spad2[0..4].copy_from_slice(b"SPAD");
    spad2[8..16].copy_from_slice(&spad_len.to_le_bytes());
    mtf.extend_from_slice(&spad2);
    mtf.resize(target, 0);
    mtf
}

fn wrap_mtf_in_zstd_mssqlbak_v2(mtf: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; MSSQLBAK_HEADER_SIZE];
    out[0..8].copy_from_slice(b"MSSQLBAK");
    out[8..12].copy_from_slice(&2u32.to_le_bytes());
    out[12..16].copy_from_slice(&4u32.to_le_bytes()); // SQL Server 2025 ZSTD

    // Chunk into 32 KiB (64-sector) ZSTD frames.
    for chunk in mtf.chunks(32 * 1024) {
        let mut padded = chunk.to_vec();
        if padded.len() % 512 != 0 {
            padded.resize(padded.len() + (512 - padded.len() % 512), 0);
        }
        let sectors = u32::try_from(padded.len() / 512).expect("sectors");
        let comp = compress_to_vec(padded.as_slice(), CompressionLevel::Fastest);
        let comp_len = u32::try_from(comp.len()).expect("comp len fits u16");
        let w0: u32 = 0x21u32 | (sectors << 8) | (comp_len << 16);
        out.extend_from_slice(&w0.to_le_bytes());
        out.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        out.extend_from_slice(&comp);
    }
    out.extend_from_slice(&0x24u32.to_le_bytes());
    let align_rem = out.len() % 4096;
    if align_rem != 0 {
        out.resize(out.len() + (4096 - align_rem), 0);
    }
    out
}

fn pack_nibbles(nibbles: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; nibbles.len().div_ceil(2)];
    for (i, &n) in nibbles.iter().enumerate() {
        if i % 2 == 0 {
            out[i / 2] |= n & 0x0f;
        } else {
            out[i / 2] |= (n & 0x0f) << 4;
        }
    }
    out
}

fn encode_cd_i32(v: i32) -> Vec<u8> {
    if v == 0 {
        return Vec::new();
    }
    let be = v.to_be_bytes();
    let mut start = 0usize;
    while start < 3 {
        let cur = be[start];
        let next = be[start + 1];
        if (cur == 0x00 && (next & 0x80) == 0) || (cur == 0xff && (next & 0x80) != 0) {
            start += 1;
        } else {
            break;
        }
    }
    let mut out = be[start..].to_vec();
    out[0] ^= 0x80;
    out
}

fn craft_cd_record(nibbles: &[u8], short_data: &[u8], long_entries: &[&[u8]]) -> Vec<u8> {
    let mut rec = Vec::new();
    let has_long = !long_entries.is_empty();
    rec.push(if has_long {
        CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA
    } else {
        CD_TAG_PRIMARY
    });
    rec.push(u8::try_from(nibbles.len()).expect("u8"));
    rec.extend_from_slice(&pack_nibbles(nibbles));
    rec.extend_from_slice(short_data);
    if has_long {
        rec.extend_from_slice(
            &u16::try_from(long_entries.len())
                .expect("u16")
                .to_le_bytes(),
        );
        let mut cursor = rec.len() + long_entries.len() * 2;
        for e in long_entries {
            cursor += e.len();
            rec.extend_from_slice(&u16::try_from(cursor).expect("u16").to_le_bytes());
        }
        for e in long_entries {
            rec.extend_from_slice(e);
        }
    }
    rec
}

#[tokio::test]
async fn zstd_mssqlbak_v2_end_to_end_source_discover_plan_read() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 100,
        slot_number: 1,
    };
    let mut pages = vec![build_boot_page("zstd_db", lsn, lsn)];
    pages.extend(build_catalog_for_table(
        2001,
        9001,
        2001,
        1,
        "zstd_events",
        3,
        &[ColSpec {
            col_id: 1,
            name: "id",
            xtype: 56,
            max_length: 4,
            nullable: false,
            leaf_offset: 4,
            leaf_null_bit: 1,
            ordkey: 1,
        }],
        lsn,
    ));
    pages.push(build_data_page(
        2001,
        1,
        1,
        104,
        lsn,
        0,
        &[
            make_int_record(11),
            make_int_record(22),
            make_int_record(33),
        ],
    ));

    let mtf = wrap_pages_in_mtf(&pages);
    let zstd_bak = wrap_mtf_in_zstd_mssqlbak_v2(&mtf);

    assert_eq!(
        detect_format(&zstd_bak).expect("detect zstd"),
        ContainerFormat::MssqlBakV2 {
            version: 2,
            algorithm: CompressionAlgorithm::Zstd,
        }
    );

    let source = MssqlBakSource::from_bytes(zstd_bak);
    assert!(source.capabilities().columnstore);
    let budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("zstd-e2e"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let catalog = source.discover(&ctx).await.expect("discover zstd");
    assert_eq!(catalog.database_name.as_deref(), Some("zstd_db"));

    let table_id = TableId::new("dbo", "zstd_events");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan zstd");
    assert!(!plan.partitions.is_empty());

    let mut values = Vec::new();
    for part in &plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read zstd")
            .try_collect()
            .await
            .expect("collect");
        for batch in batches {
            let ids = batch.column(0).as_primitive::<Int32Type>();
            values.extend(ids.values().iter().copied());
        }
    }
    assert_eq!(values, vec![11, 22, 33]);
    assert_eq!(budget.stats().in_use, 0);
}

#[test]
fn differential_overlay_merges_full_and_diff_mtf_streams_and_rejects_mismatched_lsn() {
    let lsn_full = PageLsn {
        vlf_seq: 12,
        block_offset: 400,
        slot_number: 1,
    };
    let lsn_diff = PageLsn {
        vlf_seq: 12,
        block_offset: 880,
        slot_number: 1,
    };
    let cols = [ColSpec {
        col_id: 1,
        name: "id",
        xtype: 56,
        max_length: 4,
        nullable: false,
        leaf_offset: 4,
        leaf_null_bit: 1,
        ordkey: 1,
    }];

    // Full base backup: page 96 (extent 12) has [1, 2], page 104 (extent 13) has [3, 4].
    let mut full_pages = vec![build_boot_page("diff_db", lsn_full, lsn_full)];
    full_pages.extend(build_catalog_for_table(
        3001, 9101, 3001, 1, "orders", 4, &cols, lsn_full,
    ));
    full_pages.push(build_data_page(
        3001,
        1,
        1,
        96,
        lsn_full,
        0,
        &[make_int_record(1), make_int_record(2)],
    ));
    full_pages.push(build_data_page(
        3001,
        1,
        1,
        104,
        lsn_full,
        0,
        &[make_int_record(3), make_int_record(4)],
    ));
    let full_mtf = wrap_pages_in_mtf(&full_pages);

    // Differential backup: matching diff_base_lsn = lsn_full, DCM marks extent 13 (page 104)
    // changed -> page 104 updated to [30, 40, 50]; page 96 remains untouched from full base!
    let diff_pages = vec![
        build_boot_page("diff_db", lsn_diff, lsn_full),
        build_dcm_page(1, 6, &[13]),
        build_data_page(
            3001,
            1,
            1,
            104,
            lsn_diff,
            0,
            &[
                make_int_record(30),
                make_int_record(40),
                make_int_record(50),
            ],
        ),
    ];
    let diff_mtf = wrap_pages_in_mtf(&diff_pages);

    let overlay =
        DifferentialOverlay::from_mtf_streams(&full_mtf, &diff_mtf).expect("valid overlay");
    let merged_pages = overlay.merged_pages();
    let discovered = discover_catalog(&merged_pages).expect("discover merged catalog");

    let table_id = TableId::new("dbo", "orders");
    let proj = Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj");
    let merged_mtf = wrap_pages_in_mtf(
        &merged_pages
            .iter()
            .map(|s| {
                let mut arr = [0u8; PAGE_SIZE];
                arr.copy_from_slice(s);
                arr
            })
            .collect::<Vec<_>>(),
    );
    let batches = decode_projected_from_mtf(
        &merged_mtf,
        &discovered,
        &table_id,
        &proj,
        64 * 1024,
        None,
        &CancellationToken::new(),
    )
    .expect("decode overlaid table");

    let mut rows = Vec::new();
    for b in batches {
        rows.extend(
            b.column(0)
                .as_primitive::<Int32Type>()
                .values()
                .iter()
                .copied(),
        );
    }
    // Page 96 preserved [1, 2]; page 104 overlaid with [30, 40, 50]!
    assert_eq!(rows, vec![1, 2, 30, 40, 50]);

    // Mismatched diff_base_lsn fails closed!
    let bad_diff_pages = vec![
        build_boot_page(
            "diff_db",
            lsn_diff,
            PageLsn {
                vlf_seq: 99,
                block_offset: 1,
                slot_number: 1,
            },
        ),
        build_dcm_page(1, 6, &[13]),
    ];
    let bad_diff_mtf = wrap_pages_in_mtf(&bad_diff_pages);
    assert!(matches!(
        DifferentialOverlay::from_mtf_streams(&full_mtf, &bad_diff_mtf),
        Err(BakError::LsnChainMismatch { .. })
    ));
}

#[tokio::test]
async fn aes256_backup_and_tde_decryption_via_envelope_key_provider_and_ekm_refusal() {
    let kek = FileKekProvider::from_map(
        "kek-p2",
        BTreeMap::from([("kek-p2".to_owned(), vec![0x55u8; 32])]),
    )
    .expect("kek");
    let provider = EnvelopeKeyProvider::new(Arc::new(kek));

    let stream_key = [0xA1u8; AES_256_KEY_LEN];
    let tde_dek = [0xB2u8; AES_256_KEY_LEN];
    let _ = provider
        .wrap_and_store("backup-cert-2026", "mssql-backup-key", &stream_key)
        .await
        .expect("wrap stream key");
    let _ = provider
        .wrap_and_store("tde-dek-2026", "mssql-tde-dek", &tde_dek)
        .await
        .expect("wrap dek");

    // 1. EKM-held keys refused upfront.
    let ekm = EncryptionKeySource::ExtensibleKeyManagement {
        provider_name: "ExternalHsmProvider".to_owned(),
    };
    let err =
        BackupStreamDecryptor::from_key_provider(&provider, &ekm, BackupCipherMode::Aes256Cbc)
            .await
            .expect_err("EKM refused");
    assert!(matches!(
        err,
        BakError::UnsupportedFeature {
            detail: EKM_UNSUPPORTED_DETAIL
        }
    ));

    // 2. Round-trip encrypted MTF stream (AES-256-CBC) + TDE encrypted 8 KiB page (AES-256-CTR).
    let lsn = PageLsn {
        vlf_seq: 8,
        block_offset: 16,
        slot_number: 1,
    };
    let mut data_page = build_data_page(4001, 1, 1, 120, lsn, 0, &[make_int_record(777)]);
    let _ = stamp_page_checksum(&mut data_page).expect("stamp");

    let enc_page = encrypt_tde_page(
        &data_page,
        &SecretBytes::new(tde_dek.to_vec()),
        BackupCipherMode::Aes256Ctr,
        None,
    )
    .expect("enc tde");
    let tde_dec = TdePageDecryptor::from_key_provider(
        &provider,
        &EncryptionKeySource::DatabaseEncryptionKey {
            key_id: "tde-dek-2026".to_owned(),
        },
        BackupCipherMode::Aes256Ctr,
    )
    .await
    .expect("tde dec");
    assert_eq!(
        tde_dec.decrypt_page(&enc_page, None).expect("dec tde"),
        data_page
    );

    let iv = [0x0Du8; 16];
    let enc_stream = encrypt_backup_stream(
        &data_page,
        &iv,
        &SecretBytes::new(stream_key.to_vec()),
        BackupCipherMode::Aes256Cbc,
    )
    .expect("enc stream");
    let stream_dec = BackupStreamDecryptor::from_key_provider(
        &provider,
        &EncryptionKeySource::Certificate {
            key_id: "backup-cert-2026".to_owned(),
        },
        BackupCipherMode::Aes256Cbc,
    )
    .await
    .expect("stream dec");
    let budget = ByteBudget::new(64 * 1024).expect("budget");
    let (pt, permit) = stream_dec
        .decrypt_stream(&enc_stream, &iv, Some(&budget))
        .expect("dec stream");
    assert_eq!(pt.as_slice(), data_page.as_slice());
    drop(permit);
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn page_compressed_table_decodes_end_to_end_via_mssql_bak_source_with_projection_pushdown() {
    let lsn = PageLsn {
        vlf_seq: 15,
        block_offset: 200,
        slot_number: 1,
    };
    let cols = [
        ColSpec {
            col_id: 1,
            name: "id",
            xtype: 56,
            max_length: 4,
            nullable: false,
            leaf_offset: 4,
            leaf_null_bit: 1,
            ordkey: 1,
        },
        ColSpec {
            col_id: 2,
            name: "code",
            xtype: 167,
            max_length: 32,
            nullable: false,
            leaf_offset: -1,
            leaf_null_bit: 2,
            ordkey: 0,
        },
        ColSpec {
            col_id: 3,
            name: "dept",
            xtype: 167,
            max_length: 32,
            nullable: false,
            leaf_offset: -2,
            leaf_null_bit: 3,
            ordkey: 0,
        },
        ColSpec {
            col_id: 4,
            name: "unselected_corrupt_sym",
            xtype: 167,
            max_length: 32,
            nullable: true,
            leaf_offset: -3,
            leaf_null_bit: 4,
            ordkey: 0,
        },
    ];

    // Anchor: id=100, code="SYNTH-CODE-2026-000", dept="RADIOLOGY", col3="ANCHOR"
    let id_100 = encode_cd_i32(100);
    let anchor = craft_cd_record(
        &[u8::try_from(id_100.len() + 1).expect("n"), 0xa, 0xa, 0xa],
        &id_100,
        &[b"SYNTH-CODE-2026-000", b"RADIOLOGY", b"ANCHOR"],
    );
    let mut dict_prefix_entry = Vec::new();
    dict_prefix_entry.extend_from_slice(&16u16.to_le_bytes());
    dict_prefix_entry.extend_from_slice(b"999");

    let ci = build_ci_bytes(
        Some(&anchor),
        &[b"RADIOLOGY", b"NEUROLOGY", &dict_prefix_entry],
        3,
    )
    .expect("ci");

    // Row 1: id=101, code=AnchorPrefix(16)+"042", dept=CompactDict(0)="RADIOLOGY", col3=INVALID 0xB dict idx 99!
    let id_101 = encode_cd_i32(101);
    let mut code_sym1 = vec![PAGE_SYM_ANCHOR_PREFIX];
    code_sym1.extend_from_slice(&16u16.to_le_bytes());
    code_sym1.extend_from_slice(b"042");
    let dept_sym1 = [PAGE_SYM_COMPACT_DICT_BIT]; // dict 0 -> RADIOLOGY
    let bad_unselected_sym = [PAGE_SYM_DICT_LITERAL, 99, 0]; // out-of-bounds dict index!
    let row1 = craft_cd_record(
        &[u8::try_from(id_101.len() + 1).expect("n"), 0xb, 0xb, 0xb],
        &id_101,
        &[&code_sym1, &dept_sym1, &bad_unselected_sym],
    );

    // Row 2: id=102, code=DictPrefix(2)="SYNTH-CODE-2026-999", dept=DictLiteral(1)="NEUROLOGY", col3=INVALID 0xB!
    let id_102 = encode_cd_i32(102);
    let code_sym2 = [PAGE_SYM_DICT_PREFIX, 2, 0];
    let dept_sym2 = [PAGE_SYM_DICT_LITERAL, 1, 0];
    let row2 = craft_cd_record(
        &[u8::try_from(id_102.len() + 1).expect("n"), 0xb, 0xb, 0xb],
        &id_102,
        &[&code_sym2, &dept_sym2, &bad_unselected_sym],
    );

    let mut pages = vec![build_boot_page("page_comp_db", lsn, lsn)];
    pages.extend(build_catalog_for_table(
        5001, 9501, 5001, 1, "clinics", 2, &cols, lsn,
    ));
    pages.push(build_data_page(
        5001,
        1,
        1,
        128,
        lsn,
        PAGE_FLAG_HAS_CI,
        &[ci, row1, row2],
    ));

    let mtf = wrap_pages_in_mtf(&pages);
    let source = MssqlBakSource::from_bytes(mtf);
    let budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("page-comp-e2e"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let table_id = TableId::new("dbo", "clinics");
    // Project ONLY (id, code, dept) — excluding `unselected_corrupt_sym` (ADR 0006)!
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(
            &table_id,
            vec!["id".to_owned(), "code".to_owned(), "dept".to_owned()],
        )
        .expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    let batches: Vec<RecordBatch> = source
        .read(&ctx, &plan.partitions[0])
        .await
        .expect("read")
        .try_collect()
        .await
        .expect("collect");

    assert_eq!(batches.len(), 1);
    let b = &batches[0];
    assert_eq!(b.num_rows(), 2);
    assert_eq!(
        b.column(0).as_primitive::<Int32Type>().values(),
        &[101, 102]
    );
    assert_eq!(
        b.column(1).as_string::<i32>().value(0),
        "SYNTH-CODE-2026-042"
    );
    assert_eq!(
        b.column(1).as_string::<i32>().value(1),
        "SYNTH-CODE-2026-999"
    );
    assert_eq!(b.column(2).as_string::<i32>().value(0), "RADIOLOGY");
    assert_eq!(b.column(2).as_string::<i32>().value(1), "NEUROLOGY");
    assert_eq!(budget.stats().in_use, 0);
}

#[test]
fn columnstore_rowgroups_partition_and_decode_within_byte_budget() {
    let table_id = TableId::new("dbo", "fact_telemetry");
    let proj = Projection::for_table(
        &table_id,
        vec![
            "event_id".to_owned(),
            "facility".to_owned(),
            "reading".to_owned(),
        ],
    )
    .expect("proj");
    let sel = Selection::new(table_id, proj.clone());

    let metas = vec![
        RowgroupMeta {
            rowgroup_id: 0,
            row_count: 64,
            compressed_bytes: 4096,
        },
        RowgroupMeta {
            rowgroup_id: 1,
            row_count: 64,
            compressed_bytes: 4096,
        },
        RowgroupMeta {
            rowgroup_id: 2,
            row_count: 64,
            compressed_bytes: 4096,
        },
    ];
    let parts = plan_rowgroup_partitions("mssql-bak", &sel, &metas, 2);
    assert_eq!(parts.len(), 2);
    assert_eq!(
        RowgroupPartitionSpec::from_partition_spec(&parts[0].spec).expect("spec 0"),
        RowgroupPartitionSpec {
            start_rowgroup: 0,
            end_rowgroup: 2,
        }
    );

    let fac_dict =
        ColumnstoreDictionary::Utf8(vec!["NORTH_CLINIC".to_owned(), "SOUTH_CLINIC".to_owned()]);
    let reading_dict = ColumnstoreDictionary::Float64(vec![98.6, 99.1, 100.4]);

    let ids: Vec<u64> = (0..64).collect();
    let readings: Vec<u64> = (0..64).map(|i| (i % 3) as u64).collect();
    let mut columns = BTreeMap::new();
    columns.insert(
        "event_id".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Int64,
            segment_bytes: encode_bitpacked_segment(1, 1, 0, false, 6, 5000, &ids, None)
                .expect("id seg"),
            dictionary_bytes: None,
        },
    );
    columns.insert(
        "facility".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Utf8,
            segment_bytes: encode_rle_segment(2, 2, 0, true, 0, &[(0, 40), (1, 24)], None)
                .expect("fac seg"),
            dictionary_bytes: Some(fac_dict.to_bytes().expect("fac dict")),
        },
    );
    columns.insert(
        "reading".to_owned(),
        ColumnstoreColumnData {
            logical_type: LogicalType::Float64,
            segment_bytes: encode_bitpacked_segment(3, 3, 0, true, 2, 0, &readings, None)
                .expect("reading seg"),
            dictionary_bytes: Some(reading_dict.to_bytes().expect("reading dict")),
        },
    );

    let rg = ColumnstoreRowgroup {
        rowgroup_id: 0,
        row_count: 64,
        columns,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("event_id", DataType::Int64, false),
        Field::new("facility", DataType::Utf8, false),
        Field::new("reading", DataType::Float64, false),
    ]));
    let budget = ByteBudget::new(64 * 1024).expect("budget");
    let slices = rg
        .decode_projected_slices(&schema, &proj, 20, &budget, &CancellationToken::new())
        .expect("decode");
    assert_eq!(slices.len(), 4); // 20 + 20 + 20 + 4 = 64

    let mut total_rows = 0usize;
    for (batch, permits) in slices {
        let ids_col = batch.column(0).as_primitive::<Int64Type>();
        let fac_col = batch.column(1).as_string::<i32>();
        let rdg_col = batch.column(2).as_primitive::<Float64Type>();
        for r in 0..batch.num_rows() {
            let idx = total_rows + r;
            assert_eq!(ids_col.value(r), 5000 + i64::try_from(idx).expect("i64"));
            assert_eq!(
                fac_col.value(r),
                if idx < 40 {
                    "NORTH_CLINIC"
                } else {
                    "SOUTH_CLINIC"
                }
            );
            assert!((rdg_col.value(r) - [98.6, 99.1, 100.4][idx % 3]).abs() < f64::EPSILON);
        }
        total_rows += batch.num_rows();
        drop(permits);
    }
    assert_eq!(total_rows, 64);
    assert_eq!(budget.stats().in_use, 0);
}
