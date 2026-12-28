//! Typed errors for `source-postgres`.
//!
//! All error variants report structural metadata only (byte offsets, row/field indices, table or
//! column identifiers, and static reasons) — never raw cell values or secret material (ADR 0009).

use thiserror::Error;
use unbak_core::Error as CoreError;
use unbak_types::TypeError;

/// Convenience result alias for `source-postgres`.
pub type PgResult<T> = std::result::Result<T, PgSourceError>;

/// Errors produced while mapping PostgreSQL types, generating `COPY` SQL, decoding/encoding
/// `PGCOPY` binary streams, or executing backend operations.
#[derive(Debug, Error)]
pub enum PgSourceError {
    /// Core runtime error (budget exhaustion, cancellation, unknown column, etc.).
    #[error(transparent)]
    Core(#[from] CoreError),

    /// Canonical type-system or mapper validation error.
    #[error(transparent)]
    Type(#[from] TypeError),

    /// Requested table does not exist in the discovered PostgreSQL catalog.
    #[error("table `{table}` not found in PostgreSQL catalog")]
    UnknownTable {
        /// Schema-qualified table identifier.
        table: String,
    },

    /// Invalid SQL identifier (empty or contains an embedded NUL byte).
    #[error("invalid PostgreSQL identifier: {reason}")]
    InvalidIdentifier {
        /// Static explanation of why the identifier was rejected.
        reason: &'static str,
    },

    /// Row predicate failed strict AST parsing, column validation, or SQL rendering.
    #[error("invalid row predicate for table `{table}`: {reason}")]
    InvalidPredicate {
        /// Schema-qualified table identifier.
        table: String,
        /// Safe, value-free validation reason.
        reason: String,
    },

    /// Invalid partition specification or key-range bounds.
    #[error("invalid partition specification: {reason}")]
    InvalidPartition {
        /// Safe, value-free explanation.
        reason: String,
    },

    /// `PGCOPY` binary header failed signature, critical-flags, or extension-length validation.
    #[error("invalid PGCOPY header at byte offset {offset}: {reason}")]
    InvalidCopyHeader {
        /// Byte offset within the `PGCOPY` stream.
        offset: usize,
        /// Static explanation of the header error.
        reason: &'static str,
    },

    /// `PGCOPY` stream terminated prematurely before a complete header, tuple, field, or trailer.
    #[error("unexpected EOF in PGCOPY stream at byte offset {offset}: {reason}")]
    UnexpectedEof {
        /// Byte offset where truncation was detected.
        offset: usize,
        /// Static description of what was expected.
        reason: &'static str,
    },

    /// Malformed tuple framing (unexpected field count, invalid negative count, trailing garbage).
    #[error("malformed PGCOPY tuple at row {row_index}, byte offset {offset}: {reason}")]
    MalformedTuple {
        /// Zero-based row index within the stream.
        row_index: usize,
        /// Byte offset within the stream.
        offset: usize,
        /// Safe, value-free explanation.
        reason: String,
    },

    /// Malformed field framing or payload (invalid length, invalid UTF-8, invalid numeric digits,
    /// epoch overflow, unexpected `NULL` in a non-nullable column, etc.).
    #[error(
        "malformed PGCOPY field at row {row_index}, column {col_index} (`{column}`), byte offset {offset}: {reason}"
    )]
    MalformedField {
        /// Zero-based row index within the stream.
        row_index: usize,
        /// Zero-based column index within the tuple.
        col_index: usize,
        /// Column name from the projected schema.
        column: String,
        /// Byte offset within the stream.
        offset: usize,
        /// Safe, value-free explanation.
        reason: String,
    },

    /// A field length or row count exceeded configured bomb-protection caps.
    #[error("PGCOPY resource limit exceeded at byte offset {offset}: {reason}")]
    LimitExceeded {
        /// Byte offset within the stream.
        offset: usize,
        /// Safe, value-free limit description.
        reason: String,
    },

    /// Attempted to encode or decode an Arrow type unsupported by the `PGCOPY` binary codec.
    #[error("unsupported Arrow data type for PGCOPY column `{column}`: {arrow_type}")]
    UnsupportedArrowType {
        /// Column name.
        column: String,
        /// Formatted Arrow `DataType` name.
        arrow_type: String,
    },

