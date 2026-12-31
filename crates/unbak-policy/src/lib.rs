//! Deny-by-default governance policy model, safe row-predicate parser/evaluator, and
//! [`PolicyCompiler`] for unbak (ADR 0006).

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod algebraic;
pub mod compiler;
pub mod constant_literal;
pub mod error;
pub mod fk_propagation;
pub mod model;
pub mod path;
pub mod predicate;
pub mod regex_mask;
pub mod semi_structured;
pub mod subset;
pub mod template;

pub use algebraic::{
    AlgebraicExpr, AlgebraicLiteral, AlgebraicOp, AlgebraicParseError, CompiledAlgebraicExpr,
    MAX_ALGEBRAIC_BYTES, MAX_ALGEBRAIC_DEPTH, MAX_ALGEBRAIC_TOKENS,
};
pub use compiler::{
    CompiledColumnPlan, CompiledConditionalRule, CompiledTablePlan,
    MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST, MAX_REDACT_KEEP_LAST, PolicyCompiler,
    is_orderable_watermark_type,
};
pub use constant_literal::{
    ParsedConstant, TemporalBounds, parse_constant_literal, parse_temporal_bounds_any,
    parse_temporal_bounds_for_type,
};
pub use error::{PolicyError, Result};
pub use fk_propagation::{
    FkColumnRuleState, FkPropagationColumn, FkPropagationConflict, FkPropagationDiagnostics,
    FkPropagationEdge, FkPropagationInput, FkPropagationOutcome, FkPropagationStatus,
    FkPropagationTable, PropagatableGenerator, ResolvedFkInheritance, propagate_fk_diagnostics,
};
pub use model::{
    AlgebraicNullPolicy, ClassificationLabel, ColumnPolicy, ColumnRule, CsvIndexMaskRule,
    CustomCategoryValue, CycleBreakEdge, DEFAULT_CATEGORICAL_DP_EPSILON,
    DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT, DEFAULT_CONTINUOUS_EPSILON,
    DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE, DEFAULT_EVENT_TIMESTAMP_BINS, DEFAULT_FAKE_EMAIL_DOMAIN,
    DEFAULT_GEO_GRID_SIZE_KM, DEFAULT_GEO_MIN_CELL_COUNT, DEFAULT_MAX_CATEGORICAL_DISTINCT,
    DEFAULT_MAX_CATEGORICAL_PARTITIONS, DivisionByZeroBehavior, EmptyGroupFallback, EntityBinding,
    EntityType, EnvironmentTag, FakeKind, FiniteF64, GeneralizeMode, GeoRole,
    IncrementalReplicationMethod, IncrementalTableConfig, IncrementalWriteStrategy,
    LookupTableMode, MAX_CATEGORICAL_DISTINCT_LIMIT, MAX_CATEGORICAL_DP_EPSILON,
    MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT, MAX_CATEGORICAL_PARTITIONS_LIMIT,
    MAX_CONTINUOUS_EPSILON, MAX_CONTINUOUS_PARTITION_SIZE, MAX_CSV_FIELD_INDEX,
    MAX_CSV_INDEX_RULES, MAX_CUSTOM_CATEGORIES, MAX_EMAIL_DOMAIN_LEN, MAX_GEO_GRID_SIZE_KM,
    MAX_GEO_MIN_CELL_COUNT, MAX_LINK_GROUP_LEN, MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON,
    MAX_LOWER_ENV_CONTINUOUS_EPSILON, MAX_OUTPUT_COLUMN_NAME_LEN, MIN_CATEGORICAL_DP_EPSILON,
    MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT, MIN_CONTINUOUS_EPSILON, MIN_CONTINUOUS_PARTITION_SIZE,
    MIN_GEO_GRID_SIZE_KM, MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
    MIN_LOWER_ENV_CONTINUOUS_PARTITION_SIZE, MIN_LOWER_ENV_GEO_CELL_COUNT, NoMatchFallback,
    NoiseMode, NullReferenceBehavior, OutOfSubsetTableMode, ParseErrorFallback, PathMaskRule,
    PolicySpec, PolicyState, RESERVED_OUTPUT_COLUMN_PREFIX, RegexMaskRule, RowRule, SubsetTarget,
    SubsettingConfig, TableMode, TablePolicy, VirtualForeignKey, WalDeleteMode,
    is_categorical_dp_lower_env_safe, is_lower_env_continuous_dp_allowed, is_lower_env_geo_allowed,
    is_reserved_output_column_name, is_valid_output_column_name, validate_categorical_dp,
    validate_continuous_dp_params, validate_custom_categories, validate_email_domain,
    validate_geo_group, validate_link_group, validate_max_categories, validate_max_partitions,
    validate_sequence_group,
};
pub use path::{
    JsonPath, JsonPathSegment, MAX_PATH_EXPRESSION_BYTES, MAX_PATH_RULES, MAX_PATH_SEGMENTS,
    MAX_RECURSIVE_DESCENT_SEGMENTS, XPath, XPathAxis, XPathNodeTest, XPathPredicate, XPathStep,
};
pub use predicate::{
    BoundPredicate, CompareOp, CompiledInList, CompiledRegex, Literal, MAX_PREDICATE_BYTES,
    MAX_PREDICATE_DEPTH, MAX_PREDICATE_TOKENS, MAX_RLIKE_CLAUSES, MAX_RLIKE_REGEX_BYTES,
    PredicateExpr, RowPredicate,
};
pub use regex_mask::{
    MAX_FIND_REPLACE_LITERAL_BYTES, MAX_FIND_REPLACE_REPLACEMENT_BYTES, MAX_REGEX_CAPTURE_GROUPS,
    MAX_REGEX_COMPILED_SIZE_BYTES, MAX_REGEX_PATTERN_BYTES, MAX_REGEX_RULES,
    RegexMaskValidationError, compile_and_inspect_regex_pattern, compile_find_and_replace_regex,
    validate_find_and_replace_params, validate_lower_env_no_match_fallback,
    validate_lower_env_regex_mask_rule, validate_lower_env_regex_sub_rule,
    validate_regex_group_leaf_action, validate_regex_rules_bounds,
};
pub use semi_structured::{
    SemiStructuredFormat, SemiStructuredLeafAction, SemiStructuredValidationError,
    validate_csv_default_rule_action, validate_csv_index_entry, validate_csv_index_rules_bounds,
    validate_csv_mask_config, validate_lower_env_csv_mask_rule,
    validate_lower_env_parse_error_fallback, validate_lower_env_semi_structured_rule,
    validate_lower_env_semi_structured_sub_rule, validate_semi_structured_leaf_nesting,
    validate_semi_structured_path_entry, validate_semi_structured_path_rules_bounds,
};
/// Internal Arrow field metadata key stamped by `AggregateInjectTransform` to prove that a
/// `cross_table_sum` column holds sealed aggregate values rather than raw source cells.
/// Stripped automatically by `DeidTransform`'s fixed output schema.
pub const AGGREGATE_INJECTED_METADATA_KEY: &str = "unbak.aggregate_injected";

pub use subset::{
    AggregateExport, AggregateId, AggregateImport, CompiledPolicyPlan, ExecutionWave,
    ForeignKeyFilter, KeySetExport, KeySetId, SubsetTableRole, TableExecutionStep,
};
pub use template::{
    CompiledTemplate, MAX_FILTER_ARG_BYTES, MAX_FILTER_CHAIN_DEPTH, MAX_TEMPLATE_BYTES,
    MAX_TEMPLATE_PARTS, SUPPORTED_TEMPLATE_FILTERS, TemplateFilter, TemplateParseError,
    TemplatePlaceholder, TemplateSegment,
};
