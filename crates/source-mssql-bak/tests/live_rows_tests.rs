//! Page and row layouts that SQL Server leaves in ordinary backups after normal use: pages stored
//! twice, freed and never-formatted pages, moved rows, columns added later, and off-row values.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

mod common;

use std::sync::Arc;

use arrow_array::cast::AsArray;
use arrow_array::types::Int32Type;
use arrow_array::{Array, RecordBatch};
use common::{
    build_boot_page, build_data_page, build_iam_page, build_pfs_page, make_int_record,
    make_sys_record, wrap_pages_in_mtf,
};
use futures::TryStreamExt;
use source_mssql_bak::lob::BLOB_FRAGMENT_HEADER_SIZE;
use source_mssql_bak::source::MssqlBakConfig;
use source_mssql_bak::{MssqlBakSource, PAGE_SIZE, PageLsn, SkippedColumnReason, discover_catalog};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Error, Projection, RunId, SampleRequest, Selection, Source, TableId,
};

const OBJECT_ID: i32 = 700;
const HOBT_ID: u64 = 7_000;
const LOB_OBJECT_ID: i32 = 701;
/// First data page, at the start of extent 13.
const DATA_PAGE: i32 = 104;
const DATA_EXTENT: usize = 13;
const LOB_PAGE: i32 = 120;
const LSN: PageLsn = PageLsn {
    vlf_seq: 5,
    block_offset: 100,
    slot_number: 1,
};

const BIT: u8 = 104;
const INT: u8 = 56;
const VARCHAR: u8 = 167;
const DATETIME2: u8 = 42;
const TEXT: u8 = 35;

#[derive(Clone, Copy)]
struct Col {
    id: i32,
    storage_id: i32,
    name: &'static str,
    xtype: u8,
    max_length: i16,
    scale: u8,
    nullable: bool,
    leaf_offset: i16,
    null_bit: u16,
    key: bool,
}

const ID: Col = Col {
    id: 1,
    storage_id: 1,
    name: "id",
    xtype: INT,
    max_length: 4,
    scale: 0,
    nullable: false,
    leaf_offset: 4,
    null_bit: 1,
    key: true,
};

const NOTE: Col = Col {
    id: 2,
    storage_id: 2,
    name: "note",
    xtype: VARCHAR,
    max_length: 50,
    nullable: true,
    leaf_offset: -1,
    null_bit: 2,
    key: false,
    ..ID
};

const NOTE_MAX: Col = Col {
    max_length: -1,
    ..NOTE
};

/// An `int` column stored after `ID`, added once rows already existed.
const ADDED: Col = Col {
    id: 2,
    storage_id: 2,
    name: "added",
    leaf_offset: 8,
    null_bit: 2,
    key: false,
    ..ID
};

fn table_id() -> TableId {
    TableId::new("dbo", "items")
}

fn auid(object_id: i32) -> u64 {
    u64::from(object_id.cast_unsigned()) << 16
}

fn sys_page(object_id: i32, index_id: u16, page_id: i32, records: &[Vec<u8>]) -> [u8; PAGE_SIZE] {
    build_data_page(object_id, index_id, 1, page_id, 0, LSN, records)
}