    /// Retryable transient backend or transport failure (network timeout, connection reset, etc.).
    #[error("transient PostgreSQL backend failure in {context}: {detail}")]
    BackendTransient {
        /// Static operation name.
        context: &'static str,
        /// Safe, value-free operational detail.
        detail: String,
    },

    /// A persisted PostgreSQL `ctid` checkpoint cursor is no longer valid (for example after
    /// concurrent `VACUUM FULL`, `CLUSTER`, or schema rewrite) and requires fallback to row 0.
    #[error("invalidated PostgreSQL ctid checkpoint cursor for table `{table}`: {detail}")]
    InvalidCtidCursor {
        /// Schema-qualified table identifier.
        table: String,
        /// Safe, value-free explanation.
        detail: String,
    },

    /// Malformed `pgoutput` logical replication wire message.
    #[error("malformed pgoutput WAL message at byte offset {offset}: {reason}")]
    MalformedWalMessage {
        /// Byte offset within the `pgoutput` message payload.
        offset: usize,
        /// Safe, value-free explanation.
        reason: String,
    },

    /// PostgreSQL logical replication preflight check failed (`wal_level`, privilege, or publication).
    #[error("PostgreSQL WAL CDC preflight failed: {reason}")]
    WalPreflightFailed {
        /// Actionable, value-free diagnostic message.
        reason: String,
    },

    /// Backend does not implement WAL logical replication methods.
    #[error("PostgreSQL backend does not support WAL logical replication ({operation})")]
    WalNotSupported {
        /// Static operation name.
        operation: &'static str,
    },

    /// Encountered an unchanged `TOASTed` column (`'u'`) in a `pgoutput` tuple without a concrete
    /// value, which cannot be safely materialized without overwriting existing downstream data.
    #[error(
        "pgoutput tuple for table `{table}` column `{column}` contains an unchanged TOASTed value ('u'); configure `ALTER TABLE {table} REPLICA IDENTITY FULL` or exclude the TOASTed column from the projection"
    )]
    UnchangedToastColumn {
        /// Schema-qualified table identifier.
        table: String,
        /// Projected column name.
        column: String,
    },

    /// Received a `TRUNCATE` WAL message for a tracked CDC table, which cannot be represented as
    /// row-level tombstones without an initial snapshot resync.
    #[error(
        "pgoutput TRUNCATE received for tracked table `{table}`; reset the LSN checkpoint and run a fresh initial snapshot to stay consistent"
    )]
    UnsupportedWalTruncate {
        /// Schema-qualified table identifier.
        table: String,
    },
}

impl From<PgSourceError> for CoreError {
    fn from(err: PgSourceError) -> Self {
        match err {
            PgSourceError::Core(core) => core,
            PgSourceError::Type(ty) => Self::Type(ty),
            PgSourceError::BackendTransient { context, detail } => Self::transient(context, detail),
            other => Self::data("source_postgres", other.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use unbak_core::ErrorKind;

    use super::*;

    #[test]
    fn pg_source_error_maps_to_expected_core_error_kinds() {
        let core_err: CoreError = PgSourceError::Core(CoreError::Cancelled).into();
        assert!(matches!(core_err, CoreError::Cancelled));

        let ty_err: CoreError = PgSourceError::Type(TypeError::Unsupported {
            source_kind: "postgres",
            native_type: "xml".to_owned(),
            reason: "unsupported",
        })
        .into();
        assert!(matches!(ty_err, CoreError::Type(_)));

        let transient_err: CoreError = PgSourceError::BackendTransient {
            context: "pg_copy",
            detail: "connection reset".to_owned(),
        }
        .into();
        assert_eq!(transient_err.kind(), ErrorKind::Transient);
        assert!(transient_err.is_retryable());

        let data_err: CoreError = PgSourceError::UnknownTable {
            table: "public.missing".to_owned(),
        }
        .into();
        assert_eq!(data_err.kind(), ErrorKind::Data);
        assert!(!data_err.is_retryable());
    }
}
