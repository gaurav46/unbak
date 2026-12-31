//! Typed errors for `unbak-deid` (never embedding raw row values or key material).

use arrow_schema::ArrowError;
use thiserror::Error;

/// Errors produced during de-identification transform construction or execution.
///
/// Messages carry only column names, logical/Arrow types, and static operation labels — never
/// cell values, entity keys, or secret key bytes.
#[derive(Debug, Error)]
pub enum DeidError {
    /// Required key reference was missing from the loaded key map.
    #[error("required de-identification key `{key_ref}` is missing")]
    MissingKey {
        /// Logical key identifier.
        key_ref: String,
    },

    /// Expected column from the compiled projection was absent from the input Arrow batch.
    #[error("expected column `{column}` not found in input batch")]
    MissingColumn {
        /// Missing column name.
        column: String,
    },

    /// Column Arrow data type is incompatible with the configured transform rule.
    #[error("unsupported Arrow data type `{data_type}` for `{operation}` on column `{column}`")]
    UnsupportedType {
        /// Column name.
        column: String,
        /// Static operation name.
        operation: &'static str,
        /// Debug representation of the Arrow `DataType` (type metadata only).
        data_type: String,
    },

    /// Date/timestamp arithmetic overflowed while applying a shift.
    #[error("date shift overflow on column `{column}`")]
    DateOverflow {
        /// Column name.
        column: String,
    },

    /// Integer arithmetic overflowed during numeric sequence generation or algebraic evaluation.
    #[error("integer overflow during `{operation}` on column `{column}`")]
    IntegerOverflow {
        /// Column name.
        column: String,
        /// Static operation name.
        operation: &'static str,
    },