fn catalog_pages(cols: &[Col], rows: i64, compression_level: u8) -> Vec<[u8; PAGE_SIZE]> {
    let mut object = vec![0u8; 15];
    object[0..4].copy_from_slice(&OBJECT_ID.to_le_bytes());
    object[4..8].copy_from_slice(&1i32.to_le_bytes());
    object[13..15].copy_from_slice(b"U ");

    let mut rowset = vec![0u8; 36];
    rowset[0..8].copy_from_slice(&HOBT_ID.to_le_bytes());
    rowset[9..13].copy_from_slice(&OBJECT_ID.to_le_bytes());
    rowset[27..35].copy_from_slice(&rows.to_le_bytes());
    rowset[35] = compression_level;

    let alloc_unit = |object_id: i32, kind: u8| {
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&auid(object_id).to_le_bytes());
        au[8] = kind;
        au[9..17].copy_from_slice(&HOBT_ID.to_le_bytes());
        make_sys_record(0, &au, None)
    };

    let mut column_records = Vec::new();
    let mut storage_records = Vec::new();
    for col in cols {
        let mut c = vec![0u8; 27];
        c[0..4].copy_from_slice(&OBJECT_ID.to_le_bytes());
        c[6..10].copy_from_slice(&col.id.to_le_bytes());
        c[10] = col.xtype;
        c[15..17].copy_from_slice(&col.max_length.to_le_bytes());
        c[18] = col.scale;
        c[23..27].copy_from_slice(&u32::from(!col.nullable).to_le_bytes());
        column_records.push(make_sys_record(0, &c, Some(col.name)));

        let mut s = vec![0u8; 50];
        s[0..8].copy_from_slice(&HOBT_ID.to_le_bytes());
        s[8..12].copy_from_slice(&col.id.to_le_bytes());
        s[12..16].copy_from_slice(&col.storage_id.to_le_bytes());
        s[32..34].copy_from_slice(&u16::from(col.key).to_le_bytes());
        s[40..42].copy_from_slice(&col.leaf_offset.to_le_bytes());
        s[44..46].copy_from_slice(&col.null_bit.to_le_bytes());
        storage_records.push(make_sys_record(0, &s, None));
    }

    vec![
        sys_page(
            27,
            1,
            20,
            &[make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))],
        ),
        sys_page(34, 1, 21, &[make_sys_record(0, &object, Some("items"))]),
        sys_page(5, 0, 22, &[make_sys_record(0, &rowset, None)]),
        sys_page(
            7,
            0,
            23,
            &[alloc_unit(OBJECT_ID, 1), alloc_unit(LOB_OBJECT_ID, 2)],
        ),
        sys_page(41, 1, 24, &column_records),
        sys_page(3, 0, 25, &storage_records),
    ]
}

/// Record with a NULL bitmap over `null_flags` and the given variable-length entries.
fn record(status: u8, fixed: &[u8], null_flags: &[bool], vars: &[(&[u8], bool)]) -> Vec<u8> {
    let mut rec = vec![status | 0x10 | if vars.is_empty() { 0 } else { 0x20 }, 0];
    let fixed_len = u16::try_from(4 + fixed.len()).expect("fixed");
    rec.extend_from_slice(&fixed_len.to_le_bytes());
    rec.extend_from_slice(fixed);
    rec.extend_from_slice(&u16::try_from(null_flags.len()).expect("cols").to_le_bytes());
    for group in null_flags.chunks(8) {
        rec.push(
            group
                .iter()
                .enumerate()
                .fold(0, |byte, (i, &null)| byte | (u8::from(null) << i)),
        );
    }
    if !vars.is_empty() {
        rec.extend_from_slice(&u16::try_from(vars.len()).expect("vars").to_le_bytes());
        let mut end = rec.len() + vars.len() * 2;
        for &(bytes, complex) in vars {
            end += bytes.len();
            let flag = if complex { 0x8000 } else { 0 };
            rec.extend_from_slice(&(u16::try_from(end).expect("end") | flag).to_le_bytes());
        }
        for &(bytes, _) in vars {
            rec.extend_from_slice(bytes);
        }
    }
    rec
}

fn note_record(id: i32, value: &[u8], complex: bool) -> Vec<u8> {
    record(0, &id.to_le_bytes(), &[false, false], &[(value, complex)])
}

fn heap_page(page_id: i32, records: &[Vec<u8>]) -> [u8; PAGE_SIZE] {
    build_data_page(OBJECT_ID, 0, 1, page_id, 0, LSN, records)
}

/// `sys.sysseobjvalues` page holding one added-column default.
fn default_page(storage_id: i32, variant: &[u8]) -> [u8; PAGE_SIZE] {
    let mut fixed = vec![1u8];
    fixed.extend_from_slice(&HOBT_ID.to_le_bytes());
    fixed.extend_from_slice(&i64::from(storage_id).to_le_bytes());
    fixed.extend_from_slice(&0i32.to_le_bytes());
    sys_page(
        9,
        1,
        26,
        &[record(0, &fixed, &[false], &[(variant, false)])],
    )
}

