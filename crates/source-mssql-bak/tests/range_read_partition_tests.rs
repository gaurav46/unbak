//! Integration and regression tests verifying range-read partition I/O, bounded streaming chunk
//! windows, targeted LOB chunk reads, uncompressed `TAPE` page range reads, and tight `ByteBudget`
//! multi-worker determinism in [`MssqlBakSource`].

#![forbid(unsafe_code)]
#![allow(clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use arrow_array::RecordBatch;
use arrow_array::cast::AsArray;
use arrow_array::types::Int32Type;
use futures::TryStreamExt;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::page::{PAGE_SIZE, PageLsn};
use source_mssql_bak::reader::{BakReadAt, BakReader};
use source_mssql_bak::selective::PFS_FLAG_ALLOCATED;
use source_mssql_bak::source::{MssqlBakConfig, MssqlBakSource};
use source_mssql_bak::{BakContainer, chunks_overlapping_page};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, PartitionSpec, Projection, ReadMode, RunId, SampleRequest, Selection, Source,
    TableId,
};

/// Instrumented on-disk [`BakReadAt`] wrapper recording every `(offset, len)` range read and
/// cumulative bytes read from a real local file.
#[derive(Debug)]
struct CountingFileReader {
    inner: BakReader,
    bytes_read: AtomicU64,
    ranges: Mutex<Vec<(u64, usize)>>,
}

impl CountingFileReader {
    fn open(path: &Path) -> Self {
        Self {
            inner: BakReader::open_path(path).expect("open temp bak file"),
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
        RunId::new("range-read-test"),
        Arc::new(ByteBudget::new(budget_bytes).expect("budget")),
        CancellationToken::new(),
    )
}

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
    lsn: PageLsn,
    slots: &[Vec<u8>],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = 1; // Data
    page[3] = 0; // level 0
    page[6..8].copy_from_slice(&index_id.to_le_bytes());
    page[22..24].copy_from_slice(&u16::try_from(slots.len()).expect("u16").to_le_bytes());
    page[24..28].copy_from_slice(&obj_id.to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());
    page[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
    page[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
    page[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());

    let mut cursor = 96usize;
    for (idx, rec) in slots.iter().enumerate() {
        let slot_pos = PAGE_SIZE - 2 * (idx + 1);
        page[cursor..cursor + rec.len()].copy_from_slice(rec);
        page[slot_pos..slot_pos + 2]
            .copy_from_slice(&u16::try_from(cursor).expect("u16").to_le_bytes());
        cursor += rec.len();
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

fn wrap_mtf_in_mssqlbak_v2(mtf: &[u8]) -> Vec<u8> {
    assert_eq!(mtf.len() % 65536, 0);
    let mut bak = vec![0u8; 4096];
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    bak[12..16].copy_from_slice(&3u32.to_le_bytes());

    let mut index_entries: Vec<(u64, u64)> = Vec::new();
    for (idx, chunk) in mtf.as_chunks::<65536>().0.iter().enumerate() {
        let comp_off = u64::try_from(bak.len()).expect("u64");
        let uncomp_off = u64::try_from(idx * 65536).expect("u64");
        index_entries.push((uncomp_off, comp_off));
        let w0: u32 = 0x20 | (128u32 << 8);
        bak.extend_from_slice(&w0.to_le_bytes());
        bak.extend_from_slice(&[0u8; 24]);
        bak.extend_from_slice(chunk);
    }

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

struct SyntheticMultiChunkBackup {
    mtf: Vec<u8>,
    v2_bak: Vec<u8>,
    table_id: TableId,
    expected_rows: Vec<(i32, String)>,
    lob_payload: &'static str,
}

/// Build a synthetic backup with catalog pages, filler pages spanning ~20 chunks (1.3 MiB),
/// multiple user data pages (including pages that straddle 64 KiB chunk boundaries), and a distant
/// LOB page in a separate chunk.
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
    let lob_page_id = 400i32; // extent 50

    let p_owners = build_page_with_slots(
        27,
        1,
        1,
        20,
        lsn,
        &[make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))],
    );

    let mut obj = vec![0u8; 15];
    obj[0..4].copy_from_slice(&obj_id.to_le_bytes());
    obj[4..8].copy_from_slice(&1i32.to_le_bytes());
    obj[13..15].copy_from_slice(b"U ");
    let p_objs = build_page_with_slots(
        34,
        1,
        1,
        21,
        lsn,
        &[make_sys_record(0, &obj, Some("items"))],
    );

    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&4i64.to_le_bytes());
    let p_rs = build_page_with_slots(5, 0, 1, 22, lsn, &[make_sys_record(0, &rs, None)]);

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
    let p_cols = build_page_with_slots(
        41,
        1,
        1,
        24,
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
    let p_rscols = build_page_with_slots(3, 0, 1, 25, lsn, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]);

    let mut data_pages = Vec::with_capacity(num_data_pages);
    let mut allocated_pages = vec![usize::try_from(lob_page_id).expect("usize")];
    let mut data_extents = BTreeSet::new();
    let mut expected_rows = Vec::new();
    let mut next_id = 1i32;

    for idx in 0..num_data_pages {
        let pid = 48 + i32::try_from(idx).expect("i32");
        allocated_pages.push(usize::try_from(pid).expect("usize"));
        data_extents.insert(usize::try_from(pid / 8).expect("usize"));
        let mut slots = Vec::with_capacity(4);
        for _ in 0..4 {
            slots.push(make_row_with_lob(next_id, lob_page_id, lob_payload.len()));
            expected_rows.push((next_id, lob_payload.to_owned()));
            next_id += 1;
        }
        data_pages.push(build_page_with_slots(inrow_au_obj, 0, 1, pid, lsn, &slots));
    }

    let extents_vec: Vec<usize> = data_extents.into_iter().collect();
    let p_iam_inrow = build_iam_page(30, inrow_au_obj, 0, &extents_vec);
    let p_iam_lob = build_iam_page(31, lob_au_obj, 0, &[50]);
    let p_pfs = build_pfs_page(&allocated_pages);
    let p_boot = build_boot_page("range_db", lsn);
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

    let mtf = wrap_pages_in_mtf(&pages);
    let v2_bak = wrap_mtf_in_mssqlbak_v2(&mtf);

    SyntheticMultiChunkBackup {
        mtf,
        v2_bak,
        table_id: TableId::new("dbo", "items"),
        expected_rows,
        lob_payload,
    }
}

fn extract_ids(batches: &[RecordBatch]) -> Vec<i32> {
    let mut ids = Vec::new();
    for batch in batches {
        let col = batch.column(0).as_primitive::<Int32Type>();
        for i in 0..col.len() {
            ids.push(col.value(i));
        }
    }
    ids
}

fn extract_id_note_pairs(batches: &[RecordBatch]) -> Vec<(i32, String)> {
    let mut out = Vec::new();
    for batch in batches {
        let ids = batch.column(0).as_primitive::<Int32Type>();
        let notes = batch.column(1).as_string::<i32>();
        for i in 0..batch.num_rows() {
            out.push((ids.value(i), notes.value(i).to_owned()));
        }
    }
    out
}

#[tokio::test]
async fn selective_v2_reads_only_target_and_projected_lob_chunk_ranges_from_disk() {
    // 2 data pages after 70 leading filler pages (~chunk 10), LOB page after 40 trailing filler
    // pages (~chunk 15). Total ~20 chunks (~1.3 MiB).
    let backup = build_multi_chunk_backup(2, 70, 40);
    let tmp_path = std::env::temp_dir().join(format!(
        "unbak_selective_range_test_{}.bak",
        std::process::id()
    ));
    std::fs::write(&tmp_path, &backup.v2_bak).expect("write v2 bak");

    let container = BakContainer::parse(&backup.v2_bak).expect("parse container");
    assert!(container.chunks.len() >= 16);

    let counting = Arc::new(CountingFileReader::open(&tmp_path));
    let source = MssqlBakSource::from_reader(Arc::clone(&counting) as Arc<dyn BakReadAt>)
        .with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            ..MssqlBakConfig::default()
        });

    let ctx = make_ctx(8 * 1024 * 1024);

    // Case A: Fixed-length projection `["id"]` only — must read ONLY target data chunks, ZERO LOB chunks!
    let sel_id = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan_id = source.plan(&ctx, &sel_id).await.expect("plan");
    assert_eq!(plan_id.mode, ReadMode::Selective);
    assert_eq!(plan_id.partitions.len(), 1);
    let stats = source
        .selective_read_stats(&ctx, &plan_id.partitions[0])
        .await
        .expect("stats");
    assert!(stats.chunks_decompressed <= 2);

    counting.reset();
    let batches_id: Vec<RecordBatch> = source
        .read(&ctx, &plan_id.partitions[0])
        .await
        .expect("read")
        .try_collect()
        .await
        .expect("collect");

    let expected_ids: Vec<i32> = backup.expected_rows.iter().map(|(id, _)| *id).collect();
    assert_eq!(extract_ids(&batches_id), expected_ids);
    assert_eq!(
        counting.total_bytes_read(),
        stats.compressed_bytes_read,
        "Selective fixed-only read must read ONLY target_chunks bytes from disk"
    );
    assert!(
        counting.total_bytes_read() < u64::try_from(backup.v2_bak.len()).expect("u64") / 4,
        "Selective read must not read the full .bak file"
    );

    // Case B: Variable-length projection `["id", "note"]` — must read ONLY target_chunks + projected lob_chunks!
    let sel_both = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );
    let plan_both = source.plan(&ctx, &sel_both).await.expect("plan both");

    counting.reset();
    let batches_both: Vec<RecordBatch> = source
        .read(&ctx, &plan_both.partitions[0])
        .await
        .expect("read both")
        .try_collect()
        .await
        .expect("collect both");

    assert_eq!(extract_id_note_pairs(&batches_both), backup.expected_rows);
    let lob_and_data_bytes = counting.total_bytes_read();
    assert!(
        lob_and_data_bytes > stats.compressed_bytes_read,
        "Projecting variable-length LOB column must fetch targeted LOB chunk(s)"
    );
    assert!(
        lob_and_data_bytes < u64::try_from(backup.v2_bak.len()).expect("u64") / 3,
        "Selective read with LOB must still read only target + LOB chunks, not full file"
    );

    let _ = std::fs::remove_file(&tmp_path);
}

