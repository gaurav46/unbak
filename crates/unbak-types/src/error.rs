//! Errors raised by type mapping.
//!
//! Messages name the type system and the type (for example `mssql` / `datetimeoffset`), never a
//! data value.

/// A type could not be mapped.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum TypeError {
    /// The type system does not support this type (in this direction or in this version).
    #[error("type `{type_name}` is not supported by the `{system}` type mapper")]
    Unsupported {
        /// The type system, for example `mssql`.
        system: String,
        /// The type name or logical type, for example `datetimeoffset`.
        type_name: String,
    },
    /// The type is known but a parameter (length, precision, scale) is out of range.
    #[error("type `{type_name}` has an invalid parameter: {reason}")]
    InvalidParameter {
        /// The type name.
        type_name: String,
        /// What is wrong, for example `precision must be 1..=38`.
        reason: String,
    },
    /// A mapper for this type system is already registered.
    #[error("a type mapper for `{0}` is already registered")]
    DuplicateSystem(String),
}

impl TypeError {
    pub(crate) fn unsupported(system: &str, type_name: impl Into<String>) -> Self {
        Self::Unsupported {
            system: system.to_owned(),
            type_name: type_name.into(),
        }
    }

    pub(crate) fn invalid(type_name: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::InvalidParameter {
            type_name: type_name.into(),
            reason: reason.into(),
        }
    }
}