/// LOB page with one fragment per `(blob_type, body)`.
fn lob_page(fragments: &[(u16, &[u8])]) -> [u8; PAGE_SIZE] {
    let records: Vec<Vec<u8>> = fragments
        .iter()
        .map(|&(blob_type, body)| {
            let len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body.len()).expect("len");
            let mut rec = vec![0x08, 0];
            rec.extend_from_slice(&len.to_le_bytes());
            rec.extend_from_slice(&0x1_0000u64.to_le_bytes());
            rec.extend_from_slice(&blob_type.to_le_bytes());
            rec.extend_from_slice(body);
            rec
        })
        .collect();
    let mut page = build_data_page(LOB_OBJECT_ID, 0, 1, LOB_PAGE, 0, LSN, &records);
    page[1] = 3; // TextMix
    page
}

/// 16-byte pointer that starts with the blob id instead of a type tag.
fn untagged_text_pointer(slot: u16) -> Vec<u8> {
    let mut ptr = 0x1_0000u64.to_le_bytes().to_vec();
    ptr.extend_from_slice(&LOB_PAGE.to_le_bytes());
    ptr.extend_from_slice(&1i16.to_le_bytes());
    ptr.extend_from_slice(&slot.to_le_bytes());
    ptr
}

fn backup(pages: &[[u8; PAGE_SIZE]]) -> MssqlBakSource {
    let mut all = vec![build_boot_page("live_rows", LSN, Some(LSN))];
    all.extend_from_slice(pages);
    MssqlBakSource::from_bytes(wrap_pages_in_mtf(&all, 4096))
}

fn ctx() -> Ctx {
    Ctx::new(
        RunId::new("live-rows"),
        Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget")),
        CancellationToken::new(),
    )
}

async fn sample(source: &MssqlBakSource, cols: &[Col]) -> Result<Vec<RecordBatch>, Error> {
    let names = cols.iter().map(|c| c.name.to_owned()).collect();
    let req = SampleRequest {
        table: table_id(),
        projection: Projection::for_table(&table_id(), names).expect("projection"),
        max_rows: 100,
    };
    source.sample(&ctx(), req).await?.try_collect().await
}

async fn read(source: &MssqlBakSource, cols: &[Col]) -> Result<Vec<RecordBatch>, Error> {
    let names = cols.iter().map(|c| c.name.to_owned()).collect();
    let projection = Projection::for_table(&table_id(), names).expect("projection");
    let ctx = ctx();
    let plan = source
        .plan(&ctx, &Selection::new(table_id(), projection))
        .await?;
    let mut batches = Vec::new();
    for part in &plan.partitions {
        let part: Vec<RecordBatch> = source.read(&ctx, part).await?.try_collect().await?;
        batches.extend(part);
    }
    Ok(batches)
}

fn ints(batches: &[RecordBatch], col: usize) -> Vec<Option<i32>> {
    batches
        .iter()
        .flat_map(|b| b.column(col).as_primitive::<Int32Type>().iter())
        .collect()
}

fn texts(batches: &[RecordBatch], col: usize) -> Vec<Option<String>> {
    batches
        .iter()
        .flat_map(|b| b.column(col).as_string::<i32>().iter())
        .map(|v| v.map(str::to_owned))
        .collect()
}

/// Assert that sampling and a full read both return exactly these `id` values.
async fn assert_ids(source: &MssqlBakSource, expected: &[i32]) {
    let expected: Vec<Option<i32>> = expected.iter().copied().map(Some).collect();
    let sampled = sample(source, &[ID]).await.expect("sample");
    assert_eq!(ints(&sampled, 0), expected, "sample");
    let mut rows = ints(&read(source, &[ID]).await.expect("read"), 0);
    rows.sort_unstable();
    assert_eq!(rows, expected, "read");
}