#[tokio::test]
async fn streaming_v2_reads_only_partition_chunks_plus_straddling_and_projected_lob() {
    // 48 data pages spanning ~6 chunks (starting after 16 filler pages), so multiple 8 KiB pages
    // straddle 64 KiB chunk boundaries, plus a distant LOB page in a later chunk.
    let backup = build_multi_chunk_backup(48, 16, 40);
    let tmp_path = std::env::temp_dir().join(format!(
        "unbak_streaming_range_test_{}.bak",
        std::process::id()
    ));
    std::fs::write(&tmp_path, &backup.v2_bak).expect("write v2 bak");

    let container = BakContainer::parse(&backup.v2_bak).expect("parse container");
    assert!(container.chunks.len() >= 14);
    let chunk_by_offset: BTreeMap<u64, usize> = container
        .chunks
        .iter()
        .map(|c| (u64::try_from(c.payload_offset).expect("u64"), c.index))
        .collect();

    let counting = Arc::new(CountingFileReader::open(&tmp_path));
    let source = MssqlBakSource::from_reader(Arc::clone(&counting) as Arc<dyn BakReadAt>)
        .with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Streaming),
            chunks_per_partition: 3,
            ..MssqlBakConfig::default()
        });

    let ctx = make_ctx(8 * 1024 * 1024);

    // 1. Fixed-length projection: ONLY chunks in [start_block..end_block) + at most 1 trailing
    //    boundary-straddling chunk (ZERO LOB chunks, ZERO chunk-0 reads on later partitions).
    let sel_id = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan_id = source.plan(&ctx, &sel_id).await.expect("plan streaming");
    assert_eq!(plan_id.mode, ReadMode::Streaming);
    assert!(plan_id.partitions.len() >= 4);

    let mut all_ids = Vec::new();
    for part in &plan_id.partitions {
        let PartitionSpec::Streaming {
            start_block,
            end_block,
            ..
        } = part.spec
        else {
            panic!("expected Streaming partition");
        };
        let s = usize::try_from(start_block).expect("usize");
        let e = usize::try_from(end_block).expect("usize");

        counting.reset();
        let batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read part")
            .try_collect()
            .await
            .expect("collect part");

        let ranges = counting.recorded_ranges();
        let allowed_max = e.min(container.chunks.len().saturating_sub(1));
        for &(off, len) in &ranges {
            let c_idx = *chunk_by_offset
                .get(&off)
                .expect("every read must target an exact chunk payload offset");
            assert_eq!(len, container.chunks[c_idx].payload_len);
            assert!(
                c_idx >= s && c_idx <= allowed_max,
                "partition [{s}..{e}) read out-of-range chunk {c_idx}"
            );
            if s > 0 {
                assert_ne!(c_idx, 0, "later partition must never re-read chunk 0");
            }
        }
        assert!(
            counting.total_bytes_read() < u64::try_from(backup.v2_bak.len()).expect("u64"),
            "streaming partition must never read the full .bak file"
        );
        all_ids.extend(extract_ids(&batches));
    }

    let expected_ids: Vec<i32> = backup.expected_rows.iter().map(|(id, _)| *id).collect();
    assert_eq!(
        all_ids, expected_ids,
        "streaming partitions must produce exact rows with zero duplicates/gaps across straddling pages"
    );

    // 2. Variable-length projection: ONLY chunks in [start_block..end_block) + straddling chunk +
    //    projected LOB chunk(s).
    let sel_both = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );
    let plan_both = source.plan(&ctx, &sel_both).await.expect("plan both");

    // Locate the LOB page chunk(s) to verify only they are added outside [s..=e].
    let mut lob_chunks = BTreeSet::new();
    // Find exact LOB page MTF offset by scanning backup.mtf for our LOB payload.
    let lob_pos = backup
        .mtf
        .windows(backup.lob_payload.len())
        .position(|w| w == backup.lob_payload.as_bytes())
        .expect("lob payload in mtf");
    let lob_page_mtf_off = u64::try_from(lob_pos.saturating_sub(110)).expect("u64");
    for c_idx in chunks_overlapping_page(&container, lob_page_mtf_off) {
        lob_chunks.insert(c_idx);
    }

    let mut all_pairs = Vec::new();
    for part in &plan_both.partitions {
        let PartitionSpec::Streaming {
            start_block,
            end_block,
            ..
        } = part.spec
        else {
            panic!("expected Streaming partition");
        };
        let s = usize::try_from(start_block).expect("usize");
        let e = usize::try_from(end_block).expect("usize");

        counting.reset();
        let batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read part both")
            .try_collect()
            .await
            .expect("collect part both");

        for &(off, _len) in &counting.recorded_ranges() {
            let c_idx = *chunk_by_offset
                .get(&off)
                .expect("every read must target an exact chunk payload offset");
            assert!(
                (c_idx >= s && c_idx <= e) || lob_chunks.contains(&c_idx),
                "partition [{s}..{e}) read unexpected chunk {c_idx} (lob_chunks={lob_chunks:?})"
            );
        }
        all_pairs.extend(extract_id_note_pairs(&batches));
    }

    assert_eq!(all_pairs, backup.expected_rows);

    let _ = std::fs::remove_file(&tmp_path);
}

