//! Typed errors for `unbak-policy` (never embedding row data values).

use arrow_schema::ArrowError;
use thiserror::Error;

use crate::model::{ClassificationLabel, PolicyState};

/// Errors produced during policy parsing, validation, compilation, or row-predicate evaluation.
///
/// Messages identify only policy metadata (table, column, rule kind, expression syntax) and
/// never include raw row or cell values.
#[derive(Debug, Error)]
pub enum PolicyError {
    /// Policy is not in [`PolicyState::Approved`] when compiling for execution (ADR 0006).
    #[error(
        "policy `{policy_id}` is in state `{state}`; only approved policies may be compiled for execution"
    )]
    PolicyNotApproved {
        /// Policy identifier.
        policy_id: String,
        /// Current lifecycle state.
        state: PolicyState,
    },

    /// Policy contains duplicate table definitions.
    #[error("duplicate table `{table}` in policy `{policy_id}`")]
    DuplicateTable {
        /// Policy identifier.
        policy_id: String,
        /// Duplicate table identifier.
        table: String,
    },

    /// Requested catalog table is not allow-listed in the policy (deny-by-default).
    #[error("table `{table}` is not allow-listed in policy `{policy_id}`")]
    TableNotInPolicy {
        /// Policy identifier.
        policy_id: String,
        /// Missing table identifier.
        table: String,
    },

    /// Policy contains duplicate column entries for the same table.
    #[error("duplicate column `{column}` in policy for table `{table}`")]
    DuplicateColumn {
        /// Target table identifier.
        table: String,
        /// Duplicate column name.
        column: String,
    },

    /// Policy references a column that does not exist in the discovered catalog table.
    #[error("column `{column}` does not exist in catalog table `{table}`")]
    UnknownColumn {
        /// Target table identifier.
        table: String,
        /// Missing column name.
        column: String,
    },

    /// Included column lacks an approved classification label.
    #[error("column `{column}` in table `{table}` has no approved classification label")]
    UnclassifiedColumn {
        /// Target table identifier.
        table: String,
        /// Unclassified column name.
        column: String,
    },

    /// Lower-environment policy attempted an unredacted or unsafe rule (`keep`, `cast`,
    /// `generalize`, `noise`, `categorical`, `redact` on `secret`, or `redact` with excessive
    /// `keep_last` on `phi.direct` or `free_text_possible_phi`) on a `phi.direct`, `secret`, or
    /// `free_text_possible_phi` column (ADR 0006).
    #[error(
        "lower-env policy forbids raw/partial exposure rule on `{label}` column `{column}` in table `{table}`"
    )]
    LowerEnvKeepForbidden {
        /// Target table identifier.
        table: String,
        /// Offending column name.
        column: String,
        /// Sensitive classification label.
        label: ClassificationLabel,
    },

    /// Compiled table has zero output columns after applying `drop` rules (deny-by-default).
    #[error("table `{table}` has zero output columns after compilation")]
    EmptyOutput {
        /// Target table identifier.
        table: String,
    },

    /// Rule requires an entity binding that is missing from the table policy.
    #[error("column `{column}` in table `{table}` requires an entity binding for `{entity}`")]
    MissingEntityBinding {
        /// Target table identifier.
        table: String,
        /// Target column name.
        column: String,
        /// Required entity type name.
        entity: String,
    },

    /// Rule parameters or column type compatibility are invalid.
    #[error("invalid rule for column `{column}` in table `{table}`: {reason}")]
    InvalidRule {
        /// Target table identifier.
        table: String,
        /// Target column name.
        column: String,
        /// Value-free validation detail.
        reason: String,
    },

    /// Entity type identifier is empty or contains forbidden delimiter characters.
    #[error("invalid entity type: {reason}")]
    InvalidEntityType {
        /// Value-free validation detail.
        reason: &'static str,
    },

    /// Row predicate failed lexical or grammatical parsing.
    #[error("invalid row predicate syntax: {reason}")]
    InvalidPredicate {
        /// Syntax error detail (derived strictly from policy expression, never row data).
        reason: String,
    },

    /// Row predicate `RLIKE` regular expression is invalid or exceeds compiled size limits.
    #[error("invalid or oversized RLIKE regex: {reason}")]
    InvalidRegex {
        /// Regex compilation error detail.
        reason: String,
    },

    /// Row predicate evaluation encountered an incompatible column type or missing batch column.
    #[error("predicate evaluation error on column `{column}`: {reason}")]
    PredicateEvaluation {
        /// Column name in the predicate.
        column: String,
        /// Value-free evaluation error detail.
        reason: String,
    },

    /// Subsetting configuration is invalid (for example invalid percentage, missing target table,
    /// or empty seed reference).
    #[error("invalid subsetting configuration: {reason}")]
    InvalidSubsetting {
        /// Value-free validation detail.
        reason: String,
    },

    /// Incremental table mode configuration is missing or invalid (for example missing watermark
    /// column, non-orderable column type, or `upsert` on a table without a primary key).
    #[error("invalid incremental configuration for table `{table}`: {reason}")]
    InvalidIncrementalConfig {
        /// Target table identifier.
        table: String,
        /// Value-free validation detail.
        reason: String,
    },

    /// Active tables form an unresolved foreign-key cycle that blocks topological subsetting.
    #[error(
        "unresolved foreign-key cycle detected ({path}); mark a cycle-breaking edge or set one table to truncate",
        path = .cycle.join(" -> ")
    )]
    ForeignKeyCycle {
        /// Ordered sequence of schema-qualified table names forming the cycle.
        cycle: Vec<String>,
    },

    /// An unflagged child foreign-key column has an explicit rule that conflicts with the
    /// deterministic generator propagated from its referenced parent primary-key column.
    #[error(
        "foreign-key rule conflict on `{child_table}.{child_column}` via `{constraint_name}` referencing `{parent_table}.{parent_column}`: {reason} (set `fk_override: true` to explicitly detach from inheritance)"
    )]
    ForeignKeyRuleConflict {
        /// Referenced parent table identifier (`schema.table`).
        parent_table: Box<str>,
        /// Referenced parent column name.
        parent_column: Box<str>,
        /// Referencing child table identifier (`schema.table`).
        child_table: Box<str>,
        /// Referencing child column name.
        child_column: Box<str>,
        /// Physical or virtual foreign-key constraint name.
        constraint_name: Box<str>,
        /// Value-free explanation of the rule mismatch.
        reason: Box<str>,
    },

    /// Multiple foreign-key paths converge on the same child column with conflicting parent
    /// primary-key generators (diamond FK conflict).
    #[error(
        "diamond foreign-key conflict on `{child_table}.{child_column}`: `{first_parent_table}.{first_parent_column}` and `{second_parent_table}.{second_parent_column}` propagate different generators (set `fk_override: true` on the child column to resolve)"
    )]
    DiamondForeignKeyConflict {
        /// Referencing child table identifier (`schema.table`).
        child_table: Box<str>,
        /// Referencing child column name.
        child_column: Box<str>,
        /// First conflicting parent table identifier (`schema.table`).
        first_parent_table: Box<str>,
        /// First conflicting parent column name.
        first_parent_column: Box<str>,
        /// Second conflicting parent table identifier (`schema.table`).
        second_parent_table: Box<str>,
        /// Second conflicting parent column name.
        second_parent_column: Box<str>,
    },

    /// JSON or YAML policy import/export failed.
    #[error("policy {format} serialization error: {reason}")]
    Serialization {
        /// Format label (`"json"` or `"yaml"`).
        format: &'static str,
        /// Value-free serialization error detail.
        reason: String,
    },

    /// Core planning or contract error.
    #[error(transparent)]
    Core(#[from] unbak_core::Error),

    /// Canonical logical type error.
    #[error(transparent)]
    Type(#[from] unbak_types::TypeError),

    /// Scrubbed Arrow error (never carrying raw cell values).
    #[error("arrow error in {context} ({kind})")]
    Arrow {
        /// Static operation context.
        context: &'static str,
        /// Static Arrow error variant classification.
        kind: &'static str,
    },
}

impl PolicyError {
    /// Construct a scrubbed [`PolicyError::Arrow`] discarding any raw value text.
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

impl From<unbak_core::ParseClassificationLabelError> for PolicyError {
    fn from(err: unbak_core::ParseClassificationLabelError) -> Self {
        Self::Serialization {
            format: "label",
            reason: err.to_string(),
        }
    }
}

/// Convenience result alias for `unbak-policy`.
pub type Result<T> = std::result::Result<T, PolicyError>;
