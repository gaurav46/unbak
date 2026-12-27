//! Core error types, failure classification (`Data`, `Transient`, `Bug`), and structured
//! failure origin attribution (`Source`, `Sink`, `Policy`, `Worker`, `ControlPlane`).

use std::fmt;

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

/// Structured subsystem origin for a partition or pipeline failure.
///
/// Used by workers, the control plane, and the UI runs triage view to attribute failures to the
/// responsible connector, policy, worker runtime, or control plane without inspecting raw logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureOrigin {
    /// Source connection, backup reader, or upstream database error.
    Source,
    /// Target sink staging, write, or commit error.
    Sink,
    /// Policy definition, projection, transform, or de-identification key error.
    Policy,
    /// Local worker runtime, memory budget, configuration, or task-join error.
    Worker,
    /// Control-plane HTTP, authentication, or partition lease error.
    ControlPlane,
}

impl FailureOrigin {
    /// Canonical lowercase wire label stored on `RunPartition.failure_origin`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Sink => "sink",
            Self::Policy => "policy",
            Self::Worker => "worker",
            Self::ControlPlane => "control_plane",
        }
    }
}

impl fmt::Display for FailureOrigin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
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

            Self::KeyProviderUnavailable | Self::Invariant { .. } => ErrorKind::Bug,
        }
    }

    /// Returns `true` when the failure is transient and not an explicit cancellation or
    /// non-retryable authentication/authorization failure.
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Transient { detail, .. } => !detail_indicates_auth(detail),
            Self::Io(_) => true,
            _ => false,
        }
    }

    /// Infer the default [`FailureOrigin`] from this core error when stage context is not attached.
    #[must_use]
    pub fn failure_origin(&self) -> FailureOrigin {
        match self {
            Self::EmptyProjection { .. }
            | Self::UnknownColumn { .. }
            | Self::KeyNotFound { .. }
            | Self::KeyProviderUnavailable => FailureOrigin::Policy,
            Self::DuplicatePartition { .. } => FailureOrigin::Sink,
            Self::InvalidInput { context, .. }
            | Self::Transient { context, .. }
            | Self::Arrow { context, .. } => origin_from_context(context),
            Self::BudgetExceeded { .. }
            | Self::BudgetClosed
            | Self::Cancelled
            | Self::Type(_)
            | Self::Io(_)
            | Self::Invariant { .. } => FailureOrigin::Worker,
        }
    }

    /// Refined, value-free error category label suitable for partition triage (`"auth"`,
    /// `"config"`, `"rate_limit"`, `"transient"`, `"data"`, or `"bug"`).
    #[must_use]
    pub fn category_label(&self) -> &'static str {
        match self {
            Self::KeyNotFound { .. } | Self::KeyProviderUnavailable => "config",
            Self::Transient { detail, .. } => {
                if detail_indicates_rate_limit(detail) {
                    "rate_limit"
                } else if detail_indicates_auth(detail) {
                    "auth"
                } else {
                    "transient"
                }
            }
            Self::InvalidInput { detail, .. } => {
                if detail_indicates_auth(detail) {
                    "auth"
                } else if detail_indicates_config(detail) {
                    "config"
                } else {
                    "data"
                }
            }
            _ => match self.kind() {
                ErrorKind::Data => "data",
                ErrorKind::Transient => "transient",
                ErrorKind::Bug => "bug",
            },
        }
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

fn origin_from_context(context: &str) -> FailureOrigin {
    if context.starts_with("source")
        || context.contains("postgres")
        || context.contains("mssql")
        || context.contains("bak")
    {
        FailureOrigin::Source
    } else if context.starts_with("sink")
        || context.contains("clickhouse")
        || context.contains("iceberg")
    {
        FailureOrigin::Sink
    } else if context.starts_with("policy")
        || context.contains("deid")
        || context.contains("transform")
        || context.contains("key")
    {
        FailureOrigin::Policy
    } else {
        FailureOrigin::Worker
    }
}