#[tokio::test]
async fn uncompressed_tape_selective_and_bounded_sample_range_read_only_needed_pages() {
    let backup = build_multi_chunk_backup(2, 40, 30);
    let tmp_path =
        std::env::temp_dir().join(format!("unbak_tape_range_test_{}.bak", std::process::id()));
    std::fs::write(&tmp_path, &backup.mtf).expect("write uncompressed mtf");
    let file_len = u64::try_from(backup.mtf.len()).expect("u64");

    let counting = Arc::new(CountingFileReader::open(&tmp_path));
    let source = MssqlBakSource::from_reader(Arc::clone(&counting) as Arc<dyn BakReadAt>)
        .with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            ..MssqlBakConfig::default()
        });

    let ctx = make_ctx(8 * 1024 * 1024);

    // 1. Selective fixed-only on uncompressed TAPE -> reads ONLY the 2 target 8 KiB data pages!
    let sel_id = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan_id = source
        .plan(&ctx, &sel_id)
        .await
        .expect("plan tape selective");
    assert_eq!(plan_id.mode, ReadMode::Selective);

    counting.reset();
    let batches_id: Vec<RecordBatch> = source
        .read(&ctx, &plan_id.partitions[0])
        .await
        .expect("read tape selective")
        .try_collect()
        .await
        .expect("collect");

    let expected_ids: Vec<i32> = backup.expected_rows.iter().map(|(id, _)| *id).collect();
    assert_eq!(extract_ids(&batches_id), expected_ids);
    assert_eq!(
        counting.total_bytes_read(),
        2 * PAGE_SIZE as u64,
        "uncompressed TAPE selective fixed-only read must read ONLY the 2 targeted 8 KiB pages"
    );

    // 2. Selective with projected LOB column -> reads ONLY 2 data pages + 1 LOB page = 3 * 8 KiB!
    let sel_both = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );
    let plan_both = source.plan(&ctx, &sel_both).await.expect("plan tape both");

    counting.reset();
    let batches_both: Vec<RecordBatch> = source
        .read(&ctx, &plan_both.partitions[0])
        .await
        .expect("read tape both")
        .try_collect()
        .await
        .expect("collect both");

    assert_eq!(extract_id_note_pairs(&batches_both), backup.expected_rows);
    assert_eq!(
        counting.total_bytes_read(),
        3 * PAGE_SIZE as u64,
        "uncompressed TAPE selective with LOB must read ONLY 2 data pages + 1 LOB page"
    );

    // 3. Sample with max_rows = 2 under a tight read-window budget -> stops early before reading
    //    the tail of the file!
    let sample_ctx = make_ctx(64 * 1024);
    counting.reset();
    let sample_batches: Vec<RecordBatch> = source
        .sample(
            &sample_ctx,
            SampleRequest::new(
                backup.table_id.clone(),
                Projection::for_table(&backup.table_id, vec!["id".to_owned()]).expect("proj"),
                2,
            )
            .expect("sample req"),
        )
        .await
        .expect("sample")
        .try_collect()
        .await
        .expect("collect sample");

    let sampled_ids = extract_ids(&sample_batches);
    assert_eq!(sampled_ids, vec![1, 2]);
    assert!(
        counting.total_bytes_read() < file_len,
        "bounded sample must stop early instead of reading the entire file (read={}, file_len={file_len})",
        counting.total_bytes_read()
    );

    let _ = std::fs::remove_file(&tmp_path);
}

