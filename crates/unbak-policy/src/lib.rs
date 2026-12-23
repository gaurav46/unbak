//! Deny-by-default governance policy model, safe row-predicate parser/evaluator, and
//! [`PolicyCompiler`] for unbak (ADR 0006).

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod compiler;
pub mod error;
pub mod model;
pub mod path;
pub mod predicate;
pub mod subset;

pub use compiler::{
    CompiledColumnPlan, CompiledConditionalRule, CompiledTablePlan,
    MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST, MAX_REDACT_KEEP_LAST, PolicyCompiler,
};
pub use error::{PolicyError, Result};
pub use model::{
    ClassificationLabel, ColumnPolicy, ColumnRule, CycleBreakEdge, EntityBinding, EntityType,
    EnvironmentTag, FakeKind, GeneralizeMode, LookupTableMode, MAX_LINK_GROUP_LEN,
    ParseErrorFallback, PathMaskRule, PolicySpec, PolicyState, RowRule, SubsettingConfig,
    TableMode, TablePolicy, VirtualForeignKey, validate_link_group,
};
pub use path::{
    JsonPath, JsonPathSegment, MAX_PATH_EXPRESSION_BYTES, MAX_PATH_RULES, MAX_PATH_SEGMENTS,
    MAX_RECURSIVE_DESCENT_SEGMENTS, XPath, XPathAxis, XPathNodeTest, XPathPredicate, XPathStep,
};
pub use predicate::{
    CompareOp, CompiledInList, CompiledRegex, Literal, MAX_PREDICATE_BYTES, MAX_PREDICATE_DEPTH,
    MAX_PREDICATE_TOKENS, MAX_RLIKE_REGEX_BYTES, PredicateExpr, RowPredicate,
};
pub use subset::{
    CompiledPolicyPlan, ExecutionWave, ForeignKeyFilter, KeySetExport, KeySetId, SubsetTableRole,
    TableExecutionStep,
};
