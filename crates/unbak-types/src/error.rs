//! Error types for logical type validation and connector type mapping.

use thiserror::Error;

/// Errors produced while validating logical types, converting Arrow types, or mapping
/// source/sink native types.
///
/// Variants carry only schema-level identifiers and numeric bounds — never row values.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum TypeError {
    /// A source-native type is recognized or unrecognized and not supported by the mapper.
    #[error("unsupported native type `{native_type}` for source `{source_kind}`: {reason}")]
    Unsupported {
        /// Connector kind identifier (for example `"mssql"`).
        source_kind: &'static str,
        /// Source-native type name.
        native_type: String,
        /// Static explanation for why the type is unsupported.
        reason: &'static str,
    },

    /// A native type declaration has malformed or out-of-range parameters.
    #[error("invalid native type `{native_type}` for source `{source_kind}`: {reason}")]
    InvalidNativeType {
        /// Connector kind identifier.
        source_kind: &'static str,
        /// Source-native type name.
        native_type: String,
        /// Static explanation of the invalid parameter.
        reason: &'static str,
    },

    /// A decimal precision/scale pair violates Arrow/SQL Decimal128 bounds.
    #[error("invalid decimal({precision}, {scale}): {reason}")]
    InvalidDecimal {
        /// Declared precision.
        precision: u8,
        /// Declared scale.
        scale: i8,
        /// Static explanation of the bound violation.
        reason: &'static str,
    },

    /// A `FixedSizeBinary` length is non-positive.
    #[error("invalid fixed_size_binary length {length}: must be positive")]
    InvalidFixedSizeBinary {
        /// Invalid byte length.
        length: i32,
    },

    /// A [`crate::LogicalType::List`] attempted to nest another list beyond the 1D limit.
    #[error("nested list types are not supported; only 1D lists (depth <= 1) are permitted")]
    NestedListUnsupported,

    /// An Arrow `DataType` has no canonical [`crate::LogicalType`] representation.
    #[error("unsupported Arrow data type `{arrow_type}`")]
    UnsupportedArrowType {
        /// Formatted Arrow `DataType`.
        arrow_type: String,
    },

    /// An Arrow `Field` carries `unbak.logical_type` metadata that is unknown or conflicts with
    /// its Arrow `DataType`.
    #[error("invalid logical type metadata `{metadata}` for Arrow type `{arrow_type}`")]
    InvalidLogicalMetadata {
        /// Value of the `unbak.logical_type` field metadata entry.
        metadata: String,
        /// Formatted Arrow `DataType`.
        arrow_type: String,
    },

    /// A sink cannot represent a [`crate::LogicalType`] in its DDL.
    #[error("unsupported logical type `{logical_type}` for sink `{sink_kind}`: {reason}")]
    UnsupportedSinkType {
        /// Sink kind identifier.
        sink_kind: &'static str,
        /// Formatted logical type name.
        logical_type: String,
        /// Static explanation.
        reason: &'static str,
    },
}
