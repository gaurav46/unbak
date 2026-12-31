//! Clean-room SQL Server `.bak` decoder and [`unbak_core::Source`] implementation.
//!
//! This crate decodes uncompressed MTF (`TAPE`) and compressed `MSSQLBAK` v2 (MS-XCA XPRESS and
//! SQL Server 2025 ZSTD) SQL Server backup files directly into projected Apache Arrow
//! [`arrow_array::RecordBatch`] streams without requiring a running SQL Server instance.
//!
//! # Capabilities (P0 / P1 / P2 / P3)
//! - Uncompressed MTF (`TAPE`), XPRESS (`3`), and SQL Server 2025 ZSTD (`4`) `MSSQLBAK` v2
//!   containers with strict bomb limits and [`unbak_core::ByteBudget`] accounting.
//! - Encrypted backup streams and TDE page decryption are not currently wired into
//!   `source-mssql-bak`; [`MtfStreamParser`] rejects encrypted MTF streams with
//!   [`BakError::UnsupportedFeature`].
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
mod budget;
pub mod catalog;
pub mod columnstore;
pub mod container;
pub mod error;
pub mod fuzzy;
mod le;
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

#[cfg(any(test, feature = "test-support"))]
pub use catalog::discover_catalog;
pub use catalog::{
    AddedColumnDefault, CatalogAccumulator, DiscoveredBackup, PhysicalColumn, SkippedColumn,
    SkippedColumnReason, TablePhysicalLayout,
};
pub use columnstore::{
    ColumnstoreColumnData, ColumnstoreDictionary, ColumnstoreEncoding, ColumnstoreRowgroup,
    ColumnstoreSegment, ColumnstoreSegmentHeader, MAX_DICTIONARY_BYTES, MAX_DICTIONARY_ENTRIES,
    MAX_RLE_RUNS, MAX_ROWGROUP_ROWS, RowgroupMeta, RowgroupPartitionSpec, plan_rowgroup_partitions,
};
pub use container::{
    BakContainer, CONTAINER_HEADER_READ_BUF_BYTES, CompressedChunkDesc, CompressionAlgorithm,
    ContainerFormat, MAX_TOTAL_UNCOMPRESSED_BYTES, SeekIndexEntry, detect_format,
};
pub use error::{BakError, BakResult};
pub use fuzzy::{FuzzyBackupReport, StreamingFuzzyLsnAccumulator};
#[cfg(any(test, feature = "test-support"))]
pub use fuzzy::{FuzzyLsnTracker, measure_fuzzy_backup};
pub use lob::{
    BlobFragmentType, DEFAULT_MAX_LOB_BYTES, InRowLobRoot, LobAddress, LobChildLink,
    MAX_LOB_CHAIN_NODES, MAX_LOB_TREE_DEPTH, ParsedComplexPointer, ROW_OVERFLOW_POINTER_SIZE,
    RowOverflowPointer, parse_complex_pointer, parse_row_overflow_pointer,
};
#[cfg(any(test, feature = "test-support"))]
pub use lob::{LobPageStore, ReassembledLob};
pub use mtf::{MTF_CARRY_BUFFER_BYTES, MtfBlockHeader, MtfStreamHeader, MtfStreamParser};
#[cfg(any(test, feature = "test-support"))]
pub use mtf::{extract_mqda_pages, iter_mqda_pages};
pub use page::{
    PAGE_HEADER_SIZE, PAGE_SIZE, Page, PageHeader, PageLsn, PageType, parse_page_header,
};
pub use page_compression::{
    CI_FLAG_HAS_ANCHOR, CI_FLAG_HAS_DICTIONARY, CI_HEADER_SIZE, CI_TAG, MAX_PAGE_DICT_ENTRIES,
    MAX_PAGE_EXPANDED_COLUMN_BYTES, PAGE_FLAG_HAS_CI, PAGE_SYM_ANCHOR_PREFIX,
    PAGE_SYM_COMPACT_DICT_BIT, PAGE_SYM_DICT_LITERAL, PAGE_SYM_DICT_PREFIX, PageCompressionInfoRef,
    PageDictionary, ResolvedPageColumn, is_page_compressed, resolve_page_cd_column_ref,
};
#[cfg(any(test, feature = "test-support"))]
pub use reader::coalesce_read_ranges;
pub use reader::{BakReadAt, BakReader, CoalescedSpan, ReadRange, SliceReader};
pub use record::{ParsedRecord, RecordType, VarColumnSlice, parse_record};
pub use record_cd::{
    CD_FLAG_FORWARDED, CD_FLAG_GHOST, CD_FLAG_HAS_LONG_DATA, CD_FLAG_VERSIONING, CD_TAG_PRIMARY,
    CdColumnValue, CdDescriptor, CdRecordScratch, ParsedCdRecordRef, is_cd_record,
    parse_cd_record_into, parse_cd_record_page_into,
};
pub use selective::{
    AllocationIndex, AllocationIndexBuilder, DecompressedChunkRun, ExtentRange, IamPage, PageId,
    PfsMap, PfsPage, SelectiveReadStats, chunk_range_overlapping_page, locate_chunk_via_seek_index,
    slice_page_from_runs,
};
#[cfg(any(test, feature = "test-support"))]
pub use selective::{PageSet, chunks_overlapping_page};
pub use source::{DEFAULT_STREAM_CHANNEL_CAPACITY, MssqlBakConfig, MssqlBakSource};
pub use xpress::{MAX_XPRESS_CHUNK_OUTPUT, XpressHuffmanDecoder};
pub use zstd_codec::{MAX_ZSTD_CHUNK_OUTPUT, ZSTD_FRAME_MAGIC, ZstdChunkDecoder};
