//! Comprehensive unit & integration tests for `lob`, `selective`, `differential`, and `fuzzy`.
//!
//! Exercises complex LOB pointers (`0x01`/`0x02`/`0x04`/`0x05`), multi-level `Internal` /
//! `LargeRoot` / `SmallRoot` LOB trees, depth/node/size bomb caps, IAM/PFS/Selective chunk
//! decompression runs, DCM/Boot LSN differential overlay validation, and fuzzy-backup LOB AU
//! tracking.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used)]

use std::collections::BTreeMap;

use source_mssql_bak::catalog::{DiscoveredBackup, TablePhysicalLayout};
use source_mssql_bak::container::{
    BakContainer, ChunkKind, CompressedChunkDesc, CompressionAlgorithm, ContainerFormat,
    SeekIndexEntry,
};
use source_mssql_bak::differential::{
    BOOT_CHECKPT_LSN_OFFSET, BOOT_DIFF_BASE_LSN_OFFSET, DCM_FIRST_PAGE_ID, DiffMapIndex,
    DiffMapPage, DifferentialOverlay, parse_boot_lsn_info,
};
use source_mssql_bak::error::BakError;
use source_mssql_bak::fuzzy::measure_fuzzy_backup;
use source_mssql_bak::lob::{
    BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_IN_ROW_ROOT, COMPLEX_PTR_ROW_OVERFLOW, COMPLEX_PTR_TEXT,
    DEFAULT_MAX_LOB_BYTES, LOB_CHILD_LINK_SIZE, LobAddress, LobPageStore, MAX_LOB_CHAIN_NODES,
    MAX_LOB_TREE_DEPTH, ParsedComplexPointer, ROW_OVERFLOW_POINTER_SIZE, TEXT_POINTER_SIZE,
    parse_complex_pointer, parse_row_overflow_pointer,
};
use source_mssql_bak::page::{PAGE_SIZE, Page, PageLsn};
use source_mssql_bak::selective::{
    AllocationIndex, ExtentRange, IamPage, PageId, PageSet, PfsMap, PfsPage, SelectiveReadStats,
    chunks_overlapping_page, decompress_selected_chunks, locate_chunk_via_seek_index,
    slice_page_from_runs,
};
use unbak_core::{Catalog, TableId};

fn make_lob_page(
    file_id: i16,
    page_id: i32,
    page_type: u8,
    slots: &[(u16, &[u8])],
) -> [u8; PAGE_SIZE] {
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1;
    page[1] = page_type;
    page[22..24].copy_from_slice(&u16::try_from(slots.len()).expect("u16").to_le_bytes());
    page[32..36].copy_from_slice(&page_id.to_le_bytes());
    page[36..38].copy_from_slice(&file_id.to_le_bytes());

    let mut cursor = 96usize;
    for (slot_idx, &(blob_type, body)) in slots.iter().enumerate() {
        let slot_pos = PAGE_SIZE - (slot_idx + 1) * 2;
        page[slot_pos..slot_pos + 2]
            .copy_from_slice(&u16::try_from(cursor).expect("off").to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body.len()).expect("frag_len");
        page[cursor] = 0x08; // BlobFragment
        page[cursor + 2..cursor + 4].copy_from_slice(&frag_len.to_le_bytes());
        page[cursor + 12..cursor + 14].copy_from_slice(&blob_type.to_le_bytes());
        page[cursor + 14..cursor + 14 + body.len()].copy_from_slice(body);
        cursor += usize::from(frag_len);
    }
    page
}

fn encode_child_link(size: u32, addr: LobAddress) -> [u8; LOB_CHILD_LINK_SIZE] {
    let mut b = [0u8; LOB_CHILD_LINK_SIZE];
    b[0..4].copy_from_slice(&size.to_le_bytes());
    b[4..8].copy_from_slice(&addr.page_id.to_le_bytes());
    b[8..10].copy_from_slice(&addr.file_id.to_le_bytes());
    b[10..12].copy_from_slice(&addr.slot.to_le_bytes());
    b
}

