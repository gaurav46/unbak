//! Typed errors for `unbak-classify`.
//!
//! Error messages carry only rule identifiers, configuration field descriptions, and regex compile
//! diagnostics — never raw cell values or sample contents.

use thiserror::Error;

/// Errors returned while configuring or compiling classification rule packs.
#[derive(Debug, Error)]
pub enum ClassifyError {
    /// A rule pack contained an invalid or oversized regular expression.
    #[error("invalid regex pattern for rule `{rule_id}`: {reason}")]
    InvalidRulePattern {
        /// Identifier of the offending rule.
        rule_id: String,
        /// Non-sensitive compilation failure reason.
        reason: String,
    },

    /// A rule pack or classifier configuration parameter is out of its valid range.
    #[error("invalid classifier configuration: {reason}")]
    InvalidConfig {
        /// Static explanation of which invariant was violated.
        reason: &'static str,
    },
}

/// Convenience result alias for `unbak-classify`.
pub type Result<T> = std::result::Result<T, ClassifyError>;