fn contains_http_status(lower: &str, code: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut offset = 0;
    while let Some(rel) = lower[offset..].find(code) {
        let start = offset + rel;
        let end = start + code.len();
        let left_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let right_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            let prev_word = lower[..start]
                .split(|c: char| !c.is_ascii_alphanumeric())
                .rfind(|tok| !tok.is_empty() && !tok.bytes().all(|b| b.is_ascii_digit()));
            if matches!(prev_word, Some("http" | "status" | "code")) {
                return true;
            }
        }
        offset = end;
    }
    false
}

fn detail_indicates_rate_limit(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    contains_http_status(&lower, "429")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("throttl")
}

fn detail_indicates_auth(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    contains_http_status(&lower, "401")
        || contains_http_status(&lower, "403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
        || lower.contains("authentication")
        || lower.contains("credential")
        || lower.contains("permission denied")
        || lower.contains("access denied")
}

fn detail_indicates_config(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("invalid config")
        || lower.contains("invalid configuration")
        || lower.contains("misconfigur")
        || lower.contains("missing config")
}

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
            Error::bug("broken invariant"),
        ] {
            assert_eq!(bug_err.kind(), ErrorKind::Bug);
            assert!(!bug_err.is_retryable());
        }
    }

    #[test]
    fn failure_origin_and_category_label_classify_core_errors() {
        assert_eq!(FailureOrigin::Source.as_str(), "source");
        assert_eq!(FailureOrigin::Sink.as_str(), "sink");
        assert_eq!(FailureOrigin::Policy.as_str(), "policy");
        assert_eq!(FailureOrigin::Worker.as_str(), "worker");
        assert_eq!(FailureOrigin::ControlPlane.as_str(), "control_plane");
        assert_eq!(FailureOrigin::ControlPlane.to_string(), "control_plane");

        let key_err = Error::KeyNotFound {
            key_id: "kms/prod-key".to_owned(),
        };
        assert_eq!(key_err.failure_origin(), FailureOrigin::Policy);
        assert_eq!(key_err.category_label(), "config");

        let rate_err = Error::transient("sink_clickhouse", "HTTP 429 too many requests");
        assert_eq!(rate_err.failure_origin(), FailureOrigin::Sink);
        assert_eq!(rate_err.category_label(), "rate_limit");

        let auth_err = Error::data("source_postgres", "authentication failed (HTTP 401)");
        assert_eq!(auth_err.failure_origin(), FailureOrigin::Source);
        assert_eq!(auth_err.category_label(), "auth");

        let cfg_err = Error::data("sink_iceberg", "invalid configuration for warehouse");
        assert_eq!(cfg_err.failure_origin(), FailureOrigin::Sink);
        assert_eq!(cfg_err.category_label(), "config");

        let dup_err = Error::DuplicatePartition {
            partition_id: "p01".to_owned(),
        };
        assert_eq!(dup_err.failure_origin(), FailureOrigin::Sink);
        assert_eq!(dup_err.category_label(), "data");
    }

    #[test]
    fn numeric_substrings_do_not_false_positive_as_http_status_codes() {
        for detail in [
            "4012 rows failed to decode",
            "connection reset on port 4030",
            "connection reset on port 403",
            "read timeout at byte offset 429",
            "failed after 401 rows",
            "page 4290 checksum mismatch",
        ] {
            let transient = Error::transient("source_postgres", detail);
            assert_eq!(
                transient.category_label(),
                "transient",
                "unexpected classification for `{detail}`"
            );
            assert!(transient.is_retryable());

            let data = Error::data("source_postgres", detail);
            assert_eq!(
                data.category_label(),
                "data",
                "unexpected classification for `{detail}`"
            );
        }

        // Legitimate HTTP status contexts still match and auth is non-retryable.
        let transient_auth = Error::transient("source_postgres", "HTTP 401 unauthorized");
        assert_eq!(transient_auth.category_label(), "auth");
        assert!(!transient_auth.is_retryable());

        let http11_403 = Error::transient("sink_iceberg", "HTTP/1.1 403");
        assert_eq!(http11_403.category_label(), "auth");
        assert!(!http11_403.is_retryable());

        let status_429 = Error::transient("sink_clickhouse", "status=429");
        assert_eq!(status_429.category_label(), "rate_limit");
        assert!(status_429.is_retryable());
    }
}