#[tokio::test]
async fn pages_stored_twice_are_read_once_from_the_last_copy() {
    let catalog = catalog_pages(&[ID], 2, 0);
    let mut pages = vec![build_pfs_page(&[104])];
    pages.extend_from_slice(&catalog);
    pages.push(heap_page(
        DATA_PAGE,
        &[make_int_record(1), make_int_record(9)],
    ));
    pages.extend_from_slice(&catalog);
    pages.push(heap_page(
        DATA_PAGE,
        &[make_int_record(1), make_int_record(2)],
    ));
    let source = backup(&pages);

    let found = source.discover(&ctx()).await.expect("discover");
    assert_eq!(found.tables.len(), 1);
    assert_eq!(found.tables[0].columns.len(), 1);
    assert_eq!(found.tables[0].estimated_rows, Some(2));
    assert_ids(&source, &[1, 2]).await;
}

#[tokio::test]
async fn rows_on_freed_pages_and_extents_are_ignored() {
    // 105 is free in PFS; 112 belongs to extent 14, which the IAM page no longer lists.
    let mut pages = vec![
        build_pfs_page(&[104, 112]),
        build_iam_page(40, OBJECT_ID, 0, &[DATA_EXTENT]),
    ];
    pages.extend(catalog_pages(&[ID], 1, 0));
    pages.push(heap_page(DATA_PAGE, &[make_int_record(1)]));
    pages.push(heap_page(105, &[make_int_record(2)]));
    pages.push(heap_page(112, &[make_int_record(3)]));
    assert_ids(&backup(&pages), &[1]).await;
}

#[tokio::test]
async fn freed_catalog_pages_are_ignored() {
    let mut pages = vec![build_pfs_page(&[104])];
    pages.extend(catalog_pages(&[ID], 1, 0));
    // Leftover page of a dropped object, above the range the fixture marks as allocated.
    let mut object = vec![0u8; 15];
    object[0..4].copy_from_slice(&OBJECT_ID.to_le_bytes());
    object[4..8].copy_from_slice(&1i32.to_le_bytes());
    object[13..15].copy_from_slice(b"U ");
    pages.push(sys_page(
        34,
        1,
        130,
        &[make_sys_record(0, &object, Some("dropped"))],
    ));
    let found = backup(&pages).discover(&ctx()).await.expect("discover");
    let names: Vec<_> = found.tables.iter().map(|t| t.id.clone()).collect();
    assert_eq!(names, [table_id()]);
}

#[tokio::test]
async fn never_formatted_pages_are_skipped_only_when_free() {
    let build = |allocated: &[usize]| {
        let mut pages = vec![build_pfs_page(allocated)];
        pages.extend(catalog_pages(&[ID], 1, 0));
        pages.push(heap_page(DATA_PAGE, &[make_int_record(1)]));
        pages.push([0xA5; PAGE_SIZE]);
        backup(&pages)
    };
    assert_ids(&build(&[104]), &[1]).await;
    assert!(
        build(&[104, 105]).discover(&ctx()).await.is_err(),
        "an allocated page without a valid header is corruption"
    );
}

#[tokio::test]
async fn columns_use_the_layout_of_their_table_column_id() {
    // Storage ids are swapped, as they can be after the clustered key changed.
    let id = Col {
        storage_id: 2,
        ..ID
    };
    let other = Col {
        storage_id: 1,
        name: "other",
        ..ADDED
    };
    let mut pages = vec![build_pfs_page(&[104])];
    pages.extend(catalog_pages(&[id, other], 1, 0));
    let fixed = [10i32.to_le_bytes(), 20i32.to_le_bytes()].concat();
    pages.push(heap_page(
        DATA_PAGE,
        &[record(0, &fixed, &[false, false], &[])],
    ));
    let rows = sample(&backup(&pages), &[id, other]).await.expect("sample");
    assert_eq!(ints(&rows, 0), [Some(10)]);
    assert_eq!(ints(&rows, 1), [Some(20)]);
}

