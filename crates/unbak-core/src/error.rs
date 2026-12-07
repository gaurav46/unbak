//! Core error types and failure classification (`Data`, `Transient`, `Bug`).

use arrow_schema::ArrowError;
use thiserror::Error;

/// Coarse failure classification used by workers and coordinators to decide retry policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorKind {
    /// Corrupt/hostile input, invalid selection or schema, or request exceeding capacity.
    ///
    /// Fail the partition or run immediately; do not retry.
    Data,
    /// Transient I/O, network, cancellation, or closed-budget failure.
    ///
    /// Retryable with backoff (except when explicitly cancelled).
    Transient,
    /// Broken internal invariant or contract violation.
    Bug,
}

/// Core error type shared across unbak traits and pipeline stages.
///
/// Error messages identify *what* failed and *where* (table, column, partition, budget bounds)
/// and must never embed row values, samples, or key material.
#[derive(Debug, Error)]
pub enum Error {
    /// Hostile, malformed, or contract-violating input data or parameters.
    #[error("invalid input in {context}: {detail}")]
    InvalidInput {
        /// Subsystem or method name where validation failed.
        context: &'static str,
        /// Safe, value-free description of the violation.
        detail: String,
    },

    /// A selection or sample request supplied an empty projection, violating deny-by-default.
    #[error("empty projection is forbidden for table `{table}` (deny-by-default)")]
    EmptyProjection {
        /// Target table identifier.
        table: String,
    },

    /// A projection referenced a column that does not exist in the table schema.
    #[error("column `{column}` does not exist in table `{table}`")]
    UnknownColumn {
        /// Target table identifier.
        table: String,
        /// Missing column name.
        column: String,
    },

    /// A sink received a duplicate write or commit entry for the same partition id.
    #[error("duplicate partition write for partition `{partition_id}`")]
    DuplicatePartition {
        /// Hex-encoded deterministic partition identifier.
        partition_id: String,
    },

    /// A single byte-budget reservation exceeded the budget's total capacity.
    #[error("budget request of {requested} bytes exceeds total capacity of {capacity} bytes")]
    BudgetExceeded {
        /// Requested byte count.
        requested: usize,
        /// Total configured capacity of the budget.
        capacity: usize,
    },

    /// The byte budget was closed while waiting for or requesting permits.
    #[error("byte budget is closed")]
    BudgetClosed,

    /// The operation observed cancellation via its [`tokio_util::sync::CancellationToken`].
    #[error("operation cancelled")]
    Cancelled,

    /// Retryable operational failure (storage/network/sink hiccup).
    #[error("transient failure in {context}: {detail}")]
    Transient {
        /// Subsystem or method name.
        context: &'static str,
        /// Safe operational description.
        detail: String,
    },

    /// A requested key identifier was not found in the active [`crate::KeyProvider`].
    #[error("key `{key_id}` not found")]
    KeyNotFound {
        /// Logical key identifier (never key material).
        key_id: String,
    },

    /// A stage requested key material, but no [`crate::KeyProvider`] was configured on [`crate::Ctx`].
    #[error("no key provider configured in execution context")]
    KeyProviderUnavailable,

    /// A requested source or sink kind is not registered in [`crate::ConnectorRegistry`].
    #[error("{role} connector `{kind}` is not registered")]
    ConnectorNotFound {
        /// Connector role (`"source"` or `"sink"`).
        role: &'static str,
        /// Requested connector kind.
        kind: String,
    },

    /// Logical or native type mapping error.
    #[error(transparent)]
    Type(#[from] unbak_types::TypeError),

    /// Apache Arrow error scrubbed to static context and variant kind so row values never leak.
    #[error("arrow error in {context} ({kind})")]
    Arrow {
        /// Subsystem or operation where the Arrow error occurred.
        context: &'static str,
        /// Static, value-free classification of the underlying `ArrowError` variant.
        kind: &'static str,
    },

    /// Standard I/O error (classified as transient).
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),

    /// Broken internal invariant.
    #[error("internal invariant violated: {detail}")]
    Invariant {
        /// Safe description of the broken invariant.
        detail: String,
    },
}

