//! Clean-room SQL Server `.bak` decoder and [`unbak_core::Source`] implementation.
//!
//! This crate decodes uncompressed MTF (`TAPE`) and compressed `MSSQLBAK` v2 (MS-XCA XPRESS and
//! SQL Server 2025 ZSTD) SQL Server backup files directly into projected Apache Arrow
//! [`arrow_array::RecordBatch`] streams without requiring a running SQL Server instance.
//!
//! # Capabilities (P0 / P1 / P2 / P3)
//! - Uncompressed MTF (`TAPE`), XPRESS (`3`), and SQL Server 2025 ZSTD (`4`) `MSSQLBAK` v2
//!   containers with strict bomb limits and [`unbak_core::ByteBudget`] accounting.
//! - Differential backup overlay (`DCM` `m_type == 16` + fail-closed `diff_base_lsn` validation).
//! - Pure-Rust AES-256-CBC/CTR backup stream & TDE 8 KiB page decryption consuming keys strictly
//!   as [`unbak_core::SecretBytes`] via [`unbak_core::KeyProvider`] (refusing EKM keys upfront).
//! - Uncompressed (`NONE`), `ROW`-compressed (`CD`), and `PAGE`-compressed (`CI` Anchor + Column
//!   Prefix + Page Dictionary) SQL Server data records.
//! - Columnstore segment & dictionary reader (RLE and bit-packed) with bounded row-slice Arrow
//!   decoding under [`unbak_core::ByteBudget`] and deterministic `PartitionSpec::Columnstore`
//!   rowgroup partitioning.
//! - Projected row-overflow and in-row LOB fragment reassembly with cycle detection and bomb caps.
//! - `IAM` (`m_type == 10`) / `PFS` (`m_type == 11`) selective mode with compressed-chunk skipping.
//! - Fuzzy-backup page-LSN measurement for compliance reporting.
//! - Bounded `tokio::sync::mpsc` streaming channel with per-batch [`unbak_core::ByteBudget`]
//!   backpressure.
//!
//! # Invariants
//! - `#![forbid(unsafe_code)]` — 100% safe Rust.
//! - Every length, offset, and loop bound derived from untrusted input is checked and capped.
//! - All data-scaled allocations go through [`unbak_core::ByteBudget`].
//! - Mandatory projection pushdown (ADR 0006): unselected columns are never decoded or LOB-fetched.
//! - Decoded row values and key material are never included in errors or tracing output.

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod arrow_builder;
pub mod catalog;
pub mod columnstore;
pub mod container;
pub mod crypto;
pub mod differential;
pub mod error;
pub mod fuzzy;
pub mod lob;
pub mod mtf;
pub mod page;
pub mod page_compression;
pub mod reader;
pub mod record;
pub mod record_cd;
pub mod selective;
pub mod source;
pub mod values;
pub mod xpress;
pub mod zstd_codec;