#[tokio::test]
async fn multi_partition_streaming_succeeds_under_tight_budget_below_file_size_with_multi_worker_determinism()
 {
    // ~2 MiB compressed/uncompressed backup (32 chunks of 64 KiB).
    let backup = build_multi_chunk_backup(80, 48, 80);
    let file_size = backup.v2_bak.len();
    assert!(file_size >= 1_500_000, "file_size={file_size}");

    let tmp_path = std::env::temp_dir().join(format!(
        "unbak_tight_budget_multi_worker_{}.bak",
        std::process::id()
    ));
    std::fs::write(&tmp_path, &backup.v2_bak).expect("write v2 bak");

    let source = Arc::new(
        MssqlBakSource::from_path(&tmp_path).with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Streaming),
            chunks_per_partition: 4,
            ..MssqlBakConfig::default()
        }),
    );

    // Initial catalog discovery & planning (out of scope for tight read budget).
    let plan_ctx = make_ctx(16 * 1024 * 1024);
    let sel = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );
    let plan = source.plan(&plan_ctx, &sel).await.expect("plan");
    assert_eq!(plan.mode, ReadMode::Streaming);
    assert!(plan.partitions.len() >= 6);

    // Per-worker ByteBudget strictly smaller than backup file size F alone (512 KiB < ~2 MiB)!
    let tight_budget_bytes = 512 * 1024;
    assert!(tight_budget_bytes < file_size);

    // 1-worker sequential execution under tight per-worker ByteBudget.
    let single_ctx = make_ctx(tight_budget_bytes);
    let mut single_rows = Vec::new();
    for part in &plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&single_ctx, part)
            .await
            .expect("single read")
            .try_collect()
            .await
            .expect("single collect");
        single_rows.extend(extract_id_note_pairs(&batches));
    }
    assert_eq!(single_ctx.budget().stats().in_use, 0);
    assert!(
        single_ctx.budget().stats().peak_in_use <= tight_budget_bytes,
        "peak_in_use exceeded tight budget"
    );
    assert_eq!(single_rows, backup.expected_rows);

    // 4-worker concurrent execution, each with its own 512 KiB ByteBudget.
    let mut join_set = JoinSet::new();
    for (idx, part) in plan.partitions.iter().cloned().enumerate() {
        let src = Arc::clone(&source);
        join_set.spawn(async move {
            let w_ctx = make_ctx(tight_budget_bytes);
            let batches: Vec<RecordBatch> = src
                .read(&w_ctx, &part)
                .await
                .expect("worker read")
                .try_collect()
                .await
                .expect("worker collect");
            assert_eq!(w_ctx.budget().stats().in_use, 0);
            assert!(w_ctx.budget().stats().peak_in_use <= tight_budget_bytes);
            (idx, extract_id_note_pairs(&batches))
        });
    }

    let mut per_part: BTreeMap<usize, Vec<(i32, String)>> = BTreeMap::new();
    while let Some(res) = join_set.join_next().await {
        let (idx, rows) = res.expect("join worker");
        per_part.insert(idx, rows);
    }
    let multi_rows: Vec<(i32, String)> = per_part.into_values().flatten().collect();
    assert_eq!(
        multi_rows, single_rows,
        "4-worker concurrent extraction must match 1-worker output byte-for-byte"
    );

    let _ = std::fs::remove_file(&tmp_path);
}

#[tokio::test]
#[ignore = "release-mode multi-partition benchmark comparison"]
async fn bench_multi_partition_range_read_vs_full_read() {
    use source_mssql_bak::container::decompress_mssqlbak_v2_budgeted;
    use source_mssql_bak::source::decode_projected_from_mtf;
    use source_mssql_bak::{discover_catalog, extract_mqda_pages};
    use std::time::Instant;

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

    // Baseline simulation (previous behavior): full-file read + parse + full decompress + scan per partition.
    let before_budget = Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget"));
    let cancel = CancellationToken::new();
    let before_start = Instant::now();
    let mut before_bytes_read = 0u64;
    for _ in 0..num_parts {
        let raw = std::fs::read(&tmp_path).expect("full read");
        before_bytes_read += u64::try_from(raw.len()).expect("u64");
        let raw_permit = before_budget.acquire(raw.len()).await.expect("permit");
        let _c = BakContainer::parse(&raw).expect("parse");
        let (mtf, mtf_permit) =
            decompress_mssqlbak_v2_budgeted(&raw, 64 * 1024 * 1024, &before_budget, &cancel)
                .await
                .expect("decompress");
        drop(raw);
        drop(raw_permit);
        let pages = extract_mqda_pages(&mtf).expect("pages");
        let disc = discover_catalog(&pages).expect("disc");
        let _batches = decode_projected_from_mtf(
            &mtf,
            &disc,
            &backup.table_id,
            &sel.projection,
            4 * 1024 * 1024,
            None,
            &cancel,
        )
        .expect("decode");
        drop(mtf);
        drop(mtf_permit);
    }
    let before_elapsed = before_start.elapsed();
    let before_peak = before_budget.stats().peak_in_use;

    // After (new range-read MssqlBakSource::read across all partitions).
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

    assert_eq!(after_rows, backup.expected_rows.len());
    println!(
        "MULTI-PARTITION STREAMING BENCH ({num_parts} partitions, file={file_size} B, rows={after_rows}):"
    );
    println!(
        "  BEFORE (full-file per part): bytes_read={before_bytes_read} B, time={before_elapsed:?}, peak_budget={before_peak} B"
    );
    println!(
        "  AFTER  (range-read)        : bytes_read={after_bytes_read} B, time={after_elapsed:?}, peak_budget={after_peak} B"
    );

    assert!(after_bytes_read < before_bytes_read / 4);
    assert!(after_peak < before_peak / 4);

    let _ = std::fs::remove_file(&tmp_path);
}

