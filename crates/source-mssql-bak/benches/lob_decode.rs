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

use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_schema::{DataType, Field, Schema};
use source_mssql_bak::arrow_builder::ProjectedBatchBuilder;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_IN_ROW_ROOT, COMPLEX_PTR_ROW_OVERFLOW,
    DEFAULT_MAX_LOB_BYTES, LOB_CHILD_LINK_SIZE, LobAddress, LobPageStore,
    ROW_OVERFLOW_POINTER_SIZE,
};
use source_mssql_bak::{PAGE_SIZE, PhysicalColumn, parse_record};
use unbak_core::ByteBudget;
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
    let body_len = 4 + links.len() * LOB_CHILD_LINK_SIZE;
    let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body_len).expect("len");
    let mut buf = Vec::with_capacity(usize::from(total_len));
    buf.push(0x08);
    buf.push(0x00);
    buf.extend_from_slice(&total_len.to_le_bytes());
    buf.extend_from_slice(&blob_id.to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes()); // Internal
    let cnt = u16::try_from(links.len()).expect("links");
    buf.extend_from_slice(&cnt.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes());
    for &(size, addr) in links {
        buf.extend_from_slice(&size.to_le_bytes());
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
}