#[test]
fn lob_complex_pointers_internal_trees_and_bomb_caps() {
    assert!(matches!(
        parse_row_overflow_pointer(&[0u8; 10]),
        Err(BakError::InvalidLob { .. })
    ));
    let mut bad_tag_ro = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    bad_tag_ro[0] = 0x01;
    assert!(matches!(
        parse_row_overflow_pointer(&bad_tag_ro),
        Err(BakError::InvalidLob { .. })
    ));

    assert!(matches!(
        parse_complex_pointer(&[]),
        Err(BakError::InvalidLob { .. })
    ));
    assert!(matches!(
        parse_complex_pointer(&[COMPLEX_PTR_TEXT; 10]),
        Err(BakError::InvalidLob { .. })
    ));
    assert!(matches!(
        parse_complex_pointer(&[COMPLEX_PTR_IN_ROW_ROOT; 5]),
        Err(BakError::InvalidLob { .. })
    ));

    let mut bomb_inrow = [0u8; 12];
    bomb_inrow[0] = COMPLEX_PTR_IN_ROW_ROOT;
    bomb_inrow[8..10].copy_from_slice(
        &u16::try_from(MAX_LOB_CHAIN_NODES + 1)
            .expect("u16")
            .to_le_bytes(),
    );
    assert!(matches!(
        parse_complex_pointer(&bomb_inrow),
        Err(BakError::DecompressionBomb { .. })
    ));

    let mut trunc_inrow = [0u8; 12];
    trunc_inrow[0] = COMPLEX_PTR_IN_ROW_ROOT;
    trunc_inrow[8..10].copy_from_slice(&1u16.to_le_bytes());
    assert!(matches!(
        parse_complex_pointer(&trunc_inrow),
        Err(BakError::InvalidLob { .. })
    ));

    assert!(matches!(
        parse_complex_pointer(&[0x05, 0, 0, 0]),
        Err(BakError::UnsupportedFeature { .. })
    ));
    assert!(matches!(
        parse_complex_pointer(&[0x99, 0]),
        Err(BakError::InvalidLob { .. })
    ));

    // DirectText -> Internal -> [Data("hello "), SmallRoot("world!")]
    let leaf1_addr = LobAddress {
        file_id: 1,
        page_id: 100,
        slot: 0,
    };
    let leaf2_addr = LobAddress {
        file_id: 1,
        page_id: 100,
        slot: 1,
    };
    let leaf_page = make_lob_page(1, 100, 3, &[(3, b"hello "), (0, b"world!")]);

    let mut internal_body = Vec::new();
    internal_body.extend_from_slice(&2u16.to_le_bytes());
    internal_body.extend_from_slice(&1u16.to_le_bytes());
    internal_body.extend_from_slice(&encode_child_link(6, leaf1_addr));
    internal_body.extend_from_slice(&encode_child_link(12, leaf2_addr));
    let internal_page = make_lob_page(1, 101, 4, &[(2, &internal_body)]);

    let mut store = LobPageStore::new();
    let zero_page = [0u8; PAGE_SIZE];
    assert!(!store.insert_page(&zero_page).expect("zero page"));
    assert!(!store.insert_page(&[1u8; 16]).expect("short page"));
    assert!(store.insert_page(&leaf_page).expect("leaf"));
    assert!(store.insert_page(&internal_page).expect("internal"));

    let mut direct_ptr = [0u8; TEXT_POINTER_SIZE];
    direct_ptr[0] = COMPLEX_PTR_TEXT;
    direct_ptr[8..12].copy_from_slice(&101i32.to_le_bytes());
    direct_ptr[12..14].copy_from_slice(&1i16.to_le_bytes());
    direct_ptr[14..16].copy_from_slice(&0u16.to_le_bytes());
    assert!(matches!(
        parse_complex_pointer(&direct_ptr).expect("direct ptr"),
        ParsedComplexPointer::DirectText { .. }
    ));

    let reassembled = store
        .resolve_complex_column(&direct_ptr, DEFAULT_MAX_LOB_BYTES, None)
        .expect("reassemble direct->internal->leaves");
    assert_eq!(reassembled.as_bytes(), b"hello world!");
    assert_eq!(reassembled.len(), 12);
    assert!(!reassembled.is_empty());

    assert!(matches!(
        store.resolve_complex_column(&direct_ptr, 5, None),
        Err(BakError::DecompressionBomb { .. })
    ));

    // InRowRoot pointing directly to the two leaf fragments
    let mut inrow_ptr = vec![0u8; 12];
    inrow_ptr[0] = COMPLEX_PTR_IN_ROW_ROOT;
    inrow_ptr[1] = 1;
    inrow_ptr[8..10].copy_from_slice(&2u16.to_le_bytes());
    inrow_ptr[10..12].copy_from_slice(&5u16.to_le_bytes());
    inrow_ptr.extend_from_slice(&encode_child_link(6, leaf1_addr));
    inrow_ptr.extend_from_slice(&encode_child_link(12, leaf2_addr));
    let from_inrow = store
        .resolve_complex_column(&inrow_ptr, DEFAULT_MAX_LOB_BYTES, None)
        .expect("inrow");
    assert_eq!(from_inrow.as_bytes(), b"hello world!");

    // RowOverflow length mismatch -> InvalidLob
    let mut ro_mismatch = [0u8; ROW_OVERFLOW_POINTER_SIZE];
    ro_mismatch[0] = COMPLEX_PTR_ROW_OVERFLOW;
    ro_mismatch[12..16].copy_from_slice(&999u32.to_le_bytes());
    ro_mismatch[16..20].copy_from_slice(&100i32.to_le_bytes());
    ro_mismatch[20..22].copy_from_slice(&1i16.to_le_bytes());
    ro_mismatch[22..24].copy_from_slice(&0u16.to_le_bytes());
    assert!(matches!(
        store.resolve_complex_column(&ro_mismatch, DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidLob { .. })
    ));

    // Internal node errors: short header, bomb cur_links, truncated links, unknown blob_type, bad frag_len
    let bad_internal_short = make_lob_page(1, 200, 3, &[(2, &[1, 2])]);
    let mut bad_internal_bomb_body = Vec::new();
    bad_internal_bomb_body.extend_from_slice(
        &u16::try_from(MAX_LOB_CHAIN_NODES + 1)
            .expect("u16")
            .to_le_bytes(),
    );
    bad_internal_bomb_body.extend_from_slice(&1u16.to_le_bytes());
    let bad_internal_bomb = make_lob_page(1, 201, 3, &[(2, &bad_internal_bomb_body)]);
    let bad_internal_trunc = make_lob_page(1, 202, 3, &[(2, &[1, 0, 1, 0, 0, 0])]);
    let bad_blob_type = make_lob_page(1, 203, 3, &[(99, b"x")]);
    let mut bad_frag_len = make_lob_page(1, 204, 3, &[(3, b"x")]);
    bad_frag_len[98..100].copy_from_slice(&4u16.to_le_bytes());

    let mut bad_lroot_body = [0u8; 8];
    bad_lroot_body[2..4].copy_from_slice(
        &u16::try_from(MAX_LOB_CHAIN_NODES + 1)
            .expect("u16")
            .to_le_bytes(),
    );
    let bad_lroot_bomb = make_lob_page(1, 205, 3, &[(5, &bad_lroot_body)]);

    let mut err_store = LobPageStore::from_pages(&[
        &bad_internal_short,
        &bad_internal_bomb,
        &bad_internal_trunc,
        &bad_blob_type,
        &bad_frag_len,
        &bad_lroot_bomb,
    ])
    .expect("err store");

    let make_text_ptr = |pid: i32| {
        let mut p = [0u8; TEXT_POINTER_SIZE];
        p[0] = COMPLEX_PTR_TEXT;
        p[8..12].copy_from_slice(&pid.to_le_bytes());
        p[12..14].copy_from_slice(&1i16.to_le_bytes());
        p
    };

    assert!(matches!(
        err_store.resolve_complex_column(&make_text_ptr(200), DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidLob { .. })
    ));
    assert!(matches!(
        err_store.resolve_complex_column(&make_text_ptr(201), DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::DecompressionBomb { .. })
    ));
    assert!(matches!(
        err_store.resolve_complex_column(&make_text_ptr(202), DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidLob { .. })
    ));
    assert!(matches!(
        err_store.resolve_complex_column(&make_text_ptr(203), DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidLob { .. })
    ));
    assert!(matches!(
        err_store.resolve_complex_column(&make_text_ptr(204), DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::InvalidLob { .. })
    ));
    assert!(matches!(
        err_store.resolve_complex_column(&make_text_ptr(205), DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::DecompressionBomb { .. })
    ));

    // Depth bomb: chain of MAX_LOB_TREE_DEPTH + 1 Internal nodes
    let mut depth_pages = Vec::new();
    for d in 0..=MAX_LOB_TREE_DEPTH {
        let pid = 300 + i32::try_from(d).expect("i32");
        let next_addr = LobAddress {
            file_id: 1,
            page_id: pid + 1,
            slot: 0,
        };
        let mut body = Vec::new();
        body.extend_from_slice(&1u16.to_le_bytes());
        body.extend_from_slice(&1u16.to_le_bytes());
        body.extend_from_slice(&encode_child_link(1, next_addr));
        depth_pages.push(make_lob_page(1, pid, 4, &[(2, &body)]));
    }
    for p in &depth_pages {
        err_store.insert_page(p).expect("insert depth page");
    }
    assert!(matches!(
        err_store.resolve_complex_column(&make_text_ptr(300), DEFAULT_MAX_LOB_BYTES, None),
        Err(BakError::DecompressionBomb { .. })
    ));
}