/// Wrap an MTF stream in an `MSSQLBAK` v2 container using real ZSTD-compressed `0x21` chunks
/// (algorithm = 4).
fn wrap_mtf_in_zstd_mssqlbak_v2(mtf: &[u8]) -> Vec<u8> {
    use ruzstd::encoding::{CompressionLevel, compress_to_vec};

    assert_eq!(mtf.len() % 65536, 0);
    let mut bak = vec![0u8; 4096];
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes()); // version 2
    bak[12..16].copy_from_slice(&4u32.to_le_bytes()); // CompressionAlgorithm::Zstd

    let mut index_entries: Vec<(u64, u64)> = Vec::new();
    for (idx, chunk) in mtf.as_chunks::<65536>().0.iter().enumerate() {
        let comp = compress_to_vec(chunk.as_slice(), CompressionLevel::Fastest);
        let comp_off = u64::try_from(bak.len()).expect("u64");
        let uncomp_off = u64::try_from(idx * 65536).expect("u64");
        index_entries.push((uncomp_off, comp_off));

        let comp_len_u32 = u32::try_from(comp.len()).expect("u32");
        if comp.len() < 65536 {
            // FLAG_COMPRESSED_CHUNK (0x21) | (128 sectors << 8) | (comp_len << 16)
            let w0: u32 = 0x21 | (128u32 << 8) | (comp_len_u32 << 16);
            bak.extend_from_slice(&w0.to_le_bytes());
            bak.extend_from_slice(&[0u8; 24]);
            bak.extend_from_slice(&comp);
        } else {
            let w0: u32 = 0x20 | (128u32 << 8);
            bak.extend_from_slice(&w0.to_le_bytes());
            bak.extend_from_slice(&[0u8; 24]);
            bak.extend_from_slice(chunk);
        }
    }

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

/// Fill unused slack bytes inside an 8 KiB data page (between records and the slot array) with
/// deterministic high-entropy bytes so ZSTD produces a large compressed `0x21` payload (~48 KiB
/// per 64 KiB chunk) without altering any SQL Server page header, record, or slot entry.
fn fill_page_slack_with_entropy(page: &mut [u8; PAGE_SIZE], seed: u64, fill_bytes: usize) {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15).wrapping_add(1);
    let start = 512usize;
    let end = (start + fill_bytes).min(PAGE_SIZE - 64);
    for b in &mut page[start..end] {
        // xorshift64*
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        let v = state.wrapping_mul(0x2545_F491_4F6C_DD1D);
        *b = u8::try_from((v >> 56) & 0xFF).expect("u8");
    }
}

#[tokio::test]
async fn compressed_0x21_streaming_v2_shrinks_window_for_scratch_and_straddling_under_tight_budget()
{
    use source_mssql_bak::container::ChunkKind;

    let mut backup = build_multi_chunk_backup(32, 16, 16);
    // Inject deterministic high-entropy bytes into the unused slack region of every data page so
    // each 64 KiB chunk compresses with ZSTD to ~40-52 KiB (real `0x21` compressed chunks).
    let mqda_marker = b"MQDA";
    let mqda_pos = backup
        .mtf
        .windows(4)
        .position(|w| w == mqda_marker)
        .expect("MQDA header");
    let pages_start = mqda_pos + 22 + 2;
    let num_pages = (backup.mtf.len() - pages_start) / PAGE_SIZE;
    for p_idx in 0..num_pages {
        let off = pages_start + p_idx * PAGE_SIZE;
        if backup.mtf[off + 1] == 1 {
            let mut page = [0u8; PAGE_SIZE];
            page.copy_from_slice(&backup.mtf[off..off + PAGE_SIZE]);
            // Fill ~5.5 KiB per 8 KiB page -> ~44 KiB incompressible per 64 KiB chunk.
            fill_page_slack_with_entropy(&mut page, u64::try_from(p_idx + 1).expect("u64"), 5600);
            backup.mtf[off..off + PAGE_SIZE].copy_from_slice(&page);
        }
    }

    let zstd_bak = wrap_mtf_in_zstd_mssqlbak_v2(&backup.mtf);
    let container = BakContainer::parse(&zstd_bak).expect("parse zstd container");
    let max_comp_payload = container
        .chunks
        .iter()
        .filter(|c| c.kind == ChunkKind::Compressed)
        .map(|c| c.payload_len)
        .max()
        .unwrap_or(0);
    assert!(
        max_comp_payload >= 32 * 1024,
        "expected large compressed 0x21 payloads (>= 32 KiB), got {max_comp_payload}"
    );

    let source = MssqlBakSource::from_bytes(zstd_bak).with_config(MssqlBakConfig {
        read_mode: Some(ReadMode::Streaming),
        chunks_per_partition: 4,
        ..MssqlBakConfig::default()
    });

    let plan_ctx = make_ctx(16 * 1024 * 1024);
    let sel_id = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&plan_ctx, &sel_id).await.expect("plan");
    assert_eq!(plan.mode, ReadMode::Streaming);

    // Budget = 256 KiB:
    // - `window_target = 128 KiB` initially packs 2 chunks (128 KiB).
    // - Adding 1 trailing straddling chunk (64 KiB) + compressed `scratch_bytes` (~48 KiB + 64 KiB
    //   = ~112 KiB) totals ~304 KiB > 256 KiB!
    // - Shrinking `w_end` down to 1 chunk (64 KiB + 64 KiB straddling + ~112 KiB scratch = ~240 KiB
    //   <= 256 KiB) must succeed without spurious `BudgetExceeded`.
    let tight_budget = 256 * 1024;
    let tight_ctx = make_ctx(tight_budget);
    let mut got_ids = Vec::new();
    for part in &plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&tight_ctx, part)
            .await
            .expect("read compressed partition under tight budget")
            .try_collect()
            .await
            .expect("collect compressed partition under tight budget");
        got_ids.extend(extract_ids(&batches));
    }

    let expected_ids: Vec<i32> = backup.expected_rows.iter().map(|(id, _)| *id).collect();
    assert_eq!(got_ids, expected_ids);
    assert_eq!(tight_ctx.budget().stats().in_use, 0);
    assert!(tight_ctx.budget().stats().peak_in_use <= tight_budget);
}

