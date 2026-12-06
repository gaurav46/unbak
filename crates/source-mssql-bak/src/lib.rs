//! Clean-room SQL Server `.bak` decoder and [`unbak_core::Source`] implementation.
//!
//! This crate decodes uncompressed MTF (`TAPE`) and compressed `MSSQLBAK` v2 (MS-XCA XPRESS)
//! SQL Server backup files directly into projected Apache Arrow [`arrow_array::RecordBatch`]
//! streams without requiring a running SQL Server instance.
//!
//! # Invariants
//! - `#![forbid(unsafe_code)]` — 100% safe Rust.
//! - Every length, offset, and loop bound derived from untrusted input is checked and capped.
//! - All data-scaled allocations go through [`unbak_core::ByteBudget`].
//! - Mandatory projection pushdown (ADR 0006): unselected columns are never decoded.
//! - Decoded row values are never included in errors or tracing output.

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod arrow_builder;
pub mod catalog;
pub mod container;
pub mod error;
pub mod mtf;
pub mod page;
pub mod record;
pub mod source;
pub mod values;
pub mod xpress;

pub use catalog::{DiscoveredBackup, PhysicalColumn, TablePhysicalLayout, discover_catalog};
pub use container::{
    BakContainer, CompressedChunkDesc, CompressionAlgorithm, ContainerFormat,
    MAX_TOTAL_UNCOMPRESSED_BYTES, SeekIndexEntry, decompress_mssqlbak_v2, detect_format,
};
pub use error::{BakError, BakResult};
pub use mtf::{MtfBlockHeader, MtfStreamHeader, extract_mqda_pages, iter_mqda_pages};
pub use page::{
    PAGE_HEADER_SIZE, PAGE_SIZE, Page, PageHeader, PageLsn, PageType, parse_page_header,
};
pub use record::{ParsedRecord, RecordType, VarColumnSlice, parse_record};
pub use source::{MssqlBakConfig, MssqlBakSource};
pub use xpress::{
    MAX_XPRESS_CHUNK_OUTPUT, XpressHuffmanDecoder, decompress_xpress_huffman,
    decompress_xpress_huffman_budgeted,
};