impl Error {
    /// Classify this error into [`ErrorKind`].
    pub fn kind(&self) -> ErrorKind {
        match self {
            Self::InvalidInput { .. }
            | Self::EmptyProjection { .. }
            | Self::UnknownColumn { .. }
            | Self::DuplicatePartition { .. }
            | Self::BudgetExceeded { .. }
            | Self::KeyNotFound { .. }
            | Self::Type(_)
            | Self::Arrow { .. } => ErrorKind::Data,

            Self::BudgetClosed | Self::Cancelled | Self::Transient { .. } | Self::Io(_) => {
                ErrorKind::Transient
            }

            Self::KeyProviderUnavailable
            | Self::ConnectorNotFound { .. }
            | Self::Invariant { .. } => ErrorKind::Bug,
        }
    }

    /// Returns `true` when the failure is transient and not an explicit cancellation.
    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Transient { .. } | Self::Io(_))
    }

    /// Construct a [`ErrorKind::Data`] error with a static context label and safe detail string.
    pub fn data(context: &'static str, detail: impl Into<String>) -> Self {
        Self::InvalidInput {
            context,
            detail: detail.into(),
        }
    }

    /// Construct a [`ErrorKind::Transient`] error with a static context label and safe detail.
    pub fn transient(context: &'static str, detail: impl Into<String>) -> Self {
        Self::Transient {
            context,
            detail: detail.into(),
        }
    }

    /// Construct a [`ErrorKind::Bug`] invariant-violation error.
    pub fn bug(detail: impl Into<String>) -> Self {
        Self::Invariant {
            detail: detail.into(),
        }
    }

    /// Construct a scrubbed [`Error::Arrow`] from an [`ArrowError`], discarding any inner message
    /// payload so raw row or cell values can never leak into logs or error strings.
    pub fn arrow(context: &'static str, err: &ArrowError) -> Self {
        let kind = match err {
            ArrowError::NotYetImplemented(_) => "not_yet_implemented",
            ArrowError::ExternalError(_) => "external",
            ArrowError::CastError(_) => "cast",
            ArrowError::MemoryError(_) => "memory",
            ArrowError::ParseError(_) => "parse",
            ArrowError::SchemaError(_) => "schema",
            ArrowError::ComputeError(_) => "compute",
            ArrowError::DivideByZero => "divide_by_zero",
            ArrowError::ArithmeticOverflow(_) => "arithmetic_overflow",
            ArrowError::CsvError(_) => "csv",
            ArrowError::JsonError(_) => "json",
            ArrowError::IoError(_, _) => "io",
            ArrowError::InvalidArgumentError(_) => "invalid_argument",
            ArrowError::ParquetError(_) => "parquet",
            ArrowError::CDataInterface(_) => "c_data_interface",
            ArrowError::DictionaryKeyOverflowError => "dictionary_key_overflow",
            ArrowError::RunEndIndexOverflowError => "run_end_index_overflow",
            ArrowError::OffsetOverflowError(_) => "offset_overflow",
            ArrowError::AvroError(_) => "avro",
            _ => "other",
        };
        Self::Arrow { context, kind }
    }
}