#[test]
fn selective_iam_pfs_page_set_and_chunk_runs_edge_cases() {
    assert_eq!(PageId::new(1, -1).extent_id(), None);

    let mut non_iam = [0u8; PAGE_SIZE];
    non_iam[0] = 1;
    non_iam[1] = 1;
    assert!(matches!(
        IamPage::parse(&Page::parse(&non_iam).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    let mut iam_1slot = [0u8; PAGE_SIZE];
    iam_1slot[0] = 1;
    iam_1slot[1] = 10;
    iam_1slot[22..24].copy_from_slice(&1u16.to_le_bytes());
    assert!(matches!(
        IamPage::parse(&Page::parse(&iam_1slot).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));

    // Valid IAM page with next_iam_page populated and empty slot 1 (offset 0)
    let mut iam_next = [0u8; PAGE_SIZE];
    iam_next[0] = 1;
    iam_next[1] = 10;
    iam_next[16..20].copy_from_slice(&99i32.to_le_bytes());
    iam_next[20..22].copy_from_slice(&1i16.to_le_bytes());
    iam_next[22..24].copy_from_slice(&2u16.to_le_bytes());
    iam_next[32..36].copy_from_slice(&50i32.to_le_bytes());
    iam_next[36..38].copy_from_slice(&1i16.to_le_bytes());
    iam_next[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    iam_next[98..100].copy_from_slice(&98u16.to_le_bytes());
    iam_next[140..142].copy_from_slice(&1i16.to_le_bytes());
    // Slot 1 offset == 0 -> error
    assert!(matches!(
        IamPage::parse(&Page::parse(&iam_next).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    // Point slot 1 at offset 200 with a 4-byte header (0 bitmap bytes)
    iam_next[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&200u16.to_le_bytes());
    iam_next[202..204].copy_from_slice(&4u16.to_le_bytes());
    let parsed_iam = IamPage::parse(&Page::parse(&iam_next).expect("p")).expect("iam");
    assert_eq!(parsed_iam.next_iam_page, Some(PageId::new(1, 99)));
    assert!(parsed_iam.allocated_extents.is_empty());

    // PfsPage errors + flag accessors
    assert!(matches!(
        PfsPage::parse(&Page::parse(&non_iam).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    let mut pfs_0slot = [0u8; PAGE_SIZE];
    pfs_0slot[0] = 1;
    pfs_0slot[1] = 11;
    assert!(matches!(
        PfsPage::parse(&Page::parse(&pfs_0slot).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    let mut pfs_bad_len = [0u8; PAGE_SIZE];
    pfs_bad_len[0] = 1;
    pfs_bad_len[1] = 11;
    pfs_bad_len[22..24].copy_from_slice(&1u16.to_le_bytes());
    pfs_bad_len[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    pfs_bad_len[98..100].copy_from_slice(&2u16.to_le_bytes());
    assert!(matches!(
        PfsPage::parse(&Page::parse(&pfs_bad_len).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));

    let mut pfs_ok = [0u8; PAGE_SIZE];
    pfs_ok[0] = 1;
    pfs_ok[1] = 11;
    pfs_ok[22..24].copy_from_slice(&1u16.to_le_bytes());
    pfs_ok[32..36].copy_from_slice(&1i32.to_le_bytes());
    pfs_ok[36..38].copy_from_slice(&1i16.to_le_bytes());
    pfs_ok[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    pfs_ok[98..100].copy_from_slice(&20u16.to_le_bytes());
    pfs_ok[100 + 2] = 0x40 | 0x20 | 0x10 | 0x08;
    let parsed_pfs = PfsPage::parse(&Page::parse(&pfs_ok).expect("p")).expect("pfs");
    assert_eq!(parsed_pfs.is_iam_page(2), Some(true));
    assert_eq!(parsed_pfs.is_mixed_extent(2), Some(true));
    assert_eq!(parsed_pfs.has_ghost_records(2), Some(true));

    let mut pfs_map = PfsMap::default();
    assert!(pfs_map.is_empty());
    assert_eq!(pfs_map.len(), 0);
    pfs_map.insert(parsed_pfs);
    assert_eq!(pfs_map.len(), 1);
    assert!(!pfs_map.is_allocated(PageId::new(1, -1)));
    assert!(pfs_map.is_allocated(PageId::new(9, 10)));

    let empty_pset = PageSet::default();
    assert!(empty_pset.is_empty());
    assert_eq!(empty_pset.iter().count(), 0);

    let iam_with_extents = IamPage {
        allocation_unit_id: 777,
        iam_page_id: PageId::new(1, 50),
        next_iam_page: None,
        start_page: PageId::new(1, 0),
        single_page_slots: vec![PageId::new(1, 8)],
        allocated_extents: vec![1, 2, 5],
    };
    let iam_invalid_fid = IamPage {
        allocation_unit_id: 777,
        iam_page_id: PageId::new(1, 51),
        next_iam_page: None,
        start_page: PageId::new(-1, 0),
        single_page_slots: Vec::new(),
        allocated_extents: vec![1],
    };
    let target_aus = std::collections::HashSet::from([777u64]);
    let pset = PageSet::from_iam_and_pfs(
        &[iam_with_extents, iam_invalid_fid],
        &PfsMap::default(),
        &target_aus,
    );
    assert!(!pset.is_empty());
    assert!(pset.iter().count() >= 16);
    let ranges = pset.extent_ranges(2);
    assert_eq!(
        ranges,
        vec![
            ExtentRange {
                file_id: 1,
                start_extent: 1,
                end_extent: 3,
            },
            ExtentRange {
                file_id: 1,
                start_extent: 5,
                end_extent: 6,
            },
        ]
    );

    let zero = [0u8; PAGE_SIZE];
    let mut f1_p8 = [0u8; PAGE_SIZE];
    f1_p8[0] = 1;
    f1_p8[1] = 1;
    f1_p8[32..36].copy_from_slice(&8i32.to_le_bytes());
    f1_p8[36..38].copy_from_slice(&1i16.to_le_bytes());
    let mut f2_p8 = f1_p8;
    f2_p8[36..38].copy_from_slice(&2i16.to_le_bytes());
    let idx = AllocationIndex::from_mtf_pages([
        (0u64, zero.as_slice()),
        (8192u64, f1_p8.as_slice()),
        (16384u64, f2_p8.as_slice()),
    ])
    .expect("alloc index");
    // Move AllocationIndex::chunks_for_extent_range checks after container construction below.
    let _ = idx;

    let zero_stats = SelectiveReadStats {
        total_chunks: 0,
        chunks_decompressed: 0,
        compressed_bytes_read: 0,
        total_compressed_bytes: 0,
    };
    assert!(zero_stats.chunk_fraction().abs() < f64::EPSILON);
    assert!(zero_stats.byte_fraction().abs() < f64::EPSILON);
    let some_stats = SelectiveReadStats {
        total_chunks: 4,
        chunks_decompressed: 1,
        compressed_bytes_read: 250,
        total_compressed_bytes: 1000,
    };
    assert!((some_stats.byte_fraction() - 0.25).abs() < 1e-9);

    let empty_container = BakContainer {
        format: ContainerFormat::MssqlBakV2 {
            version: 2,
            algorithm: CompressionAlgorithm::Zstd,
        },
        chunks: Vec::new(),
        seek_index: Vec::new(),
        total_uncompressed_bytes: 0,
    };
    assert_eq!(locate_chunk_via_seek_index(&empty_container, 0), None);
    assert!(chunks_overlapping_page(&empty_container, 0).is_empty());

    // Multi-chunk container with 4 uncompressed 4096-byte chunks so an 8 KiB page spans 2 chunks!
    let mut bak_bytes = Vec::new();
    let mut chunks = Vec::new();
    let mut seek_index = Vec::new();
    for i in 0..4usize {
        let payload_offset = bak_bytes.len();
        let uncomp_off = u64::try_from(i * 4096).expect("u64");
        bak_bytes.extend(std::iter::repeat_n(
            u8::try_from(0x10 + i).expect("u8"),
            4096,
        ));
        chunks.push(CompressedChunkDesc {
            index: i,
            kind: ChunkKind::Uncompressed,
            payload_offset,
            payload_len: 4096,
            uncompressed_offset: uncomp_off,
            uncompressed_len: 4096,
        });
        seek_index.push(SeekIndexEntry {
            compressed_offset: u64::try_from(payload_offset).expect("u64"),
            uncompressed_offset: uncomp_off,
        });
    }
    let container = BakContainer {
        format: ContainerFormat::MssqlBakV2 {
            version: 2,
            algorithm: CompressionAlgorithm::Zstd,
        },
        chunks,
        seek_index,
        total_uncompressed_bytes: 16384,
    };

    assert_eq!(chunks_overlapping_page(&container, 0), vec![0, 1]);
    assert_eq!(locate_chunk_via_seek_index(&container, 99999), None);

    // Exercise AllocationIndex::chunks_for_extent_range edge cases
    let idx2 = AllocationIndex::from_mtf_pages([
        (0u64, zero.as_slice()),
        (0u64, f1_p8.as_slice()),
        (8192u64, f2_p8.as_slice()),
    ])
    .expect("alloc index 2");
    assert!(
        idx2.chunks_for_extent_range(
            &container,
            ExtentRange {
                file_id: u16::MAX,
                start_extent: 0,
                end_extent: 1,
            },
        )
        .is_empty()
    );
    assert!(
        idx2.chunks_for_extent_range(
            &container,
            ExtentRange {
                file_id: 1,
                start_extent: u64::MAX,
                end_extent: u64::MAX,
            },
        )
        .is_empty()
    );
    let hits = idx2.chunks_for_extent_range(
        &container,
        ExtentRange {
            file_id: 1,
            start_extent: 1,
            end_extent: 10,
        },
    );
    assert_eq!(hits, vec![0, 1]);

    let (empty_runs, empty_st) =
        decompress_selected_chunks(&bak_bytes, &container, &[], 65536, None).expect("empty");
    assert!(empty_runs.is_empty());
    assert_eq!(empty_st.chunks_decompressed, 0);

    assert!(matches!(
        decompress_selected_chunks(&bak_bytes, &container, &[0], 1000, None),
        Err(BakError::DecompressionBomb { .. })
    ));

    let (runs, st) =
        decompress_selected_chunks(&bak_bytes, &container, &[0, 1, 3], 65536, None).expect("runs");
    assert_eq!(runs.len(), 2);
    assert_eq!(st.chunks_decompressed, 3);
    assert!(slice_page_from_runs(&runs, 0).is_some());
    assert!(slice_page_from_runs(&runs, 8192).is_none());
}

#[test]
fn differential_and_fuzzy_edge_cases() {
    let mut wrong_boot = [0u8; PAGE_SIZE];
    wrong_boot[0] = 1;
    wrong_boot[1] = 1;
    assert!(matches!(
        parse_boot_lsn_info(&Page::parse(&wrong_boot).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    let mut empty_boot = [0u8; PAGE_SIZE];
    empty_boot[0] = 1;
    empty_boot[1] = 13;
    empty_boot[32..36].copy_from_slice(&9i32.to_le_bytes());
    empty_boot[36..38].copy_from_slice(&1i16.to_le_bytes());
    assert!(matches!(
        parse_boot_lsn_info(&Page::parse(&empty_boot).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));

    assert!(matches!(
        DiffMapPage::parse(&Page::parse(&wrong_boot).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    let mut dcm_bad_id = [0u8; PAGE_SIZE];
    dcm_bad_id[0] = 1;
    dcm_bad_id[1] = 16;
    dcm_bad_id[32..36].copy_from_slice(&2i32.to_le_bytes());
    dcm_bad_id[36..38].copy_from_slice(&1i16.to_le_bytes());
    assert!(matches!(
        DiffMapPage::parse(&Page::parse(&dcm_bad_id).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    let mut dcm_1slot = [0u8; PAGE_SIZE];
    dcm_1slot[0] = 1;
    dcm_1slot[1] = 16;
    dcm_1slot[22..24].copy_from_slice(&1u16.to_le_bytes());
    dcm_1slot[32..36].copy_from_slice(&DCM_FIRST_PAGE_ID.to_le_bytes());
    dcm_1slot[36..38].copy_from_slice(&1i16.to_le_bytes());
    assert!(matches!(
        DiffMapPage::parse(&Page::parse(&dcm_1slot).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));

    let mut dcm_empty = dcm_1slot;
    dcm_empty[22..24].copy_from_slice(&2u16.to_le_bytes());
    dcm_empty[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    assert!(matches!(
        DiffMapPage::parse(&Page::parse(&dcm_empty).expect("p")),
        Err(BakError::InvalidPage { .. })
    ));
    // Point slot 1 at offset 200 with a 4-byte header (0 bitmap bytes)
    dcm_empty[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&200u16.to_le_bytes());
    dcm_empty[202..204].copy_from_slice(&4u16.to_le_bytes());
    let parsed_dcm = DiffMapPage::parse(&Page::parse(&dcm_empty).expect("p")).expect("dcm");
    assert!(!parsed_dcm.is_page_changed(-1));
    let mut dcm_index = DiffMapIndex::default();
    dcm_index.insert(parsed_dcm);
    assert_eq!(dcm_index.page_count(), 1);
    assert!(dcm_index.covers_page(PageId::new(1, 16)));
    assert!(!dcm_index.covers_page(PageId::new(1, -5)));

    let make_boot_page = |ckpt: PageLsn, diff_base: PageLsn| {
        let mut p = [0u8; PAGE_SIZE];
        p[0] = 1;
        p[1] = 13;
        p[22..24].copy_from_slice(&1u16.to_le_bytes());
        p[32..36].copy_from_slice(&9i32.to_le_bytes());
        p[36..38].copy_from_slice(&1i16.to_le_bytes());
        p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let rec_off = 96;
        let write_lsn = |buf: &mut [u8], off: usize, lsn: PageLsn| {
            buf[off..off + 4].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
            buf[off + 4..off + 8].copy_from_slice(&lsn.block_offset.to_le_bytes());
            buf[off + 8..off + 10].copy_from_slice(&lsn.slot_number.to_le_bytes());
        };
        write_lsn(&mut p, rec_off + BOOT_CHECKPT_LSN_OFFSET, ckpt);
        write_lsn(&mut p, rec_off + BOOT_DIFF_BASE_LSN_OFFSET, diff_base);
        p
    };

    let lsn_zero = PageLsn {
        vlf_seq: 0,
        block_offset: 0,
        slot_number: 0,
    };
    let lsn_base = PageLsn {
        vlf_seq: 10,
        block_offset: 1,
        slot_number: 1,
    };
    let lsn_diff = PageLsn {
        vlf_seq: 11,
        block_offset: 1,
        slot_number: 1,
    };

    let boot_zero_base = make_boot_page(lsn_zero, lsn_zero);
    let boot_valid_base = make_boot_page(lsn_base, lsn_zero);
    let boot_zero_diff = make_boot_page(lsn_diff, lsn_zero);
    let boot_valid_diff = make_boot_page(lsn_diff, lsn_base);

    assert!(matches!(
        DifferentialOverlay::from_pages(
            &[boot_zero_base.as_slice()],
            &[boot_valid_diff.as_slice()],
        ),
        Err(BakError::LsnChainMismatch { .. })
    ));
    assert!(matches!(
        DifferentialOverlay::from_pages(
            &[boot_valid_base.as_slice()],
            &[boot_zero_diff.as_slice()],
        ),
        Err(BakError::LsnChainMismatch { .. })
    ));

    let zero_page = [0u8; PAGE_SIZE];
    let mut bad_fid_page = [0u8; PAGE_SIZE];
    bad_fid_page[0] = 1;
    bad_fid_page[1] = 1;
    bad_fid_page[36..38].copy_from_slice(&0i16.to_le_bytes());
    let overlay = DifferentialOverlay::from_pages(
        &[
            zero_page.as_slice(),
            bad_fid_page.as_slice(),
            boot_valid_base.as_slice(),
        ],
        &[
            zero_page.as_slice(),
            bad_fid_page.as_slice(),
            boot_valid_diff.as_slice(),
            dcm_empty.as_slice(),
        ],
    )
    .expect("valid overlay");
    assert_eq!(overlay.dcm_index().page_count(), 1);

    // Fuzzy backup measurement: LOB AU mapping + skipping zeroed page + affected table detection
    let tbl_id = TableId::new("dbo", "notes");
    let auid = 5u64 << 16;
    let mut layouts = BTreeMap::new();
    layouts.insert(
        tbl_id.clone(),
        TablePhysicalLayout {
            table_id: tbl_id.clone(),
            object_id: 100,
            allocation_unit_ids: vec![1001],
            lob_allocation_unit_ids: vec![auid],
            columns: Vec::new(),
        },
    );
    let discovered = DiscoveredBackup {
        catalog: Catalog::default(),
        layouts,
        checkpoint_lsn: Some(lsn_base),
    };
    let mut lob_dirty_page = [0u8; PAGE_SIZE];
    lob_dirty_page[0] = 1;
    lob_dirty_page[1] = 3; // TextMix
    lob_dirty_page[24..28].copy_from_slice(&5i32.to_le_bytes()); // obj_id = 5
    lob_dirty_page[40..44].copy_from_slice(&20u32.to_le_bytes()); // vlf_seq = 20
    lob_dirty_page[44..48].copy_from_slice(&1u32.to_le_bytes());
    lob_dirty_page[48..50].copy_from_slice(&1u16.to_le_bytes());

    let report = measure_fuzzy_backup(
        &[zero_page.as_slice(), lob_dirty_page.as_slice()],
        &discovered,
        Some(lsn_base),
    )
    .expect("fuzzy report");
    assert_eq!(report.pages_modified_during_backup, 1);
    assert!(report.affected_tables.contains(&tbl_id));
}
