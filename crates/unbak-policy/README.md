# `unbak-policy`

Deny-by-default governance policy model, safe row-predicate parser/evaluator, and policy compiler
for unbak ([ADR 0006](../../docs/adr/0006-deny-by-default.md),
[Governance & De-Identification Plan](../../docs/plan/03-governance-deid.md)).

## Purpose

- Defines the canonical policy model (`PolicySpec`, `TablePolicy`, `TableMode` (`de_identify`,
  `full_refresh_append` / `TableMode::FullRefreshAppend`, `incremental` / `TableMode::Incremental`,
  `truncate`, `preserve_destination` / `TableMode::PreserveDestination`), `IncrementalTableConfig`,
  `IncrementalReplicationMethod` (`watermark`, `wal_cdc`), `WalDeleteMode` (`tombstone`,
  `hard_delete`), `IncrementalWriteStrategy` (`upsert`, `append_only`), `ColumnPolicy` (including
  optional `output_name` destination column aliasing and optional `comment` for steward/reviewer
  masking rationale), `ColumnRule` including `ColumnRule::CharacterScramble`,
  `ColumnRule::CharacterSubstitution`, `ColumnRule::IntegerKey`, `ColumnRule::Fake { link_group, .. }`,
  `ColumnRule::Generalize`
  (with `GeneralizeMode`: `Zip3SafeHarbor`, `YearOnly`, `MonthOnly`, `DayOnly`, `HourOnly`,
  `MinuteOnly`, `SecondOnly`, and `Bucket`), `ColumnRule::JsonMask`, `ColumnRule::XmlMask`,
  `ColumnRule::HtmlMask`, `ColumnRule::CsvMask` (`CsvIndexMaskRule`), `ColumnRule::RegexMask`,
  `ColumnRule::FindAndReplace`, `ColumnRule::Noise`, `ColumnRule::Constant`,
  `ColumnRule::Categorical { partition_by, max_partitions, differential_privacy, dp_epsilon, dp_min_category_count, .. }`,
  `ColumnRule::CustomCategorical`, `ColumnRule::SequentialInteger`, `ColumnRule::RandomNumber`,
  `ColumnRule::RandomBoolean`, `ColumnRule::RandomTimestamp`, `ColumnRule::Continuous { partition_by, max_partitions, link_group, differential_privacy, epsilon, min_partition_size, .. }`,
  `ColumnRule::Template`, `ColumnRule::Algebraic` (`AlgebraicNullPolicy`,
  `DivisionByZeroBehavior`), `ColumnRule::CrossTableSum` (`EmptyGroupFallback`),
  `ColumnRule::EventTimestamps`, `ColumnRule::Geo` (`GeoRole`), and `ColumnRule::ArrayMap`, `NullReferenceBehavior`, `PathMaskRule`, `ParseErrorFallback`,
  `RegexMaskRule`, `NoMatchFallback`, `NoiseMode`, `FiniteF64`, `CustomCategoryValue`, `RowRule`,
  `EntityBinding`, `EnvironmentTag`, `EntityType`, `PolicyState`, `SubsettingConfig`,
  `LookupTableMode` (`full`, `referenced_only`), `OutOfSubsetTableMode` (`full`, `truncate`),
  `CycleBreakEdge`, and `VirtualForeignKey`) and re-exports `ClassificationLabel` from `unbak-core`,
  with deterministic JSON serialization.
- Implements shared typed constant literal parsing and validation (`constant_literal.rs`:
  `ParsedConstant` and `parse_constant_literal`, re-exported from `lib.rs`) shared between
  `unbak-policy` compile-time validation and `unbak-deid` runtime Arrow materialization for
  `ColumnRule::Constant`.
- Implements bounded semi-structured path parsing (`path.rs`: `JsonPath` and `XPath`, capping
  recursive descent at `MAX_RECURSIVE_DESCENT_SEGMENTS` (`3`) and rejecting consecutive recursive
  wildcards — `..*..*` in `JsonPath::parse` and `//*//*` in `XPath::parse`) and shared stateless
  validation helpers (`semi_structured.rs`, re-exported from `lib.rs` for `unbak-policy` and
  `unbak-server`) for path-targeted `ColumnRule::JsonMask`, `ColumnRule::XmlMask`, and
  `ColumnRule::HtmlMask` rules as well as index-targeted `ColumnRule::CsvMask` rules
  (`validate_csv_mask_config`, `validate_lower_env_csv_mask_rule`, `MAX_CSV_FIELD_INDEX`,
  `MAX_CSV_INDEX_RULES`).