/// Convenience result alias for `unbak-core`.
pub type Result<T> = std::result::Result<T, Error>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_kind_classification_matches_contract() {
        assert_eq!(Error::data("decoder", "bad header").kind(), ErrorKind::Data);
        assert_eq!(
            Error::BudgetExceeded {
                requested: 10,
                capacity: 5
            }
            .kind(),
            ErrorKind::Data
        );
        assert!(!Error::data("decoder", "bad header").is_retryable());

        let transient = Error::transient("storage", "timeout");
        assert_eq!(transient.kind(), ErrorKind::Transient);
        assert!(transient.is_retryable());

        assert_eq!(Error::Cancelled.kind(), ErrorKind::Transient);
        assert!(!Error::Cancelled.is_retryable());

        assert_eq!(Error::bug("unexpected state").kind(), ErrorKind::Bug);
        assert!(!Error::bug("unexpected state").is_retryable());
    }

    #[test]
    fn arrow_error_scrubs_inner_message_to_prevent_value_leaks() {
        let raw = ArrowError::ParseError("CANARY_VALUE_99999".to_owned());
        let scrubbed = Error::arrow("decode_batch", &raw);
        assert_eq!(scrubbed.kind(), ErrorKind::Data);
        assert!(!format!("{scrubbed}").contains("CANARY_VALUE_99999"));
        assert!(!format!("{scrubbed:?}").contains("CANARY_VALUE_99999"));
        assert_eq!(format!("{scrubbed}"), "arrow error in decode_batch (parse)");
    }

    #[test]
    fn arrow_error_maps_all_variants_without_leaking_inner_messages() {
        let canary = "CANARY_SECRET_12345";
        let cases: Vec<(ArrowError, &'static str)> = vec![
            (
                ArrowError::NotYetImplemented(canary.to_owned()),
                "not_yet_implemented",
            ),
            (
                ArrowError::ExternalError(Box::new(std::io::Error::other(canary))),
                "external",
            ),
            (ArrowError::CastError(canary.to_owned()), "cast"),
            (ArrowError::MemoryError(canary.to_owned()), "memory"),
            (ArrowError::ParseError(canary.to_owned()), "parse"),
            (ArrowError::SchemaError(canary.to_owned()), "schema"),
            (ArrowError::ComputeError(canary.to_owned()), "compute"),
            (ArrowError::DivideByZero, "divide_by_zero"),
            (
                ArrowError::ArithmeticOverflow(canary.to_owned()),
                "arithmetic_overflow",
            ),
            (ArrowError::CsvError(canary.to_owned()), "csv"),
            (ArrowError::JsonError(canary.to_owned()), "json"),
            (
                ArrowError::IoError(canary.to_owned(), std::io::Error::other(canary)),
                "io",
            ),
            (
                ArrowError::InvalidArgumentError(canary.to_owned()),
                "invalid_argument",
            ),
            (ArrowError::ParquetError(canary.to_owned()), "parquet"),
            (
                ArrowError::CDataInterface(canary.to_owned()),
                "c_data_interface",
            ),
            (
                ArrowError::DictionaryKeyOverflowError,
                "dictionary_key_overflow",
            ),
            (
                ArrowError::RunEndIndexOverflowError,
                "run_end_index_overflow",
            ),
            (ArrowError::OffsetOverflowError(42), "offset_overflow"),
            (ArrowError::AvroError(canary.to_owned()), "avro"),
            (ArrowError::IpcError(canary.to_owned()), "other"),
        ];

        for (raw, expected_kind) in cases {
            let scrubbed = Error::arrow("ctx", &raw);
            let rendered = scrubbed.to_string();
            assert_eq!(rendered, format!("arrow error in ctx ({expected_kind})"));
            assert!(!rendered.contains(canary));
            assert_eq!(scrubbed.kind(), ErrorKind::Data);
            assert!(!scrubbed.is_retryable());
        }
    }

    #[test]
    fn all_error_variants_report_expected_kind_and_retryability() {
        let data_errors = vec![
            Error::EmptyProjection {
                table: "dbo.t".to_owned(),
            },
            Error::UnknownColumn {
                table: "dbo.t".to_owned(),
                column: "c".to_owned(),
            },
            Error::DuplicatePartition {
                partition_id: "abc".to_owned(),
            },
            Error::KeyNotFound {
                key_id: "k1".to_owned(),
            },
            Error::from(unbak_types::TypeError::InvalidFixedSizeBinary { length: 0 }),
        ];
        for err in data_errors {
            assert_eq!(err.kind(), ErrorKind::Data);
            assert!(!err.is_retryable());
        }

        assert_eq!(Error::BudgetClosed.kind(), ErrorKind::Transient);
        assert!(!Error::BudgetClosed.is_retryable());

        let io_err = Error::from(std::io::Error::other("disk hiccup"));
        assert_eq!(io_err.kind(), ErrorKind::Transient);
        assert!(io_err.is_retryable());

        for bug_err in [
            Error::KeyProviderUnavailable,
            Error::ConnectorNotFound {
                role: "sink",
                kind: "missing".to_owned(),
            },
            Error::bug("broken invariant"),
        ] {
            assert_eq!(bug_err.kind(), ErrorKind::Bug);
            assert!(!bug_err.is_retryable());
        }
    }
}