#[tokio::test]
async fn moved_rows_are_read_once_without_their_back_pointer() {
    let mut stub = vec![0x04];
    stub.extend_from_slice(&105i32.to_le_bytes());
    stub.extend_from_slice(&1i16.to_le_bytes());
    stub.extend_from_slice(&0u16.to_le_bytes());

    let mut back_pointer = 1024u16.to_le_bytes().to_vec();
    back_pointer.extend_from_slice(&DATA_PAGE.to_le_bytes());
    back_pointer.extend_from_slice(&1i16.to_le_bytes());
    back_pointer.extend_from_slice(&0u16.to_le_bytes());
    // `note` is an omitted trailing empty value, so only the back-pointer is in the offset array.
    let moved = record(
        0x02,
        &7i32.to_le_bytes(),
        &[false, false],
        &[(&back_pointer, true)],
    );

    let mut pages = vec![build_pfs_page(&[104, 105])];
    pages.extend(catalog_pages(&[ID, NOTE], 1, 0));
    pages.push(heap_page(DATA_PAGE, &[stub]));
    pages.push(heap_page(105, &[moved]));
    let rows = sample(&backup(&pages), &[ID, NOTE]).await.expect("sample");
    assert_eq!(ints(&rows, 0), [Some(7)]);
    assert_eq!(texts(&rows, 1), [Some(String::new())]);
}

async fn sample_added(added: Col, default: Option<&[u8]>) -> Result<Vec<RecordBatch>, Error> {
    let mut pages = vec![build_pfs_page(&[104])];
    pages.extend(catalog_pages(&[ID, added], 1, 0));
    pages.extend(default.map(|v| default_page(added.storage_id, v)));
    // Written when `id` was the only column. The unused bitmap bits are set on purpose.
    let mut old_row = make_int_record(1);
    *old_row.last_mut().expect("bitmap") = 0xFE;
    pages.push(heap_page(DATA_PAGE, &[old_row]));
    sample(&backup(&pages), &[ID, added]).await
}

#[tokio::test]
async fn rows_older_than_a_column_report_its_recorded_default() {
    let int_default = [&[INT, 1][..], &42i32.to_le_bytes()].concat();
    let rows = sample_added(ADDED, Some(&int_default)).await.expect("int");
    assert_eq!(ints(&rows, 1), [Some(42)]);

    // The storage id is the join key.
    let renumbered = Col {
        storage_id: 9,
        ..ADDED
    };
    let rows = sample_added(renumbered, Some(&int_default))
        .await
        .expect("renumbered");
    assert_eq!(ints(&rows, 1), [Some(42)]);

    let text = Col {
        nullable: false,
        ..NOTE
    };
    let text_default = [&[VARCHAR, 1, 50, 0, 0xD0, 0, 0x34, 0][..], b"new"].concat();
    let rows = sample_added(text, Some(&text_default)).await.expect("text");
    assert_eq!(texts(&rows, 1), [Some("new".to_owned())]);

    let bit = Col {
        xtype: BIT,
        max_length: 1,
        ..ADDED
    };
    let rows = sample_added(bit, Some(&[BIT, 1, 1])).await.expect("bit");
    assert!(rows[0].column(1).as_boolean().value(0));

    let timestamp = Col {
        xtype: DATETIME2,
        max_length: 6,
        ..ADDED
    };
    let rows = sample_added(timestamp, Some(&[DATETIME2, 1, 0, 0, 0, 0, 0, 0, 0]))
        .await
        .expect("datetime2");
    assert!(rows[0].column(1).is_valid(0));
}

#[tokio::test]
async fn rows_older_than_a_column_without_a_usable_default_are_null_or_fail() {
    let nullable = Col {
        nullable: true,
        ..ADDED
    };
    let rows = sample_added(nullable, None).await.expect("nullable");
    assert_eq!(ints(&rows, 1), [None]);

    let missing = sample_added(ADDED, None).await.expect_err("no default");
    assert!(missing.to_string().contains("has no default"), "{missing}");

    // A default of another type must not be reinterpreted, nor turned into NULL.
    for col in [ADDED, nullable] {
        let err = sample_added(col, Some(&[BIT, 1, 1]))
            .await
            .expect_err("type mismatch");
        assert!(err.to_string().contains("unsupported encoding"), "{err}");
    }
}