#[tokio::test]
async fn shared_budget_multi_partition_with_lobs_waits_cooperatively_without_deadlock_or_spurious_budget_exceeded()
 {
    use std::time::Duration;

    // Backup with 24 data pages across multiple partitions and a LOB page in a separate chunk.
    let backup = build_multi_chunk_backup(24, 16, 24);
    let source_streaming = Arc::new(
        MssqlBakSource::from_bytes(backup.v2_bak.clone()).with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Streaming),
            chunks_per_partition: 2,
            ..MssqlBakConfig::default()
        }),
    );

    let plan_ctx = make_ctx(16 * 1024 * 1024);
    let sel_both = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );
    let plan = source_streaming
        .plan(&plan_ctx, &sel_both)
        .await
        .expect("plan streaming");
    assert!(plan.partitions.len() >= 4);

    // 1. Streaming v2 with LOBs on ONE shared tight ByteBudget (256 KiB):
    //    Each partition needs 64 KiB LOB + 128 KiB window (+ 64 KiB scratch = 256 KiB peak).
    //    Running all partitions concurrently on ONE shared 256 KiB ByteBudget would either fail
    //    spuriously with `BudgetExceeded` (from `try_acquire`) or deadlock permanently (from
    //    holding `lob_held` while waiting for window/batch permits).
    let shared_ctx = make_ctx(256 * 1024);
    let watchdog_cancel = shared_ctx.cancel().clone();
    let watchdog_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let watchdog_done_clone = Arc::clone(&watchdog_done);
    std::thread::spawn(move || {
        for _ in 0..100 {
            if watchdog_done_clone.load(Ordering::Acquire) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        watchdog_cancel.cancel();
    });

    let streaming_rows = {
        let mut join_set = JoinSet::new();
        for (idx, part) in plan.partitions.iter().cloned().enumerate() {
            let src = Arc::clone(&source_streaming);
            let ctx = shared_ctx.clone();
            join_set.spawn(async move {
                let batches: Vec<RecordBatch> = src
                    .read(&ctx, &part)
                    .await
                    .expect("shared streaming read")
                    .try_collect()
                    .await
                    .expect("shared streaming collect");
                (idx, extract_id_note_pairs(&batches))
            });
        }
        let mut per_part: BTreeMap<usize, Vec<(i32, String)>> = BTreeMap::new();
        while let Some(res) = join_set.join_next().await {
            let (idx, rows) = res.expect("join streaming worker");
            per_part.insert(idx, rows);
        }
        per_part.into_values().flatten().collect::<Vec<_>>()
    };
    watchdog_done.store(true, Ordering::Release);

    assert_eq!(streaming_rows, backup.expected_rows);
    assert_eq!(shared_ctx.budget().stats().in_use, 0);
    assert!(shared_ctx.budget().stats().peak_in_use <= 256 * 1024);

    // 2. Selective v2 with LOBs on ONE shared tight ByteBudget (256 KiB) across multiple
    //    concurrent selective partitions (`extents_per_selective_partition = 1`).
    let source_selective = Arc::new(
        MssqlBakSource::from_bytes(backup.v2_bak.clone()).with_config(MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            extents_per_selective_partition: 1,
            ..MssqlBakConfig::default()
        }),
    );
    let sel_plan = source_selective
        .plan(&plan_ctx, &sel_both)
        .await
        .expect("plan selective");
    assert!(sel_plan.partitions.len() >= 3);

    let shared_sel_ctx = make_ctx(256 * 1024);
    let sel_watchdog_cancel = shared_sel_ctx.cancel().clone();
    let sel_watchdog_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let sel_watchdog_done_clone = Arc::clone(&sel_watchdog_done);
    std::thread::spawn(move || {
        for _ in 0..100 {
            if sel_watchdog_done_clone.load(Ordering::Acquire) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        sel_watchdog_cancel.cancel();
    });

    let selective_rows = {
        let mut join_set = JoinSet::new();
        for (idx, part) in sel_plan.partitions.iter().cloned().enumerate() {
            let src = Arc::clone(&source_selective);
            let ctx = shared_sel_ctx.clone();
            join_set.spawn(async move {
                let batches: Vec<RecordBatch> = src
                    .read(&ctx, &part)
                    .await
                    .expect("shared selective read")
                    .try_collect()
                    .await
                    .expect("shared selective collect");
                (idx, extract_id_note_pairs(&batches))
            });
        }
        let mut per_part: BTreeMap<usize, Vec<(i32, String)>> = BTreeMap::new();
        while let Some(res) = join_set.join_next().await {
            let (idx, rows) = res.expect("join selective worker");
            per_part.insert(idx, rows);
        }
        per_part.into_values().flatten().collect::<Vec<_>>()
    };
    sel_watchdog_done.store(true, Ordering::Release);

    assert_eq!(selective_rows, backup.expected_rows);
    assert_eq!(shared_sel_ctx.budget().stats().in_use, 0);
    assert!(shared_sel_ctx.budget().stats().peak_in_use <= 256 * 1024);

    // 3. Uncompressed TAPE Selective with LOBs on ONE shared tight ByteBudget (24 KiB):
    //    Each partition needs 8 KiB LOB + 8 KiB page = 16 KiB (> 24 KiB / 2).
    let source_tape_sel = Arc::new(MssqlBakSource::from_bytes(backup.mtf.clone()).with_config(
        MssqlBakConfig {
            read_mode: Some(ReadMode::Selective),
            extents_per_selective_partition: 1,
            ..MssqlBakConfig::default()
        },
    ));
    let tape_plan = source_tape_sel
        .plan(&plan_ctx, &sel_both)
        .await
        .expect("plan tape selective");
    assert!(tape_plan.partitions.len() >= 3);

    let shared_tape_ctx = make_ctx(24 * 1024);
    let tape_watchdog_cancel = shared_tape_ctx.cancel().clone();
    let tape_watchdog_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let tape_watchdog_done_clone = Arc::clone(&tape_watchdog_done);
    std::thread::spawn(move || {
        for _ in 0..100 {
            if tape_watchdog_done_clone.load(Ordering::Acquire) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        tape_watchdog_cancel.cancel();
    });

    let tape_rows = {
        let mut join_set = JoinSet::new();
        for (idx, part) in tape_plan.partitions.iter().cloned().enumerate() {
            let src = Arc::clone(&source_tape_sel);
            let ctx = shared_tape_ctx.clone();
            join_set.spawn(async move {
                let batches: Vec<RecordBatch> = src
                    .read(&ctx, &part)
                    .await
                    .expect("shared tape selective read")
                    .try_collect()
                    .await
                    .expect("shared tape selective collect");
                (idx, extract_id_note_pairs(&batches))
            });
        }
        let mut per_part: BTreeMap<usize, Vec<(i32, String)>> = BTreeMap::new();
        while let Some(res) = join_set.join_next().await {
            let (idx, rows) = res.expect("join tape selective worker");
            per_part.insert(idx, rows);
        }
        per_part.into_values().flatten().collect::<Vec<_>>()
    };
    tape_watchdog_done.store(true, Ordering::Release);

    assert_eq!(tape_rows, backup.expected_rows);
    assert_eq!(shared_tape_ctx.budget().stats().in_use, 0);
    assert!(shared_tape_ctx.budget().stats().peak_in_use <= 24 * 1024);
}

#[tokio::test]
async fn partial_iam_lob_fallback_resolves_both_covered_and_uncovered_lob_aus() {
    let lsn = PageLsn {
        vlf_seq: 1,
        block_offset: 1,
        slot_number: 1,
    };
    let obj_id = 7002i32;
    let hobt_id = 72_057_594_055_000_002u64;
    let inrow_au_obj = 720i32;
    let lob_au1_obj = 721i32; // type 2 (LOB_DATA) - IAM covered
    let lob_au2_obj = 722i32; // type 3 (ROW_OVERFLOW_DATA) - NO IAM page!
    let inrow_auid = u64::from(u32::from_ne_bytes(inrow_au_obj.to_ne_bytes())) << 16;
    let lob_au1_id = u64::from(u32::from_ne_bytes(lob_au1_obj.to_ne_bytes())) << 16;
    let lob_au2_id = u64::from(u32::from_ne_bytes(lob_au2_obj.to_ne_bytes())) << 16;

    let lob1_page_id = 400i32; // extent 50 (IAM covered)
    let lob2_page_id = 408i32; // extent 51 (NO IAM coverage)
    let payload1 = "iam-covered-lob-au";
    let payload2 = "uncovered-row-overflow-au";

    let p_owners = build_page_with_slots(
        27,
        1,
        1,
        20,
        lsn,
        &[make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"))],
    );
    let mut obj = vec![0u8; 15];
    obj[0..4].copy_from_slice(&obj_id.to_le_bytes());
    obj[4..8].copy_from_slice(&1i32.to_le_bytes());
    obj[13..15].copy_from_slice(b"U ");
    let p_objs = build_page_with_slots(
        34,
        1,
        1,
        21,
        lsn,
        &[make_sys_record(0, &obj, Some("multi_lob"))],
    );
    let mut rs = vec![0u8; 35];
    rs[0..8].copy_from_slice(&hobt_id.to_le_bytes());
    rs[9..13].copy_from_slice(&obj_id.to_le_bytes());
    rs[13..17].copy_from_slice(&1i32.to_le_bytes());
    rs[27..35].copy_from_slice(&4i64.to_le_bytes());
    let p_rs = build_page_with_slots(5, 0, 1, 22, lsn, &[make_sys_record(0, &rs, None)]);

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
        lsn,
        &[
            make_au(inrow_auid, 1),
            make_au(lob_au1_id, 2),
            make_au(lob_au2_id, 3),
        ],
    );

    let make_col = |colid: i32, xtype: u8, max_len: i16, name: &str| {
        let mut c = vec![0u8; 27];
        c[0..4].copy_from_slice(&obj_id.to_le_bytes());
        c[6..10].copy_from_slice(&colid.to_le_bytes());
        c[10] = xtype;
        c[15..17].copy_from_slice(&max_len.to_le_bytes());
        make_sys_record(0, &c, Some(name))
    };
    let p_cols = build_page_with_slots(
        41,
        1,
        1,
        24,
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
    let p_rscols = build_page_with_slots(3, 0, 1, 25, lsn, &[make_rc(1, 4, 1), make_rc(2, -1, 2)]);

    let p_data = build_page_with_slots(
        inrow_au_obj,
        0,
        1,
        48,
        lsn,
        &[
            make_row_with_lob(1, lob1_page_id, payload1.len()),
            make_row_with_lob(2, lob2_page_id, payload2.len()),
        ],
    );
    let p_iam_inrow = build_iam_page(30, inrow_au_obj, 0, &[6]);
    // Only `lob_au1_obj` has an IAM page; `lob_au2_obj` intentionally has NO IAM page!
    let p_iam_lob1 = build_iam_page(31, lob_au1_obj, 0, &[50]);
    let p_pfs = build_pfs_page(&[48, 400, 408]);
    let p_boot = build_boot_page("partial_iam_db", lsn);
    let p_lob1 = build_lob_page(1, lob1_page_id, lob_au1_obj, payload1.as_bytes());
    let p_lob2 = build_lob_page(1, lob2_page_id, lob_au2_obj, payload2.as_bytes());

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
        p_iam_lob1,
        p_data,
    ];
    for _ in 0..16 {
        pages.push([0u8; PAGE_SIZE]);
    }
    pages.push(p_lob1);
    for _ in 0..16 {
        pages.push([0u8; PAGE_SIZE]);
    }
    pages.push(p_lob2);

    let mtf = wrap_pages_in_mtf(&pages);
    let v2_bak = wrap_mtf_in_mssqlbak_v2(&mtf);
    let table_id = TableId::new("dbo", "multi_lob");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned(), "note".to_owned()]).expect("proj"),
    );
    let expected = vec![(1, payload1.to_owned()), (2, payload2.to_owned())];
    let ctx = make_ctx(8 * 1024 * 1024);

    for read_mode in [ReadMode::Selective, ReadMode::Streaming] {
        let source = MssqlBakSource::from_bytes(v2_bak.clone()).with_config(MssqlBakConfig {
            read_mode: Some(read_mode),
            ..MssqlBakConfig::default()
        });
        let plan = source.plan(&ctx, &sel).await.expect("plan");
        let mut rows = Vec::new();
        for part in &plan.partitions {
            let batches: Vec<RecordBatch> = source
                .read(&ctx, part)
                .await
                .expect("read")
                .try_collect()
                .await
                .expect("collect");
            rows.extend(extract_id_note_pairs(&batches));
        }
        assert_eq!(
            rows, expected,
            "partial-IAM LOB fallback failed in {read_mode:?} mode"
        );
    }
}