- Implements shared stateless `regex_mask` and `find_and_replace` validation helpers
  (`regex_mask.rs`, re-exported from `lib.rs` for `unbak-policy` and `unbak-server`) enforcing
  `MAX_REGEX_RULES` (`32`), `MAX_REGEX_PATTERN_BYTES` (`1024`), `MAX_REGEX_COMPILED_SIZE_BYTES`
  (`1 << 20`), `MAX_REGEX_CAPTURE_GROUPS` (`32`), `MAX_FIND_REPLACE_LITERAL_BYTES`, and
  `MAX_FIND_REPLACE_REPLACEMENT_BYTES`, along with linear-time `regex` compilation, top-level
  unnamed capture-group analysis, leaf-action nesting checks, and `lower-env` guardrails.
- Implements compile-time Liquid-subset text template parsing and validation (`template.rs`:
  `CompiledTemplate`, `TemplateFilter`, and `SUPPORTED_TEMPLATE_FILTERS`, re-exported from
  `lib.rs`), rejecting control tags (`{% ... %}`) and enforcing bounded template size
  (`MAX_TEMPLATE_BYTES`), segment count (`MAX_TEMPLATE_PARTS`), filter chain depth
  (`MAX_FILTER_CHAIN_DEPTH`), and filter argument length (`MAX_FILTER_ARG_BYTES`).
- Implements compile-time safe arithmetic expression parsing and validation (`algebraic.rs`:
  `CompiledAlgebraicExpr`, `AlgebraicExpr`, `AlgebraicOp`, and `AlgebraicLiteral`, re-exported from
  `lib.rs`) for `ColumnRule::Algebraic`, supporting `+`, `-`, `*`, `/`, unary `+`/`-`, parentheses,
  numeric literals, and sibling column identifiers within `MAX_ALGEBRAIC_BYTES` (`4096`),
  `MAX_ALGEBRAIC_TOKENS` (`256`), and `MAX_ALGEBRAIC_DEPTH` (`32`).
- Implements shared diagnostic foreign-key propagation (`fk_propagation.rs`:
  `propagate_fk_diagnostics` and `FkPropagationDiagnostics`, re-exported from `lib.rs`) running a
  bounded fixed-point pass over active row-emitting tables (`TableMode::emits_source_rows`) and
  catalog/virtual FK edges to report `Inherited`, `Overridden`, and `Conflict` outcomes without
  short-circuiting.
- Implements a bounded, recursive-descent `RowPredicate` parser and Arrow `RecordBatch` evaluator
  supporting `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `AND`, `OR`, `NOT`, `IS NULL`, `IS NOT NULL`,
  `IN (...)`, `NOT IN (...)`, and ReDoS-safe `RLIKE 'regex'` (finite-automaton `regex` with strict
  compiled size limits and a per-predicate cap of `MAX_RLIKE_CLAUSES` (`16`) `RLIKE` clauses).
- Implements single-table compilation (`PolicyCompiler::compile` producing a `CompiledTablePlan`
  with the minimal `unbak_core::Selection` required from the source, validating optional
  `output_name` destination aliases via `is_valid_output_column_name` /
  `is_reserved_output_column_name` with ASCII case-insensitive uniqueness per table, validating
  `consistent_with` reference columns against the table catalog and compiling them into
  `consistency_key_column` on `CompiledColumnPlan` / `CompiledConditionalRule`, and validating
  paired `geo_group` latitude/longitude columns and matching parameters via `validate_geo_groups`)
  and multi-table FK-graph
  subsetting and cross-table sum wave compilation (`subset.rs`: `PolicyCompiler::compile_policy`
  for `PolicyState::Approved` policies and `PolicyCompiler::compile_policy_preview` for
  preview/validation regardless of state, validating finite decimal `sample_percent` targets in
  `0.01..=100.0`), producing a `CompiledPolicyPlan` with ordered topological `ExecutionWave`s
  derived by merging policy-scoped `virtual_foreign_keys` with discovered catalog foreign keys,
  including `AggregateExport` / `AggregateImport` (`AggregateId`, `key_scan_only`) directives for
  `ColumnRule::CrossTableSum` child-before-parent aggregation waves.

## Invariants

- `#![forbid(unsafe_code)]`, `#![warn(clippy::pedantic)]`.
- **Deny by default**: unlisted tables and unlisted columns are excluded; `ColumnRule::Drop`
  columns are never emitted.
- **Classification required**: every included column must carry an approved `ClassificationLabel`
  (re-exported from `unbak-core`).