#[tokio::test]
async fn small_and_null_off_row_values_are_decoded() {
    let mut small = b"\x05\0\0\0\0\0hello".to_vec();
    small.resize(70, 0xEE); // SQL Server pads small roots.
    let mut pages = vec![build_pfs_page(&[104, 120])];
    pages.extend(catalog_pages(&[ID, NOTE_MAX], 2, 0));
    pages.push(heap_page(
        DATA_PAGE,
        &[
            note_record(1, &untagged_text_pointer(0), true),
            note_record(2, &untagged_text_pointer(1), true),
        ],
    ));
    pages.push(lob_page(&[(0, &small), (8, &[0; 70])]));
    let source = backup(&pages);
    let expected = [Some("hello".to_owned()), None];
    let sampled = sample(&source, &[ID, NOTE_MAX]).await.expect("sample");
    assert_eq!(texts(&sampled, 1), expected);
    let read = read(&source, &[ID, NOTE_MAX]).await.expect("read");
    assert_eq!(texts(&read, 1), expected);
}

#[tokio::test]
async fn sample_leaves_out_rows_with_oversized_values_but_a_read_fails() {
    // In-row root whose only link declares a 100-byte value.
    let mut root = vec![0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    root.extend_from_slice(&100u32.to_le_bytes());
    root.extend_from_slice(&LOB_PAGE.to_le_bytes());
    root.extend_from_slice(&1i16.to_le_bytes());
    root.extend_from_slice(&0u16.to_le_bytes());
    let mut pages = vec![build_pfs_page(&[104, 120])];
    pages.extend(catalog_pages(&[ID, NOTE_MAX], 2, 0));
    pages.push(heap_page(
        DATA_PAGE,
        &[note_record(1, &root, true), note_record(2, b"ok", false)],
    ));
    pages.push(lob_page(&[(3, &[b'x'; 100])]));
    let source = backup(&pages).with_config(MssqlBakConfig {
        max_lob_bytes: 99,
        ..MssqlBakConfig::default()
    });
    let rows = sample(&source, &[ID, NOTE_MAX]).await.expect("sample");
    assert_eq!(ints(&rows, 0), [Some(2)]);
    assert!(read(&source, &[ID, NOTE_MAX]).await.is_err());
}

#[tokio::test]
async fn compressed_tables_give_an_empty_sample_and_refuse_reads() {
    for level in [1, 2, 3] {
        let mut pages = vec![build_pfs_page(&[104])];
        pages.extend(catalog_pages(&[ID], 1, level));
        pages.push(heap_page(DATA_PAGE, &[make_int_record(1)]));
        let source = backup(&pages);
        let found = source.discover(&ctx()).await.expect("discover");
        assert_eq!(found.tables.len(), 1);
        assert!(sample(&source, &[ID]).await.expect("sample").is_empty());
        let err = read(&source, &[ID]).await.expect_err("read");
        assert!(err.to_string().contains("compression"), "{err}");
    }
}

#[test]
fn columns_that_cannot_be_decoded_are_left_out_with_a_partial_key() {
    let body = Col {
        id: 2,
        storage_id: 2,
        name: "body",
        xtype: TEXT,
        max_length: 16,
        leaf_offset: -1,
        null_bit: 2,
        ..ID
    };
    let pages = catalog_pages(&[ID, body], 0, 0);
    let refs: Vec<&[u8]> = pages.iter().map(<[u8; PAGE_SIZE]>::as_slice).collect();
    let found = discover_catalog(&refs).expect("discover");
    let table = &found.catalog.tables[0];
    assert_eq!(table.columns.len(), 1);
    assert_eq!(table.columns[0].name, "id");
    assert!(table.primary_key.is_empty(), "a partial key is not a key");
    assert!(!table.columns[0].is_primary_key);
    assert_eq!(found.skipped_columns.len(), 1);
    assert_eq!(found.skipped_columns[0].name, "body");
    assert_eq!(
        found.skipped_columns[0].reason,
        SkippedColumnReason::UnsupportedType
    );
}
