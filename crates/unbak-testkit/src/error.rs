//! Typed error definitions for `unbak-testkit`.
//!
//! All error messages include only structural identifiers (file paths, column names, row
//! indices, type names, counts, and static reasons) — never raw row, cell, or canary values
//! (ADR 0009).

use std::path::PathBuf;

use thiserror::Error;

/// Error returned by `unbak-testkit` loaders, fixture builders, and manifest verifiers.
#[derive(Debug, Error)]
pub enum TestkitError {
    /// Filesystem I/O failure when reading or writing a fixture or cache file.
    #[error("I/O error for `{path}`: {source}")]
    Io {
        /// File or directory path involved in the operation.
        path: PathBuf,
        /// Underlying I/O error.
        #[source]
        source: std::io::Error,
    },

    /// JSON deserialization failure.
    #[error("JSON parse error in {context}: {source}")]
    Json {
        /// Structural description of the document being parsed.
        context: String,
        /// Underlying `serde_json` error.
        #[source]
        source: serde_json::Error,
    },

    /// Apache Arrow schema, array, or IPC error.
    #[error("Arrow error in {context}: {source}")]
    Arrow {
        /// Operation that produced the Arrow error.
        context: String,
        /// Underlying Arrow error.
        #[source]
        source: arrow_schema::ArrowError,
    },

    /// Failure mapping a declared SQL native type through `unbak_types::MssqlTypeMapper`.
    #[error("type mapping error for column `{column}` (sql_type `{sql_type}`): {source}")]
    TypeMapping {
        /// Column name in the oracle schema.
        column: String,
        /// Declared SQL Server type specification.
        sql_type: String,
        /// Underlying `unbak_types::TypeError`.
        #[source]
        source: unbak_types::TypeError,
    },

    /// Oracle or canary document format version does not match the supported version.
    #[error("unsupported format version in {context}: expected {expected}, found {actual}")]
    UnsupportedFormatVersion {
        /// Document type or path label.
        context: String,
        /// Expected format version.
        expected: u32,
        /// Actual format version present in the document.
        actual: u32,
    },

    /// Declared row or entry count does not match the actual array length.
    #[error("count mismatch in {context}: declared {declared}, actual {actual}")]
    CountMismatch {
        /// Document type or table identifier.
        context: String,
        /// Count declared in document metadata.
        declared: usize,
        /// Actual number of items present.
        actual: usize,
    },

    /// Structural or schema validation failure in an oracle or manifest document.
    #[error("invalid fixture in {context}: {reason}")]
    InvalidFixture {
        /// Document or table context.
        context: String,
        /// Static structural reason (never contains raw row or canary values).
        reason: String,
    },

    /// A single cell in an oracle JSON document failed typed decoding.
    ///
    /// Never contains the raw cell value (ADR 0009).
    #[error("invalid cell at row {row_idx}, column `{column}`: {reason}")]
    InvalidCell {
        /// Zero-based row index.
        row_idx: usize,
        /// Column name.
        column: String,
        /// Data-safe static reason explaining why parsing failed.
        reason: &'static str,
    },

    /// Invalid configuration or missing required environment variable.
    #[error("invalid testkit configuration: {reason}")]
    InvalidConfig {
        /// Data-safe static explanation.
        reason: &'static str,
    },

    /// SHA-256 digest verification failed for a cached factory artifact.
    #[error("SHA-256 mismatch for artifact `{artifact}`: expected {expected}, actual {actual}")]
    ChecksumMismatch {
        /// Artifact filename inside the factory cache directory.
        artifact: String,
        /// Expected lowercase hex SHA-256 digest from `manifest.json`.
        expected: String,
        /// Computed lowercase hex SHA-256 digest of the file on disk.
        actual: String,
    },
}

/// Convenience result alias for `unbak-testkit` operations.
pub type Result<T> = std::result::Result<T, TestkitError>;