- **Lower-env guard**: when `environment == EnvironmentTag::LowerEnv`, `enforce_lower_env_rule`
  returns a hard compile error on `ClassificationLabel::PhiDirect` and
  `ClassificationLabel::FreeTextPossiblePhi` columns for `ColumnRule::Keep`, `ColumnRule::Cast(_)`,
  `ColumnRule::Generalize { .. }`, `ColumnRule::Noise { .. }`, `ColumnRule::FindAndReplace { .. }`,
  `ColumnRule::EventTimestamps { .. }`, and `ColumnRule::Redact` with
  `keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST` (`4`). `ColumnRule::Categorical` is allowed on
  `PhiDirect` and `FreeTextPossiblePhi` only when `is_categorical_dp_lower_env_safe` passes
  (`differential_privacy: true`, `dp_min_category_count >= 15` /
  `MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT`, and `dp_epsilon <= 2.0` /
  `MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON`); similarly, `ColumnRule::Continuous` is allowed on
  `PhiDirect` and `FreeTextPossiblePhi` only when `is_lower_env_continuous_dp_allowed` passes
  (`differential_privacy: true`, `min_partition_size >= 25` /
  `MIN_LOWER_ENV_CONTINUOUS_PARTITION_SIZE`, and `epsilon <= 2.0` /
  `MAX_LOWER_ENV_CONTINUOUS_EPSILON`), and `ColumnRule::Geo` is allowed on `PhiDirect` and
  `FreeTextPossiblePhi` only when `is_lower_env_geo_allowed` passes (`min_cell_count >= 15` /
  `MIN_LOWER_ENV_GEO_CELL_COUNT`). On `ClassificationLabel::Secret` columns,
  `enforce_lower_env_rule` unconditionally rejects `ColumnRule::Keep`, `ColumnRule::Cast(_)`,
  `ColumnRule::Redact { .. }`, `ColumnRule::Generalize { .. }`, `ColumnRule::Categorical { .. }`
  (even with differential privacy enabled), `ColumnRule::Continuous { .. }` (even with differential
  privacy enabled), `ColumnRule::EventTimestamps { .. }`, `ColumnRule::Geo { .. }`,
  `ColumnRule::Noise { .. }`, and `ColumnRule::FindAndReplace { .. }` — both directly and inside
  `RowRule::ConditionalColumn`.
  For `ColumnRule::JsonMask`, `ColumnRule::XmlMask`, and `ColumnRule::HtmlMask`,
  `is_lower_env_semi_structured_forbidden` enforces the same posture on `on_parse_error`
  (`ParseErrorFallback::Keep` forbidden on `PhiDirect`/`FreeTextPossiblePhi`/`Secret`, and
  `ParseErrorFallback::Redact` additionally forbidden on `Secret`) and on each leaf `PathMaskRule`.
  For `ColumnRule::CsvMask`, `is_lower_env_csv_mask_forbidden` enforces the same posture on
  `on_parse_error`, each `CsvIndexMaskRule`, and the optional `default_rule`.
  For `ColumnRule::RegexMask`, `is_lower_env_regex_mask_forbidden` (delegating to
  `validate_lower_env_regex_mask_rule`) enforces the same posture on `on_no_match`
  (`NoMatchFallback::Keep` forbidden on `PhiDirect`/`FreeTextPossiblePhi`/`Secret`, and
  `NoMatchFallback::Redact` additionally forbidden on `Secret`) and on each capture-group leaf rule
  inside `RegexMaskRule::group_rules`.
  For `ColumnRule::ArrayMap`, `enforce_lower_env_rule` rejects `on_element_error ==
  ParseErrorFallback::Keep` on `PhiDirect`/`FreeTextPossiblePhi`/`Secret`, additionally rejects
  `on_element_error == ParseErrorFallback::Redact` on `Secret`, and recursively validates
  `element_rule` via `enforce_lower_env_rule`. Data-free numeric, boolean, and temporal generators
  (`ColumnRule::SequentialInteger`, `ColumnRule::RandomNumber`, `ColumnRule::RandomBoolean`, and
  `ColumnRule::RandomTimestamp`) are permitted on sensitive `lower-env` columns because source cell
  values are discarded; note that
  `ColumnRule::SequentialInteger` preserves source row order (and `preserve_nulls: true` preserves
  the nullness pattern) and is scoped per partition (not globally unique across multi-partition
  runs or retries under ADR 0010 until coordinator range leasing is implemented).
- **Hidden helper columns**: entity key columns, `consistent_with` reference columns
  (`consistency_key_column`, which must exist in the table catalog), and row-predicate columns not
  explicitly selected for output are added to `Selection::projection` for transform execution and
  recorded in `CompiledTablePlan::hidden_columns` so the transform drops them before emitting.

## Owner

Governance agent role (`.claude/agents/governance.md`).
