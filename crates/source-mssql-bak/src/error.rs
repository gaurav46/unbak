//! Typed, value-free error definitions for the SQL Server `.bak` decoder.
//!
//! Every error identifies *what* failed and *where* (byte offset, chunk index, page id, slot,
//! table, or column name) and never embeds decoded row values or sensitive payloads.

use thiserror::Error;
use unbak_core::Error as CoreError;

/// Result alias for `source-mssql-bak` operations.
pub type BakResult<T> = std::result::Result<T, BakError>;

/// Errors produced while parsing or decoding a SQL Server `.bak` file.
#[derive(Debug, Error)]
pub enum BakError {
    /// Unexpected end of input while reading a fixed structure or slice.
    #[error("unexpected EOF in {context} at offset {offset} (needed {needed} bytes)")]
    UnexpectedEof {
        /// Parser layer or structure name.
        context: &'static str,
        /// Byte offset within the enclosing buffer or stream.
        offset: usize,
        /// Minimum bytes required at `offset`.
        needed: usize,
    },

    /// Malformed or unrecognized container header (`TAPE` or `MSSQLBAK`).
    #[error("invalid backup container at offset {offset}: {detail}")]
    InvalidContainer {
        /// Byte offset where validation failed.
        offset: usize,
        /// Value-free description of the structural violation.
        detail: &'static str,
    },

    /// Unsupported backup container version, compression algorithm, or encryption feature.
    #[error("unsupported backup feature: {detail}")]
    UnsupportedFeature {
        /// Static description of the unsupported feature.
        detail: &'static str,
    },

    /// Corrupt or hostile MS-XCA XPRESS compressed stream.
    #[error("invalid MS-XCA XPRESS stream at input offset {offset}: {detail}")]
    InvalidXpress {
        /// Byte offset inside the compressed chunk payload.
        offset: usize,
        /// Value-free description of the decode failure.
        detail: &'static str,
    },

    /// Corrupt or hostile RFC 8878 ZSTD compressed stream (SQL Server 2025).
    #[error("invalid ZSTD stream at input offset {offset}: {detail}")]
    InvalidZstd {
        /// Byte offset inside the compressed chunk payload.
        offset: usize,
        /// Value-free description of the decode failure.
        detail: &'static str,
    },

    /// Backup stream or TDE page encryption/decryption failure (never contains key bytes or plaintext).
    #[error("backup/TDE cryptographic error: {detail}")]
    Crypto {
        /// Value-free description of the cryptographic failure.
        detail: &'static str,
    },

    /// Differential backup LSN chain does not match the full base backup (fail-closed).
    #[error("differential LSN chain mismatch: {detail}")]
    LsnChainMismatch {
        /// Value-free description of the LSN continuity violation.
        detail: &'static str,
    },

    /// Corrupt or malformed SQL Server columnstore segment or dictionary.
    #[error("invalid columnstore structure: {detail}")]
    InvalidColumnstore {
        /// Value-free description of the columnstore failure.
        detail: &'static str,
    },

    /// Decompressed output or loop iteration exceeded configured bomb-protection caps.
    #[error("decompression limit exceeded in {context}: {actual} > cap {limit}")]
    DecompressionBomb {
        /// Parser layer that tripped the cap.
        context: &'static str,
        /// Observed size or iteration count.
        actual: usize,
        /// Configured upper bound.
        limit: usize,
    },

    /// Corrupt or malformed MTF 1.0 descriptor block or stream header.
    #[error("invalid MTF structure at offset {offset}: {detail}")]
    InvalidMtf {
        /// Byte offset within the MTF stream.
        offset: usize,
        /// Value-free description of the violation.
        detail: &'static str,
    },

    /// Malformed 8 KiB SQL Server page header or slot array.
    #[error("invalid SQL Server page ({file_id}:{page_id}): {detail}")]
    InvalidPage {
        /// Database file id from the page header (0 if unavailable).
        file_id: i16,
        /// Page id from the page header (0 if unavailable).
        page_id: i32,
        /// Value-free description of the violation.
        detail: &'static str,
    },

    /// Malformed data record or out-of-bounds column slice inside a page.
    #[error("invalid record on page ({file_id}:{page_id}) slot {slot}: {detail}")]
    InvalidRecord {
        /// Database file id.
        file_id: i16,
        /// Page id.
        page_id: i32,
        /// Zero-based slot index on the page.
        slot: u16,
        /// Value-free description of the violation.
        detail: &'static str,
    },

    /// Cycle detected while traversing a row-overflow or LOB pointer chain.
    #[error("LOB pointer cycle detected at page ({file_id}:{page_id}) slot {slot}")]
    LobCycle {
        /// Database file id of the revisited LOB node.
        file_id: i16,
        /// Page id of the revisited LOB node.
        page_id: i32,
        /// Slot index of the revisited LOB node.
        slot: u16,
    },

    /// Malformed row-overflow pointer or LOB fragment structure.
    #[error("invalid LOB structure at page ({file_id}:{page_id}) slot {slot}: {detail}")]
    InvalidLob {
        /// Database file id (0 if pointer-level).
        file_id: i16,
        /// Page id (0 if pointer-level).
        page_id: i32,
        /// Slot index (0 if pointer-level).
        slot: u16,
        /// Value-free description of the structural violation.
        detail: &'static str,
    },

    /// Wire-encoding decode failure for a projected column value (never includes the value).
    #[error("failed to decode column `{column}` ({sql_type}): {detail}")]
    InvalidValue {
        /// Column name (metadata only).
        column: String,
        /// SQL Server native type name.
        sql_type: String,
        /// Value-free reason decoding failed.
        detail: &'static str,
    },

    /// System catalog metadata could not be reconstructed from the backup.
    #[error("catalog discovery failed: {detail}")]
    Catalog {
        /// Value-free description of the catalog error.
        detail: &'static str,
    },

    /// Requested table does not exist in the discovered backup catalog.
    #[error("table `{table}` not found in backup catalog")]
    UnknownTable {
        /// Schema-qualified table name.
        table: String,
    },

    /// Arithmetic overflow on an untrusted length or offset calculation.
    #[error("arithmetic overflow in {context}")]
    Overflow {
        /// Subsystem where the overflow occurred.
        context: &'static str,
    },

    /// Core runtime error (budget, cancellation, Arrow, type mapping, I/O).
    #[error(transparent)]
    Core(#[from] CoreError),
}

impl From<BakError> for CoreError {
    fn from(err: BakError) -> Self {
        match err {
            BakError::Core(core) => core,
            other => CoreError::data("source-mssql-bak", other.to_string()),
        }
    }
}
