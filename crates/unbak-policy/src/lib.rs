//! Deny-by-default governance policy model, safe row-predicate parser/evaluator, and
//! [`PolicyCompiler`] for unbak (ADR 0006).

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod compiler;
pub mod error;
pub mod model;
pub mod predicate;

pub use compiler::{
    CompiledColumnPlan, CompiledConditionalRule, CompiledTablePlan,
    MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST, MAX_REDACT_KEEP_LAST, PolicyCompiler,
};
pub use error::{PolicyError, Result};
pub use model::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, GeneralizeMode, PolicySpec, PolicyState, RowRule, TablePolicy,
};
pub use predicate::{
    CompareOp, CompiledRegex, Literal, MAX_PREDICATE_BYTES, MAX_PREDICATE_DEPTH,
    MAX_PREDICATE_TOKENS, MAX_RLIKE_REGEX_BYTES, PredicateExpr, RowPredicate,
};