#[tokio::test]
async fn hostile_selective_overflowing_start_extent_returns_error_instead_of_wrapping_to_zero() {
    let backup = build_multi_chunk_backup(2, 4, 4);
    let ctx = make_ctx(8 * 1024 * 1024);
    let sel = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let hostile_part = unbak_core::Partition::new(
        "mssql-bak",
        sel,
        PartitionSpec::Selective {
            file_id: 1,
            start_extent: u64::from(u32::MAX),
            end_extent: u64::MAX,
        },
        None,
    );

    for raw in [backup.v2_bak, backup.mtf] {
        let source = MssqlBakSource::from_bytes(raw);
        let res = source
            .read(&ctx, &hostile_part)
            .await
            .expect("read stream starts")
            .try_collect::<Vec<RecordBatch>>()
            .await;
        assert!(
            res.is_err(),
            "overflowing start_extent must fail instead of wrapping to page 0"
        );
    }
}

#[tokio::test]
async fn tight_budget_lob_reassembly_is_budgeted_without_spurious_decompression_bomb_and_batch_routes_to_blocking_send()
 {
    // Uncompressed TAPE backup with 1 data page + 1 LOB page (8 KiB) containing valid LOB payloads.
    let backup = build_multi_chunk_backup(1, 4, 2);
    let plan_ctx = make_ctx(8 * 1024 * 1024);
    let sel_both = Selection::new(
        backup.table_id.clone(),
        Projection::for_table(&backup.table_id, vec!["id".to_owned(), "note".to_owned()])
            .expect("proj"),
    );

    let source = MssqlBakSource::from_bytes(backup.mtf.clone()).with_config(MssqlBakConfig {
        read_mode: Some(ReadMode::Selective),
        target_batch_bytes: 32,
        channel_capacity: 2,
        ..MssqlBakConfig::default()
    });
    let plan = source.plan(&plan_ctx, &sel_both).await.expect("plan");

    // 1. Tight budget equal to `lob_bytes (8 KiB) + PAGE_SIZE (8 KiB) = 16 KiB` leaves 0 bytes
    //    of headroom for LOB reassembly. Must fail with `CoreError::BudgetExceeded` (never
    //    `BakError::DecompressionBomb` / `CoreError::InvalidInput`) because LOB reassembly is
    //    strictly accounted in `ByteBudget` without clamping `max_lob_bytes`.
    let zero_headroom_ctx = make_ctx(2 * PAGE_SIZE);
    let err = source
        .read(&zero_headroom_ctx, &plan.partitions[0])
        .await
        .expect("read stream starts")
        .try_collect::<Vec<RecordBatch>>()
        .await
        .expect_err("0 headroom for LOB reassembly must fail with BudgetExceeded");
    assert!(
        matches!(err, unbak_core::Error::BudgetExceeded { .. }),
        "expected CoreError::BudgetExceeded (not DecompressionBomb), got {err:?}"
    );
    assert_eq!(zero_headroom_ctx.budget().stats().in_use, 0);

    // 2. Tight budget with `lob_bytes (8 KiB) + PAGE_SIZE (8 KiB) + 256 B` gives just enough
    //    headroom for the valid LOB payload (~80 B), while `batch_bytes > 256 B` (exceeding
    //    `budget.capacity() - held_by_self`) yet `batch_bytes <= budget.capacity()`.
    //    Must succeed cleanly by routing through `NeedBlockingSend` and dropping working permits!
    let tight_ok_budget = 2 * PAGE_SIZE + 256;
    let tight_ok_ctx = make_ctx(tight_ok_budget);
    let batches: Vec<RecordBatch> = source
        .read(&tight_ok_ctx, &plan.partitions[0])
        .await
        .expect("read starts")
        .try_collect()
        .await
        .expect("valid LOB + NeedBlockingSend batch must succeed under tight budget");
    assert_eq!(extract_id_note_pairs(&batches), backup.expected_rows);
    assert!(tight_ok_ctx.budget().stats().peak_in_use <= tight_ok_budget);
    assert_eq!(tight_ok_ctx.budget().stats().in_use, 0);
}