    /// Source integer value fell outside the configured inclusive `[min, max]` domain.
    #[error(
        "value outside configured range [{min}, {max}] during `{operation}` on column `{column}`"
    )]
    ValueOutOfRange {
        /// Column name.
        column: String,
        /// Static operation name.
        operation: &'static str,
        /// Configured inclusive lower bound.
        min: i64,
        /// Configured inclusive upper bound.
        max: i64,
    },

    /// Division by zero occurred during algebraic evaluation with `on_divide_by_zero = error`.
    #[error("division by zero during `algebraic` on column `{column}` at row {row_index}")]
    DivisionByZero {
        /// Column name.
        column: String,
        /// Zero-based row index within the current Arrow batch.
        row_index: usize,
    },

    /// Entity key slice length did not match target Arrow array length.
    #[error("entity key count ({actual}) does not match column `{column}` row count ({expected})")]
    LengthMismatch {
        /// Column name.
        column: String,
        /// Expected row count (`array.len()`).
        expected: usize,
        /// Actual entity-key slice length.
        actual: usize,
    },

    /// Semi-structured JSON or XML payload failed to parse with `on_parse_error = fail_run`.
    #[error("failed to parse {format} payload in column `{column}` at row {row_index}")]
    ParseError {
        /// Column name.
        column: String,
        /// Payload format (`"json"` or `"xml"`).
        format: &'static str,
        /// Zero-based row index within the current Arrow batch.
        row_index: usize,
    },

    /// Semi-structured path evaluation exceeded the per-document traversal step budget.
    #[error(
        "path traversal step budget ({max_steps}) exceeded for {format} payload in column `{column}` at row {row_index}"
    )]
    TraversalBudgetExceeded {
        /// Column name.
        column: String,
        /// Payload format (`"json"` or `"xml"`).
        format: &'static str,
        /// Zero-based row index within the current Arrow batch.
        row_index: usize,
        /// Maximum permitted traversal steps per document.
        max_steps: usize,
    },

    /// No regex pattern matched a non-null cell when `on_no_match = fail_run`.
    #[error("no regex pattern matched value in column `{column}` at row {row_index}")]
    RegexNoMatch {
        /// Column name.
        column: String,
        /// Zero-based row index within the current Arrow batch.
        row_index: usize,
    },

    /// OS cryptographic random number generator failed during unkeyed scrambling.
    #[error("cryptographic RNG failed during `{operation}` on column `{column}`")]
    RngFailed {
        /// Column name.
        column: String,
        /// Static operation name.
        operation: &'static str,
    },

    /// Categorical frequency profiling exceeded the configured maximum distinct category limit.
    #[error("categorical distinct value limit ({max_categories}) exceeded on column `{column}`")]
    CategoricalCardinalityExceeded {
        /// Column name.
        column: String,
        /// Configured maximum number of distinct categories.
        max_categories: usize,
    },

    /// Categorical partitioned profiling exceeded the configured maximum distinct partition limit.
    #[error("categorical partition limit ({max_partitions}) exceeded on column `{column}`")]
    CategoricalPartitionLimitExceeded {
        /// Column name.
        column: String,
        /// Configured maximum number of distinct partition tuples.
        max_partitions: usize,
    },

    /// Continuous partitioned profiling exceeded the configured maximum distinct partition limit.
    #[error("continuous partition limit ({max_partitions}) exceeded on column `{column}`")]
    ContinuousPartitionLimitExceeded {
        /// Column name (or link group label).
        column: String,
        /// Configured maximum number of distinct partition tuples.
        max_partitions: usize,
    },

    /// Event timestamps partitioned profiling exceeded the configured maximum distinct partition limit.
    #[error("event timestamps partition limit ({max_partitions}) exceeded on column `{column}`")]
    EventTimestampPartitionLimitExceeded {
        /// Column or sequence group name.
        column: String,
        /// Configured maximum number of distinct partition tuples.
        max_partitions: usize,
    },

    /// Invalid Differential Privacy configuration or overflowing noise scale.
    #[error("invalid differential privacy configuration on column `{column}`: {reason}")]
    InvalidDpConfig {
        /// Column name (or link group label).
        column: String,
        /// Static validation reason (never embeds raw data).
        reason: &'static str,
    },

    /// Event timestamps profiling exceeded the configured maximum total histogram bin limit.
    #[error("event timestamps total bin limit ({max_total_bins}) exceeded on column `{column}`")]
    EventTimestampBinLimitExceeded {
        /// Column or sequence group name.
        column: String,
        /// Configured maximum number of histogram bins across all partitions and stages.
        max_total_bins: usize,
    },

    /// Geographic density profiling found zero cells meeting `min_cell_count`.
    #[error(
        "geo group `{geo_group}` has zero grid cells with at least {min_cell_count} non-null coordinate pairs; lower `min_cell_count` or increase `grid_size_km` instead of emitting raw coordinates"
    )]
    GeoNoQualifyingCells {
        /// Geo group name.
        geo_group: String,
        /// Configured minimum records per cell threshold.
        min_cell_count: usize,
    },

    /// Template rendering or intermediate filter expansion exceeded the per-row byte limit.
    #[error(
        "template output byte limit ({max_bytes}) exceeded on column `{column}` at row {row_index}"
    )]
    TemplateOutputExceeded {
        /// Column name.
        column: String,
        /// Zero-based row index within the current Arrow batch.
        row_index: usize,
        /// Maximum permitted rendered/intermediate bytes per row.
        max_bytes: usize,
    },

    /// Policy evaluation or schema error.
    #[error(transparent)]
    Policy(#[from] unbak_policy::PolicyError),

    /// Core runtime or key-provider error.
    #[error(transparent)]
    Core(#[from] unbak_core::Error),

    /// Canonical logical type error.
    #[error(transparent)]
    Type(#[from] unbak_types::TypeError),

    /// Scrubbed Arrow error (raw cell values discarded).
    #[error("arrow error in {context} ({kind})")]
    Arrow {
        /// Static operation context.
        context: &'static str,
        /// Static Arrow error variant classification.
        kind: &'static str,
    },
}

impl DeidError {
    /// Construct a scrubbed [`DeidError::Arrow`] discarding any raw cell values.
    #[must_use]
    pub fn arrow(context: &'static str, err: &ArrowError) -> Self {
        let core = unbak_core::Error::arrow(context, err);
        match core {
            unbak_core::Error::Arrow { context, kind } => Self::Arrow { context, kind },
            _ => Self::Arrow {
                context,
                kind: "other",
            },
        }
    }
}

impl From<DeidError> for unbak_core::Error {
    fn from(err: DeidError) -> Self {
        match err {
            DeidError::Core(e) => e,
            DeidError::MissingKey { key_ref } => Self::KeyNotFound { key_id: key_ref },
            DeidError::Arrow { context, kind } => Self::Arrow { context, kind },
            DeidError::Type(e) => Self::Type(e),
            other => Self::data("unbak-deid", other.to_string()),
        }
    }
}

/// Convenience result alias for `unbak-deid`.
pub type Result<T> = std::result::Result<T, DeidError>;
