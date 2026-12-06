//! Clean-room SQL Server `.bak` decoder and [`unbak_core::Source`] implementation.
//!
//! This crate decodes uncompressed MTF (`TAPE`) and compressed `MSSQLBAK` v2 (MS-XCA XPRESS)
//! SQL Server backup files directly into projected Apache Arrow [`arrow_array::RecordBatch`]
//! streams without requiring a running SQL Server instance.
//!
//! # Capabilities (v1)
//! - Uncompressed MTF (`TAPE`) and XPRESS-compressed `MSSQLBAK` v2 containers.
//! - Uncompressed (`NONE`) and `ROW`-compressed (`CD`) SQL Server data records.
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
//! - Decoded row values are never included in errors or tracing output.

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod arrow_builder;
pub mod catalog;
pub mod container;
pub mod error;
pub mod fuzzy;
pub mod lob;
pub mod mtf;
pub mod page;
pub mod record;
pub mod record_cd;
pub mod selective;
pub mod source;
pub mod values;
pub mod xpress;

pub use catalog::{DiscoveredBackup, PhysicalColumn, TablePhysicalLayout, discover_catalog};
pub use container::{
    BakContainer, CompressedChunkDesc, CompressionAlgorithm, ContainerFormat,
    MAX_TOTAL_UNCOMPRESSED_BYTES, SeekIndexEntry, decompress_mssqlbak_v2, detect_format,
};
pub use error::{BakError, BakResult};
pub use fuzzy::{FuzzyBackupReport, FuzzyLsnTracker, measure_fuzzy_backup};
pub use lob::{
    BlobFragmentType, DEFAULT_MAX_LOB_BYTES, InRowLobRoot, LobAddress, LobChildLink, LobPageStore,
    MAX_LOB_CHAIN_NODES, MAX_LOB_TREE_DEPTH, ParsedComplexPointer, ROW_OVERFLOW_POINTER_SIZE,
    ReassembledLob, RowOverflowPointer, parse_complex_pointer, parse_row_overflow_pointer,
};
pub use mtf::{MtfBlockHeader, MtfStreamHeader, extract_mqda_pages, iter_mqda_pages};
pub use page::{
    PAGE_HEADER_SIZE, PAGE_SIZE, Page, PageHeader, PageLsn, PageType, parse_page_header,
};
pub use record::{ParsedRecord, RecordType, VarColumnSlice, parse_record};
pub use record_cd::{
    CD_FLAG_FORWARDED, CD_FLAG_GHOST, CD_FLAG_HAS_LONG_DATA, CD_FLAG_VERSIONING, CD_TAG_PRIMARY,
    CdColumnValue, CdDescriptor, ParsedCdRecord, is_cd_record, parse_cd_record,
};
pub use selective::{
    AllocationIndex, DecompressedChunkRun, ExtentRange, IamPage, PageId, PageSet, PfsMap, PfsPage,
    SelectiveReadStats, chunks_overlapping_page, decompress_selected_chunks,
    locate_chunk_via_seek_index, slice_page_from_runs,
};
pub use source::{DEFAULT_STREAM_CHANNEL_CAPACITY, MssqlBakConfig, MssqlBakSource};
pub use xpress::{
    MAX_XPRESS_CHUNK_OUTPUT, XpressHuffmanDecoder, decompress_xpress_huffman,
    decompress_xpress_huffman_budgeted,
};
