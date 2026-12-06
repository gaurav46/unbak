//! Typed errors for the core contracts.
//!
//! Every error says *what* failed and *where* (table, column, partition, offset), never *which
//! value*. Errors are classified ([`ErrorClass`]) so the worker knows whether to fail the
//! partition, retry it, or report a bug.

use crate::budget::BudgetError;
use unbak_types::TypeError;

/// How the runtime should react to an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorClass {
    /// Corrupt, hostile or unsupported input, or invalid configuration. Fail the partition; a retry
    /// gives the same result.
    Data,
    /// I/O, network, contention, cancellation or shutdown. Retry with backoff (possibly on another
    /// worker).
    Transient,
    /// An internal invariant broke. Fail loudly and report.
    Bug,
}

/// The error type of the core contracts.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// Input (file bytes, plan, selection, configuration) is invalid. `context` says where.
    #[error("invalid input in {context}: {reason}")]
    InvalidInput {
        /// Where: for example `partition 3f2a…`, `table dbo.t page 1:120`.
        context: String,
        /// What is wrong, without any data value.
        reason: String,
    },
    /// A feature, type or mode this connector does not support.
    #[error("unsupported: {what}")]
    Unsupported {
        /// What is unsupported.
        what: String,
    },
    /// A named thing (connector kind, table, column, key) does not exist.
    #[error("not found: {what}")]
    NotFound {
        /// What was looked up.
        what: String,
    },
    /// A transient failure (I/O, network). The source error must not carry data values.
    #[error("transient failure in {context}")]
    Transient {
        /// Where it happened.
        context: String,
        /// The underlying error.
        #[source]
        source: Box<dyn std::error::Error + Send + Sync + 'static>,
    },
    /// The run or partition was cancelled.
    #[error("cancelled")]
    Cancelled,
    /// A byte budget request failed.
    #[error(transparent)]
    Budget(#[from] BudgetError),
    /// A type could not be mapped.
    #[error(transparent)]
    Type(#[from] TypeError),
    /// Arrow rejected a batch or schema. The Arrow message is dropped on purpose: Arrow errors can
    /// quote cell values.
    #[error("arrow error in {context}")]
    Arrow {
        /// Where it happened.
        context: String,
    },
    /// An internal invariant broke.
    #[error("internal invariant violated: {0}")]
    Bug(String),
}

/// Result alias for the core contracts.
pub type Result<T, E = Error> = std::result::Result<T, E>;

impl Error {
    /// Builds [`Error::InvalidInput`].
    #[must_use]
    pub fn invalid_input(context: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::InvalidInput {
            context: context.into(),
            reason: reason.into(),
        }
    }

    /// Builds [`Error::Unsupported`].
    #[must_use]
    pub fn unsupported(what: impl Into<String>) -> Self {
        Self::Unsupported { what: what.into() }
    }

    /// Builds [`Error::NotFound`].
    #[must_use]
    pub fn not_found(what: impl Into<String>) -> Self {
        Self::NotFound { what: what.into() }
    }

    /// Builds [`Error::Transient`].
    #[must_use]
    pub fn transient(
        context: impl Into<String>,
        source: impl std::error::Error + Send + Sync + 'static,
    ) -> Self {
        Self::Transient {
            context: context.into(),
            source: Box::new(source),
        }
    }

    /// Builds [`Error::Arrow`], discarding the Arrow message (it can contain values).
    #[must_use]
    pub fn arrow(context: impl Into<String>, _source: &arrow::error::ArrowError) -> Self {
        Self::Arrow {
            context: context.into(),
        }
    }

    /// Builds [`Error::Bug`].
    #[must_use]
    pub fn bug(what: impl Into<String>) -> Self {
        Self::Bug(what.into())
    }

    /// The class of this error.
    ///
    /// ```
    /// use unbak_core::{Error, ErrorClass};
    ///
    /// assert_eq!(Error::invalid_input("page 1:9", "bad slot count").class(), ErrorClass::Data);
    /// assert!(Error::Cancelled.is_retryable());
    /// ```
    #[must_use]
    pub fn class(&self) -> ErrorClass {
        match self {
            Self::InvalidInput { .. }
            | Self::Unsupported { .. }
            | Self::NotFound { .. }
            | Self::Type(_) => ErrorClass::Data,
            Self::Transient { .. } | Self::Cancelled => ErrorClass::Transient,
            Self::Budget(e) => e.class(),
            Self::Arrow { .. } | Self::Bug(_) => ErrorClass::Bug,
        }
    }

    /// `true` for [`ErrorClass::Transient`] errors.
    #[must_use]
    pub fn is_retryable(&self) -> bool {
        self.class() == ErrorClass::Transient
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_each_variant() {
        let io = std::io::Error::other("connection reset");
        assert_eq!(
            Error::transient("range read", io).class(),
            ErrorClass::Transient
        );
        assert_eq!(
            Error::unsupported("PAGE compression").class(),
            ErrorClass::Data
        );
        assert_eq!(Error::not_found("source kind x").class(), ErrorClass::Data);
        assert_eq!(Error::bug("negative length").class(), ErrorClass::Bug);
        assert_eq!(Error::Cancelled.class(), ErrorClass::Transient);
        let type_err = TypeError::DuplicateSystem("mssql".into());
        assert_eq!(Error::from(type_err).class(), ErrorClass::Data);
        assert_eq!(
            Error::from(BudgetError::Closed).class(),
            ErrorClass::Transient
        );
    }

    #[test]
    fn arrow_errors_drop_the_message() {
        let source = arrow::error::ArrowError::CastError("cannot cast 'canary-value'".into());
        let err = Error::arrow("cast column c", &source);
        let shown = format!("{err} {err:?}");
        assert!(!shown.contains("canary-value"));
        assert_eq!(err.class(), ErrorClass::Bug);
    }
}