pub use catalog::{
    CatalogAccumulator, DiscoveredBackup, PhysicalColumn, TablePhysicalLayout, discover_catalog,
};
pub use columnstore::{
    ColumnstoreColumnData, ColumnstoreDictionary, ColumnstoreEncoding, ColumnstoreRowgroup,
    ColumnstoreSegment, ColumnstoreSegmentHeader, MAX_DICTIONARY_BYTES, MAX_DICTIONARY_ENTRIES,
    MAX_RLE_RUNS, MAX_ROWGROUP_ROWS, RowgroupMeta, RowgroupPartitionSpec, plan_rowgroup_partitions,
};
pub use container::{
    BakContainer, CONTAINER_HEADER_READ_BUF_BYTES, CompressedChunkDesc, CompressionAlgorithm,
    ContainerFormat, MAX_TOTAL_UNCOMPRESSED_BYTES, SeekIndexEntry, decompress_mssqlbak_v2,
    detect_format,
};
pub use crypto::{
    AES_256_KEY_LEN, AES_BLOCK_LEN, BackupCipherMode, BackupStreamDecryptor,
    EKM_UNSUPPORTED_DETAIL, EncryptionKeySource, PAGE_FLAG_CHECKSUM, TDE_PAGE_BODY_LEN,
    TdePageDecryptor, compute_page_checksum, decrypt_backup_stream, derive_tde_page_iv,
};
pub use differential::{
    BOOT_CHECKPT_LSN_OFFSET, BOOT_DIFF_BASE_LSN_OFFSET, BootLsnInfo, DCM_BITMAP_MAX_BYTES,
    DCM_EXTENTS_PER_PAGE, DCM_FIRST_PAGE_ID, DCM_INTERVAL_PAGES, DiffMapIndex, DiffMapPage,
    DifferentialOverlay, DifferentialOverlayStats, parse_boot_lsn_info,
};
pub use error::{BakError, BakResult};
pub use fuzzy::{
    FuzzyBackupReport, FuzzyLsnTracker, StreamingFuzzyLsnAccumulator, measure_fuzzy_backup,
};
pub use lob::{
    BlobFragmentType, DEFAULT_MAX_LOB_BYTES, InRowLobRoot, LobAddress, LobChildLink, LobPageStore,
    MAX_LOB_CHAIN_NODES, MAX_LOB_TREE_DEPTH, ParsedComplexPointer, ROW_OVERFLOW_POINTER_SIZE,
    ReassembledLob, RowOverflowPointer, parse_complex_pointer, parse_row_overflow_pointer,
};
pub use mtf::{
    MTF_CARRY_BUFFER_BYTES, MtfBlockHeader, MtfStreamHeader, MtfStreamParser, extract_mqda_pages,
    iter_mqda_pages,
};
pub use page::{
    PAGE_HEADER_SIZE, PAGE_SIZE, Page, PageHeader, PageLsn, PageType, parse_page_header,
};
pub use page_compression::{
    CI_FLAG_HAS_ANCHOR, CI_FLAG_HAS_DICTIONARY, CI_HEADER_SIZE, CI_TAG, MAX_PAGE_DICT_ENTRIES,
    MAX_PAGE_EXPANDED_COLUMN_BYTES, PAGE_FLAG_HAS_CI, PAGE_SYM_ANCHOR_PREFIX,
    PAGE_SYM_COMPACT_DICT_BIT, PAGE_SYM_DICT_LITERAL, PAGE_SYM_DICT_PREFIX, PageCompressionInfo,
    PageCompressionInfoRef, PageDictionary, ResolvedPageColumn, is_page_compressed,
    parse_page_data_slot, resolve_page_cd_column, resolve_page_cd_column_ref,
};
pub use reader::{
    BakReadAt, BakReader, CoalescedSpan, ReadRange, SliceReader, coalesce_read_ranges,
};
pub use record::{ParsedRecord, RecordType, VarColumnSlice, parse_record};
pub use record_cd::{
    CD_FLAG_FORWARDED, CD_FLAG_GHOST, CD_FLAG_HAS_LONG_DATA, CD_FLAG_VERSIONING, CD_TAG_PRIMARY,
    CdColumnValue, CdDescriptor, CdRecordScratch, ParsedCdRecord, ParsedCdRecordRef, is_cd_record,
    parse_cd_record, parse_cd_record_into, parse_cd_record_page, parse_cd_record_page_into,
};
pub use selective::{
    AllocationIndex, AllocationIndexBuilder, DecompressedChunkRun, ExtentRange, IamPage, PageId,
    PageSet, PfsMap, PfsPage, SelectiveReadStats, chunks_overlapping_page,
    decompress_selected_chunks, decompress_selected_chunks_from_reader,
    locate_chunk_via_seek_index, slice_page_from_runs,
};
pub use source::{DEFAULT_STREAM_CHANNEL_CAPACITY, MssqlBakConfig, MssqlBakSource};
pub use xpress::{
    MAX_XPRESS_CHUNK_OUTPUT, XpressHuffmanDecoder, decompress_xpress_huffman,
    decompress_xpress_huffman_budgeted,
};
pub use zstd_codec::{
    MAX_ZSTD_CHUNK_OUTPUT, ZSTD_FRAME_MAGIC, ZstdChunkDecoder, decompress_zstd,
    decompress_zstd_budgeted,
};
