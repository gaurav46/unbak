//! Deny-by-default [`PolicyCompiler`] producing minimal [`unbak_core::Selection`] and
//! [`CompiledTablePlan`] outputs (ADR 0006).

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use arrow_schema::{Field, Schema, SchemaRef};
use unbak_core::{Catalog, ColumnMeta, Projection, Selection, TableId, TableMeta};
use unbak_types::LogicalType;

use crate::algebraic::CompiledAlgebraicExpr;
use crate::error::{PolicyError, Result};
use crate::model::{
    AlgebraicNullPolicy, ClassificationLabel, ColumnRule, CsvIndexMaskRule, DivisionByZeroBehavior,
    EmptyGroupFallback, EntityBinding, EntityType, EnvironmentTag, FakeKind, GeneralizeMode,
    GeoRole, IncrementalReplicationMethod, IncrementalTableConfig, IncrementalWriteStrategy,
    MAX_GEO_GRID_SIZE_KM, MAX_GEO_MIN_CELL_COUNT, MIN_GEO_GRID_SIZE_KM, NoMatchFallback,
    NullReferenceBehavior, ParseErrorFallback, PathMaskRule, PolicySpec, PolicyState,
    RegexMaskRule, RowRule, TableMode, TablePolicy, WalDeleteMode, is_lower_env_geo_allowed,
    validate_continuous_dp_params, validate_custom_categories, validate_email_domain,
    validate_geo_group, validate_link_group, validate_max_categories, validate_max_partitions,
    validate_sequence_group,
};
use crate::predicate::RowPredicate;
use crate::regex_mask::{
    RegexMaskValidationError, compile_and_inspect_regex_pattern,
    validate_lower_env_regex_mask_rule, validate_regex_group_leaf_action,
    validate_regex_rules_bounds,
};
use crate::semi_structured::{
    SemiStructuredFormat, SemiStructuredLeafAction, SemiStructuredValidationError,
    validate_csv_default_rule_action, validate_csv_index_entry, validate_csv_index_rules_bounds,
    validate_csv_mask_config, validate_lower_env_csv_mask_rule,
    validate_lower_env_semi_structured_rule, validate_semi_structured_path_entry,
    validate_semi_structured_path_rules_bounds,
};
use crate::subset::{CompiledPolicyPlan, compile_policy_inner};
use crate::template::CompiledTemplate;

/// Maximum number of trailing characters that [`ColumnRule::Redact`] may preserve on a
/// [`ClassificationLabel::PhiDirect`] or [`ClassificationLabel::FreeTextPossiblePhi`] column in
/// [`EnvironmentTag::LowerEnv`].
pub const MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST: usize = 4;

/// Maximum number of trailing characters that [`ColumnRule::Redact`] may preserve globally
/// across any environment or classification label.
pub const MAX_REDACT_KEEP_LAST: usize = 8;

/// Compiled transformation specification for a single emitted output column.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledColumnPlan {
    /// Source column name.
    pub name: String,
    /// Resolved destination column name (defaults to [`Self::name`] when no alias is set).
    pub output_name: String,
    /// Source canonical logical type.
    pub source_type: LogicalType,
    /// Output canonical logical type (changes on [`ColumnRule::Cast`]).
    pub output_type: LogicalType,
    /// Whether the output column allows `NULL` (always `true` for [`ColumnRule::Null`]).
    pub nullable: bool,
    /// Approved sensitivity classification label.
    pub classification: ClassificationLabel,
    /// Transformation rule applied to this column.
    pub rule: ColumnRule,
    /// Effective entity type used by entity-scoped transforms (`Tokenize`, `Fake`, `DateShift`).
    pub entity_type: Option<EntityType>,
    /// Source column holding the entity key for `Fake` / `DateShift`.
    pub entity_key_column: Option<String>,
    /// Optional normalized link group name for [`ColumnRule::Fake`].
    pub link_group: Option<String>,
    /// Optional reference column in the same table supplying the cross-column consistency key.
    pub consistency_key_column: Option<String>,
}

/// Compiled conditional column override evaluated per row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledConditionalRule {
    /// Row predicate determining which rows receive the override.
    pub when: RowPredicate,
    /// Target output column name.
    pub column: String,
    /// Override rule applied to matching rows.
    pub rule: ColumnRule,
    /// Effective entity type for this override rule (when applicable).
    pub entity_type: Option<EntityType>,
    /// Source entity key column for this override rule (when applicable).
    pub entity_key_column: Option<String>,
    /// Optional reference column in the same table supplying the cross-column consistency key.
    pub consistency_key_column: Option<String>,
}

/// Returns `true` if `logical_type` is an orderable watermark type eligible for
/// [`TableMode::Incremental`] tracking (integer, date, or timestamp).
#[must_use]
pub fn is_orderable_watermark_type(logical_type: &LogicalType) -> bool {
    matches!(
        logical_type,
        LogicalType::Int8
            | LogicalType::Int16
            | LogicalType::Int32
            | LogicalType::Int64
            | LogicalType::UInt8
            | LogicalType::Date32
            | LogicalType::TimestampMicrosecond
            | LogicalType::TimestampNanosecond
    )
}

/// Compiled, validated execution plan for one allow-listed table.
///
/// Enforces ADR 0006 deny-by-default:
/// - `selection.projection` requests only the minimal source columns needed for output columns,
///   entity key bindings, and row predicates.
/// - `hidden_columns` lists helper columns projected solely for entity-key lookups or row
///   predicates that the transform MUST drop before emitting output batches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledTablePlan {
    /// Source policy identifier.
    pub policy_id: String,
    /// Source policy version.
    pub policy_version: u32,
    /// Target environment tag.
    pub environment: EnvironmentTag,
    /// Target table identifier.
    pub table: TableId,
    /// Table execution mode (`DeIdentify`, `Incremental`, `Truncate`, or `PreserveDestination`).
    pub mode: TableMode,
    /// Minimal [`Selection`] handed to `Source::plan` / `Source::read`.
    pub selection: Selection,
    /// Ordered output columns emitted after transformation (never contains `Drop` or hidden columns).
    pub output_columns: Vec<CompiledColumnPlan>,
    /// Topological evaluation order of indices into [`Self::output_columns`] so sibling columns
    /// referenced by [`ColumnRule::Template`] rules are transformed before their dependents.
    pub evaluation_order: Vec<usize>,
    /// Columns projected from the source solely as transform/predicate inputs and dropped from output.
    pub hidden_columns: Vec<String>,
    /// Optional per-table SQL `WHERE` inclusion filter; only rows evaluating to `TRUE` are kept.
    pub where_filter: Option<RowPredicate>,
    /// Row exclusion predicates (`ExcludeWhen`); rows matching any predicate are dropped.
    pub exclude_predicates: Vec<RowPredicate>,
    /// Per-row conditional column override rules.
    pub conditional_rules: Vec<CompiledConditionalRule>,
    /// Optional primary entity binding for this table.
    pub entity_binding: Option<EntityBinding>,
    /// All distinct key references required by `Tokenize`, `Fake`, and `DateShift` rules.
    pub required_key_refs: BTreeSet<String>,
    /// Catalog primary key columns preserved for sinks (such as `ReplacingMergeTree` upserts).
    pub primary_key: Vec<String>,
    /// Validated incremental refresh configuration when `mode == TableMode::Incremental`.
    pub incremental: Option<IncrementalTableConfig>,
    /// Source logical type of the configured watermark column when `mode == TableMode::Incremental`.
    pub watermark_column_type: Option<LogicalType>,
}

impl CompiledTablePlan {
    /// Construct the exact output Arrow [`SchemaRef`] emitted after transformation.
    ///
    /// # Errors
    /// Returns [`PolicyError::Type`] if any logical type fails Arrow field conversion.
    pub fn output_schema(&self) -> Result<SchemaRef> {
        let mut fields: Vec<Field> = Vec::with_capacity(self.output_columns.len());
        for col in &self.output_columns {
            let mut field = col
                .output_type
                .to_arrow_field(&col.output_name, col.nullable)?;
            if col.output_name != col.name {
                let mut metadata = field.metadata().clone();
                metadata.insert(
                    unbak_types::SOURCE_COLUMN_METADATA_KEY.to_owned(),
                    col.name.clone(),
                );
                field = field.with_metadata(metadata);
            }
            fields.push(field);
        }
        Ok(Arc::new(Schema::new(fields)))
    }
}

/// Stateless policy validator and compiler enforcing ADR 0006 deny-by-default rules.
#[derive(Debug, Default, Clone, Copy)]
pub struct PolicyCompiler;

impl PolicyCompiler {
    /// Compile an **approved** [`PolicySpec`] for `catalog_table` using approved `classifications`.
    ///
    /// Enforces:
    /// 1. `policy.state == PolicyState::Approved`.
    /// 2. Deny-by-default: `catalog_table` must be explicitly listed in `policy.tables`, and only
    ///    explicitly listed non-`Drop` columns are emitted.
    /// 3. Every included column must have an entry in `classifications`.
    /// 4. Lower-env guard: when `policy.environment == EnvironmentTag::LowerEnv`, unsafe rules on
    ///    [`ClassificationLabel::PhiDirect`] or [`ClassificationLabel::FreeTextPossiblePhi`]
    ///    (`keep`, `cast`, `generalize`, or `redact` with
    ///    `keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST`) or [`ClassificationLabel::Secret`]
    ///    (`keep`, `cast`, `redact`, `generalize`) — directly or in
    ///    [`RowRule::ConditionalColumn`] — are rejected with
    ///    [`PolicyError::LowerEnvKeepForbidden`].
    /// 5. Minimal [`Selection`] including any required entity-key or row-predicate helper columns.
    ///
    /// # Errors
    /// Returns [`PolicyError`] on any governance, schema, rule, or predicate validation failure.
    pub fn compile(
        policy: &PolicySpec,
        catalog_table: &TableMeta,
        classifications: &BTreeMap<String, ClassificationLabel>,
    ) -> Result<CompiledTablePlan> {
        if policy.state != PolicyState::Approved {
            return Err(PolicyError::PolicyNotApproved {
                policy_id: policy.id.clone(),
                state: policy.state,
            });
        }
        Self::compile_inner(policy, catalog_table, classifications)
    }

    /// Compile a policy regardless of [`PolicyState`] for dry-run / masked preview workflows.
    ///
    /// All deny-by-default, classification, and lower-env `keep` validation rules are still
    /// strictly enforced.
    ///
    /// # Errors
    /// Returns [`PolicyError`] on any governance, schema, rule, or predicate validation failure.
    pub fn compile_preview(
        policy: &PolicySpec,
        catalog_table: &TableMeta,
        classifications: &BTreeMap<String, ClassificationLabel>,
    ) -> Result<CompiledTablePlan> {
        Self::compile_inner(policy, catalog_table, classifications)
    }

    /// Compile an **approved** multi-table [`PolicySpec`] against `catalog`, computing a
    /// topological execution plan using discovered `TableMeta.foreign_keys` when subsetting is
    /// configured.
    ///
    /// # Errors
    /// Returns [`PolicyError`] on governance, schema, subsetting, or unresolved FK-cycle errors.
    pub fn compile_policy(
        policy: &PolicySpec,
        catalog: &Catalog,
        classifications: &BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
    ) -> Result<CompiledPolicyPlan> {
        compile_policy_inner(policy, catalog, classifications, true)
    }

    /// Compile a multi-table [`PolicySpec`] regardless of [`PolicyState`] for preview/validation.
    ///
    /// # Errors
    /// Returns [`PolicyError`] on governance, schema, subsetting, or unresolved FK-cycle errors.
    pub fn compile_policy_preview(
        policy: &PolicySpec,
        catalog: &Catalog,
        classifications: &BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
    ) -> Result<CompiledPolicyPlan> {
        compile_policy_inner(policy, catalog, classifications, false)
    }

    fn compile_inner(
        policy: &PolicySpec,
        catalog_table: &TableMeta,
        classifications: &BTreeMap<String, ClassificationLabel>,
    ) -> Result<CompiledTablePlan> {
        // Reject duplicate table definitions across the policy.
        let mut seen_tables = BTreeSet::new();
        for tbl in &policy.tables {
            if !seen_tables.insert(&tbl.table) {
                return Err(PolicyError::DuplicateTable {
                    policy_id: policy.id.clone(),
                    table: tbl.table.to_string(),
                });
            }
        }

        let table_policy = policy
            .tables
            .iter()
            .find(|t| t.table == catalog_table.id)
            .ok_or_else(|| PolicyError::TableNotInPolicy {
                policy_id: policy.id.clone(),
                table: catalog_table.id.to_string(),
            })?;

        Self::compile_table_with_helpers(
            policy,
            table_policy,
            catalog_table,
            classifications,
            &BTreeSet::new(),
        )
    }

    #[expect(clippy::too_many_lines)]
    pub(crate) fn compile_table_with_helpers(
        policy: &PolicySpec,
        table_policy: &TablePolicy,
        catalog_table: &TableMeta,
        classifications: &BTreeMap<String, ClassificationLabel>,
        extra_helpers: &BTreeSet<String>,
    ) -> Result<CompiledTablePlan> {
        debug_assert_eq!(table_policy.table, catalog_table.id);

        let table_name = catalog_table.id.to_string();
        let catalog_cols: BTreeMap<&str, &ColumnMeta> = catalog_table
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c))
            .collect();

        // Validate entity bindings and build entity_type -> key_column map.
        let entity_keys = build_entity_key_map(table_policy, &catalog_cols, &table_name)?;

        let table_col_rules: BTreeMap<&str, &ColumnRule> = table_policy
            .columns
            .iter()
            .map(|c| (c.name.as_str(), &c.rule))
            .collect();

        let mut seen_cols = BTreeSet::new();
        let mut seen_output_names = BTreeSet::new();
        let mut dropped_cols = BTreeSet::new();
        let mut output_columns = Vec::new();
        let mut required_key_refs = BTreeSet::new();
        let mut helper_cols = BTreeSet::new();
        let mut link_groups: BTreeMap<String, LinkGroupRegistration> = BTreeMap::new();

        for col_pol in &table_policy.columns {
            if !seen_cols.insert(col_pol.name.as_str()) {
                return Err(PolicyError::DuplicateColumn {
                    table: table_name,
                    column: col_pol.name.clone(),
                });
            }

            let col_meta = catalog_cols
                .get(col_pol.name.as_str())
                .copied()
                .ok_or_else(|| PolicyError::UnknownColumn {
                    table: table_name.clone(),
                    column: col_pol.name.clone(),
                })?;

            // Explicitly dropped columns are omitted completely from projection & output.
            if matches!(col_pol.rule, ColumnRule::Drop) {
                dropped_cols.insert(col_pol.name.clone());
                continue;
            }

            let classification = *classifications.get(&col_pol.name).ok_or_else(|| {
                PolicyError::UnclassifiedColumn {
                    table: table_name.clone(),
                    column: col_pol.name.clone(),
                }
            })?;

            let ValidatedColumnRule {
                output_type,
                nullable,
                entity_type,
                entity_key_column,
                link_group,
                consistency_key_column,
                partition_by_columns,
            } = validate_column_rule(
                &table_name,
                col_meta,
                &col_pol.rule,
                col_pol.entity_override.as_ref(),
                table_policy.entity_binding.as_ref(),
                &entity_keys,
                &catalog_cols,
                &table_col_rules,
                &mut required_key_refs,
            )?;

            if let (Some(group), ColumnRule::Fake { key_ref, .. }, Some(ent)) =
                (link_group.as_deref(), &col_pol.rule, entity_type.as_ref())
            {
                register_link_group(
                    &mut link_groups,
                    &table_name,
                    &col_pol.name,
                    group,
                    key_ref,
                    ent,
                )?;
            } else if let (
                Some(group),
                ColumnRule::Continuous {
                    differential_privacy,
                    epsilon,
                    min_partition_size,
                    consistent,
                    key_ref,
                    ..
                },
            ) = (link_group.as_deref(), &col_pol.rule)
            {
                register_continuous_link_group(
                    &mut link_groups,
                    &table_name,
                    &col_pol.name,
                    group,
                    &partition_by_columns,
                    *differential_privacy,
                    epsilon.map(|e| e.get().to_bits()),
                    *min_partition_size,
                    *consistent,
                    key_ref.as_deref(),
                    entity_type.as_ref(),
                    consistency_key_column.as_deref(),
                )?;
            }

            enforce_lower_env_rule(
                policy.environment,
                &table_name,
                &col_pol.name,
                classification,
                &col_pol.rule,
            )?;

            let compiled_rule = register_helpers_and_rewrite_rule(
                &mut helper_cols,
                &col_pol.rule,
                entity_key_column.as_deref(),
                consistency_key_column.as_deref(),
                link_group.clone(),
                partition_by_columns,
            );

            let output_name = match col_pol.output_name.as_deref() {
                Some(raw) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        return Err(PolicyError::InvalidRule {
                            table: table_name,
                            column: col_pol.name.clone(),
                            reason: "output_name must not be blank".to_owned(),
                        });
                    }
                    if !crate::model::is_valid_output_column_name(trimmed) {
                        return Err(PolicyError::InvalidRule {
                            table: table_name,
                            column: col_pol.name.clone(),
                            reason: format!(
                                "output_name `{trimmed}` must be a valid identifier (1..={} ASCII letters, digits, or `_`, starting with a letter or `_`)",
                                crate::model::MAX_OUTPUT_COLUMN_NAME_LEN
                            ),
                        });
                    }
                    if crate::model::is_reserved_output_column_name(trimmed) {
                        return Err(PolicyError::InvalidRule {
                            table: table_name,
                            column: col_pol.name.clone(),
                            reason: format!(
                                "output_name `{trimmed}` cannot use the reserved `{}` metadata column prefix",
                                crate::model::RESERVED_OUTPUT_COLUMN_PREFIX
                            ),
                        });
                    }
                    trimmed.to_owned()
                }
                None => col_pol.name.clone(),
            };
            if !seen_output_names.insert(output_name.to_ascii_lowercase()) {
                return Err(PolicyError::DuplicateColumn {
                    table: table_name,
                    column: output_name,
                });
            }

            output_columns.push(CompiledColumnPlan {
                name: col_pol.name.clone(),
                output_name,
                source_type: col_meta.logical_type.clone(),
                output_type,
                nullable,
                classification,
                rule: compiled_rule,
                entity_type,
                entity_key_column,
                link_group,
                consistency_key_column,
            });
        }

        if output_columns.is_empty() {
            return Err(PolicyError::EmptyOutput { table: table_name });
        }

        // Validate incremental configuration against mode and catalog metadata.
        let (validated_incremental, watermark_column_type) = if table_policy.mode
            == TableMode::Incremental
        {
            let cfg = table_policy.incremental.as_ref().ok_or_else(|| {
                PolicyError::InvalidIncrementalConfig {
                    table: table_name.clone(),
                    reason: "incremental mode requires `incremental` configuration".to_owned(),
                }
            })?;
            match cfg.replication_method {
                IncrementalReplicationMethod::WalCdc => {
                    if (cfg.delete_mode == WalDeleteMode::HardDelete
                        || cfg.write_strategy == IncrementalWriteStrategy::Upsert)
                        && catalog_table.primary_key.is_empty()
                    {
                        return Err(PolicyError::InvalidIncrementalConfig {
                            table: table_name.clone(),
                            reason: "WAL CDC with `hard_delete` or `upsert` requires a primary key (or `REPLICA IDENTITY FULL` on the source table); declare a primary key or switch to `tombstone` with `append_only`"
                                .to_owned(),
                        });
                    }
                    let normalized = IncrementalTableConfig {
                        replication_method: IncrementalReplicationMethod::WalCdc,
                        watermark_column: String::new(),
                        write_strategy: cfg.write_strategy,
                        lookback_seconds: 0,
                        delete_mode: cfg.delete_mode,
                    };
                    (Some(normalized), None)
                }
                IncrementalReplicationMethod::Watermark => {
                    let wm_col = cfg.watermark_column.trim();
                    if wm_col.is_empty() {
                        return Err(PolicyError::InvalidIncrementalConfig {
                            table: table_name.clone(),
                            reason: "`incremental.watermark_column` must be non-empty".to_owned(),
                        });
                    }
                    let wm_meta = catalog_cols.get(wm_col).copied().ok_or_else(|| {
                        PolicyError::InvalidIncrementalConfig {
                            table: table_name.clone(),
                            reason: format!(
                                "watermark column `{wm_col}` does not exist in catalog table `{table_name}`"
                            ),
                        }
                    })?;
                    if !is_orderable_watermark_type(&wm_meta.logical_type) {
                        return Err(PolicyError::InvalidIncrementalConfig {
                            table: table_name.clone(),
                            reason: format!(
                                "watermark column `{wm_col}` has non-orderable type `{}` (expected integer, date, or timestamp)",
                                wm_meta.logical_type
                            ),
                        });
                    }
                    let wm_classification = *classifications.get(wm_col).ok_or_else(|| {
                        PolicyError::UnclassifiedColumn {
                            table: table_name.clone(),
                            column: wm_col.to_owned(),
                        }
                    })?;
                    if matches!(
                        wm_classification,
                        ClassificationLabel::PhiDirect
                            | ClassificationLabel::Pii
                            | ClassificationLabel::Secret
                            | ClassificationLabel::FreeTextPossiblePhi
                    ) {
                        return Err(PolicyError::InvalidIncrementalConfig {
                            table: table_name.clone(),
                            reason: format!(
                                "watermark column `{wm_col}` has sensitive classification `{wm_classification}`; direct PHI/PII, secret, and free-text columns cannot be persisted as plaintext control-plane watermarks (ADR 0006/0008)"
                            ),
                        });
                    }
                    if cfg.write_strategy == IncrementalWriteStrategy::Upsert
                        && catalog_table.primary_key.is_empty()
                    {
                        return Err(PolicyError::InvalidIncrementalConfig {
                            table: table_name.clone(),
                            reason: "incremental `upsert` write strategy requires catalog primary key columns; declare a primary key or switch to `append_only`"
                                .to_owned(),
                        });
                    }
                    let normalized = IncrementalTableConfig {
                        replication_method: IncrementalReplicationMethod::Watermark,
                        watermark_column: wm_col.to_owned(),
                        write_strategy: cfg.write_strategy,
                        lookback_seconds: cfg.lookback_seconds,
                        delete_mode: cfg.delete_mode,
                    };
                    (Some(normalized), Some(wm_meta.logical_type.clone()))
                }
            }
        } else {
            if table_policy.incremental.is_some() {
                return Err(PolicyError::InvalidIncrementalConfig {
                    table: table_name.clone(),
                    reason: format!(
                        "`incremental` configuration is only valid when table mode is `incremental` (current mode: `{}`)",
                        table_policy.mode
                    ),
                });
            }
            (None, None)
        };

        // For Truncate and PreserveDestination modes, reject `where_filter` and skip
        // row-rule/FK helper columns: the worker does not read source rows (Truncate emits an
        // empty table; PreserveDestination skips both source reads and sink writes).
        if matches!(
            table_policy.mode,
            TableMode::Truncate | TableMode::PreserveDestination
        ) {
            if table_policy.where_filter.is_some() {
                return Err(PolicyError::InvalidPredicate {
                    reason: format!(
                        "`where_filter` is only valid on row-emitting table modes (`de_identify` or `incremental`), not `{}` on table `{table_name}`",
                        table_policy.mode
                    ),
                });
            }
            let projected_cols: Vec<String> =
                output_columns.iter().map(|c| c.name.clone()).collect();
            let output_name_by_source: BTreeMap<&str, &str> = output_columns
                .iter()
                .map(|c| (c.name.as_str(), c.output_name.as_str()))
                .collect();
            let output_primary_key: Vec<String> = catalog_table
                .primary_key
                .iter()
                .map(|pk| {
                    output_name_by_source
                        .get(pk.as_str())
                        .copied()
                        .unwrap_or(pk.as_str())
                        .to_owned()
                })
                .collect();
            let projection =
                Projection::for_table(&catalog_table.id, projected_cols)?.resolve(catalog_table)?;
            let selection = Selection::new(catalog_table.id.clone(), projection);
            let evaluation_order: Vec<usize> = (0..output_columns.len()).collect();
            return Ok(CompiledTablePlan {
                policy_id: policy.id.clone(),
                policy_version: policy.version,
                environment: policy.environment,
                table: catalog_table.id.clone(),
                mode: table_policy.mode,
                selection,
                output_columns,
                evaluation_order,
                hidden_columns: Vec::new(),
                where_filter: None,
                exclude_predicates: Vec::new(),
                conditional_rules: Vec::new(),
                entity_binding: table_policy.entity_binding.clone(),
                required_key_refs: BTreeSet::new(),
                primary_key: output_primary_key,
                incremental: None,
                watermark_column_type: None,
            });
        }

        if let Some(ref inc) = validated_incremental
            && inc.replication_method == IncrementalReplicationMethod::Watermark
            && !inc.watermark_column.is_empty()
        {
            helper_cols.insert(inc.watermark_column.clone());
        }

        for helper in extra_helpers {
            if !catalog_cols.contains_key(helper.as_str()) {
                return Err(PolicyError::UnknownColumn {
                    table: table_name.clone(),
                    column: helper.clone(),
                });
            }
            helper_cols.insert(helper.clone());
        }

        // Parse and validate optional per-table `where_filter` inclusion predicate.
        let where_filter = if let Some(raw_filter) = table_policy.where_filter.as_deref() {
            let pred = RowPredicate::parse(raw_filter)?;
            for col in pred.referenced_columns() {
                if !catalog_cols.contains_key(col.as_str()) {
                    return Err(PolicyError::UnknownColumn {
                        table: table_name.clone(),
                        column: col,
                    });
                }
                helper_cols.insert(col);
            }
            Some(pred)
        } else {
            None
        };

        // Validate row rules (ExcludeWhen + ConditionalColumn).
        let output_col_idx: BTreeMap<String, usize> = output_columns
            .iter()
            .enumerate()
            .map(|(idx, c)| (c.name.clone(), idx))
            .collect();
        let mut exclude_predicates = Vec::new();
        let mut conditional_rules = Vec::new();

        for row_rule in &table_policy.row_rules {
            match row_rule {
                RowRule::ExcludeWhen(pred) => {
                    for col in pred.referenced_columns() {
                        if !catalog_cols.contains_key(col.as_str()) {
                            return Err(PolicyError::UnknownColumn {
                                table: table_name.clone(),
                                column: col,
                            });
                        }
                        helper_cols.insert(col);
                    }
                    exclude_predicates.push(pred.clone());
                }
                RowRule::ConditionalColumn { when, column, rule } => {
                    for col in when.referenced_columns() {
                        if !catalog_cols.contains_key(col.as_str()) {
                            return Err(PolicyError::UnknownColumn {
                                table: table_name.clone(),
                                column: col,
                            });
                        }
                        helper_cols.insert(col);
                    }

                    let &target_idx = output_col_idx.get(column).ok_or_else(|| {
                        PolicyError::InvalidRule {
                            table: table_name.clone(),
                            column: column.clone(),
                            reason: "conditional column rule targets a column not in the output projection".to_owned(),
                        }
                    })?;

                    if matches!(rule, ColumnRule::Drop) {
                        return Err(PolicyError::InvalidRule {
                            table: table_name.clone(),
                            column: column.clone(),
                            reason: "conditional column rule cannot use `drop`; use `null` instead"
                                .to_owned(),
                        });
                    }
                    if matches!(rule, ColumnRule::CrossTableSum { .. }) {
                        return Err(PolicyError::InvalidRule {
                            table: table_name.clone(),
                            column: column.clone(),
                            reason: "conditional column rule cannot use `cross_table_sum`; apply `cross_table_sum` at the column level"
                                .to_owned(),
                        });
                    }
                    if matches!(rule, ColumnRule::Geo { .. }) {
                        return Err(PolicyError::InvalidRule {
                            table: table_name.clone(),
                            column: column.clone(),
                            reason: "conditional column rule cannot use `geo`; apply `geo` at the column level"
                                .to_owned(),
                        });
                    }

                    let target_classification = output_columns[target_idx].classification;
                    let target_output_type = output_columns[target_idx].output_type.clone();
                    let target_entity_type = output_columns[target_idx].entity_type.clone();

                    let col_meta = catalog_cols.get(column.as_str()).copied().ok_or_else(|| {
                        PolicyError::UnknownColumn {
                            table: table_name.clone(),
                            column: column.clone(),
                        }
                    })?;

                    let ValidatedColumnRule {
                        output_type: cond_out_type,
                        nullable: cond_nullable,
                        entity_type,
                        entity_key_column,
                        link_group,
                        consistency_key_column,
                        partition_by_columns,
                    } = validate_column_rule(
                        &table_name,
                        col_meta,
                        rule,
                        target_entity_type.as_ref(),
                        table_policy.entity_binding.as_ref(),
                        &entity_keys,
                        &catalog_cols,
                        &table_col_rules,
                        &mut required_key_refs,
                    )?;

                    if let (Some(group), ColumnRule::Fake { key_ref, .. }, Some(ent)) =
                        (link_group.as_deref(), rule, entity_type.as_ref())
                    {
                        register_link_group(
                            &mut link_groups,
                            &table_name,
                            column,
                            group,
                            key_ref,
                            ent,
                        )?;
                    } else if let (
                        Some(group),
                        ColumnRule::Continuous {
                            differential_privacy,
                            epsilon,
                            min_partition_size,
                            consistent,
                            key_ref,
                            ..
                        },
                    ) = (link_group.as_deref(), rule)
                    {
                        register_continuous_link_group(
                            &mut link_groups,
                            &table_name,
                            column,
                            group,
                            &partition_by_columns,
                            *differential_privacy,
                            epsilon.map(|e| e.get().to_bits()),
                            *min_partition_size,
                            *consistent,
                            key_ref.as_deref(),
                            entity_type.as_ref(),
                            consistency_key_column.as_deref(),
                        )?;
                    }

                    enforce_lower_env_rule(
                        policy.environment,
                        &table_name,
                        column,
                        target_classification,
                        rule,
                    )?;

                    if cond_out_type != target_output_type {
                        return Err(PolicyError::InvalidRule {
                            table: table_name.clone(),
                            column: column.clone(),
                            reason: format!(
                                "conditional rule output type `{cond_out_type}` does not match column output type `{target_output_type}`"
                            ),
                        });
                    }

                    output_columns[target_idx].nullable |= cond_nullable;

                    let compiled_rule = register_helpers_and_rewrite_rule(
                        &mut helper_cols,
                        rule,
                        entity_key_column.as_deref(),
                        consistency_key_column.as_deref(),
                        link_group,
                        partition_by_columns,
                    );

                    conditional_rules.push(CompiledConditionalRule {
                        when: when.clone(),
                        column: column.clone(),
                        rule: compiled_rule,
                        entity_type,
                        entity_key_column,
                        consistency_key_column,
                    });
                }
            }
        }

        validate_categorical_partition_cycles(&table_name, &output_columns, &conditional_rules)?;
        validate_event_timestamp_sequences(
            policy.environment,
            &table_name,
            &output_columns,
            &conditional_rules,
        )?;
        validate_geo_groups(&table_name, &mut output_columns)?;

        // Validate template and algebraic sibling column references, enforce lower-env sibling
        // guardrails, and compute deterministic topological evaluation order across output columns.
        let evaluation_order = resolve_column_evaluation_order(
            policy.environment,
            &table_name,
            &catalog_cols,
            &dropped_cols,
            &output_columns,
            &output_col_idx,
            &conditional_rules,
        )?;

        for col in &output_columns {
            if let ColumnRule::CrossTableSum {
                parent_key_columns, ..
            } = &col.rule
            {
                for key_col in parent_key_columns {
                    helper_cols.insert(key_col.clone());
                }
            }
        }

        // Build minimal projection: output columns in policy order, followed by any hidden helper
        // columns needed by transforms or row predicates.
        let mut projected_cols: Vec<String> =
            output_columns.iter().map(|c| c.name.clone()).collect();
        let output_name_set: BTreeSet<String> = projected_cols.iter().cloned().collect();
        let mut hidden_columns = Vec::new();
        for helper in helper_cols {
            if !output_name_set.contains(&helper) {
                projected_cols.push(helper.clone());
                hidden_columns.push(helper);
            }
        }

        let projection =
            Projection::for_table(&catalog_table.id, projected_cols)?.resolve(catalog_table)?;
        let mut selection = Selection::new(catalog_table.id.clone(), projection);
        match (&where_filter, exclude_predicates.is_empty()) {
            (Some(wf), true) => {
                selection = selection.with_row_predicate(wf.as_str().to_owned());
            }
            (None, false) => {
                let combined = exclude_predicates
                    .iter()
                    .map(|p| format!("NOT COALESCE(({}), FALSE)", p.as_str()))
                    .collect::<Vec<_>>()
                    .join(" AND ");
                selection = selection.with_row_predicate(combined);
            }
            (Some(wf), false) => {
                let mut clauses = Vec::with_capacity(1 + exclude_predicates.len());
                clauses.push(format!("({})", wf.as_str()));
                for p in &exclude_predicates {
                    clauses.push(format!("NOT COALESCE(({}), FALSE)", p.as_str()));
                }
                selection = selection.with_row_predicate(clauses.join(" AND "));
            }
            (None, true) => {}
        }

        let output_name_by_source: BTreeMap<&str, &str> = output_columns
            .iter()
            .map(|c| (c.name.as_str(), c.output_name.as_str()))
            .collect();
        let output_primary_key: Vec<String> = catalog_table
            .primary_key
            .iter()
            .filter_map(|pk| {
                output_name_by_source
                    .get(pk.as_str())
                    .map(|s| (*s).to_owned())
            })
            .collect();

        if let Some(ref inc) = validated_incremental
            && (inc.write_strategy == IncrementalWriteStrategy::Upsert
                || (inc.replication_method == IncrementalReplicationMethod::WalCdc
                    && inc.delete_mode == WalDeleteMode::HardDelete))
            && output_primary_key.len() != catalog_table.primary_key.len()
        {
            return Err(PolicyError::InvalidIncrementalConfig {
                table: table_name,
                reason: "incremental `upsert` or WAL CDC `hard_delete` requires all primary key columns to be included in the table output (not dropped)"
                    .to_owned(),
            });
        }

        Ok(CompiledTablePlan {
            policy_id: policy.id.clone(),
            policy_version: policy.version,
            environment: policy.environment,
            table: catalog_table.id.clone(),
            mode: table_policy.mode,
            selection,
            output_columns,
            evaluation_order,
            hidden_columns,
            where_filter,
            exclude_predicates,
            conditional_rules,
            entity_binding: table_policy.entity_binding.clone(),
            required_key_refs,
            primary_key: output_primary_key,
            incremental: validated_incremental,
            watermark_column_type,
        })
    }
}

fn register_helpers_and_rewrite_rule(
    helper_cols: &mut BTreeSet<String>,
    rule: &ColumnRule,
    entity_key_column: Option<&str>,
    consistency_key_column: Option<&str>,
    link_group: Option<String>,
    partition_by_columns: Vec<String>,
) -> ColumnRule {
    if let Some(key_col) = entity_key_column {
        helper_cols.insert(key_col.to_owned());
    }
    if let Some(ref_col) = consistency_key_column {
        helper_cols.insert(ref_col.to_owned());
    }
    for part_col in &partition_by_columns {
        helper_cols.insert(part_col.clone());
    }

    let consistent_with = consistency_key_column.map(str::to_owned);
    let mut rewritten = rule.clone();
    match &mut rewritten {
        ColumnRule::Fake {
            link_group: lg,
            consistent_with: cw,
            email_domain,
            ..
        } => {
            *lg = link_group;
            *cw = consistent_with;
            *email_domain = email_domain
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase);
        }
        ColumnRule::Categorical {
            consistent_with: cw,
            partition_by,
            ..
        } => {
            *cw = consistent_with;
            *partition_by = partition_by_columns;
        }
        ColumnRule::EventTimestamps {
            sequence_group,
            partition_by,
            consistent_with: cw,
            ..
        } => {
            *sequence_group = sequence_group.as_deref().map(|s| s.trim().to_owned());
            *partition_by = partition_by_columns;
            *cw = consistent_with;
        }
        ColumnRule::Geo {
            geo_group,
            consistent_with: cw,
            ..
        } => {
            *geo_group = geo_group.trim().to_owned();
            *cw = consistent_with;
        }
        ColumnRule::Continuous {
            link_group: lg,
            partition_by,
            consistent_with: cw,
            ..
        } => {
            *lg = link_group;
            *partition_by = partition_by_columns;
            *cw = consistent_with;
        }
        ColumnRule::ArrayMap { element_rule, .. } => {
            let rewritten_inner = register_helpers_and_rewrite_rule(
                helper_cols,
                element_rule,
                entity_key_column,
                consistency_key_column,
                link_group,
                partition_by_columns,
            );
            **element_rule = rewritten_inner;
        }
        _ => {}
    }
    rewritten
}

fn build_entity_key_map(
    table_policy: &TablePolicy,
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    table_name: &str,
) -> Result<BTreeMap<EntityType, String>> {
    let mut map = BTreeMap::new();
    if let Some(ref binding) = table_policy.entity_binding {
        if binding.table != table_policy.table {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: binding.key_column.clone(),
                reason: format!(
                    "entity binding targets table `{}` instead of `{table_name}`",
                    binding.table
                ),
            });
        }
        binding.primary_entity.validate()?;
        if let Some(ref link) = binding.link_entity {
            link.validate()?;
        }
        if !catalog_cols.contains_key(binding.key_column.as_str()) {
            return Err(PolicyError::UnknownColumn {
                table: table_name.to_owned(),
                column: binding.key_column.clone(),
            });
        }
        map.insert(binding.primary_entity.clone(), binding.key_column.clone());
    }
    for (entity, key_col) in &table_policy.extra_entity_keys {
        entity.validate()?;
        if !catalog_cols.contains_key(key_col.as_str()) {
            return Err(PolicyError::UnknownColumn {
                table: table_name.to_owned(),
                column: key_col.clone(),
            });
        }
        match map.entry(entity.clone()) {
            Entry::Occupied(_) => {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: key_col.clone(),
                    reason: format!(
                        "duplicate entity key binding for `{entity}` (already bound as primary entity)"
                    ),
                });
            }
            Entry::Vacant(entry) => {
                entry.insert(key_col.clone());
            }
        }
    }
    Ok(map)
}

fn is_lower_env_semi_structured_forbidden(
    label: ClassificationLabel,
    path_rules: &[PathMaskRule],
    on_parse_error: ParseErrorFallback,
) -> bool {
    validate_lower_env_semi_structured_rule(label, path_rules, on_parse_error).is_err()
}

fn is_lower_env_csv_mask_forbidden(
    label: ClassificationLabel,
    index_rules: &[CsvIndexMaskRule],
    default_rule: Option<&ColumnRule>,
    on_parse_error: ParseErrorFallback,
) -> bool {
    validate_lower_env_csv_mask_rule(label, index_rules, default_rule, on_parse_error).is_err()
}

#[expect(clippy::too_many_lines)]
fn map_semi_structured_error(
    table_name: &str,
    col_name: &str,
    err: SemiStructuredValidationError,
) -> PolicyError {
    match err {
        SemiStructuredValidationError::EmptyPathRules { format } => PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!("`{}` requires at least one path rule", format.rule_label()),
        },
        SemiStructuredValidationError::TooManyPathRules { format, max, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`{}` exceeds maximum of {max} path rules",
                    format.rule_label()
                ),
            }
        }
        SemiStructuredValidationError::InvalidPath {
            format,
            index,
            reason,
        } => PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "invalid {} at path_rules[{index}]: {reason}",
                format.path_kind()
            ),
        },
        SemiStructuredValidationError::NestedMaskForbidden {
            nested_format,
            index,
            ..
        } => PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "nested `{}` is forbidden at sub-rule index [{index}]",
                nested_format.rule_label()
            ),
        },
        SemiStructuredValidationError::NestedRegexMaskForbidden { index, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("nested `regex_mask` is forbidden at path_rules[{index}]"),
            }
        }
        SemiStructuredValidationError::NestedCategoricalForbidden { index, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`categorical` is forbidden at path_rules[{index}]; use `custom_categorical` instead"
                ),
            }
        }
        SemiStructuredValidationError::NestedContinuousForbidden { index, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`continuous` is forbidden at path_rules[{index}]; use `noise` or `random_number` instead"
                ),
            }
        }
        SemiStructuredValidationError::NestedTemplateForbidden { index, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("`template` is forbidden at path_rules[{index}]"),
            }
        }
        SemiStructuredValidationError::NestedEventTimestampsForbidden { index, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("`event_timestamps` is forbidden at path_rules[{index}]"),
            }
        }
        SemiStructuredValidationError::NestedGeoForbidden { index, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("`geo` is forbidden at path_rules[{index}]"),
            }
        }
        SemiStructuredValidationError::NestedArrayMapForbidden { index, .. } => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("`array_map` is forbidden at path_rules[{index}]"),
            }
        }
        SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden { label, .. }
        | SemiStructuredValidationError::LowerEnvSubRuleForbidden { label, .. }
        | SemiStructuredValidationError::LowerEnvDefaultRuleForbidden { label, .. } => {
            PolicyError::LowerEnvKeepForbidden {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                label,
            }
        }
        other @ (SemiStructuredValidationError::NestedIntegerKeyForbidden { .. }
        | SemiStructuredValidationError::InvalidCsvDelimiter
        | SemiStructuredValidationError::InvalidCsvQuoteChar
        | SemiStructuredValidationError::CsvDelimiterEqualsQuote
        | SemiStructuredValidationError::EmptyCsvRules
        | SemiStructuredValidationError::TooManyCsvIndexRules { .. }
        | SemiStructuredValidationError::CsvFieldIndexOutOfBounds { .. }) => {
            PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: other.to_string(),
            }
        }
    }
}

fn is_lower_env_regex_mask_forbidden(
    label: ClassificationLabel,
    regex_rules: &[RegexMaskRule],
    on_no_match: NoMatchFallback,
) -> bool {
    validate_lower_env_regex_mask_rule(label, regex_rules, on_no_match).is_err()
}

fn map_regex_mask_error(
    table_name: &str,
    col_name: &str,
    err: RegexMaskValidationError,
) -> PolicyError {
    match err {
        RegexMaskValidationError::LowerEnvNoMatchFallbackForbidden { label, .. }
        | RegexMaskValidationError::LowerEnvSubRuleForbidden { label, .. } => {
            PolicyError::LowerEnvKeepForbidden {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                label,
            }
        }
        other => PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: other.to_string(),
        },
    }
}

#[expect(clippy::too_many_lines)]
pub(crate) fn enforce_lower_env_rule(
    environment: EnvironmentTag,
    table_name: &str,
    col_name: &str,
    label: ClassificationLabel,
    rule: &ColumnRule,
) -> Result<()> {
    if environment != EnvironmentTag::LowerEnv {
        return Ok(());
    }
    let forbidden = match label {
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi => match rule {
            ColumnRule::Keep
            | ColumnRule::Cast(_)
            | ColumnRule::Generalize { .. }
            | ColumnRule::EventTimestamps { .. }
            | ColumnRule::Noise { .. }
            | ColumnRule::FindAndReplace { .. } => true,
            ColumnRule::Continuous {
                differential_privacy,
                epsilon,
                min_partition_size,
                ..
            } => !crate::model::is_lower_env_continuous_dp_allowed(
                *differential_privacy,
                epsilon.map(crate::model::FiniteF64::get),
                *min_partition_size,
            ),
            ColumnRule::Categorical {
                differential_privacy,
                dp_epsilon,
                dp_min_category_count,
                ..
            } => !crate::model::is_categorical_dp_lower_env_safe(
                *differential_privacy,
                *dp_epsilon,
                *dp_min_category_count,
            ),
            ColumnRule::Geo { min_cell_count, .. } => !is_lower_env_geo_allowed(*min_cell_count),
            ColumnRule::Redact { keep_last, .. } => *keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST,
            ColumnRule::JsonMask {
                path_rules,
                on_parse_error,
            }
            | ColumnRule::XmlMask {
                path_rules,
                on_parse_error,
            }
            | ColumnRule::HtmlMask {
                path_rules,
                on_parse_error,
            } => is_lower_env_semi_structured_forbidden(label, path_rules, *on_parse_error),
            ColumnRule::CsvMask {
                index_rules,
                default_rule,
                on_parse_error,
                ..
            } => is_lower_env_csv_mask_forbidden(
                label,
                index_rules,
                default_rule.as_deref(),
                *on_parse_error,
            ),
            ColumnRule::RegexMask {
                regex_rules,
                on_no_match,
                ..
            } => is_lower_env_regex_mask_forbidden(label, regex_rules, *on_no_match),
            ColumnRule::ArrayMap {
                element_rule,
                on_element_error,
                ..
            } => {
                *on_element_error == ParseErrorFallback::Keep
                    || enforce_lower_env_rule(
                        environment,
                        table_name,
                        col_name,
                        label,
                        element_rule,
                    )
                    .is_err()
            }
            // Note: `SequentialInteger`, `RandomNumber`, `RandomBoolean`, and `RandomTimestamp`
            // are permitted on sensitive lower-env columns because source cell values are discarded.
            // `SequentialInteger` intentionally preserves source row order (and
            // `preserve_nulls: true` preserves the nullness pattern), matching other row-aligned
            // data-free transforms such as `Constant`/`Null`.
            _ => false,
        },
        ClassificationLabel::Secret => match rule {
            ColumnRule::Keep
            | ColumnRule::Cast(_)
            | ColumnRule::Redact { .. }
            | ColumnRule::Generalize { .. }
            | ColumnRule::Categorical { .. }
            | ColumnRule::Continuous { .. }
            | ColumnRule::EventTimestamps { .. }
            | ColumnRule::Geo { .. }
            | ColumnRule::Noise { .. }
            | ColumnRule::FindAndReplace { .. } => true,
            ColumnRule::JsonMask {
                path_rules,
                on_parse_error,
            }
            | ColumnRule::XmlMask {
                path_rules,
                on_parse_error,
            }
            | ColumnRule::HtmlMask {
                path_rules,
                on_parse_error,
            } => is_lower_env_semi_structured_forbidden(label, path_rules, *on_parse_error),
            ColumnRule::CsvMask {
                index_rules,
                default_rule,
                on_parse_error,
                ..
            } => is_lower_env_csv_mask_forbidden(
                label,
                index_rules,
                default_rule.as_deref(),
                *on_parse_error,
            ),
            ColumnRule::RegexMask {
                regex_rules,
                on_no_match,
                ..
            } => is_lower_env_regex_mask_forbidden(label, regex_rules, *on_no_match),
            ColumnRule::ArrayMap {
                element_rule,
                on_element_error,
                ..
            } => {
                matches!(
                    *on_element_error,
                    ParseErrorFallback::Keep | ParseErrorFallback::Redact
                ) || enforce_lower_env_rule(environment, table_name, col_name, label, element_rule)
                    .is_err()
            }
            // Same policy intent as above for `SequentialInteger`, `RandomNumber`, `RandomBoolean`, and `RandomTimestamp`.
            _ => false,
        },
        ClassificationLabel::PhiQuasi
        | ClassificationLabel::Pii
        | ClassificationLabel::Confidential
        | ClassificationLabel::Public => false,
    };
    if forbidden {
        return Err(PolicyError::LowerEnvKeepForbidden {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            label,
        });
    }
    Ok(())
}

fn resolve_entity_key(
    table_name: &str,
    col_name: &str,
    preferred: Option<EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
) -> Result<(EntityType, String)> {
    let effective = preferred.ok_or_else(|| PolicyError::MissingEntityBinding {
        table: table_name.to_owned(),
        column: col_name.to_owned(),
        entity: "primary".to_owned(),
    })?;
    let key_col =
        entity_keys
            .get(&effective)
            .cloned()
            .ok_or_else(|| PolicyError::MissingEntityBinding {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                entity: effective.to_string(),
            })?;
    Ok((effective, key_col))
}

fn require_utf8(table_name: &str, col_meta: &ColumnMeta, rule_label: &str) -> Result<()> {
    if !matches!(
        col_meta.logical_type,
        LogicalType::Utf8 | LogicalType::LargeUtf8
    ) {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_meta.name.clone(),
            reason: format!(
                "`{rule_label}` requires Utf8/LargeUtf8 column, got `{}`",
                col_meta.logical_type
            ),
        });
    }
    Ok(())
}

fn require_key_ref(
    table_name: &str,
    col_name: &str,
    rule_label: &str,
    key_ref: &str,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<()> {
    if key_ref.trim().is_empty() {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!("`{rule_label}` requires a non-empty key_ref"),
        });
    }
    required_key_refs.insert(key_ref.to_owned());
    Ok(())
}

fn validate_consistent_with(
    table_name: &str,
    col_name: &str,
    rule_label: &str,
    consistent_with: Option<&str>,
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
) -> Result<Option<String>> {
    let Some(raw) = consistent_with else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!("`{rule_label}` `consistent_with` must be a non-empty column name"),
        });
    }
    if !catalog_cols.contains_key(trimmed) {
        return Err(PolicyError::UnknownColumn {
            table: table_name.to_owned(),
            column: trimmed.to_owned(),
        });
    }
    Ok(Some(trimmed.to_owned()))
}

fn validate_categorical_partition_by(
    table_name: &str,
    col_name: &str,
    rule_label: &str,
    partition_by: &[String],
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    table_col_rules: &BTreeMap<&str, &ColumnRule>,
) -> Result<Vec<String>> {
    if partition_by.is_empty() {
        return Ok(Vec::new());
    }
    let mut seen = BTreeSet::new();
    let mut normalized = Vec::with_capacity(partition_by.len());
    for raw in partition_by {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`{rule_label}` `partition_by` entries must be non-empty column names"
                ),
            });
        }
        if !catalog_cols.contains_key(trimmed) {
            return Err(PolicyError::UnknownColumn {
                table: table_name.to_owned(),
                column: trimmed.to_owned(),
            });
        }
        if trimmed == col_name {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`{rule_label}` `partition_by` cannot reference target column `{col_name}` itself"
                ),
            });
        }
        if !seen.insert(trimmed) {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`{rule_label}` `partition_by` contains duplicate column `{trimmed}`"
                ),
            });
        }
        if let Some(ref_rule) = table_col_rules.get(trimmed)
            && !matches!(ref_rule, ColumnRule::Keep | ColumnRule::Categorical { .. })
        {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`{rule_label}` `partition_by` column `{trimmed}` must use `keep`, `categorical`, or be omitted as a hidden source column"
                ),
            });
        }
        normalized.push(trimmed.to_owned());
    }
    Ok(normalized)
}

fn validate_event_timestamps_partition_by(
    table_name: &str,
    col_name: &str,
    partition_by: &[String],
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    table_col_rules: &BTreeMap<&str, &ColumnRule>,
) -> Result<Vec<String>> {
    if partition_by.is_empty() {
        return Ok(Vec::new());
    }
    let mut seen = BTreeSet::new();
    let mut normalized = Vec::with_capacity(partition_by.len());
    for raw in partition_by {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: "`event_timestamps` `partition_by` entries must be non-empty column names"
                    .to_owned(),
            });
        }
        if !catalog_cols.contains_key(trimmed) {
            return Err(PolicyError::UnknownColumn {
                table: table_name.to_owned(),
                column: trimmed.to_owned(),
            });
        }
        if trimmed == col_name {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`event_timestamps` `partition_by` cannot reference target column `{col_name}` itself"
                ),
            });
        }
        if !seen.insert(trimmed) {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`event_timestamps` `partition_by` contains duplicate column `{trimmed}`"
                ),
            });
        }
        match table_col_rules.get(trimmed) {
            Some(ColumnRule::Keep | ColumnRule::Categorical { .. }) => {}
            Some(ColumnRule::Drop) | None => {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`event_timestamps` `partition_by` column `{trimmed}` cannot reference a dropped or omitted column; it must use `keep` or `categorical`"
                    ),
                });
            }
            Some(_) => {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`event_timestamps` `partition_by` column `{trimmed}` must use `keep` or `categorical`"
                    ),
                });
            }
        }
        normalized.push(trimmed.to_owned());
    }
    Ok(normalized)
}

fn validate_event_timestamp_sequences(
    environment: EnvironmentTag,
    table_name: &str,
    output_columns: &[CompiledColumnPlan],
    conditional_rules: &[CompiledConditionalRule],
) -> Result<()> {
    let mut seq_groups: BTreeMap<&str, BTreeMap<u16, &str>> = BTreeMap::new();
    let mut group_members: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let col_by_name: BTreeMap<&str, &CompiledColumnPlan> = output_columns
        .iter()
        .map(|c| (c.name.as_str(), c))
        .collect();

    for col in output_columns {
        if let ColumnRule::EventTimestamps {
            sequence_group,
            sequence_order,
            partition_by,
            ..
        } = &col.rule
        {
            if let Some(group) = sequence_group.as_deref() {
                let order = sequence_order.ok_or_else(|| PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col.name.clone(),
                    reason: "`event_timestamps` requires `sequence_order` (>= 1) when `sequence_group` is specified".to_owned(),
                })?;
                let orders = seq_groups.entry(group).or_default();
                if let Some(&existing_col) = orders.get(&order) {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col.name.clone(),
                        reason: format!(
                            "`event_timestamps` duplicate `sequence_order` {order} in sequence group `{group}` (already assigned to column `{existing_col}`)"
                        ),
                    });
                }
                orders.insert(order, col.name.as_str());
                group_members
                    .entry(group)
                    .or_default()
                    .insert(col.name.as_str());
            }

            if environment == EnvironmentTag::LowerEnv {
                for part_col in partition_by {
                    if let Some(part_plan) = col_by_name.get(part_col.as_str())
                        && matches!(
                            part_plan.classification,
                            ClassificationLabel::PhiDirect
                                | ClassificationLabel::FreeTextPossiblePhi
                                | ClassificationLabel::Secret
                        )
                    {
                        return Err(PolicyError::InvalidRule {
                            table: table_name.to_owned(),
                            column: col.name.clone(),
                            reason: format!(
                                "`event_timestamps` `partition_by` column `{part_col}` is classified `{}` and is forbidden in `lower-env`",
                                part_plan.classification.as_str()
                            ),
                        });
                    }
                }
            }
        }
    }

    for col in output_columns {
        if let ColumnRule::EventTimestamps {
            sequence_group: Some(group),
            partition_by,
            ..
        } = &col.rule
            && let Some(members) = group_members.get(group.as_str())
        {
            for part_col in partition_by {
                if members.contains(part_col.as_str()) {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col.name.clone(),
                        reason: format!(
                            "`event_timestamps` `partition_by` cannot reference `{part_col}` from the same sequence group `{group}`"
                        ),
                    });
                }
            }
        }
    }

    for cond in conditional_rules {
        if let ColumnRule::EventTimestamps {
            sequence_group: Some(_),
            ..
        } = &cond.rule
        {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: cond.column.clone(),
                reason:
                    "`event_timestamps` conditional row overrides cannot specify `sequence_group`"
                        .to_owned(),
            });
        }
    }

    Ok(())
}

struct GeoGroupEntry {
    lat_idx: Option<usize>,
    lon_idx: Option<usize>,
    first_col: String,
    grid_size_km_bits: u64,
    min_cell_count: usize,
    consistent: bool,
    key_ref: Option<String>,
    consistent_with: Option<String>,
    preserve_nulls: bool,
}

#[expect(clippy::too_many_lines)]
fn validate_geo_groups(table_name: &str, output_columns: &mut [CompiledColumnPlan]) -> Result<()> {
    let mut groups: BTreeMap<String, GeoGroupEntry> = BTreeMap::new();

    for (idx, col) in output_columns.iter().enumerate() {
        let ColumnRule::Geo {
            role,
            geo_group,
            grid_size_km,
            min_cell_count,
            consistent,
            key_ref,
            consistent_with,
            preserve_nulls,
        } = &col.rule
        else {
            continue;
        };

        let grid_bits = grid_size_km.get().to_bits();
        if let Some(entry) = groups.get_mut(geo_group.as_str()) {
            let slot = match role {
                GeoRole::Latitude => &mut entry.lat_idx,
                GeoRole::Longitude => &mut entry.lon_idx,
            };
            if slot.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col.name.clone(),
                    reason: format!(
                        "`geo` group `{geo_group}` already has a `{}` column; each `geo_group` must contain exactly one `latitude` and one `longitude` column",
                        role.as_str()
                    ),
                });
            }
            if entry.grid_size_km_bits != grid_bits
                || entry.min_cell_count != *min_cell_count
                || entry.consistent != *consistent
                || entry.key_ref != *key_ref
                || entry.consistent_with != *consistent_with
                || entry.preserve_nulls != *preserve_nulls
            {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col.name.clone(),
                    reason: format!(
                        "`geo` group `{geo_group}` parameters (`grid_size_km`, `min_cell_count`, `consistent`, `key_ref`, `consistent_with`, `preserve_nulls`) must match paired column `{}`",
                        entry.first_col
                    ),
                });
            }
            *slot = Some(idx);
        } else {
            let (lat_idx, lon_idx) = match role {
                GeoRole::Latitude => (Some(idx), None),
                GeoRole::Longitude => (None, Some(idx)),
            };
            groups.insert(
                geo_group.clone(),
                GeoGroupEntry {
                    lat_idx,
                    lon_idx,
                    first_col: col.name.clone(),
                    grid_size_km_bits: grid_bits,
                    min_cell_count: *min_cell_count,
                    consistent: *consistent,
                    key_ref: key_ref.clone(),
                    consistent_with: consistent_with.clone(),
                    preserve_nulls: *preserve_nulls,
                },
            );
        }
    }

    for (group, entry) in groups {
        match (entry.lat_idx, entry.lon_idx) {
            (Some(lat_idx), Some(lon_idx)) => {
                if entry.preserve_nulls {
                    let paired_nullable =
                        output_columns[lat_idx].nullable || output_columns[lon_idx].nullable;
                    output_columns[lat_idx].nullable = paired_nullable;
                    output_columns[lon_idx].nullable = paired_nullable;
                }
            }
            (Some(_), None) => {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: entry.first_col,
                    reason: format!(
                        "`geo` group `{group}` is missing its paired `longitude` column"
                    ),
                });
            }
            (None, Some(_)) => {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: entry.first_col,
                    reason: format!(
                        "`geo` group `{group}` is missing its paired `latitude` column"
                    ),
                });
            }
            (None, None) => unreachable!("geo group entry always has at least one column"),
        }
    }

    Ok(())
}

fn validate_categorical_partition_cycles(
    table_name: &str,
    output_columns: &[CompiledColumnPlan],
    conditional_rules: &[CompiledConditionalRule],
) -> Result<()> {
    let mut edges: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for col in output_columns {
        match &col.rule {
            ColumnRule::Categorical { partition_by, .. }
            | ColumnRule::Continuous { partition_by, .. }
            | ColumnRule::EventTimestamps { partition_by, .. }
                if !partition_by.is_empty() =>
            {
                let entry = edges.entry(col.name.as_str()).or_default();
                for dep in partition_by {
                    entry.insert(dep.as_str());
                }
            }
            _ => {}
        }
    }
    for cond in conditional_rules {
        match &cond.rule {
            ColumnRule::Categorical { partition_by, .. }
            | ColumnRule::Continuous { partition_by, .. }
            | ColumnRule::EventTimestamps { partition_by, .. }
                if !partition_by.is_empty() =>
            {
                let entry = edges.entry(cond.column.as_str()).or_default();
                for dep in partition_by {
                    entry.insert(dep.as_str());
                }
            }
            _ => {}
        }
    }
    if edges.is_empty() {
        return Ok(());
    }

    // 0 = unvisited, 1 = visiting (on current recursion stack), 2 = visited
    let mut state: BTreeMap<&str, u8> = BTreeMap::new();
    let mut stack: Vec<&str> = Vec::new();

    for &start in edges.keys() {
        if state.get(start).copied().unwrap_or(0) != 0 {
            continue;
        }
        if let Some(cycle_col) = dfs_partition_cycle(start, &edges, &mut state, &mut stack) {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: cycle_col.to_owned(),
                reason: format!(
                    "`partition_by` dependency cycle detected involving column `{cycle_col}`"
                ),
            });
        }
    }
    Ok(())
}

fn dfs_partition_cycle<'a>(
    node: &'a str,
    edges: &BTreeMap<&'a str, BTreeSet<&'a str>>,
    state: &mut BTreeMap<&'a str, u8>,
    stack: &mut Vec<&'a str>,
) -> Option<&'a str> {
    state.insert(node, 1);
    stack.push(node);
    if let Some(neighbors) = edges.get(node) {
        for &next in neighbors {
            match state.get(next).copied().unwrap_or(0) {
                1 => return Some(next),
                0 => {
                    if let Some(found) = dfs_partition_cycle(next, edges, state, stack) {
                        return Some(found);
                    }
                }
                _ => {}
            }
        }
    }
    stack.pop();
    state.insert(node, 2);
    None
}

#[expect(clippy::too_many_arguments)]
fn validate_date_shift(
    table_name: &str,
    col_meta: &ColumnMeta,
    key_ref: &str,
    max_days: u16,
    entity_type: Option<&EntityType>,
    consistent_with: Option<&str>,
    entity_override: Option<&EntityType>,
    default_entity: Option<EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<ValidatedColumnRule> {
    require_key_ref(
        table_name,
        &col_meta.name,
        "date_shift",
        key_ref,
        required_key_refs,
    )?;
    if max_days == 0 {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_meta.name.clone(),
            reason: "`date_shift` requires max_days >= 1".to_owned(),
        });
    }
    if !matches!(
        col_meta.logical_type,
        LogicalType::Date32 | LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond
    ) {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_meta.name.clone(),
            reason: format!(
                "`date_shift` requires Date32/TimestampMicrosecond/TimestampNanosecond, got `{}`",
                col_meta.logical_type
            ),
        });
    }
    if let Some(ent) = entity_type {
        ent.validate()?;
    }
    let consistency_key_column = validate_consistent_with(
        table_name,
        &col_meta.name,
        "date_shift",
        consistent_with,
        catalog_cols,
    )?;
    let preferred = entity_type
        .cloned()
        .or_else(|| entity_override.cloned())
        .or(default_entity);
    let (effective, key_col) = if consistency_key_column.is_some() {
        let ent = preferred.unwrap_or(EntityType::Patient);
        let key_col = entity_keys.get(&ent).cloned();
        (ent, key_col)
    } else {
        let (ent, key_col) =
            resolve_entity_key(table_name, &col_meta.name, preferred, entity_keys)?;
        (ent, Some(key_col))
    };
    Ok(ValidatedColumnRule {
        output_type: col_meta.logical_type.clone(),
        nullable: col_meta.nullable,
        entity_type: Some(effective),
        entity_key_column: key_col,
        link_group: None,
        consistency_key_column,
        partition_by_columns: Vec::new(),
    })
}

enum LinkGroupRegistration {
    Fake {
        first_col: String,
        key_ref: String,
        entity_type: EntityType,
    },
    Continuous {
        first_col: String,
        partition_by: Vec<String>,
        differential_privacy: bool,
        epsilon_bits: Option<u64>,
        min_partition_size: Option<usize>,
        consistent: bool,
        key_ref: Option<String>,
        entity_type: Option<EntityType>,
        consistency_key_column: Option<String>,
    },
}

fn register_link_group(
    link_groups: &mut BTreeMap<String, LinkGroupRegistration>,
    table_name: &str,
    column_name: &str,
    group: &str,
    key_ref: &str,
    entity_type: &EntityType,
) -> Result<()> {
    if let Some(existing) = link_groups.get(group) {
        match existing {
            LinkGroupRegistration::Fake {
                first_col,
                key_ref: expected_key_ref,
                entity_type: expected_entity,
            } => {
                if key_ref != expected_key_ref {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: column_name.to_owned(),
                        reason: format!(
                            "link_group `{group}` requires matching `key_ref` across all columns in the group: `{column_name}` uses `{key_ref}`, but `{first_col}` uses `{expected_key_ref}`"
                        ),
                    });
                }
                if entity_type != expected_entity {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: column_name.to_owned(),
                        reason: format!(
                            "link_group `{group}` requires matching `entity_type` across all columns in the group: `{column_name}` uses `{entity_type}`, but `{first_col}` uses `{expected_entity}`"
                        ),
                    });
                }
            }
            LinkGroupRegistration::Continuous { first_col, .. } => {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: column_name.to_owned(),
                    reason: format!(
                        "link_group `{group}` cannot mix `fake` column `{column_name}` with `continuous` column `{first_col}`"
                    ),
                });
            }
        }
    } else {
        link_groups.insert(
            group.to_owned(),
            LinkGroupRegistration::Fake {
                first_col: column_name.to_owned(),
                key_ref: key_ref.to_owned(),
                entity_type: entity_type.clone(),
            },
        );
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn register_continuous_link_group(
    link_groups: &mut BTreeMap<String, LinkGroupRegistration>,
    table_name: &str,
    column_name: &str,
    group: &str,
    partition_by: &[String],
    differential_privacy: bool,
    epsilon_bits: Option<u64>,
    min_partition_size: Option<usize>,
    consistent: bool,
    key_ref: Option<&str>,
    entity_type: Option<&EntityType>,
    consistency_key_column: Option<&str>,
) -> Result<()> {
    if let Some(existing) = link_groups.get(group) {
        match existing {
            LinkGroupRegistration::Continuous {
                first_col,
                partition_by: expected_partition_by,
                differential_privacy: expected_dp,
                epsilon_bits: expected_eps,
                min_partition_size: expected_min_part,
                consistent: expected_consistent,
                key_ref: expected_key_ref,
                entity_type: expected_entity,
                consistency_key_column: expected_consistency_col,
            } => {
                if partition_by != expected_partition_by.as_slice() {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: column_name.to_owned(),
                        reason: format!(
                            "link_group `{group}` requires matching `partition_by` across all `continuous` columns: `{column_name}` uses `{partition_by:?}`, but `{first_col}` uses `{expected_partition_by:?}`"
                        ),
                    });
                }
                if differential_privacy != *expected_dp {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: column_name.to_owned(),
                        reason: format!(
                            "link_group `{group}` requires matching `differential_privacy` across all `continuous` columns: `{column_name}` uses `{differential_privacy}`, but `{first_col}` uses `{expected_dp}`"
                        ),
                    });
                }
                if differential_privacy
                    && (epsilon_bits != *expected_eps || min_partition_size != *expected_min_part)
                {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: column_name.to_owned(),
                        reason: format!(
                            "link_group `{group}` requires matching `epsilon` and `min_partition_size` across all `continuous` columns (`{column_name}` differs from `{first_col}`)"
                        ),
                    });
                }
                if consistent != *expected_consistent
                    || key_ref != expected_key_ref.as_deref()
                    || entity_type != expected_entity.as_ref()
                    || consistency_key_column != expected_consistency_col.as_deref()
                {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: column_name.to_owned(),
                        reason: format!(
                            "link_group `{group}` requires matching consistency settings (`consistent`, `key_ref`, `entity_type`, `consistent_with`) across all `continuous` columns (`{column_name}` differs from `{first_col}`)"
                        ),
                    });
                }
            }
            LinkGroupRegistration::Fake { first_col, .. } => {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: column_name.to_owned(),
                    reason: format!(
                        "link_group `{group}` cannot mix `continuous` column `{column_name}` with `fake` column `{first_col}`"
                    ),
                });
            }
        }
    } else {
        link_groups.insert(
            group.to_owned(),
            LinkGroupRegistration::Continuous {
                first_col: column_name.to_owned(),
                partition_by: partition_by.to_vec(),
                differential_privacy,
                epsilon_bits,
                min_partition_size,
                consistent,
                key_ref: key_ref.map(str::to_owned),
                entity_type: entity_type.cloned(),
                consistency_key_column: consistency_key_column.map(str::to_owned),
            },
        );
    }
    Ok(())
}

struct ValidatedColumnRule {
    output_type: LogicalType,
    nullable: bool,
    entity_type: Option<EntityType>,
    entity_key_column: Option<String>,
    link_group: Option<String>,
    consistency_key_column: Option<String>,
    partition_by_columns: Vec<String>,
}

const fn plain_rule(ty: LogicalType, nullable: bool) -> ValidatedColumnRule {
    ValidatedColumnRule {
        output_type: ty,
        nullable,
        entity_type: None,
        entity_key_column: None,
        link_group: None,
        consistency_key_column: None,
        partition_by_columns: Vec::new(),
    }
}

#[expect(clippy::too_many_arguments, clippy::too_many_lines)]
fn validate_column_rule(
    table_name: &str,
    col_meta: &ColumnMeta,
    rule: &ColumnRule,
    entity_override: Option<&EntityType>,
    primary_binding: Option<&EntityBinding>,
    entity_keys: &BTreeMap<EntityType, String>,
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    table_col_rules: &BTreeMap<&str, &ColumnRule>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<ValidatedColumnRule> {
    if let Some(ent) = entity_override {
        ent.validate()?;
    }

    let default_entity = primary_binding.map(|b| b.primary_entity.clone());

    match rule {
        ColumnRule::Keep | ColumnRule::Drop => {
            Ok(plain_rule(col_meta.logical_type.clone(), col_meta.nullable))
        }
        ColumnRule::Null => Ok(plain_rule(col_meta.logical_type.clone(), true)),
        ColumnRule::Redact { keep_last, .. } => {
            require_utf8(table_name, col_meta, "redact")?;
            if *keep_last > MAX_REDACT_KEEP_LAST {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`redact` keep_last must be <= {MAX_REDACT_KEEP_LAST} (got {keep_last})"
                    ),
                });
            }
            Ok(plain_rule(col_meta.logical_type.clone(), col_meta.nullable))
        }
        ColumnRule::CharacterScramble {
            consistent,
            key_ref,
            consistent_with,
            ..
        } => {
            require_utf8(table_name, col_meta, "character_scramble")?;
            if *consistent {
                let kr = key_ref.as_deref().unwrap_or("");
                require_key_ref(
                    table_name,
                    &col_meta.name,
                    "character_scramble",
                    kr,
                    required_key_refs,
                )?;
                let consistency_key_column = validate_consistent_with(
                    table_name,
                    &col_meta.name,
                    "character_scramble",
                    consistent_with.as_deref(),
                    catalog_cols,
                )?;
                let effective_entity = entity_override
                    .cloned()
                    .or(default_entity)
                    .unwrap_or(EntityType::Patient);
                Ok(ValidatedColumnRule {
                    output_type: col_meta.logical_type.clone(),
                    nullable: col_meta.nullable,
                    entity_type: Some(effective_entity),
                    entity_key_column: None,
                    link_group: None,
                    consistency_key_column,
                    partition_by_columns: Vec::new(),
                })
            } else {
                if let Some(kr) = key_ref.as_deref()
                    && !kr.trim().is_empty()
                {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason: "`character_scramble` cannot specify `key_ref` when `consistent` is false".to_owned(),
                    });
                }
                if consistent_with.is_some() {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason: "`character_scramble` cannot specify `consistent_with` when `consistent` is false".to_owned(),
                    });
                }
                Ok(plain_rule(col_meta.logical_type.clone(), col_meta.nullable))
            }
        }
        ColumnRule::CharacterSubstitution { key_ref, .. } => {
            require_utf8(table_name, col_meta, "character_substitution")?;
            require_key_ref(
                table_name,
                &col_meta.name,
                "character_substitution",
                key_ref,
                required_key_refs,
            )?;
            let effective_entity = entity_override
                .cloned()
                .or(default_entity)
                .unwrap_or(EntityType::Patient);
            Ok(ValidatedColumnRule {
                output_type: col_meta.logical_type.clone(),
                nullable: col_meta.nullable,
                entity_type: Some(effective_entity),
                entity_key_column: None,
                link_group: None,
                consistency_key_column: None,
                partition_by_columns: Vec::new(),
            })
        }
        ColumnRule::Tokenize {
            key_ref,
            format_preserving,
        } => {
            require_key_ref(
                table_name,
                &col_meta.name,
                "tokenize",
                key_ref,
                required_key_refs,
            )?;
            if *format_preserving {
                require_utf8(table_name, col_meta, "tokenize(format_preserving)")?;
            }
            let effective_entity = entity_override
                .cloned()
                .or(default_entity)
                .unwrap_or(EntityType::Patient);
            Ok(ValidatedColumnRule {
                output_type: col_meta.logical_type.clone(),
                nullable: col_meta.nullable,
                entity_type: Some(effective_entity),
                entity_key_column: None,
                link_group: None,
                consistency_key_column: None,
                partition_by_columns: Vec::new(),
            })
        }
        ColumnRule::IntegerKey { key_ref, min, max } => {
            require_key_ref(
                table_name,
                &col_meta.name,
                "integer_key",
                key_ref,
                required_key_refs,
            )?;
            let (type_min, type_max) = match col_meta.logical_type {
                LogicalType::Int8 => (i64::from(i8::MIN), i64::from(i8::MAX)),
                LogicalType::Int16 => (i64::from(i16::MIN), i64::from(i16::MAX)),
                LogicalType::Int32 => (i64::from(i32::MIN), i64::from(i32::MAX)),
                LogicalType::Int64 => (i64::MIN, i64::MAX),
                LogicalType::UInt8 => (i64::from(u8::MIN), i64::from(u8::MAX)),
                ref other => {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason: format!(
                            "`integer_key` requires an integer column (`Int8`, `Int16`, `Int32`, `Int64`, or `UInt8`), got `{other}`"
                        ),
                    });
                }
            };
            let eff_min = min.unwrap_or(1);
            let eff_max = max.unwrap_or(type_max);
            if eff_min < type_min || eff_min > type_max {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`integer_key` `min` ({eff_min}) is outside native `{}` range [{type_min}, {type_max}]",
                        col_meta.logical_type
                    ),
                });
            }
            if eff_max < type_min || eff_max > type_max {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`integer_key` `max` ({eff_max}) is outside native `{}` range [{type_min}, {type_max}]",
                        col_meta.logical_type
                    ),
                });
            }
            if eff_min > eff_max {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`integer_key` requires `min` ({eff_min}) <= `max` ({eff_max})"
                    ),
                });
            }
            let effective_entity = entity_override
                .cloned()
                .or(default_entity)
                .unwrap_or(EntityType::Patient);
            Ok(ValidatedColumnRule {
                output_type: col_meta.logical_type.clone(),
                nullable: col_meta.nullable,
                entity_type: Some(effective_entity),
                entity_key_column: None,
                link_group: None,
                consistency_key_column: None,
                partition_by_columns: Vec::new(),
            })
        }
        ColumnRule::Fake {
            key_ref,
            kind,
            link_group,
            consistent_with,
            email_domain,
        } => validate_fake(
            table_name,
            col_meta,
            key_ref,
            *kind,
            link_group.as_deref(),
            consistent_with.as_deref(),
            email_domain.as_deref(),
            entity_override,
            default_entity,
            entity_keys,
            catalog_cols,
            required_key_refs,
        ),
        ColumnRule::DateShift {
            key_ref,
            max_days,
            entity_type,
            consistent_with,
            ..
        } => validate_date_shift(
            table_name,
            col_meta,
            key_ref,
            *max_days,
            entity_type.as_ref(),
            consistent_with.as_deref(),
            entity_override,
            default_entity,
            entity_keys,
            catalog_cols,
            required_key_refs,
        ),
        ColumnRule::Generalize { mode } => {
            validate_generalize(table_name, col_meta, *mode)?;
            Ok(plain_rule(col_meta.logical_type.clone(), col_meta.nullable))
        }
        ColumnRule::Cast(target) => {
            target.validate()?;
            Ok(plain_rule(target.clone(), col_meta.nullable))
        }
        ColumnRule::JsonMask {
            path_rules,
            on_parse_error,
        } => validate_semi_structured_mask(
            table_name,
            col_meta,
            SemiStructuredFormat::Json,
            path_rules,
            *on_parse_error,
            entity_override,
            default_entity.as_ref(),
            entity_keys,
            required_key_refs,
        ),
        ColumnRule::XmlMask {
            path_rules,
            on_parse_error,
        } => validate_semi_structured_mask(
            table_name,
            col_meta,
            SemiStructuredFormat::Xml,
            path_rules,
            *on_parse_error,
            entity_override,
            default_entity.as_ref(),
            entity_keys,
            required_key_refs,
        ),
        ColumnRule::HtmlMask {
            path_rules,
            on_parse_error,
        } => validate_semi_structured_mask(
            table_name,
            col_meta,
            SemiStructuredFormat::Html,
            path_rules,
            *on_parse_error,
            entity_override,
            default_entity.as_ref(),
            entity_keys,
            required_key_refs,
        ),
        ColumnRule::CsvMask {
            delimiter,
            quote_char,
            index_rules,
            default_rule,
            on_parse_error,
            ..
        } => validate_csv_mask(
            table_name,
            col_meta,
            *delimiter,
            *quote_char,
            index_rules,
            default_rule.as_deref(),
            *on_parse_error,
            entity_override,
            default_entity.as_ref(),
            entity_keys,
            required_key_refs,
        ),
        ColumnRule::RegexMask {
            regex_rules,
            on_no_match,
            ..
        } => validate_regex_mask(
            table_name,
            col_meta,
            regex_rules,
            *on_no_match,
            entity_override,
            default_entity.as_ref(),
            entity_keys,
            required_key_refs,
        ),
        ColumnRule::FindAndReplace {
            find,
            replace,
            use_regex,
        } => {
            if !matches!(
                col_meta.logical_type,
                LogicalType::Utf8 | LogicalType::LargeUtf8
            ) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`find_and_replace` requires a UTF-8 string column, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            crate::regex_mask::validate_find_and_replace_params(find, replace, *use_regex)
                .map_err(|reason| PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason,
                })?;
            Ok(plain_rule(col_meta.logical_type.clone(), col_meta.nullable))
        }
        ColumnRule::Noise {
            scale,
            min,
            max,
            consistent,
            key_ref,
            preserve_nulls,
            consistent_with,
            ..
        } => {
            if !is_numeric_logical_type(&col_meta.logical_type) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`noise` requires a numeric column (Int8..Int64, UInt8, Float32, Float64, or Decimal), got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            validate_noise_params(
                table_name,
                &col_meta.name,
                None,
                scale.get(),
                min.map(crate::model::FiniteF64::get),
                max.map(crate::model::FiniteF64::get),
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            let nullable = col_meta.nullable && *preserve_nulls;
            if *consistent {
                let consistency_key_column = validate_consistent_with(
                    table_name,
                    &col_meta.name,
                    "noise",
                    consistent_with.as_deref(),
                    catalog_cols,
                )?;
                let effective_entity = entity_override
                    .cloned()
                    .or(default_entity)
                    .unwrap_or(EntityType::Patient);
                Ok(ValidatedColumnRule {
                    output_type: col_meta.logical_type.clone(),
                    nullable,
                    entity_type: Some(effective_entity),
                    entity_key_column: None,
                    link_group: None,
                    consistency_key_column,
                    partition_by_columns: Vec::new(),
                })
            } else {
                if consistent_with.is_some() {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason:
                            "`noise` cannot specify `consistent_with` when `consistent` is false"
                                .to_owned(),
                    });
                }
                Ok(plain_rule(col_meta.logical_type.clone(), nullable))
            }
        }
        ColumnRule::Constant {
            value,
            preserve_nulls,
        } => {
            crate::constant_literal::parse_constant_literal(&col_meta.logical_type, value)
                .map_err(|reason| PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`constant` literal invalid for `{}`: {reason}",
                        col_meta.logical_type
                    ),
                })?;
            let nullable = col_meta.nullable && *preserve_nulls;
            Ok(plain_rule(col_meta.logical_type.clone(), nullable))
        }
        ColumnRule::Categorical {
            consistent,
            key_ref,
            max_categories,
            consistent_with,
            partition_by,
            max_partitions,
            differential_privacy,
            dp_epsilon,
            dp_min_category_count,
        } => {
            require_utf8(table_name, col_meta, "categorical")?;
            validate_max_categories(*max_categories).map_err(|reason| {
                PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason,
                }
            })?;
            validate_max_partitions(*max_partitions).map_err(|reason| {
                PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason,
                }
            })?;
            crate::model::validate_categorical_dp(
                *differential_privacy,
                *dp_epsilon,
                *dp_min_category_count,
            )
            .map_err(|reason| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason,
            })?;
            let partition_by_columns = validate_categorical_partition_by(
                table_name,
                &col_meta.name,
                "categorical",
                partition_by,
                catalog_cols,
                table_col_rules,
            )?;
            let mut validated = validate_optional_consistent_key(
                table_name,
                col_meta,
                "categorical",
                *consistent,
                key_ref.as_deref(),
                consistent_with.as_deref(),
                entity_override,
                default_entity,
                entity_keys,
                catalog_cols,
                required_key_refs,
            )?;
            validated.partition_by_columns = partition_by_columns;
            Ok(validated)
        }
        ColumnRule::CustomCategorical {
            values,
            consistent,
            key_ref,
            consistent_with,
        } => {
            require_utf8(table_name, col_meta, "custom_categorical")?;
            validate_custom_categories(values).map_err(|reason| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason,
            })?;
            validate_optional_consistent_key(
                table_name,
                col_meta,
                "custom_categorical",
                *consistent,
                key_ref.as_deref(),
                consistent_with.as_deref(),
                entity_override,
                default_entity,
                entity_keys,
                catalog_cols,
                required_key_refs,
            )
        }
        ColumnRule::SequentialInteger {
            start,
            step,
            preserve_nulls,
        } => {
            if !is_integer_logical_type(&col_meta.logical_type) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`sequential_integer` requires an integer column (Int8, Int16, Int32, Int64, or UInt8), got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            validate_sequential_integer_params(
                table_name,
                &col_meta.name,
                None,
                *start,
                *step,
                Some(&col_meta.logical_type),
            )?;
            let nullable = col_meta.nullable && *preserve_nulls;
            Ok(plain_rule(col_meta.logical_type.clone(), nullable))
        }
        ColumnRule::RandomNumber {
            min,
            max,
            consistent,
            key_ref,
            preserve_nulls,
            consistent_with,
        } => {
            if !is_numeric_logical_type(&col_meta.logical_type) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`random_number` requires a numeric column (Int8..Int64, UInt8, Float32, Float64, or Decimal), got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            validate_random_number_params(
                table_name,
                &col_meta.name,
                None,
                min.get(),
                max.get(),
                Some(&col_meta.logical_type),
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            let nullable = col_meta.nullable && *preserve_nulls;
            if *consistent {
                let consistency_key_column = validate_consistent_with(
                    table_name,
                    &col_meta.name,
                    "random_number",
                    consistent_with.as_deref(),
                    catalog_cols,
                )?;
                let effective_entity = entity_override
                    .cloned()
                    .or(default_entity)
                    .unwrap_or(EntityType::Patient);
                Ok(ValidatedColumnRule {
                    output_type: col_meta.logical_type.clone(),
                    nullable,
                    entity_type: Some(effective_entity),
                    entity_key_column: None,
                    link_group: None,
                    consistency_key_column,
                    partition_by_columns: Vec::new(),
                })
            } else {
                if consistent_with.is_some() {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason:
                            "`random_number` cannot specify `consistent_with` when `consistent` is false"
                                .to_owned(),
                    });
                }
                Ok(plain_rule(col_meta.logical_type.clone(), nullable))
            }
        }
        ColumnRule::RandomBoolean {
            percent_true,
            consistent,
            key_ref,
            preserve_nulls,
            consistent_with,
        } => {
            if col_meta.logical_type != LogicalType::Boolean {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`random_boolean` requires a Boolean column, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            validate_random_boolean_params(
                table_name,
                &col_meta.name,
                None,
                percent_true.get(),
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            let nullable = col_meta.nullable && *preserve_nulls;
            if *consistent {
                let consistency_key_column = validate_consistent_with(
                    table_name,
                    &col_meta.name,
                    "random_boolean",
                    consistent_with.as_deref(),
                    catalog_cols,
                )?;
                let effective_entity = entity_override
                    .cloned()
                    .or(default_entity)
                    .unwrap_or(EntityType::Patient);
                Ok(ValidatedColumnRule {
                    output_type: col_meta.logical_type.clone(),
                    nullable,
                    entity_type: Some(effective_entity),
                    entity_key_column: None,
                    link_group: None,
                    consistency_key_column,
                    partition_by_columns: Vec::new(),
                })
            } else {
                if consistent_with.is_some() {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason:
                            "`random_boolean` cannot specify `consistent_with` when `consistent` is false"
                                .to_owned(),
                    });
                }
                Ok(plain_rule(col_meta.logical_type.clone(), nullable))
            }
        }
        ColumnRule::RandomTimestamp {
            start_timestamp,
            end_timestamp,
            consistent,
            key_ref,
            preserve_nulls,
            consistent_with,
        } => {
            if !matches!(
                col_meta.logical_type,
                LogicalType::Date32
                    | LogicalType::Time64Nanosecond
                    | LogicalType::TimestampMicrosecond
                    | LogicalType::TimestampNanosecond
            ) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`random_timestamp` requires a temporal column (Date32, Time64Nanosecond, TimestampMicrosecond, or TimestampNanosecond), got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            validate_random_timestamp_params(
                table_name,
                &col_meta.name,
                None,
                start_timestamp,
                end_timestamp,
                Some(&col_meta.logical_type),
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            let nullable = col_meta.nullable && *preserve_nulls;
            if *consistent {
                let consistency_key_column = validate_consistent_with(
                    table_name,
                    &col_meta.name,
                    "random_timestamp",
                    consistent_with.as_deref(),
                    catalog_cols,
                )?;
                let effective_entity = entity_override
                    .cloned()
                    .or(default_entity)
                    .unwrap_or(EntityType::Patient);
                Ok(ValidatedColumnRule {
                    output_type: col_meta.logical_type.clone(),
                    nullable,
                    entity_type: Some(effective_entity),
                    entity_key_column: None,
                    link_group: None,
                    consistency_key_column,
                    partition_by_columns: Vec::new(),
                })
            } else {
                if consistent_with.is_some() {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason:
                            "`random_timestamp` cannot specify `consistent_with` when `consistent` is false"
                                .to_owned(),
                    });
                }
                Ok(plain_rule(col_meta.logical_type.clone(), nullable))
            }
        }
        ColumnRule::Continuous {
            link_group,
            partition_by,
            max_partitions,
            min,
            max,
            differential_privacy,
            epsilon,
            min_partition_size,
            consistent,
            key_ref,
            consistent_with,
            preserve_nulls,
        } => {
            if !is_numeric_logical_type(&col_meta.logical_type) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`continuous` requires a numeric column (Int8..Int64, UInt8, Float32, Float64, or Decimal), got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            if let (Some(lo), Some(hi)) = (min, max)
                && lo.get() >= hi.get()
            {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`continuous` requires `min < max`, got min={} and max={}",
                        lo.get(),
                        hi.get()
                    ),
                });
            }
            validate_max_partitions(*max_partitions).map_err(|reason| {
                PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!("`continuous` {reason}"),
                }
            })?;
            validate_continuous_dp_params(
                *differential_privacy,
                epsilon.map(crate::model::FiniteF64::get),
                *min_partition_size,
                min.map(crate::model::FiniteF64::get),
                max.map(crate::model::FiniteF64::get),
            )
            .map_err(|reason| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason,
            })?;
            let validated_link_group =
                match link_group.as_deref() {
                    Some(raw) => Some(validate_link_group(raw).map_err(|reason| {
                        PolicyError::InvalidRule {
                            table: table_name.to_owned(),
                            column: col_meta.name.clone(),
                            reason: reason.to_owned(),
                        }
                    })?),
                    None => None,
                };
            let partition_by_columns = validate_categorical_partition_by(
                table_name,
                &col_meta.name,
                "continuous",
                partition_by,
                catalog_cols,
                table_col_rules,
            )?;
            let mut validated = validate_optional_consistent_key(
                table_name,
                col_meta,
                "continuous",
                *consistent,
                key_ref.as_deref(),
                consistent_with.as_deref(),
                entity_override,
                default_entity,
                entity_keys,
                catalog_cols,
                required_key_refs,
            )?;
            validated.nullable = (col_meta.nullable && *preserve_nulls) || *differential_privacy;
            validated.link_group = validated_link_group;
            validated.partition_by_columns = partition_by_columns;
            Ok(validated)
        }
        ColumnRule::Template {
            template,
            preserve_nulls,
            on_null_reference,
        } => {
            require_utf8(table_name, col_meta, "template")?;
            CompiledTemplate::parse(template).map_err(|err| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason: format!("invalid `template`: {err}"),
            })?;
            let nullable = (col_meta.nullable && *preserve_nulls)
                || matches!(on_null_reference, NullReferenceBehavior::PropagateNull);
            Ok(plain_rule(col_meta.logical_type.clone(), nullable))
        }
        ColumnRule::Algebraic {
            expression,
            preserve_nulls,
            on_null_reference,
            on_divide_by_zero,
        } => {
            if !is_numeric_logical_type(&col_meta.logical_type) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`algebraic` requires a numeric column (Int8..Int64, UInt8, Float32, Float64, or Decimal), got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            CompiledAlgebraicExpr::parse(expression).map_err(|err| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason: format!("invalid `algebraic` expression: {err}"),
            })?;
            let nullable = (col_meta.nullable && *preserve_nulls)
                || matches!(on_null_reference, AlgebraicNullPolicy::PropagateNull)
                || matches!(on_divide_by_zero, DivisionByZeroBehavior::Null);
            Ok(plain_rule(col_meta.logical_type.clone(), nullable))
        }
        ColumnRule::CrossTableSum {
            child_table,
            child_column,
            child_key_columns,
            parent_key_columns,
            on_empty_group,
            preserve_nulls,
            ..
        } => {
            if !is_numeric_logical_type(&col_meta.logical_type) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`cross_table_sum` requires a numeric column (Int8..Int64, UInt8, Float32, Float64, or Decimal), got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            if child_table.schema.trim().is_empty() || child_table.name.trim().is_empty() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: "`cross_table_sum` requires a non-empty `child_table`".to_owned(),
                });
            }
            if child_column.trim().is_empty() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: "`cross_table_sum` requires a non-empty `child_column`".to_owned(),
                });
            }
            if child_key_columns.is_empty()
                || parent_key_columns.is_empty()
                || child_key_columns.len() != parent_key_columns.len()
            {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: "`cross_table_sum` requires non-empty `child_key_columns` and `parent_key_columns` of equal length"
                        .to_owned(),
                });
            }
            if child_key_columns.iter().any(|c| c.trim().is_empty())
                || parent_key_columns.iter().any(|c| c.trim().is_empty())
            {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: "`cross_table_sum` key column names must be non-empty".to_owned(),
                });
            }
            for key_col in parent_key_columns {
                if !catalog_cols.contains_key(key_col.as_str()) {
                    return Err(PolicyError::UnknownColumn {
                        table: table_name.to_owned(),
                        column: key_col.clone(),
                    });
                }
            }
            let nullable = (col_meta.nullable && *preserve_nulls)
                || matches!(on_empty_group, EmptyGroupFallback::Null);
            Ok(plain_rule(col_meta.logical_type.clone(), nullable))
        }
        ColumnRule::EventTimestamps {
            sequence_group,
            sequence_order,
            partition_by,
            max_partitions,
            consistent,
            key_ref,
            consistent_with,
            preserve_nulls,
        } => {
            if !matches!(
                col_meta.logical_type,
                LogicalType::Date32
                    | LogicalType::TimestampMicrosecond
                    | LogicalType::TimestampNanosecond
            ) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`event_timestamps` requires Date32/TimestampMicrosecond/TimestampNanosecond, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            match (sequence_group.as_deref(), *sequence_order) {
                (Some(group), Some(order)) => {
                    validate_sequence_group(group).map_err(|reason| PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason: reason.to_owned(),
                    })?;
                    if order == 0 {
                        return Err(PolicyError::InvalidRule {
                            table: table_name.to_owned(),
                            column: col_meta.name.clone(),
                            reason: "`event_timestamps` `sequence_order` must be >= 1".to_owned(),
                        });
                    }
                }
                (Some(_), None) => {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason: "`event_timestamps` requires `sequence_order` (>= 1) when `sequence_group` is set".to_owned(),
                    });
                }
                (None, Some(_)) => {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_meta.name.clone(),
                        reason: "`event_timestamps` cannot specify `sequence_order` without `sequence_group`".to_owned(),
                    });
                }
                (None, None) => {}
            }
            validate_max_partitions(*max_partitions).map_err(|reason| {
                PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason,
                }
            })?;
            let partition_by_columns = validate_event_timestamps_partition_by(
                table_name,
                &col_meta.name,
                partition_by,
                catalog_cols,
                table_col_rules,
            )?;
            let mut validated = validate_optional_consistent_key(
                table_name,
                col_meta,
                "event_timestamps",
                *consistent,
                key_ref.as_deref(),
                consistent_with.as_deref(),
                entity_override,
                default_entity,
                entity_keys,
                catalog_cols,
                required_key_refs,
            )?;
            validated.nullable = col_meta.nullable && *preserve_nulls;
            validated.partition_by_columns = partition_by_columns;
            Ok(validated)
        }
        ColumnRule::Geo {
            geo_group,
            grid_size_km,
            min_cell_count,
            consistent,
            key_ref,
            consistent_with,
            preserve_nulls,
            ..
        } => {
            if !matches!(
                col_meta.logical_type,
                LogicalType::Float32 | LogicalType::Float64 | LogicalType::Decimal { .. }
            ) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`geo` requires Float32, Float64, or Decimal128, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
            validate_geo_group(geo_group).map_err(|reason| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason: reason.to_owned(),
            })?;
            let km = grid_size_km.get();
            if !(MIN_GEO_GRID_SIZE_KM..=MAX_GEO_GRID_SIZE_KM).contains(&km) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`geo` `grid_size_km` must be between {MIN_GEO_GRID_SIZE_KM} and {MAX_GEO_GRID_SIZE_KM} km"
                    ),
                });
            }
            if *min_cell_count == 0 || *min_cell_count > MAX_GEO_MIN_CELL_COUNT {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`geo` `min_cell_count` must be between 1 and {MAX_GEO_MIN_CELL_COUNT}"
                    ),
                });
            }
            let mut validated = validate_optional_consistent_key(
                table_name,
                col_meta,
                "geo",
                *consistent,
                key_ref.as_deref(),
                consistent_with.as_deref(),
                entity_override,
                default_entity,
                entity_keys,
                catalog_cols,
                required_key_refs,
            )?;
            validated.nullable = col_meta.nullable && *preserve_nulls;
            Ok(validated)
        }
        ColumnRule::ArrayMap { element_rule, .. } => {
            let LogicalType::List(element_logical) = &col_meta.logical_type else {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`array_map` requires a `list<T>` column, got `{}`",
                        col_meta.logical_type
                    ),
                });
            };

            let forbidden_inner = match element_rule.as_ref() {
                ColumnRule::ArrayMap { .. } => Some("array_map"),
                ColumnRule::Drop => Some("drop"),
                ColumnRule::Categorical { .. } => Some("categorical"),
                ColumnRule::Continuous { .. } => Some("continuous"),
                ColumnRule::Template { .. } => Some("template"),
                ColumnRule::Algebraic { .. } => Some("algebraic"),
                ColumnRule::CrossTableSum { .. } => Some("cross_table_sum"),
                ColumnRule::EventTimestamps { .. } => Some("event_timestamps"),
                ColumnRule::Geo { .. } => Some("geo"),
                ColumnRule::SequentialInteger { .. } => Some("sequential_integer"),
                _ => None,
            };
            if let Some(inner_name) = forbidden_inner {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: if inner_name == "array_map" {
                        "cannot nest `array_map` inside `array_map`".to_owned()
                    } else {
                        format!(
                            "`{inner_name}` is not supported as `element_rule` inside `array_map`"
                        )
                    },
                });
            }

            let element_meta = ColumnMeta {
                name: col_meta.name.clone(),
                ordinal: col_meta.ordinal,
                native_type: col_meta.native_type.clone(),
                logical_type: (**element_logical).clone(),
                nullable: true,
                is_primary_key: false,
            };

            let mut validated = validate_column_rule(
                table_name,
                &element_meta,
                element_rule,
                entity_override,
                primary_binding,
                entity_keys,
                catalog_cols,
                table_col_rules,
                required_key_refs,
            )?;
            validated.output_type = LogicalType::list(validated.output_type).map_err(|err| {
                PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!("invalid `array_map` output element type: {err}"),
                }
            })?;
            validated.nullable = col_meta.nullable;
            Ok(validated)
        }
    }
}

#[derive(Clone, Copy)]
enum SiblingRuleKind {
    Algebraic,
    Template,
}

impl SiblingRuleKind {
    const fn label(self) -> &'static str {
        match self {
            Self::Algebraic => "algebraic",
            Self::Template => "template",
        }
    }

    const fn requires_numeric_siblings(self) -> bool {
        matches!(self, Self::Algebraic)
    }

    fn parse_referenced_columns(
        self,
        source: &str,
        table_name: &str,
        target_name: &str,
    ) -> Result<Vec<String>> {
        match self {
            Self::Algebraic => CompiledAlgebraicExpr::parse(source)
                .map(|compiled| compiled.referenced_columns_ordered().to_vec())
                .map_err(|err| PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: target_name.to_owned(),
                    reason: format!("invalid `algebraic` expression: {err}"),
                }),
            Self::Template => CompiledTemplate::parse(source)
                .map(|compiled| compiled.referenced_columns_ordered().to_vec())
                .map_err(|err| PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: target_name.to_owned(),
                    reason: format!("invalid `template`: {err}"),
                }),
        }
    }
}

struct SiblingDependencyContext<'a> {
    environment: EnvironmentTag,
    table_name: &'a str,
    catalog_cols: &'a BTreeMap<&'a str, &'a ColumnMeta>,
    dropped_cols: &'a BTreeSet<String>,
    output_columns: &'a [CompiledColumnPlan],
    output_col_idx: &'a BTreeMap<String, usize>,
    conditional_rules: &'a [CompiledConditionalRule],
    deps_of: &'a mut [BTreeSet<usize>],
    dependents: &'a mut [Vec<usize>],
}

impl SiblingDependencyContext<'_> {
    fn register_rule(&mut self, target_idx: usize, rule: &ColumnRule) -> Result<()> {
        match rule {
            ColumnRule::Template { template, .. } => {
                self.register(target_idx, SiblingRuleKind::Template, template)
            }
            ColumnRule::Algebraic { expression, .. } => {
                self.register(target_idx, SiblingRuleKind::Algebraic, expression)
            }
            _ => Ok(()),
        }
    }

    fn register(&mut self, target_idx: usize, kind: SiblingRuleKind, source: &str) -> Result<()> {
        let target_name = &self.output_columns[target_idx].name;
        let rule_label = kind.label();
        let referenced_cols =
            kind.parse_referenced_columns(source, self.table_name, target_name)?;

        for ref_col in referenced_cols {
            if !self.catalog_cols.contains_key(ref_col.as_str()) {
                return Err(PolicyError::UnknownColumn {
                    table: self.table_name.to_owned(),
                    column: ref_col,
                });
            }
            if self.dropped_cols.contains(&ref_col) {
                return Err(PolicyError::InvalidRule {
                    table: self.table_name.to_owned(),
                    column: target_name.clone(),
                    reason: format!("`{rule_label}` references dropped column `{ref_col}`"),
                });
            }
            if &ref_col == target_name {
                return Err(PolicyError::InvalidRule {
                    table: self.table_name.to_owned(),
                    column: target_name.clone(),
                    reason: format!(
                        "`{rule_label}` column `{target_name}` cannot reference itself"
                    ),
                });
            }
            let Some(&ref_idx) = self.output_col_idx.get(&ref_col) else {
                return Err(PolicyError::InvalidRule {
                    table: self.table_name.to_owned(),
                    column: target_name.clone(),
                    reason: format!(
                        "`{rule_label}` references column `{ref_col}` which is not included in the table output"
                    ),
                });
            };

            let ref_plan = &self.output_columns[ref_idx];
            if kind.requires_numeric_siblings() && !is_numeric_logical_type(&ref_plan.output_type) {
                return Err(PolicyError::InvalidRule {
                    table: self.table_name.to_owned(),
                    column: target_name.clone(),
                    reason: format!(
                        "`{rule_label}` references non-numeric sibling column `{ref_col}` of type `{}`",
                        ref_plan.output_type
                    ),
                });
            }

            // Enforce lower-env privacy guardrail on referenced sibling columns.
            enforce_lower_env_rule(
                self.environment,
                self.table_name,
                &ref_plan.name,
                ref_plan.classification,
                &ref_plan.rule,
            )?;
            for cond in self.conditional_rules {
                if cond.column == ref_plan.name {
                    enforce_lower_env_rule(
                        self.environment,
                        self.table_name,
                        &ref_plan.name,
                        ref_plan.classification,
                        &cond.rule,
                    )?;
                }
            }

            if self.deps_of[target_idx].insert(ref_idx) {
                self.dependents[ref_idx].push(target_idx);
            }
        }
        Ok(())
    }
}

fn resolve_column_evaluation_order(
    environment: EnvironmentTag,
    table_name: &str,
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    dropped_cols: &BTreeSet<String>,
    output_columns: &[CompiledColumnPlan],
    output_col_idx: &BTreeMap<String, usize>,
    conditional_rules: &[CompiledConditionalRule],
) -> Result<Vec<usize>> {
    let n = output_columns.len();
    let mut deps_of: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); n];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); n];

    let mut ctx = SiblingDependencyContext {
        environment,
        table_name,
        catalog_cols,
        dropped_cols,
        output_columns,
        output_col_idx,
        conditional_rules,
        deps_of: &mut deps_of,
        dependents: &mut dependents,
    };

    for (idx, col) in output_columns.iter().enumerate() {
        ctx.register_rule(idx, &col.rule)?;
    }
    for cond in conditional_rules {
        if let Some(&target_idx) = output_col_idx.get(&cond.column) {
            ctx.register_rule(target_idx, &cond.rule)?;
        }
    }

    // Fast path when no intra-table dependencies exist: preserve schema order directly.
    if deps_of.iter().all(BTreeSet::is_empty) {
        return Ok((0..n).collect());
    }

    let mut in_degree: Vec<usize> = deps_of.iter().map(BTreeSet::len).collect();
    let mut ready: BTreeSet<usize> = (0..n).filter(|&i| in_degree[i] == 0).collect();
    let mut evaluation_order = Vec::with_capacity(n);

    while let Some(u) = ready.pop_first() {
        evaluation_order.push(u);
        for &v in &dependents[u] {
            in_degree[v] = in_degree[v].saturating_sub(1);
            if in_degree[v] == 0 {
                ready.insert(v);
            }
        }
    }

    if evaluation_order.len() < n {
        let cycle = find_column_cycle(&deps_of, &in_degree, output_columns);
        let first_col = cycle
            .first()
            .cloned()
            .unwrap_or_else(|| output_columns[0].name.clone());
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: first_col,
            reason: format!("column dependency cycle detected: {}", cycle.join(" -> ")),
        });
    }

    Ok(evaluation_order)
}

fn find_column_cycle(
    deps_of: &[BTreeSet<usize>],
    in_degree: &[usize],
    output_columns: &[CompiledColumnPlan],
) -> Vec<String> {
    let n = output_columns.len();
    // 0 = unvisited, 1 = on stack, 2 = done
    let mut state = vec![0_u8; n];
    let mut stack: Vec<usize> = Vec::new();

    for start in 0..n {
        if in_degree[start] == 0 || state[start] != 0 {
            continue;
        }
        if let Some(cycle_indices) = dfs_find_cycle(start, deps_of, &mut state, &mut stack) {
            return cycle_indices
                .into_iter()
                .map(|i| output_columns[i].name.clone())
                .collect();
        }
    }
    Vec::new()
}

fn dfs_find_cycle(
    node: usize,
    deps_of: &[BTreeSet<usize>],
    state: &mut [u8],
    stack: &mut Vec<usize>,
) -> Option<Vec<usize>> {
    state[node] = 1;
    stack.push(node);
    for &dep in &deps_of[node] {
        if state[dep] == 1 {
            if let Some(pos) = stack.iter().position(|&x| x == dep) {
                let mut cycle = stack[pos..].to_vec();
                cycle.push(dep);
                return Some(cycle);
            }
        } else if state[dep] == 0
            && let Some(cycle) = dfs_find_cycle(dep, deps_of, state, stack)
        {
            return Some(cycle);
        }
    }
    stack.pop();
    state[node] = 2;
    None
}

#[expect(clippy::too_many_arguments)]
fn validate_optional_consistent_key(
    table_name: &str,
    col_meta: &ColumnMeta,
    rule_label: &str,
    consistent: bool,
    key_ref: Option<&str>,
    consistent_with: Option<&str>,
    entity_override: Option<&EntityType>,
    default_entity: Option<EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<ValidatedColumnRule> {
    if consistent {
        let kr = key_ref.unwrap_or("");
        require_key_ref(
            table_name,
            &col_meta.name,
            rule_label,
            kr,
            required_key_refs,
        )?;
        let consistency_key_column = validate_consistent_with(
            table_name,
            &col_meta.name,
            rule_label,
            consistent_with,
            catalog_cols,
        )?;
        let preferred = entity_override.cloned().or(default_entity);
        let (effective, key_col) = if let Some(ent) = preferred {
            let (resolved_ent, resolved_col) =
                resolve_entity_key(table_name, &col_meta.name, Some(ent), entity_keys)?;
            (resolved_ent, Some(resolved_col))
        } else {
            (EntityType::Patient, None)
        };
        Ok(ValidatedColumnRule {
            output_type: col_meta.logical_type.clone(),
            nullable: col_meta.nullable,
            entity_type: Some(effective),
            entity_key_column: key_col,
            link_group: None,
            consistency_key_column,
            partition_by_columns: Vec::new(),
        })
    } else {
        if let Some(kr) = key_ref
            && !kr.trim().is_empty()
        {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason: format!(
                    "`{rule_label}` cannot specify `key_ref` when `consistent` is false"
                ),
            });
        }
        if consistent_with.is_some() {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason: format!(
                    "`{rule_label}` cannot specify `consistent_with` when `consistent` is false"
                ),
            });
        }
        Ok(plain_rule(col_meta.logical_type.clone(), col_meta.nullable))
    }
}

#[expect(clippy::too_many_arguments)]
fn validate_composite_leaf_optional_consistent_key(
    table_name: &str,
    col_name: &str,
    location: &str,
    rule_label: &str,
    consistent: bool,
    key_ref: Option<&str>,
    entity_override: Option<&EntityType>,
    default_entity: Option<&EntityType>,
    required_key_refs: &mut BTreeSet<String>,
    resolved_entity: &mut Option<EntityType>,
) -> Result<()> {
    if consistent {
        let kr = key_ref.unwrap_or("");
        require_key_ref(table_name, col_name, rule_label, kr, required_key_refs)?;
        if resolved_entity.is_none() {
            *resolved_entity = Some(
                entity_override
                    .cloned()
                    .or_else(|| default_entity.cloned())
                    .unwrap_or(EntityType::Patient),
            );
        }
    } else if let Some(kr) = key_ref
        && !kr.trim().is_empty()
    {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`{rule_label}` at {location} cannot specify `key_ref` when `consistent` is false"
            ),
        });
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn validate_fake(
    table_name: &str,
    col_meta: &ColumnMeta,
    key_ref: &str,
    kind: FakeKind,
    link_group: Option<&str>,
    consistent_with: Option<&str>,
    email_domain: Option<&str>,
    entity_override: Option<&EntityType>,
    default_entity: Option<EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
    catalog_cols: &BTreeMap<&str, &ColumnMeta>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<ValidatedColumnRule> {
    require_key_ref(
        table_name,
        &col_meta.name,
        "fake",
        key_ref,
        required_key_refs,
    )?;
    require_utf8(table_name, col_meta, "fake")?;
    if let Some(raw_domain) = email_domain {
        if !kind.supports_email_domain() {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason:
                    "`fake` email_domain is only supported for `email` and `unique_email` kinds"
                        .to_owned(),
            });
        }
        validate_email_domain(raw_domain).map_err(|reason| PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_meta.name.clone(),
            reason: reason.to_owned(),
        })?;
    }
    let normalized_group = match link_group {
        Some(raw) => Some(
            validate_link_group(raw).map_err(|reason| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_meta.name.clone(),
                reason: reason.to_owned(),
            })?,
        ),
        None => None,
    };
    let consistency_key_column = validate_consistent_with(
        table_name,
        &col_meta.name,
        "fake",
        consistent_with,
        catalog_cols,
    )?;
    let preferred = entity_override.cloned().or(default_entity);
    let (effective, key_col) = if consistency_key_column.is_some() {
        let ent = preferred.unwrap_or(EntityType::Patient);
        let key_col = entity_keys.get(&ent).cloned();
        (ent, key_col)
    } else {
        let (ent, key_col) =
            resolve_entity_key(table_name, &col_meta.name, preferred, entity_keys)?;
        (ent, Some(key_col))
    };
    Ok(ValidatedColumnRule {
        output_type: col_meta.logical_type.clone(),
        nullable: col_meta.nullable,
        entity_type: Some(effective),
        entity_key_column: key_col,
        link_group: normalized_group,
        consistency_key_column,
        partition_by_columns: Vec::new(),
    })
}

#[expect(clippy::too_many_arguments, clippy::too_many_lines)]
fn validate_composite_leaf_rule(
    table_name: &str,
    col_name: &str,
    location: &str,
    sub_rule: &ColumnRule,
    entity_override: Option<&EntityType>,
    default_entity: Option<&EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
    required_key_refs: &mut BTreeSet<String>,
    resolved_entity: &mut Option<EntityType>,
    resolved_key_col: &mut Option<String>,
) -> Result<()> {
    match sub_rule {
        ColumnRule::JsonMask { .. }
        | ColumnRule::XmlMask { .. }
        | ColumnRule::HtmlMask { .. }
        | ColumnRule::CsvMask { .. }
        | ColumnRule::RegexMask { .. } => {
            unreachable!("nested composite masks are rejected before leaf validation")
        }
        ColumnRule::Keep | ColumnRule::Drop | ColumnRule::Null | ColumnRule::Constant { .. } => {}
        ColumnRule::FindAndReplace {
            find,
            replace,
            use_regex,
        } => {
            crate::regex_mask::validate_find_and_replace_params(find, replace, *use_regex)
                .map_err(|reason| PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!("{reason} at {location}"),
                })?;
        }
        ColumnRule::Redact { keep_last, .. } => {
            if *keep_last > MAX_REDACT_KEEP_LAST {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`redact` keep_last at {location} must be <= {MAX_REDACT_KEEP_LAST} (got {keep_last})"
                    ),
                });
            }
        }
        ColumnRule::CharacterScramble {
            consistent,
            key_ref,
            consistent_with,
            ..
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`character_scramble` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            validate_composite_leaf_optional_consistent_key(
                table_name,
                col_name,
                location,
                "character_scramble",
                *consistent,
                key_ref.as_deref(),
                entity_override,
                default_entity,
                required_key_refs,
                resolved_entity,
            )?;
        }
        ColumnRule::CharacterSubstitution { key_ref, .. } => {
            require_key_ref(
                table_name,
                col_name,
                "character_substitution",
                key_ref,
                required_key_refs,
            )?;
            if resolved_entity.is_none() {
                *resolved_entity = Some(
                    entity_override
                        .cloned()
                        .or_else(|| default_entity.cloned())
                        .unwrap_or(EntityType::Patient),
                );
            }
        }
        ColumnRule::Tokenize { key_ref, .. } => {
            require_key_ref(table_name, col_name, "tokenize", key_ref, required_key_refs)?;
            if resolved_entity.is_none() {
                *resolved_entity = Some(
                    entity_override
                        .cloned()
                        .or_else(|| default_entity.cloned())
                        .unwrap_or(EntityType::Patient),
                );
            }
        }
        ColumnRule::IntegerKey { key_ref, min, max } => {
            require_key_ref(
                table_name,
                col_name,
                "integer_key",
                key_ref,
                required_key_refs,
            )?;
            let eff_min = min.unwrap_or(1);
            let eff_max = max.unwrap_or(i64::MAX);
            if eff_min > eff_max {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`integer_key` at {location} requires `min` ({eff_min}) <= `max` ({eff_max})"
                    ),
                });
            }
            if resolved_entity.is_none() {
                *resolved_entity = Some(
                    entity_override
                        .cloned()
                        .or_else(|| default_entity.cloned())
                        .unwrap_or(EntityType::Patient),
                );
            }
        }
        ColumnRule::Fake {
            key_ref,
            kind,
            consistent_with,
            email_domain,
            ..
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`fake` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            if let Some(raw_domain) = email_domain.as_deref() {
                if !kind.supports_email_domain() {
                    return Err(PolicyError::InvalidRule {
                        table: table_name.to_owned(),
                        column: col_name.to_owned(),
                        reason: format!(
                            "`fake` at {location} email_domain is only supported for `email` and `unique_email` kinds"
                        ),
                    });
                }
                validate_email_domain(raw_domain).map_err(|reason| PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!("{reason} at {location}"),
                })?;
            }
            require_key_ref(table_name, col_name, "fake", key_ref, required_key_refs)?;
            let (effective, key_col) = resolve_entity_key(
                table_name,
                col_name,
                entity_override.cloned().or_else(|| default_entity.cloned()),
                entity_keys,
            )?;
            *resolved_entity = Some(effective);
            *resolved_key_col = Some(key_col);
        }
        ColumnRule::DateShift {
            key_ref,
            max_days,
            entity_type,
            consistent_with,
            ..
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`date_shift` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            require_key_ref(
                table_name,
                col_name,
                "date_shift",
                key_ref,
                required_key_refs,
            )?;
            if *max_days == 0 {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!("`date_shift` at {location} requires max_days >= 1"),
                });
            }
            if let Some(ent) = entity_type {
                ent.validate()?;
            }
            let preferred = entity_type
                .clone()
                .or_else(|| entity_override.cloned())
                .or_else(|| default_entity.cloned());
            let (effective, key_col) =
                resolve_entity_key(table_name, col_name, preferred, entity_keys)?;
            *resolved_entity = Some(effective);
            *resolved_key_col = Some(key_col);
        }
        ColumnRule::Generalize { mode } => {
            if let GeneralizeMode::Bucket(width) = mode
                && *width < 2
            {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!("`generalize(bucket)` width at {location} must be at least 2"),
                });
            }
        }
        ColumnRule::Cast(target) => {
            target.validate()?;
        }
        ColumnRule::Noise {
            scale,
            min,
            max,
            consistent,
            key_ref,
            consistent_with,
            ..
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`noise` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            validate_noise_params(
                table_name,
                col_name,
                Some(location),
                scale.get(),
                min.map(crate::model::FiniteF64::get),
                max.map(crate::model::FiniteF64::get),
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            if *consistent && resolved_entity.is_none() {
                *resolved_entity = Some(
                    entity_override
                        .cloned()
                        .or_else(|| default_entity.cloned())
                        .unwrap_or(EntityType::Patient),
                );
            }
        }
        ColumnRule::Categorical { .. } => {
            unreachable!("nested categorical rules are rejected by leaf validation")
        }
        ColumnRule::Continuous { .. } => {
            unreachable!("nested continuous rules are rejected by leaf validation")
        }
        ColumnRule::EventTimestamps { .. } => {
            unreachable!("nested event_timestamps rules are rejected by leaf validation")
        }
        ColumnRule::Geo { .. } => {
            unreachable!("nested geo rules are rejected by leaf validation")
        }
        ColumnRule::ArrayMap { .. } => {
            unreachable!("nested array_map rules are rejected by leaf validation")
        }
        ColumnRule::CustomCategorical {
            values,
            consistent,
            key_ref,
            consistent_with,
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`custom_categorical` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            validate_custom_categories(values).map_err(|reason| PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("{reason} (at {location})"),
            })?;
            validate_composite_leaf_optional_consistent_key(
                table_name,
                col_name,
                location,
                "custom_categorical",
                *consistent,
                key_ref.as_deref(),
                entity_override,
                default_entity,
                required_key_refs,
                resolved_entity,
            )?;
        }
        ColumnRule::SequentialInteger { start, step, .. } => {
            validate_sequential_integer_params(
                table_name,
                col_name,
                Some(location),
                *start,
                *step,
                None,
            )?;
        }
        ColumnRule::RandomNumber {
            min,
            max,
            consistent,
            key_ref,
            consistent_with,
            ..
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_number` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            validate_random_number_params(
                table_name,
                col_name,
                Some(location),
                min.get(),
                max.get(),
                None,
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            if *consistent && resolved_entity.is_none() {
                *resolved_entity = Some(
                    entity_override
                        .cloned()
                        .or_else(|| default_entity.cloned())
                        .unwrap_or(EntityType::Patient),
                );
            }
        }
        ColumnRule::RandomBoolean {
            percent_true,
            consistent,
            key_ref,
            consistent_with,
            ..
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_boolean` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            validate_random_boolean_params(
                table_name,
                col_name,
                Some(location),
                percent_true.get(),
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            if *consistent && resolved_entity.is_none() {
                *resolved_entity = Some(
                    entity_override
                        .cloned()
                        .or_else(|| default_entity.cloned())
                        .unwrap_or(EntityType::Patient),
                );
            }
        }
        ColumnRule::RandomTimestamp {
            start_timestamp,
            end_timestamp,
            consistent,
            key_ref,
            consistent_with,
            ..
        } => {
            if consistent_with.is_some() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_timestamp` at {location} cannot specify `consistent_with` inside a composite rule"
                    ),
                });
            }
            validate_random_timestamp_params(
                table_name,
                col_name,
                Some(location),
                start_timestamp,
                end_timestamp,
                None,
                *consistent,
                key_ref.as_deref(),
                required_key_refs,
            )?;
            if *consistent && resolved_entity.is_none() {
                *resolved_entity = Some(
                    entity_override
                        .cloned()
                        .or_else(|| default_entity.cloned())
                        .unwrap_or(EntityType::Patient),
                );
            }
        }
        ColumnRule::Template { .. } => {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("`template` is forbidden as a leaf sub-rule at {location}"),
            });
        }
        ColumnRule::Algebraic { .. } => {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("`algebraic` is forbidden as a leaf sub-rule at {location}"),
            });
        }
        ColumnRule::CrossTableSum { .. } => {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!("`cross_table_sum` is forbidden as a leaf sub-rule at {location}"),
            });
        }
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn validate_semi_structured_mask(
    table_name: &str,
    col_meta: &ColumnMeta,
    format: SemiStructuredFormat,
    path_rules: &[PathMaskRule],
    on_parse_error: ParseErrorFallback,
    entity_override: Option<&EntityType>,
    default_entity: Option<&EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<ValidatedColumnRule> {
    require_utf8(table_name, col_meta, format.rule_label())?;

    validate_semi_structured_path_rules_bounds(format, path_rules.len())
        .map_err(|err| map_semi_structured_error(table_name, &col_meta.name, err))?;

    let mut resolved_entity: Option<EntityType> = None;
    let mut resolved_key_col: Option<String> = None;

    for (idx, path_rule) in path_rules.iter().enumerate() {
        validate_semi_structured_path_entry(
            format,
            idx,
            &path_rule.path,
            SemiStructuredLeafAction::from(path_rule.rule.as_ref()),
        )
        .map_err(|err| map_semi_structured_error(table_name, &col_meta.name, err))?;

        let location = format!("path_rules[{idx}]");
        validate_composite_leaf_rule(
            table_name,
            &col_meta.name,
            &location,
            path_rule.rule.as_ref(),
            entity_override,
            default_entity,
            entity_keys,
            required_key_refs,
            &mut resolved_entity,
            &mut resolved_key_col,
        )?;
    }

    let nullable = col_meta.nullable || matches!(on_parse_error, ParseErrorFallback::Null);
    Ok(ValidatedColumnRule {
        output_type: col_meta.logical_type.clone(),
        nullable,
        entity_type: resolved_entity,
        entity_key_column: resolved_key_col,
        link_group: None,
        consistency_key_column: None,
        partition_by_columns: Vec::new(),
    })
}

#[expect(clippy::too_many_arguments)]
fn validate_csv_mask(
    table_name: &str,
    col_meta: &ColumnMeta,
    delimiter: char,
    quote_char: Option<char>,
    index_rules: &[CsvIndexMaskRule],
    default_rule: Option<&ColumnRule>,
    on_parse_error: ParseErrorFallback,
    entity_override: Option<&EntityType>,
    default_entity: Option<&EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<ValidatedColumnRule> {
    require_utf8(table_name, col_meta, "csv_mask")?;

    validate_csv_mask_config(delimiter, quote_char)
        .map_err(|err| map_semi_structured_error(table_name, &col_meta.name, err))?;

    validate_csv_index_rules_bounds(index_rules.len(), default_rule.is_some())
        .map_err(|err| map_semi_structured_error(table_name, &col_meta.name, err))?;

    let mut resolved_entity: Option<EntityType> = None;
    let mut resolved_key_col: Option<String> = None;

    for (pos, index_rule) in index_rules.iter().enumerate() {
        validate_csv_index_entry(
            pos,
            index_rule.index,
            SemiStructuredLeafAction::from(index_rule.rule.as_ref()),
        )
        .map_err(|err| map_semi_structured_error(table_name, &col_meta.name, err))?;

        let location = format!("index_rules[{pos}]");
        validate_composite_leaf_rule(
            table_name,
            &col_meta.name,
            &location,
            index_rule.rule.as_ref(),
            entity_override,
            default_entity,
            entity_keys,
            required_key_refs,
            &mut resolved_entity,
            &mut resolved_key_col,
        )?;
    }

    if let Some(default) = default_rule {
        validate_csv_default_rule_action(SemiStructuredLeafAction::from(default))
            .map_err(|err| map_semi_structured_error(table_name, &col_meta.name, err))?;

        validate_composite_leaf_rule(
            table_name,
            &col_meta.name,
            "default_rule",
            default,
            entity_override,
            default_entity,
            entity_keys,
            required_key_refs,
            &mut resolved_entity,
            &mut resolved_key_col,
        )?;
    }

    let nullable = col_meta.nullable || matches!(on_parse_error, ParseErrorFallback::Null);
    Ok(ValidatedColumnRule {
        output_type: col_meta.logical_type.clone(),
        nullable,
        entity_type: resolved_entity,
        entity_key_column: resolved_key_col,
        link_group: None,
        consistency_key_column: None,
        partition_by_columns: Vec::new(),
    })
}

#[expect(clippy::too_many_arguments)]
fn validate_regex_mask(
    table_name: &str,
    col_meta: &ColumnMeta,
    regex_rules: &[RegexMaskRule],
    on_no_match: NoMatchFallback,
    entity_override: Option<&EntityType>,
    default_entity: Option<&EntityType>,
    entity_keys: &BTreeMap<EntityType, String>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<ValidatedColumnRule> {
    require_utf8(table_name, col_meta, "regex_mask")?;

    validate_regex_rules_bounds(regex_rules.len())
        .map_err(|err| map_regex_mask_error(table_name, &col_meta.name, err))?;

    let mut resolved_entity: Option<EntityType> = None;
    let mut resolved_key_col: Option<String> = None;

    for (rule_idx, regex_rule) in regex_rules.iter().enumerate() {
        let (_compiled, top_level_groups) =
            compile_and_inspect_regex_pattern(rule_idx, &regex_rule.pattern)
                .map_err(|err| map_regex_mask_error(table_name, &col_meta.name, err))?;

        if regex_rule.group_rules.len() != top_level_groups.len() {
            return Err(map_regex_mask_error(
                table_name,
                &col_meta.name,
                RegexMaskValidationError::CaptureGroupCountMismatch {
                    index: rule_idx,
                    expected: top_level_groups.len(),
                    actual: regex_rule.group_rules.len(),
                },
            ));
        }

        for (group_idx, sub_rule) in regex_rule.group_rules.iter().enumerate() {
            validate_regex_group_leaf_action(
                rule_idx,
                group_idx,
                SemiStructuredLeafAction::from(sub_rule),
            )
            .map_err(|err| map_regex_mask_error(table_name, &col_meta.name, err))?;

            let location = format!("regex_rules[{rule_idx}].group_rules[{group_idx}]");
            validate_composite_leaf_rule(
                table_name,
                &col_meta.name,
                &location,
                sub_rule,
                entity_override,
                default_entity,
                entity_keys,
                required_key_refs,
                &mut resolved_entity,
                &mut resolved_key_col,
            )?;
        }
    }

    let nullable = col_meta.nullable || matches!(on_no_match, NoMatchFallback::Null);
    Ok(ValidatedColumnRule {
        output_type: col_meta.logical_type.clone(),
        nullable,
        entity_type: resolved_entity,
        entity_key_column: resolved_key_col,
        link_group: None,
        consistency_key_column: None,
        partition_by_columns: Vec::new(),
    })
}

const fn is_integer_logical_type(ty: &LogicalType) -> bool {
    matches!(
        ty,
        LogicalType::Int8
            | LogicalType::Int16
            | LogicalType::Int32
            | LogicalType::Int64
            | LogicalType::UInt8
    )
}

pub(crate) const fn is_numeric_logical_type(ty: &LogicalType) -> bool {
    matches!(
        ty,
        LogicalType::Int8
            | LogicalType::Int16
            | LogicalType::Int32
            | LogicalType::Int64
            | LogicalType::UInt8
            | LogicalType::Float32
            | LogicalType::Float64
            | LogicalType::Decimal { .. }
    )
}

fn validate_sequential_integer_params(
    table_name: &str,
    col_name: &str,
    location: Option<&str>,
    start: i64,
    step: i64,
    logical_type: Option<&LogicalType>,
) -> Result<()> {
    let at = location.map_or_else(String::new, |loc| format!(" at {loc}"));
    if step <= 0 {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`sequential_integer`{at} requires a strictly positive `step` (>= 1), got {step}"
            ),
        });
    }
    if let Some(ty) = logical_type {
        let (type_min, type_max) = match ty {
            LogicalType::Int8 => (i64::from(i8::MIN), i64::from(i8::MAX)),
            LogicalType::Int16 => (i64::from(i16::MIN), i64::from(i16::MAX)),
            LogicalType::Int32 => (i64::from(i32::MIN), i64::from(i32::MAX)),
            LogicalType::Int64 => (i64::MIN, i64::MAX),
            LogicalType::UInt8 => (0, i64::from(u8::MAX)),
            _ => return Ok(()),
        };
        if start < type_min || start > type_max {
            return Err(PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: col_name.to_owned(),
                reason: format!(
                    "`sequential_integer`{at} `start` ({start}) is out of range for `{ty}` ({type_min}..={type_max})"
                ),
            });
        }
    }
    Ok(())
}

#[expect(clippy::cast_precision_loss)]
fn validate_random_number_type_bounds(
    table_name: &str,
    col_name: &str,
    at: &str,
    min: f64,
    max: f64,
    ty: &LogicalType,
) -> Result<()> {
    match ty {
        LogicalType::Int8
        | LogicalType::Int16
        | LogicalType::Int32
        | LogicalType::Int64
        | LogicalType::UInt8 => {
            let (type_min, type_max) = match ty {
                LogicalType::Int8 => (f64::from(i8::MIN), f64::from(i8::MAX)),
                LogicalType::Int16 => (f64::from(i16::MIN), f64::from(i16::MAX)),
                LogicalType::Int32 => (f64::from(i32::MIN), f64::from(i32::MAX)),
                LogicalType::Int64 => (i64::MIN as f64, i64::MAX as f64),
                LogicalType::UInt8 => (0.0, f64::from(u8::MAX)),
                _ => unreachable!(),
            };
            if min < type_min || max > type_max {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_number`{at} bounds [{min}, {max}) exceed `{ty}` range ({type_min}..={type_max})"
                    ),
                });
            }
            if min.ceil() >= max.ceil() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_number`{at} bounds [{min}, {max}) contain no representable integer for `{ty}`"
                    ),
                });
            }
        }
        LogicalType::Float32 => {
            if min < f64::from(f32::MIN) || max > f64::from(f32::MAX) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_number`{at} bounds [{min}, {max}) exceed `Float32` range"
                    ),
                });
            }
        }
        LogicalType::Decimal { precision, scale } => {
            let factor = 10_f64.powi(i32::from(*scale));
            let max_abs = 10_i128
                .checked_pow(u32::from(*precision))
                .map_or(i128::MAX, |p| p - 1) as f64;
            let max_val = max_abs / factor;
            if min < -max_val || max > max_val {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_number`{at} bounds [{min}, {max}) exceed `{ty}` range"
                    ),
                });
            }
            if (min * factor).ceil() >= (max * factor).ceil() {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_name.to_owned(),
                    reason: format!(
                        "`random_number`{at} bounds [{min}, {max}) contain no representable value for `{ty}`"
                    ),
                });
            }
        }
        _ => {}
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn validate_random_number_params(
    table_name: &str,
    col_name: &str,
    location: Option<&str>,
    min: f64,
    max: f64,
    logical_type: Option<&LogicalType>,
    consistent: bool,
    key_ref: Option<&str>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<()> {
    let at = location.map_or_else(String::new, |loc| format!(" at {loc}"));
    if !min.is_finite() || !max.is_finite() {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!("`random_number`{at} requires finite `min` and `max` bounds"),
        });
    }
    if min >= max {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`random_number`{at} requires `min` ({min}) to be strictly less than `max` ({max})"
            ),
        });
    }
    if let Some(ty) = logical_type {
        validate_random_number_type_bounds(table_name, col_name, &at, min, max, ty)?;
    }
    if consistent {
        let kr = key_ref.unwrap_or("");
        require_key_ref(table_name, col_name, "random_number", kr, required_key_refs)?;
    } else if let Some(kr) = key_ref
        && !kr.trim().is_empty()
    {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`random_number`{at} cannot specify `key_ref` when `consistent` is false"
            ),
        });
    }
    Ok(())
}

fn validate_random_boolean_params(
    table_name: &str,
    col_name: &str,
    location: Option<&str>,
    percent_true: f64,
    consistent: bool,
    key_ref: Option<&str>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<()> {
    let at = location.map_or_else(String::new, |loc| format!(" at {loc}"));
    if !percent_true.is_finite() || !(0.0..=100.0).contains(&percent_true) {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`random_boolean`{at} requires `percent_true` in 0.0..=100.0 (got {percent_true})"
            ),
        });
    }
    if consistent {
        let kr = key_ref.unwrap_or("");
        require_key_ref(
            table_name,
            col_name,
            "random_boolean",
            kr,
            required_key_refs,
        )?;
    } else if let Some(kr) = key_ref
        && !kr.trim().is_empty()
    {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`random_boolean`{at} cannot specify `key_ref` when `consistent` is false"
            ),
        });
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn validate_random_timestamp_params(
    table_name: &str,
    col_name: &str,
    location: Option<&str>,
    start_timestamp: &str,
    end_timestamp: &str,
    logical_type: Option<&LogicalType>,
    consistent: bool,
    key_ref: Option<&str>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<()> {
    let at = location.map_or_else(String::new, |loc| format!(" at {loc}"));
    let bounds_result = if let Some(ty) = logical_type {
        crate::constant_literal::parse_temporal_bounds_for_type(ty, start_timestamp, end_timestamp)
    } else {
        crate::constant_literal::parse_temporal_bounds_any(start_timestamp, end_timestamp)
    };
    bounds_result.map_err(|reason| PolicyError::InvalidRule {
        table: table_name.to_owned(),
        column: col_name.to_owned(),
        reason: format!("`random_timestamp`{at}: {reason}"),
    })?;
    if consistent {
        let kr = key_ref.unwrap_or("");
        require_key_ref(
            table_name,
            col_name,
            "random_timestamp",
            kr,
            required_key_refs,
        )?;
    } else if let Some(kr) = key_ref
        && !kr.trim().is_empty()
    {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`random_timestamp`{at} cannot specify `key_ref` when `consistent` is false"
            ),
        });
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn validate_noise_params(
    table_name: &str,
    col_name: &str,
    location: Option<&str>,
    scale: f64,
    min: Option<f64>,
    max: Option<f64>,
    consistent: bool,
    key_ref: Option<&str>,
    required_key_refs: &mut BTreeSet<String>,
) -> Result<()> {
    let at = location.map_or_else(String::new, |loc| format!(" at {loc}"));
    if !scale.is_finite() || scale <= 0.0 {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!(
                "`noise`{at} requires a strictly positive finite `scale` (> 0.0); zero scale is a no-op"
            ),
        });
    }
    if let (Some(lo), Some(hi)) = (min, max)
        && lo > hi
    {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!("`noise`{at} `min` bound ({lo}) cannot exceed `max` bound ({hi})"),
        });
    }
    if consistent {
        let kr = key_ref.unwrap_or("");
        require_key_ref(table_name, col_name, "noise", kr, required_key_refs)?;
    } else if let Some(kr) = key_ref
        && !kr.trim().is_empty()
    {
        return Err(PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: col_name.to_owned(),
            reason: format!("`noise`{at} cannot specify `key_ref` when `consistent` is false"),
        });
    }
    Ok(())
}

fn validate_generalize(
    table_name: &str,
    col_meta: &ColumnMeta,
    mode: GeneralizeMode,
) -> Result<()> {
    match mode {
        GeneralizeMode::Zip3SafeHarbor => {
            if !matches!(
                col_meta.logical_type,
                LogicalType::Utf8 | LogicalType::LargeUtf8
            ) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`generalize(zip3_safe_harbor)` requires Utf8/LargeUtf8, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
        }
        GeneralizeMode::YearOnly | GeneralizeMode::MonthOnly | GeneralizeMode::DayOnly => {
            if !matches!(
                col_meta.logical_type,
                LogicalType::Date32
                    | LogicalType::TimestampMicrosecond
                    | LogicalType::TimestampNanosecond
            ) {
                let mode_name = match mode {
                    GeneralizeMode::YearOnly => "year_only",
                    GeneralizeMode::MonthOnly => "month_only",
                    GeneralizeMode::DayOnly => "day_only",
                    _ => unreachable!(),
                };
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`generalize({mode_name})` requires Date32 or Timestamp, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
        }
        GeneralizeMode::HourOnly | GeneralizeMode::MinuteOnly | GeneralizeMode::SecondOnly => {
            if !matches!(
                col_meta.logical_type,
                LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond
            ) {
                let mode_name = match mode {
                    GeneralizeMode::HourOnly => "hour_only",
                    GeneralizeMode::MinuteOnly => "minute_only",
                    GeneralizeMode::SecondOnly => "second_only",
                    _ => unreachable!(),
                };
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`generalize({mode_name})` requires TimestampMicrosecond or TimestampNanosecond, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
        }
        GeneralizeMode::Bucket(width) => {
            if width < 2 {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: "`generalize(bucket)` width must be at least 2".to_owned(),
                });
            }
            if !matches!(
                col_meta.logical_type,
                LogicalType::Int8
                    | LogicalType::Int16
                    | LogicalType::Int32
                    | LogicalType::Int64
                    | LogicalType::UInt8
                    | LogicalType::Float32
                    | LogicalType::Float64
            ) {
                return Err(PolicyError::InvalidRule {
                    table: table_name.to_owned(),
                    column: col_meta.name.clone(),
                    reason: format!(
                        "`generalize(bucket)` requires a numeric column, got `{}`",
                        col_meta.logical_type
                    ),
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod semi_structured_tests {
    use std::collections::BTreeMap;

    use unbak_core::{ClassificationLabel, ColumnMeta, TableId, TableMeta};
    use unbak_types::{LogicalType, NativeType};

    use super::*;
    use crate::model::{
        ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag, ParseErrorFallback,
        PathMaskRule, PolicySpec, PolicyState, TableMode, TablePolicy,
    };

    fn sample_table(col_name: &str, native: &str) -> TableMeta {
        let table_id = TableId::new("public", "events");
        TableMeta {
            id: table_id,
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    logical_type: LogicalType::Int64,
                    native_type: NativeType::new("bigint"),
                    nullable: false,
                    is_primary_key: true,
                    ordinal: 0,
                },
                ColumnMeta {
                    name: col_name.to_owned(),
                    logical_type: LogicalType::Utf8,
                    native_type: NativeType::new(native),
                    nullable: true,
                    is_primary_key: false,
                    ordinal: 1,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        }
    }

    fn compile_rule(
        env: EnvironmentTag,
        label: ClassificationLabel,
        col_name: &str,
        native: &str,
        rule: ColumnRule,
    ) -> Result<()> {
        let table_id = TableId::new("public", "events");
        let meta = sample_table(col_name, native);
        let spec = PolicySpec {
            subsetting: None,
            id: "pol-semi".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table_id.clone(),
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy {
                        name: "patient_id".to_owned(),
                        output_name: None,
                        rule: ColumnRule::Tokenize {
                            key_ref: "k1".to_owned(),
                            format_preserving: false,
                        },
                        entity_override: None,
                        comment: None,
                        fk_override: false,
                    },
                    ColumnPolicy {
                        name: col_name.to_owned(),
                        output_name: None,
                        rule,
                        entity_override: None,
                        comment: None,
                        fk_override: false,
                    },
                ],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            (col_name.to_owned(), label),
        ]);
        PolicyCompiler::compile(&spec, &meta, &classifications).map(|_| ())
    }

    #[test]
    fn json_mask_and_xml_mask_compile_valid_rules() {
        let json_rule = ColumnRule::JsonMask {
            path_rules: vec![PathMaskRule {
                path: "$.patient.ssn".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            }],
            on_parse_error: ParseErrorFallback::Null,
        };
        compile_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "payload",
            "jsonb",
            json_rule,
        )
        .expect("valid json_mask compiles");

        let xml_rule = ColumnRule::XmlMask {
            path_rules: vec![PathMaskRule {
                path: "/record/patient/ssn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k1".to_owned(),
                    format_preserving: true,
                }),
            }],
            on_parse_error: ParseErrorFallback::FailRun,
        };
        compile_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "doc",
            "xml",
            xml_rule,
        )
        .expect("valid xml_mask compiles");
    }

    #[test]
    fn rejects_empty_invalid_and_nested_path_rules() {
        let empty = ColumnRule::JsonMask {
            path_rules: Vec::new(),
            on_parse_error: ParseErrorFallback::Null,
        };
        assert!(
            compile_rule(
                EnvironmentTag::ProdAnalytics,
                ClassificationLabel::Public,
                "payload",
                "jsonb",
                empty
            )
            .is_err()
        );

        let bad_path = ColumnRule::JsonMask {
            path_rules: vec![PathMaskRule {
                path: "patient.ssn".to_owned(),
                rule: Box::new(ColumnRule::Null),
            }],
            on_parse_error: ParseErrorFallback::Null,
        };
        assert!(
            compile_rule(
                EnvironmentTag::ProdAnalytics,
                ClassificationLabel::Public,
                "payload",
                "jsonb",
                bad_path
            )
            .is_err()
        );

        let nested = ColumnRule::JsonMask {
            path_rules: vec![PathMaskRule {
                path: "$.nested".to_owned(),
                rule: Box::new(ColumnRule::JsonMask {
                    path_rules: vec![PathMaskRule {
                        path: "$.a".to_owned(),
                        rule: Box::new(ColumnRule::Null),
                    }],
                    on_parse_error: ParseErrorFallback::Null,
                }),
            }],
            on_parse_error: ParseErrorFallback::Null,
        };
        assert!(
            compile_rule(
                EnvironmentTag::ProdAnalytics,
                ClassificationLabel::Public,
                "payload",
                "jsonb",
                nested
            )
            .is_err()
        );
    }

    #[test]
    fn enforces_lower_env_parse_error_and_secret_guardrails() {
        let keep_on_err = ColumnRule::JsonMask {
            path_rules: vec![PathMaskRule {
                path: "$.patient.ssn".to_owned(),
                rule: Box::new(ColumnRule::Null),
            }],
            on_parse_error: ParseErrorFallback::Keep,
        };
        assert!(
            compile_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::PhiDirect,
                "payload",
                "jsonb",
                keep_on_err.clone()
            )
            .is_err()
        );
        compile_rule(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::PhiDirect,
            "payload",
            "jsonb",
            keep_on_err,
        )
        .expect("prod-analytics allows on_parse_error: keep");

        let redact_secret_err = ColumnRule::XmlMask {
            path_rules: vec![PathMaskRule {
                path: "/secrets/api_key".to_owned(),
                rule: Box::new(ColumnRule::Null),
            }],
            on_parse_error: ParseErrorFallback::Redact,
        };
        assert!(
            compile_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Secret,
                "doc",
                "xml",
                redact_secret_err
            )
            .is_err()
        );
    }

    #[test]
    fn enforces_lower_env_semi_structured_cast_and_generalize_guardrails() {
        let forbidden_sub_rules = [
            ColumnRule::Cast(LogicalType::Utf8),
            ColumnRule::Generalize {
                mode: GeneralizeMode::YearOnly,
            },
        ];
        let protected_labels = [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
        ];
        let allowed_lower_env_labels = [
            ClassificationLabel::PhiQuasi,
            ClassificationLabel::Pii,
            ClassificationLabel::Confidential,
            ClassificationLabel::Public,
        ];

        for sub_rule in &forbidden_sub_rules {
            let cases = [
                (
                    "payload",
                    "jsonb",
                    ColumnRule::JsonMask {
                        path_rules: vec![PathMaskRule {
                            path: "$.patient.ssn".to_owned(),
                            rule: Box::new(sub_rule.clone()),
                        }],
                        on_parse_error: ParseErrorFallback::Null,
                    },
                ),
                (
                    "doc",
                    "xml",
                    ColumnRule::XmlMask {
                        path_rules: vec![PathMaskRule {
                            path: "/record/patient/ssn".to_owned(),
                            rule: Box::new(sub_rule.clone()),
                        }],
                        on_parse_error: ParseErrorFallback::Null,
                    },
                ),
            ];

            for (col_name, native_type, rule) in &cases {
                for label in protected_labels {
                    let err = compile_rule(
                        EnvironmentTag::LowerEnv,
                        label,
                        col_name,
                        native_type,
                        rule.clone(),
                    )
                    .expect_err("lower-env must reject cast/generalize sub-rule on protected PHI");
                    assert!(
                        matches!(
                            err,
                            PolicyError::LowerEnvKeepForbidden {
                                label: err_label,
                                ..
                            } if err_label == label
                        ),
                        "expected LowerEnvKeepForbidden for {label:?}, got {err:?}"
                    );

                    // prod-analytics continues to allow cast/generalize sub-rules.
                    compile_rule(
                        EnvironmentTag::ProdAnalytics,
                        label,
                        col_name,
                        native_type,
                        rule.clone(),
                    )
                    .expect("prod-analytics allows cast/generalize sub-rule");
                }

                for label in allowed_lower_env_labels {
                    compile_rule(
                        EnvironmentTag::LowerEnv,
                        label,
                        col_name,
                        native_type,
                        rule.clone(),
                    )
                    .expect("lower-env allows cast/generalize sub-rule on non-direct-PHI labels");
                }
            }
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn noise_and_constant_rules_validate_types_bounds_keys_and_lower_env() {
        use crate::constant_literal::parse_constant_literal;
        use crate::model::{FiniteF64, NoiseMode};

        // FiniteF64 canonicalizes -0.0 to +0.0 for deterministic Eq/Hash/JSON.
        let neg_zero = FiniteF64::new(-0.0).expect("finite");
        let pos_zero = FiniteF64::new(0.0).expect("finite");
        assert_eq!(neg_zero, pos_zero);
        assert!(FiniteF64::new(f64::NAN).is_none());
        assert!(FiniteF64::new(f64::INFINITY).is_none());

        // Helper to compile a single column with a given LogicalType and rule.
        let compile_typed =
            |env: EnvironmentTag, label: ClassificationLabel, ty: LogicalType, rule: ColumnRule| {
                let table_id = TableId::new("dbo", "Billing");
                let meta = TableMeta {
                    id: table_id.clone(),
                    columns: vec![
                        ColumnMeta {
                            name: "patient_id".to_owned(),
                            ordinal: 0,
                            logical_type: LogicalType::Int64,
                            native_type: NativeType::new("bigint"),
                            nullable: false,
                            is_primary_key: true,
                        },
                        ColumnMeta {
                            name: "amount".to_owned(),
                            ordinal: 1,
                            logical_type: ty,
                            native_type: NativeType::new("numeric"),
                            nullable: true,
                            is_primary_key: false,
                        },
                    ],
                    primary_key: vec!["patient_id".to_owned()],
                    foreign_keys: Vec::new(),
                    estimated_rows: None,
                    estimated_bytes: None,
                };
                let spec = PolicySpec {
                    subsetting: None,
                    id: "pol-noise-const".to_owned(),
                    version: 1,
                    state: PolicyState::Approved,
                    environment: env,
                    tables: vec![TablePolicy {
                        mode: TableMode::DeIdentify,
                        table: table_id.clone(),
                        entity_binding: Some(EntityBinding {
                            table: table_id,
                            primary_entity: EntityType::Patient,
                            key_column: "patient_id".to_owned(),
                            link_entity: None,
                        }),
                        extra_entity_keys: BTreeMap::new(),
                        columns: vec![
                            ColumnPolicy {
                                name: "patient_id".to_owned(),
                                output_name: None,
                                rule: ColumnRule::Tokenize {
                                    key_ref: "k1".to_owned(),
                                    format_preserving: false,
                                },
                                entity_override: None,
                                comment: None,
                                fk_override: false,
                            },
                            ColumnPolicy {
                                name: "amount".to_owned(),
                                output_name: None,
                                rule,
                                entity_override: None,
                                comment: None,
                                fk_override: false,
                            },
                        ],
                        row_rules: Vec::new(),
                        incremental: None,
                        where_filter: None,
                    }],
                    virtual_foreign_keys: Vec::new(),
                };
                let classifications = BTreeMap::from([
                    ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
                    ("amount".to_owned(), label),
                ]);
                PolicyCompiler::compile(&spec, &meta, &classifications)
            };

        let valid_noise = ColumnRule::Noise {
            mode: NoiseMode::Multiplicative,
            scale: FiniteF64::new(0.05).unwrap(),
            min: Some(FiniteF64::new(0.0).unwrap()),
            max: Some(FiniteF64::new(50_000.0).unwrap()),
            consistent: true,
            key_ref: Some("finance-noise-key".to_owned()),
            preserve_nulls: true,
            consistent_with: None,
        };

        // Valid across all numeric logical types including Decimal.
        for ty in [
            LogicalType::Int8,
            LogicalType::Int16,
            LogicalType::Int32,
            LogicalType::Int64,
            LogicalType::UInt8,
            LogicalType::Float32,
            LogicalType::Float64,
            LogicalType::decimal(10, 2).unwrap(),
        ] {
            let compiled = compile_typed(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::PhiQuasi,
                ty,
                valid_noise.clone(),
            )
            .expect("noise should compile on numeric types");
            assert!(compiled.required_key_refs.contains("finance-noise-key"));
        }

        // Rejected on non-numeric types.
        for ty in [LogicalType::Utf8, LogicalType::Boolean, LogicalType::Date32] {
            assert!(
                compile_typed(
                    EnvironmentTag::LowerEnv,
                    ClassificationLabel::Public,
                    ty,
                    valid_noise.clone()
                )
                .is_err(),
                "noise must reject non-numeric type"
            );
        }

        // Zero scale rejected both by compiler validation and by lower-env safety checks.
        let zero_noise = ColumnRule::Noise {
            mode: NoiseMode::Additive,
            scale: FiniteF64::new(0.0).unwrap(),
            min: None,
            max: None,
            consistent: false,
            key_ref: None,
            preserve_nulls: true,
            consistent_with: None,
        };
        assert!(
            compile_typed(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::PhiDirect,
                LogicalType::Float64,
                zero_noise.clone(),
            )
            .is_err()
        );
        let lower_env_err = enforce_lower_env_rule(
            EnvironmentTag::LowerEnv,
            "dbo.Billing",
            "amount",
            ClassificationLabel::PhiDirect,
            &zero_noise,
        )
        .expect_err("lower-env guardrail must reject zero-scale noise on PHI");
        assert!(matches!(
            lower_env_err,
            PolicyError::LowerEnvKeepForbidden { .. }
        ));

        // Zero scale also rejected generally as invalid scale.
        assert!(
            compile_typed(
                EnvironmentTag::ProdAnalytics,
                ClassificationLabel::Public,
                LogicalType::Float64,
                zero_noise
            )
            .is_err()
        );

        // min > max rejected.
        let bad_bounds = ColumnRule::Noise {
            mode: NoiseMode::Additive,
            scale: FiniteF64::new(5.0).unwrap(),
            min: Some(FiniteF64::new(100.0).unwrap()),
            max: Some(FiniteF64::new(10.0).unwrap()),
            consistent: false,
            key_ref: None,
            preserve_nulls: true,
            consistent_with: None,
        };
        assert!(
            compile_typed(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                LogicalType::Float64,
                bad_bounds
            )
            .is_err()
        );

        // consistent: true without key_ref rejected; consistent: false with key_ref rejected.
        let missing_key = ColumnRule::Noise {
            mode: NoiseMode::Additive,
            scale: FiniteF64::new(5.0).unwrap(),
            min: None,
            max: None,
            consistent: true,
            key_ref: None,
            preserve_nulls: true,
            consistent_with: None,
        };
        assert!(
            compile_typed(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                LogicalType::Int32,
                missing_key
            )
            .is_err()
        );
        let stray_key = ColumnRule::Noise {
            mode: NoiseMode::Additive,
            scale: FiniteF64::new(5.0).unwrap(),
            min: None,
            max: None,
            consistent: false,
            key_ref: Some("k".to_owned()),
            preserve_nulls: true,
            consistent_with: None,
        };
        assert!(
            compile_typed(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                LogicalType::Int32,
                stray_key
            )
            .is_err()
        );

        // Constant literal parsing across all 19 LogicalType variants.
        let valid_literals: Vec<(LogicalType, &str)> = vec![
            (LogicalType::Boolean, "true"),
            (LogicalType::Int8, "-42"),
            (LogicalType::Int16, "1024"),
            (LogicalType::Int32, "99999"),
            (LogicalType::Int64, "9000000000"),
            (LogicalType::UInt8, "255"),
            (LogicalType::Float32, "3.14"),
            (LogicalType::Float64, "-0.001"),
            (LogicalType::decimal(10, 2).unwrap(), "1234.56"),
            (LogicalType::Utf8, "ACTIVE"),
            (LogicalType::LargeUtf8, "REDACTED"),
            (LogicalType::Binary, "deadbeef"),
            (LogicalType::LargeBinary, "0x0102"),
            (LogicalType::FixedSizeBinary(4), "0x01020304"),
            (LogicalType::Date32, "2024-06-15"),
            (LogicalType::Time64Nanosecond, "12:34:56.789"),
            (LogicalType::TimestampMicrosecond, "2024-06-15T12:34:56Z"),
            (
                LogicalType::TimestampNanosecond,
                "2024-06-15T12:34:56.123456789Z",
            ),
            (LogicalType::Uuid, "550e8400-e29b-41d4-a716-446655440000"),
        ];
        for (ty, raw) in valid_literals {
            parse_constant_literal(&ty, raw)
                .unwrap_or_else(|e| panic!("expected literal `{raw}` to parse for {ty:?}: {e}"));
            let compiled = compile_typed(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::PhiDirect,
                ty,
                ColumnRule::Constant {
                    value: raw.to_owned(),
                    preserve_nulls: true,
                },
            )
            .expect("constant rule should compile");
            assert_eq!(compiled.policy_id, "pol-noise-const");
        }

        // Invalid constant literal is rejected without echoing raw literal value.
        let secret_bad = "SUPER_SECRET_NOT_AN_INT";
        let err = compile_typed(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            LogicalType::Int32,
            ColumnRule::Constant {
                value: secret_bad.to_owned(),
                preserve_nulls: true,
            },
        )
        .expect_err("invalid int constant must be rejected");
        assert!(!err.to_string().contains(secret_bad));
    }

    fn single_col_noise_spec(
        env: EnvironmentTag,
        table_id: TableId,
        col: &str,
        rule: ColumnRule,
        row_rules: Vec<RowRule>,
    ) -> PolicySpec {
        let mut columns = vec![ColumnPolicy {
            name: col.to_owned(),
            output_name: None,
            rule,
            entity_override: None,
            comment: None,
            fk_override: false,
        }];
        if !row_rules.is_empty() {
            columns.push(ColumnPolicy {
                name: "status".to_owned(),
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            });
        }
        PolicySpec {
            subsetting: None,
            id: "pol-noise-guard".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table_id,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns,
                row_rules,
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        }
    }

    #[test]
    fn lower_env_forbids_noise_on_sensitive_top_level_and_row_overrides() {
        use crate::model::{FiniteF64, NoiseMode};
        let rules = [
            ColumnRule::Noise {
                mode: NoiseMode::Multiplicative,
                scale: FiniteF64::new(1e-20).unwrap(),
                min: None,
                max: None,
                consistent: false,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
            ColumnRule::Noise {
                mode: NoiseMode::Additive,
                scale: FiniteF64::new(0.01).unwrap(),
                min: None,
                max: None,
                consistent: false,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
        ];
        let table_id = TableId::new("dbo", "Patients");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    logical_type: LogicalType::Int64,
                    native_type: NativeType::new("bigint"),
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "status".to_owned(),
                    ordinal: 1,
                    logical_type: LogicalType::Utf8,
                    native_type: NativeType::new("nvarchar"),
                    nullable: false,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(10),
            estimated_bytes: None,
        };

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            let cls = BTreeMap::from([
                ("patient_id".to_owned(), label),
                ("status".to_owned(), ClassificationLabel::Public),
            ]);
            for noise_rule in &rules {
                let top_spec = single_col_noise_spec(
                    EnvironmentTag::LowerEnv,
                    table_id.clone(),
                    "patient_id",
                    noise_rule.clone(),
                    Vec::new(),
                );
                let row_spec = single_col_noise_spec(
                    EnvironmentTag::LowerEnv,
                    table_id.clone(),
                    "patient_id",
                    ColumnRule::Null,
                    vec![RowRule::ConditionalColumn {
                        when: RowPredicate::parse("status = 'VIP'").unwrap(),
                        column: "patient_id".to_owned(),
                        rule: noise_rule.clone(),
                    }],
                );
                for spec in [&top_spec, &row_spec] {
                    assert!(matches!(
                        PolicyCompiler::compile(spec, &meta, &cls),
                        Err(PolicyError::LowerEnvKeepForbidden { label: got, .. }) if got == label
                    ));
                    assert!(matches!(
                        PolicyCompiler::compile_preview(spec, &meta, &cls),
                        Err(PolicyError::LowerEnvKeepForbidden { label: got, .. }) if got == label
                    ));
                }
            }
        }
    }

    #[test]
    fn lower_env_forbids_noise_in_semi_structured_and_regex_masks() {
        use crate::model::{FiniteF64, NoiseMode};
        let small_noise = ColumnRule::Noise {
            mode: NoiseMode::Additive,
            scale: FiniteF64::new(0.01).unwrap(),
            min: None,
            max: None,
            consistent: false,
            key_ref: None,
            preserve_nulls: true,
            consistent_with: None,
        };
        let docs_id = TableId::new("dbo", "Docs");
        let utf8_meta = TableMeta {
            id: docs_id.clone(),
            columns: vec![ColumnMeta {
                name: "payload".to_owned(),
                ordinal: 0,
                logical_type: LogicalType::Utf8,
                native_type: NativeType::new("nvarchar"),
                nullable: true,
                is_primary_key: false,
            }],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let mask_rules = [
            ColumnRule::JsonMask {
                path_rules: vec![PathMaskRule {
                    path: "$.patient.id".to_owned(),
                    rule: Box::new(small_noise.clone()),
                }],
                on_parse_error: ParseErrorFallback::Null,
            },
            ColumnRule::XmlMask {
                path_rules: vec![PathMaskRule {
                    path: "/record/patient/id".to_owned(),
                    rule: Box::new(small_noise.clone()),
                }],
                on_parse_error: ParseErrorFallback::Null,
            },
            ColumnRule::RegexMask {
                regex_rules: vec![RegexMaskRule {
                    pattern: r"ID-([0-9]+)".to_owned(),
                    group_rules: vec![small_noise],
                }],
                replace_all: true,
                on_no_match: NoMatchFallback::Null,
            },
        ];

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            let cls = BTreeMap::from([("payload".to_owned(), label)]);
            for rule in &mask_rules {
                let spec = single_col_noise_spec(
                    EnvironmentTag::LowerEnv,
                    docs_id.clone(),
                    "payload",
                    rule.clone(),
                    Vec::new(),
                );
                assert!(matches!(
                    PolicyCompiler::compile(&spec, &utf8_meta, &cls),
                    Err(PolicyError::LowerEnvKeepForbidden { label: got, .. }) if got == label
                ));
                assert!(matches!(
                    PolicyCompiler::compile_preview(&spec, &utf8_meta, &cls),
                    Err(PolicyError::LowerEnvKeepForbidden { label: got, .. }) if got == label
                ));
            }
        }
    }

    #[test]
    fn noise_remains_allowed_on_non_sensitive_lower_env_and_all_prod_analytics() {
        use crate::model::{FiniteF64, NoiseMode};
        let small_noise = ColumnRule::Noise {
            mode: NoiseMode::Additive,
            scale: FiniteF64::new(0.01).unwrap(),
            min: None,
            max: None,
            consistent: false,
            key_ref: None,
            preserve_nulls: true,
            consistent_with: None,
        };
        let metrics_id = TableId::new("dbo", "Metrics");
        let num_meta = TableMeta {
            id: metrics_id.clone(),
            columns: vec![ColumnMeta {
                name: "val".to_owned(),
                ordinal: 0,
                logical_type: LogicalType::Int64,
                native_type: NativeType::new("bigint"),
                nullable: false,
                is_primary_key: false,
            }],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        for (env, label) in [
            (EnvironmentTag::LowerEnv, ClassificationLabel::PhiQuasi),
            (EnvironmentTag::LowerEnv, ClassificationLabel::Pii),
            (EnvironmentTag::LowerEnv, ClassificationLabel::Confidential),
            (EnvironmentTag::LowerEnv, ClassificationLabel::Public),
            (
                EnvironmentTag::ProdAnalytics,
                ClassificationLabel::PhiDirect,
            ),
            (
                EnvironmentTag::ProdAnalytics,
                ClassificationLabel::FreeTextPossiblePhi,
            ),
            (EnvironmentTag::ProdAnalytics, ClassificationLabel::Secret),
        ] {
            let cls = BTreeMap::from([("val".to_owned(), label)]);
            let spec = single_col_noise_spec(
                env,
                metrics_id.clone(),
                "val",
                small_noise.clone(),
                Vec::new(),
            );
            PolicyCompiler::compile(&spec, &num_meta, &cls)
                .unwrap_or_else(|e| panic!("expected noise allowed for {env:?}/{label:?}: {e}"));
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn consistent_with_compiles_projects_hidden_reference_and_rejects_invalid_configs() {
        use crate::model::{CustomCategoryValue, FakeKind, FiniteF64, NoiseMode};

        let col =
            |ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool| ColumnMeta {
                name: name.to_owned(),
                logical_type,
                native_type: NativeType::new("text"),
                nullable,
                is_primary_key: false,
                ordinal,
            };

        let table = TableId::new("dbo", "invoices");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col(0, "account_id", LogicalType::Int64, true),
                col(1, "billing_amount", LogicalType::Float64, true),
                col(2, "claim_code", LogicalType::Utf8, true),
                col(3, "plan_tier", LogicalType::Utf8, true),
                col(4, "region", LogicalType::Utf8, true),
                col(5, "service_date", LogicalType::Date32, true),
                col(6, "contact_name", LogicalType::Utf8, true),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: Some(100),
            estimated_bytes: None,
        };

        let make_policy = |cols: Vec<ColumnPolicy>| PolicySpec {
            id: "pol-cw".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table.clone(),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: cols,
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        // Valid policy: `account_id` is omitted from output (hidden), yet referenced by `consistent_with`
        // across all 6 supported rules.
        let valid_spec = make_policy(vec![
            ColumnPolicy::new(
                "billing_amount",
                ColumnRule::Noise {
                    mode: NoiseMode::Multiplicative,
                    scale: FiniteF64::new(0.05).unwrap(),
                    min: Some(FiniteF64::new(0.0).unwrap()),
                    max: Some(FiniteF64::new(50_000.0).unwrap()),
                    consistent: true,
                    key_ref: Some("k-noise".to_owned()),
                    consistent_with: Some("account_id".to_owned()),
                    preserve_nulls: true,
                },
            ),
            ColumnPolicy::new(
                "claim_code",
                ColumnRule::CharacterScramble {
                    preserve_case: true,
                    consistent: true,
                    key_ref: Some("k-scramble".to_owned()),
                    consistent_with: Some("account_id".to_owned()),
                },
            ),
            ColumnPolicy::new(
                "plan_tier",
                ColumnRule::CustomCategorical {
                    values: vec![
                        CustomCategoryValue {
                            value: "Gold".to_owned(),
                            weight: Some(60),
                        },
                        CustomCategoryValue {
                            value: "Silver".to_owned(),
                            weight: Some(40),
                        },
                    ],
                    consistent: true,
                    key_ref: Some("k-cat".to_owned()),
                    consistent_with: Some("account_id".to_owned()),
                },
            ),
            ColumnPolicy::new(
                "region",
                ColumnRule::Categorical {
                    consistent: true,
                    key_ref: Some("k-cat".to_owned()),
                    consistent_with: Some("account_id".to_owned()),
                    max_categories: None,
                    partition_by: Vec::new(),
                    max_partitions: None,
                    differential_privacy: false,
                    dp_epsilon: None,
                    dp_min_category_count: None,
                },
            ),
            ColumnPolicy::new(
                "service_date",
                ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 90,
                    entity_type: None,
                    generalize_over_89: false,
                    consistent_with: Some("account_id".to_owned()),
                },
            ),
            ColumnPolicy::new(
                "contact_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                    consistent_with: Some("account_id".to_owned()),
                    email_domain: None,
                },
            ),
        ]);

        let classifications = BTreeMap::from([
            ("billing_amount".to_owned(), ClassificationLabel::PhiQuasi),
            ("claim_code".to_owned(), ClassificationLabel::PhiDirect),
            ("plan_tier".to_owned(), ClassificationLabel::PhiQuasi),
            ("region".to_owned(), ClassificationLabel::PhiQuasi),
            ("service_date".to_owned(), ClassificationLabel::PhiQuasi),
            ("contact_name".to_owned(), ClassificationLabel::PhiDirect),
        ]);

        let tplan = PolicyCompiler::compile(&valid_spec, &meta, &classifications)
            .expect("valid consistent_with policy should compile");
        assert!(
            tplan
                .selection
                .projection
                .columns()
                .iter()
                .any(|c| c == "account_id"),
            "hidden reference column must be projected"
        );
        assert!(
            tplan.hidden_columns.iter().any(|c| c == "account_id"),
            "hidden reference column must remain in hidden_columns"
        );
        let out_schema = tplan.output_schema().expect("output_schema");
        assert!(
            out_schema.index_of("account_id").is_err(),
            "hidden reference column must not appear in output_schema"
        );
        for col_plan in &tplan.output_columns {
            assert_eq!(
                col_plan.consistency_key_column.as_deref(),
                Some("account_id"),
                "column {} should record consistency_key_column",
                col_plan.name
            );
        }

        // Unknown column rejected with PolicyError::UnknownColumn.
        let unknown_spec = make_policy(vec![ColumnPolicy::new(
            "claim_code",
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: true,
                key_ref: Some("k-scramble".to_owned()),
                consistent_with: Some("nonexistent_col".to_owned()),
            },
        )]);
        assert!(matches!(
            PolicyCompiler::compile(&unknown_spec, &meta, &classifications),
            Err(PolicyError::UnknownColumn { ref column, .. }) if column == "nonexistent_col"
        ));

        // Blank consistent_with rejected with PolicyError::InvalidRule.
        let blank_spec = make_policy(vec![ColumnPolicy::new(
            "claim_code",
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: true,
                key_ref: Some("k-scramble".to_owned()),
                consistent_with: Some("   ".to_owned()),
            },
        )]);
        assert!(matches!(
            PolicyCompiler::compile(&blank_spec, &meta, &classifications),
            Err(PolicyError::InvalidRule { .. })
        ));

        // consistent: false with consistent_with rejected with PolicyError::InvalidRule.
        let inconsistent_spec = make_policy(vec![ColumnPolicy::new(
            "billing_amount",
            ColumnRule::Noise {
                mode: NoiseMode::Additive,
                scale: FiniteF64::new(5.0).unwrap(),
                min: None,
                max: None,
                consistent: false,
                key_ref: None,
                consistent_with: Some("account_id".to_owned()),
                preserve_nulls: true,
            },
        )]);
        assert!(matches!(
            PolicyCompiler::compile(&inconsistent_spec, &meta, &classifications),
            Err(PolicyError::InvalidRule { .. })
        ));
    }

    fn compile_typed_rule(
        env: EnvironmentTag,
        label: ClassificationLabel,
        col_name: &str,
        logical_type: LogicalType,
        rule: ColumnRule,
    ) -> Result<CompiledTablePlan> {
        let table = TableId::new("public", "events");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![ColumnMeta {
                ordinal: 0,
                name: col_name.to_owned(),
                native_type: unbak_types::NativeType::new("typed"),
                logical_type,
                nullable: true,
                is_primary_key: false,
            }],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "pol-typed".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                incremental: None,
                table,
                columns: vec![ColumnPolicy::new(col_name, rule)],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([(col_name.to_owned(), label)]);
        PolicyCompiler::compile(&spec, &meta, &cls)
    }

    #[test]
    fn sequential_integer_validation_and_lower_env_guardrails() {
        // Accepts integer columns and permits lower-env on phi.direct, free_text_possible_phi, and secret.
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            for logical_type in [
                LogicalType::Int8,
                LogicalType::Int16,
                LogicalType::Int32,
                LogicalType::Int64,
                LogicalType::UInt8,
            ] {
                let rule = ColumnRule::SequentialInteger {
                    start: 10,
                    step: 2,
                    preserve_nulls: true,
                };
                compile_typed_rule(
                    EnvironmentTag::LowerEnv,
                    label,
                    "seq_col",
                    logical_type,
                    rule,
                )
                .expect("SequentialInteger must be permitted on integer columns in lower-env");
            }
        }

        // Rejects non-integer columns (float, utf8, decimal).
        for logical_type in [
            LogicalType::Float64,
            LogicalType::Utf8,
            LogicalType::Decimal {
                precision: 10,
                scale: 2,
            },
        ] {
            let err = compile_typed_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                "bad_col",
                logical_type,
                ColumnRule::SequentialInteger {
                    start: 0,
                    step: 1,
                    preserve_nulls: true,
                },
            )
            .expect_err("SequentialInteger must reject non-integer columns");
            assert!(matches!(err, PolicyError::InvalidRule { .. }));
        }

        // Rejects non-positive step.
        for bad_step in [0, -1, -10] {
            let err = compile_typed_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                "id",
                LogicalType::Int64,
                ColumnRule::SequentialInteger {
                    start: 0,
                    step: bad_step,
                    preserve_nulls: true,
                },
            )
            .expect_err("SequentialInteger must reject step <= 0");
            assert!(matches!(err, PolicyError::InvalidRule { .. }));
        }

        // Rejects start outside target integer type range (e.g. UInt8 0..=255).
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::Public,
            "tiny_id",
            LogicalType::UInt8,
            ColumnRule::SequentialInteger {
                start: 300,
                step: 1,
                preserve_nulls: true,
            },
        )
        .expect_err("SequentialInteger must reject start exceeding UInt8::MAX");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));
    }

    #[test]
    fn random_boolean_lower_env_and_range_validation() {
        use crate::FiniteF64;

        // Accepts Boolean columns and permits lower-env on sensitive labels.
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            for pct in [0.0, 30.0, 50.0, 100.0] {
                let rule = ColumnRule::RandomBoolean {
                    percent_true: FiniteF64::new(pct).unwrap(),
                    consistent: false,
                    key_ref: None,
                    preserve_nulls: true,
                    consistent_with: None,
                };
                compile_typed_rule(
                    EnvironmentTag::LowerEnv,
                    label,
                    "is_vip",
                    LogicalType::Boolean,
                    rule,
                )
                .expect("RandomBoolean must be permitted on Boolean columns in lower-env");
            }
        }

        // Rejects non-Boolean columns.
        for logical_type in [LogicalType::Utf8, LogicalType::Int64, LogicalType::Float64] {
            let err = compile_typed_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                "bad_col",
                logical_type,
                ColumnRule::RandomBoolean {
                    percent_true: FiniteF64::new(50.0).unwrap(),
                    consistent: false,
                    key_ref: None,
                    preserve_nulls: true,
                    consistent_with: None,
                },
            )
            .expect_err("RandomBoolean must reject non-Boolean columns");
            assert!(matches!(err, PolicyError::InvalidRule { .. }));
        }

        // Rejects out-of-range percent_true.
        for bad_pct in [-0.1, -50.0, 100.1, 200.0] {
            let err = compile_typed_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                "is_vip",
                LogicalType::Boolean,
                ColumnRule::RandomBoolean {
                    percent_true: FiniteF64::new(bad_pct).unwrap(),
                    consistent: false,
                    key_ref: None,
                    preserve_nulls: true,
                    consistent_with: None,
                },
            )
            .expect_err("RandomBoolean must reject out-of-range percent_true");
            assert!(matches!(err, PolicyError::InvalidRule { .. }));
        }
    }

    #[test]
    fn random_boolean_consistency_and_serde_defaults() {
        use crate::FiniteF64;

        // Consistent mode requires key_ref.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "is_vip",
            LogicalType::Boolean,
            ColumnRule::RandomBoolean {
                percent_true: FiniteF64::new(30.0).unwrap(),
                consistent: true,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomBoolean consistent=true without key_ref must fail");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Non-consistent mode rejects key_ref and consistent_with.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "is_vip",
            LogicalType::Boolean,
            ColumnRule::RandomBoolean {
                percent_true: FiniteF64::new(30.0).unwrap(),
                consistent: false,
                key_ref: Some("k1".to_owned()),
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomBoolean consistent=false with key_ref must fail");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "is_vip",
            LogicalType::Boolean,
            ColumnRule::RandomBoolean {
                percent_true: FiniteF64::new(30.0).unwrap(),
                consistent: false,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: Some("patient_id".to_owned()),
            },
        )
        .expect_err("RandomBoolean consistent=false with consistent_with must fail");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Consistent mode with key_ref succeeds and records required_key_refs.
        let plan = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "is_vip",
            LogicalType::Boolean,
            ColumnRule::RandomBoolean {
                percent_true: FiniteF64::new(30.0).unwrap(),
                consistent: true,
                key_ref: Some("k-bool".to_owned()),
                preserve_nulls: false,
                consistent_with: None,
            },
        )
        .expect("RandomBoolean consistent=true with key_ref must succeed");
        assert!(plan.required_key_refs.contains("k-bool"));
        let col_plan = plan
            .output_columns
            .iter()
            .find(|c| c.name == "is_vip")
            .unwrap();
        assert!(!col_plan.nullable);

        // Serde default percent_true == 50.0 and preserve_nulls == true.
        let parsed: ColumnRule =
            serde_json::from_str(r#"{"random_boolean":{}}"#).expect("serde default");
        match parsed {
            ColumnRule::RandomBoolean {
                percent_true,
                consistent,
                key_ref,
                preserve_nulls,
                consistent_with,
            } => {
                assert!((percent_true.get() - 50.0).abs() < f64::EPSILON);
                assert!(!consistent);
                assert!(key_ref.is_none());
                assert!(preserve_nulls);
                assert!(consistent_with.is_none());
            }
            other => panic!("expected RandomBoolean, got {other:?}"),
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn random_number_validation_and_lower_env_guardrails() {
        use crate::FiniteF64;

        // Accepts numeric columns (int, float, decimal) and permits lower-env on sensitive labels.
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            for logical_type in [
                LogicalType::Int8,
                LogicalType::Int16,
                LogicalType::Int32,
                LogicalType::Int64,
                LogicalType::UInt8,
                LogicalType::Float32,
                LogicalType::Float64,
                LogicalType::Decimal {
                    precision: 10,
                    scale: 2,
                },
            ] {
                let rule = ColumnRule::RandomNumber {
                    min: FiniteF64::new(0.0).unwrap(),
                    max: FiniteF64::new(100.0).unwrap(),
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                };
                compile_typed_rule(
                    EnvironmentTag::LowerEnv,
                    label,
                    "num_col",
                    logical_type,
                    rule,
                )
                .expect("RandomNumber must be permitted on numeric columns in lower-env");
            }
        }

        // Rejects non-numeric columns (utf8, date32).
        for logical_type in [LogicalType::Utf8, LogicalType::Date32] {
            let err = compile_typed_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                "bad_col",
                logical_type,
                ColumnRule::RandomNumber {
                    min: FiniteF64::new(0.0).unwrap(),
                    max: FiniteF64::new(10.0).unwrap(),
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            )
            .expect_err("RandomNumber must reject non-numeric columns");
            assert!(matches!(err, PolicyError::InvalidRule { .. }));
        }

        // Rejects min >= max.
        for (min, max) in [(10.0, 10.0), (20.0, 10.0)] {
            let err = compile_typed_rule(
                EnvironmentTag::LowerEnv,
                ClassificationLabel::Public,
                "score",
                LogicalType::Float64,
                ColumnRule::RandomNumber {
                    min: FiniteF64::new(min).unwrap(),
                    max: FiniteF64::new(max).unwrap(),
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            )
            .expect_err("RandomNumber must reject min >= max");
            assert!(matches!(err, PolicyError::InvalidRule { .. }));
        }

        // Rejects bounds exceeding target integer range (UInt8: 0..=255).
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::Public,
            "tiny_val",
            LogicalType::UInt8,
            ColumnRule::RandomNumber {
                min: FiniteF64::new(-1.0).unwrap(),
                max: FiniteF64::new(10.0).unwrap(),
                consistent: false,
                key_ref: None,
                consistent_with: None,
                preserve_nulls: true,
            },
        )
        .expect_err("RandomNumber must reject negative min on UInt8");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Consistent mode requires key_ref.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "score",
            LogicalType::Float64,
            ColumnRule::RandomNumber {
                min: FiniteF64::new(0.0).unwrap(),
                max: FiniteF64::new(100.0).unwrap(),
                consistent: true,
                key_ref: None,
                consistent_with: None,
                preserve_nulls: true,
            },
        )
        .expect_err("RandomNumber with consistent: true must require key_ref");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn random_timestamp_validation_and_lower_env_guardrails() {
        let valid_cases = [
            (LogicalType::Date32, "2024-01-01", "2026-01-01"),
            (LogicalType::Time64Nanosecond, "08:00:00", "17:30:00.500"),
            (
                LogicalType::TimestampMicrosecond,
                "2024-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z",
            ),
            (
                LogicalType::TimestampNanosecond,
                "1965-06-15T12:00:00.000000001Z",
                "2030-01-01T00:00:00Z",
            ),
        ];

        for (ty, start, end) in valid_cases {
            for label in [
                ClassificationLabel::PhiDirect,
                ClassificationLabel::FreeTextPossiblePhi,
                ClassificationLabel::Secret,
            ] {
                let rule = ColumnRule::RandomTimestamp {
                    start_timestamp: start.to_owned(),
                    end_timestamp: end.to_owned(),
                    consistent: false,
                    key_ref: None,
                    preserve_nulls: true,
                    consistent_with: None,
                };
                let plan = compile_typed_rule(
                    EnvironmentTag::LowerEnv,
                    label,
                    "admitted_at",
                    ty.clone(),
                    rule,
                )
                .expect("RandomTimestamp must be permitted on temporal columns in lower-env");
                assert_eq!(plan.output_columns[0].output_type, ty);
            }
        }

        // Consistent mode with key_ref compiles and records required_key_refs.
        let plan = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "admitted_at",
            LogicalType::TimestampMicrosecond,
            ColumnRule::RandomTimestamp {
                start_timestamp: "2024-01-01T00:00:00Z".to_owned(),
                end_timestamp: "2026-01-01T00:00:00Z".to_owned(),
                consistent: true,
                key_ref: Some("tok-key-v1".to_owned()),
                preserve_nulls: false,
                consistent_with: None,
            },
        )
        .expect("RandomTimestamp with consistent: true and key_ref must compile");
        assert!(plan.required_key_refs.contains("tok-key-v1"));
        assert!(!plan.output_columns[0].nullable);

        // Non-temporal column rejected.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::Public,
            "label",
            LogicalType::Utf8,
            ColumnRule::RandomTimestamp {
                start_timestamp: "2024-01-01T00:00:00Z".to_owned(),
                end_timestamp: "2026-01-01T00:00:00Z".to_owned(),
                consistent: false,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomTimestamp must reject non-temporal columns");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Equal bounds rejected.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "admitted_at",
            LogicalType::TimestampMicrosecond,
            ColumnRule::RandomTimestamp {
                start_timestamp: "2024-01-01T00:00:00Z".to_owned(),
                end_timestamp: "2024-01-01T00:00:00Z".to_owned(),
                consistent: false,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomTimestamp must reject start_timestamp == end_timestamp");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Inverted bounds rejected.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "admitted_at",
            LogicalType::Date32,
            ColumnRule::RandomTimestamp {
                start_timestamp: "2026-01-01".to_owned(),
                end_timestamp: "2024-01-01".to_owned(),
                consistent: false,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomTimestamp must reject start_timestamp > end_timestamp");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Invalid ISO literal for column type rejected.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "admitted_date",
            LogicalType::Date32,
            ColumnRule::RandomTimestamp {
                start_timestamp: "2024-01-01T00:00:00Z".to_owned(),
                end_timestamp: "2026-01-01T00:00:00Z".to_owned(),
                consistent: false,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomTimestamp must reject timestamp literal on Date32 column");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Consistent mode requires key_ref.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "admitted_at",
            LogicalType::TimestampMicrosecond,
            ColumnRule::RandomTimestamp {
                start_timestamp: "2024-01-01T00:00:00Z".to_owned(),
                end_timestamp: "2026-01-01T00:00:00Z".to_owned(),
                consistent: true,
                key_ref: None,
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomTimestamp with consistent: true must require key_ref");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));

        // Non-consistent mode forbids key_ref.
        let err = compile_typed_rule(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "admitted_at",
            LogicalType::TimestampMicrosecond,
            ColumnRule::RandomTimestamp {
                start_timestamp: "2024-01-01T00:00:00Z".to_owned(),
                end_timestamp: "2026-01-01T00:00:00Z".to_owned(),
                consistent: false,
                key_ref: Some("tok-key-v1".to_owned()),
                preserve_nulls: true,
                consistent_with: None,
            },
        )
        .expect_err("RandomTimestamp with consistent: false must reject key_ref");
        assert!(matches!(err, PolicyError::InvalidRule { .. }));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn template_dag_ordering_cycles_and_guardrails() {
        let table = TableId::new("dbo", "people");
        let col =
            |ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool| ColumnMeta {
                name: name.to_owned(),
                ordinal,
                logical_type,
                nullable,
                native_type: unbak_types::NativeType::new("varchar"),
                is_primary_key: false,
            };
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col(0, "work_email", LogicalType::Utf8, true),
                col(1, "first_name", LogicalType::Utf8, true),
                col(2, "last_name", LogicalType::Utf8, true),
                col(3, "age", LogicalType::Int32, true),
                col(4, "dropped_col", LogicalType::Utf8, true),
                col(5, "status", LogicalType::Utf8, false),
            ],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let classifications = BTreeMap::from([
            ("work_email".to_owned(), ClassificationLabel::PhiDirect),
            ("first_name".to_owned(), ClassificationLabel::PhiDirect),
            ("last_name".to_owned(), ClassificationLabel::PhiDirect),
            ("age".to_owned(), ClassificationLabel::Public),
            ("dropped_col".to_owned(), ClassificationLabel::PhiDirect),
            ("status".to_owned(), ClassificationLabel::Public),
        ]);
        let make_policy =
            |env: EnvironmentTag, cols: Vec<ColumnPolicy>, row_rules: Vec<RowRule>| PolicySpec {
                subsetting: None,
                virtual_foreign_keys: Vec::new(),
                id: "pol-tpl".to_owned(),
                version: 1,
                state: PolicyState::Approved,
                environment: env,
                tables: vec![TablePolicy {
                    mode: TableMode::DeIdentify,
                    incremental: None,
                    table: table.clone(),
                    columns: cols,
                    row_rules,
                    entity_binding: None,
                    extra_entity_keys: BTreeMap::new(),
                    where_filter: None,
                }],
            };

        // 1. Valid reverse-order DAG + conditional template override.
        let valid = make_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "work_email",
                    ColumnRule::Template {
                        template: "{{ first_name | downcase }}@example.test".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Constant {
                        value: "Alex".to_owned(),
                        preserve_nulls: true,
                    },
                ),
                ColumnPolicy::new(
                    "last_name",
                    ColumnRule::Constant {
                        value: "Rivera".to_owned(),
                        preserve_nulls: true,
                    },
                ),
                ColumnPolicy::new("age", ColumnRule::Keep),
                ColumnPolicy::new("dropped_col", ColumnRule::Drop),
                ColumnPolicy::new("status", ColumnRule::Keep),
            ],
            vec![RowRule::ConditionalColumn {
                when: RowPredicate::parse("status = 'vip'").expect("predicate"),
                column: "work_email".to_owned(),
                rule: ColumnRule::Template {
                    template: "{{ first_name | downcase }}.{{ last_name | downcase }}@vip.test"
                        .to_owned(),
                    preserve_nulls: true,
                    on_null_reference: NullReferenceBehavior::Empty,
                },
            }],
        );
        let plan = PolicyCompiler::compile(&valid, &meta, &classifications).expect("valid DAG");
        let idx_of = |name: &str| {
            plan.output_columns
                .iter()
                .position(|c| c.name == name)
                .unwrap()
        };
        let pos_of = |name: &str| {
            let idx = idx_of(name);
            plan.evaluation_order
                .iter()
                .position(|&v| v == idx)
                .unwrap()
        };
        assert!(pos_of("first_name") < pos_of("work_email"));
        assert!(pos_of("last_name") < pos_of("work_email"));

        // 2. Self-reference rejected.
        let self_ref = make_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "work_email",
                    ColumnRule::Template {
                        template: "{{ work_email | downcase }}".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new("first_name", ColumnRule::Null),
                ColumnPolicy::new("last_name", ColumnRule::Null),
                ColumnPolicy::new("age", ColumnRule::Keep),
                ColumnPolicy::new("dropped_col", ColumnRule::Drop),
                ColumnPolicy::new("status", ColumnRule::Keep),
            ],
            vec![],
        );
        let err = PolicyCompiler::compile(&self_ref, &meta, &classifications).unwrap_err();
        assert!(err.to_string().contains("cannot reference itself"));

        // 3. Multi-column cycle rejected (work_email -> first_name -> work_email).
        let cycle = make_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "work_email",
                    ColumnRule::Template {
                        template: "{{ first_name }}@example.test".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Template {
                        template: "{{ work_email }}".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new("last_name", ColumnRule::Null),
                ColumnPolicy::new("age", ColumnRule::Keep),
                ColumnPolicy::new("dropped_col", ColumnRule::Drop),
                ColumnPolicy::new("status", ColumnRule::Keep),
            ],
            vec![],
        );
        let err = PolicyCompiler::compile(&cycle, &meta, &classifications).unwrap_err();
        assert!(err.to_string().contains("dependency cycle detected"));

        // 4. Dropped sibling rejected.
        let dropped = make_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "work_email",
                    ColumnRule::Template {
                        template: "{{ dropped_col }}@example.test".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new("first_name", ColumnRule::Null),
                ColumnPolicy::new("last_name", ColumnRule::Null),
                ColumnPolicy::new("age", ColumnRule::Keep),
                ColumnPolicy::new("dropped_col", ColumnRule::Drop),
                ColumnPolicy::new("status", ColumnRule::Keep),
            ],
            vec![],
        );
        let err = PolicyCompiler::compile(&dropped, &meta, &classifications).unwrap_err();
        assert!(err.to_string().contains("dropped"));

        // 5. Non-string target column rejected.
        let non_string = make_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new("work_email", ColumnRule::Null),
                ColumnPolicy::new("first_name", ColumnRule::Null),
                ColumnPolicy::new("last_name", ColumnRule::Null),
                ColumnPolicy::new(
                    "age",
                    ColumnRule::Template {
                        template: "{{ status }}".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new("dropped_col", ColumnRule::Drop),
                ColumnPolicy::new("status", ColumnRule::Keep),
            ],
            vec![],
        );
        let err = PolicyCompiler::compile(&non_string, &meta, &classifications).unwrap_err();
        assert!(err.to_string().contains("Utf8"));

        // 6. Unknown sibling column rejected.
        let unknown = make_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "work_email",
                    ColumnRule::Template {
                        template: "{{ missing_col }}@example.test".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new("first_name", ColumnRule::Null),
                ColumnPolicy::new("last_name", ColumnRule::Null),
                ColumnPolicy::new("age", ColumnRule::Keep),
                ColumnPolicy::new("dropped_col", ColumnRule::Drop),
                ColumnPolicy::new("status", ColumnRule::Keep),
            ],
            vec![],
        );
        let err = PolicyCompiler::compile(&unknown, &meta, &classifications).unwrap_err();
        assert!(err.to_string().contains("missing_col"));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn incremental_table_mode_validates_watermark_and_upsert_primary_key() {
        let table_id = TableId::new("dbo", "Claims");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "claim_id".to_owned(),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    native_type: NativeType::new("bigint"),
                    is_primary_key: true,
                    ordinal: 0,
                },
                ColumnMeta {
                    name: "updated_at".to_owned(),
                    logical_type: LogicalType::TimestampMicrosecond,
                    nullable: false,
                    native_type: NativeType::new("datetime2"),
                    is_primary_key: false,
                    ordinal: 1,
                },
                ColumnMeta {
                    name: "notes".to_owned(),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    native_type: NativeType::new("nvarchar"),
                    is_primary_key: false,
                    ordinal: 2,
                },
            ],
            primary_key: vec!["claim_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(100),
            estimated_bytes: None,
        };
        let mut classifications = BTreeMap::new();
        classifications.insert("claim_id".to_owned(), ClassificationLabel::Public);
        classifications.insert("updated_at".to_owned(), ClassificationLabel::Public);
        classifications.insert("notes".to_owned(), ClassificationLabel::Public);

        let build = |mode: TableMode,
                     inc: Option<IncrementalTableConfig>,
                     cols: Vec<ColumnPolicy>| PolicySpec {
            id: "pol-inc".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode,
                incremental: inc,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: cols,
                row_rules: vec![],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let base_cols = vec![
            ColumnPolicy::new("claim_id", ColumnRule::Keep),
            ColumnPolicy::new("updated_at", ColumnRule::Keep),
        ];

        // 1. Valid incremental upsert config compiles and populates metadata.
        let valid = build(
            TableMode::Incremental,
            Some(IncrementalTableConfig {
                replication_method: IncrementalReplicationMethod::Watermark,
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: 300,
                delete_mode: WalDeleteMode::Tombstone,
            }),
            base_cols.clone(),
        );
        let plan = PolicyCompiler::compile(&valid, &meta, &classifications)
            .expect("valid incremental policy must compile");
        assert_eq!(plan.mode, TableMode::Incremental);
        assert_eq!(plan.primary_key, vec!["claim_id".to_owned()]);
        assert_eq!(
            plan.watermark_column_type,
            Some(LogicalType::TimestampMicrosecond)
        );
        assert_eq!(
            plan.incremental.as_ref().map(|c| c.lookback_seconds),
            Some(300)
        );

        // 2. Missing incremental config on Incremental mode fails.
        let missing = build(TableMode::Incremental, None, base_cols.clone());
        assert!(matches!(
            PolicyCompiler::compile(&missing, &meta, &classifications),
            Err(PolicyError::InvalidIncrementalConfig { .. })
        ));

        // 3. Incremental config on DeIdentify mode fails.
        let unexpected = build(
            TableMode::DeIdentify,
            Some(IncrementalTableConfig {
                replication_method: IncrementalReplicationMethod::Watermark,
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: 0,
                delete_mode: WalDeleteMode::Tombstone,
            }),
            base_cols.clone(),
        );
        assert!(matches!(
            PolicyCompiler::compile(&unexpected, &meta, &classifications),
            Err(PolicyError::InvalidIncrementalConfig { .. })
        ));

        // 4. Non-orderable watermark column (Utf8) fails.
        let non_orderable = build(
            TableMode::Incremental,
            Some(IncrementalTableConfig {
                replication_method: IncrementalReplicationMethod::Watermark,
                watermark_column: "notes".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: 0,
                delete_mode: WalDeleteMode::Tombstone,
            }),
            base_cols.clone(),
        );
        assert!(matches!(
            PolicyCompiler::compile(&non_orderable, &meta, &classifications),
            Err(PolicyError::InvalidIncrementalConfig { .. })
        ));

        // 5. Upsert on keyless table fails, while AppendOnly succeeds.
        let mut keyless_meta = meta.clone();
        keyless_meta.primary_key.clear();
        assert!(matches!(
            PolicyCompiler::compile(&valid, &keyless_meta, &classifications),
            Err(PolicyError::InvalidIncrementalConfig { .. })
        ));
        let append_only = build(
            TableMode::Incremental,
            Some(IncrementalTableConfig {
                replication_method: IncrementalReplicationMethod::Watermark,
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::AppendOnly,
                lookback_seconds: 0,
                delete_mode: WalDeleteMode::Tombstone,
            }),
            base_cols.clone(),
        );
        PolicyCompiler::compile(&append_only, &keyless_meta, &classifications)
            .expect("append_only on keyless table must compile");

        // 6. Upsert with dropped primary key column fails.
        let dropped_pk = build(
            TableMode::Incremental,
            Some(IncrementalTableConfig {
                replication_method: IncrementalReplicationMethod::Watermark,
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: 0,
                delete_mode: WalDeleteMode::Tombstone,
            }),
            vec![
                ColumnPolicy::new("claim_id", ColumnRule::Drop),
                ColumnPolicy::new("updated_at", ColumnRule::Keep),
            ],
        );
        assert!(matches!(
            PolicyCompiler::compile(&dropped_pk, &meta, &classifications),
            Err(PolicyError::InvalidIncrementalConfig { .. })
        ));

        // 7. Sensitive classifications (PhiDirect, Pii, Secret, FreeTextPossiblePhi) and
        // unclassified watermark columns are rejected even in ProdAnalytics (ADR 0006/0008).
        let mut prod_valid = valid.clone();
        prod_valid.environment = EnvironmentTag::ProdAnalytics;
        for sensitive in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::Pii,
            ClassificationLabel::Secret,
            ClassificationLabel::FreeTextPossiblePhi,
        ] {
            let mut sensitive_cls = classifications.clone();
            sensitive_cls.insert("updated_at".to_owned(), sensitive);
            assert!(
                matches!(
                    PolicyCompiler::compile(&prod_valid, &meta, &sensitive_cls),
                    Err(PolicyError::InvalidIncrementalConfig { .. })
                ),
                "expected sensitive watermark classification `{sensitive}` to be rejected"
            );
        }

        // Unclassified helper watermark column (not in output_columns) is also rejected.
        let mut missing_wm_cls = classifications.clone();
        missing_wm_cls.remove("updated_at");
        let helper_only_wm = build(
            TableMode::Incremental,
            Some(IncrementalTableConfig {
                replication_method: IncrementalReplicationMethod::Watermark,
                watermark_column: "updated_at".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: 0,
                delete_mode: WalDeleteMode::Tombstone,
            }),
            vec![ColumnPolicy::new("claim_id", ColumnRule::Keep)],
        );
        assert!(matches!(
            PolicyCompiler::compile(&helper_only_wm, &meta, &missing_wm_cls),
            Err(PolicyError::UnclassifiedColumn { ref column, .. }) if column == "updated_at"
        ));
    }

    fn wal_cdc_policy_spec(
        table_id: &TableId,
        write_strategy: IncrementalWriteStrategy,
        delete_mode: WalDeleteMode,
        cols: Vec<ColumnPolicy>,
    ) -> PolicySpec {
        PolicySpec {
            id: "pol-wal".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::Incremental,
                incremental: Some(IncrementalTableConfig {
                    replication_method: IncrementalReplicationMethod::WalCdc,
                    watermark_column: String::new(),
                    write_strategy,
                    lookback_seconds: 0,
                    delete_mode,
                }),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: cols,
                row_rules: vec![],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        }
    }

    #[test]
    fn wal_cdc_compiles_without_watermark_column_and_enforces_pk_for_hard_delete() {
        let table_id = TableId::new("public", "orders");
        // Table with ONLY a Utf8 primary key and a Utf8 payload — NO orderable cursor column!
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "order_code".to_owned(),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    native_type: NativeType::new("text"),
                    is_primary_key: true,
                    ordinal: 0,
                },
                ColumnMeta {
                    name: "status".to_owned(),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    native_type: NativeType::new("text"),
                    is_primary_key: false,
                    ordinal: 1,
                },
            ],
            primary_key: vec!["order_code".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let mut classifications = BTreeMap::new();
        classifications.insert("order_code".to_owned(), ClassificationLabel::Public);
        classifications.insert("status".to_owned(), ClassificationLabel::Public);
        let cols = vec![
            ColumnPolicy::new("order_code", ColumnRule::Keep),
            ColumnPolicy::new("status", ColumnRule::Keep),
        ];

        // Cursorless table compiles cleanly in WAL CDC tombstone + upsert mode.
        let plan = PolicyCompiler::compile(
            &wal_cdc_policy_spec(
                &table_id,
                IncrementalWriteStrategy::Upsert,
                WalDeleteMode::Tombstone,
                cols.clone(),
            ),
            &meta,
            &classifications,
        )
        .expect("cursorless WAL CDC table must compile");
        assert_eq!(plan.watermark_column_type, None);
        assert_eq!(
            plan.incremental.as_ref().map(|c| c.replication_method),
            Some(IncrementalReplicationMethod::WalCdc)
        );
        assert_eq!(
            plan.incremental.as_ref().map(|c| c.delete_mode),
            Some(WalDeleteMode::Tombstone)
        );

        // Hard delete on table with PK compiles.
        PolicyCompiler::compile(
            &wal_cdc_policy_spec(
                &table_id,
                IncrementalWriteStrategy::Upsert,
                WalDeleteMode::HardDelete,
                cols.clone(),
            ),
            &meta,
            &classifications,
        )
        .expect("WAL CDC hard delete with PK must compile");

        // Keyless table with hard_delete fails, while keyless tombstone + append_only compiles.
        let mut keyless = meta.clone();
        keyless.primary_key.clear();
        assert!(matches!(
            PolicyCompiler::compile(
                &wal_cdc_policy_spec(
                    &table_id,
                    IncrementalWriteStrategy::AppendOnly,
                    WalDeleteMode::HardDelete,
                    cols.clone(),
                ),
                &keyless,
                &classifications,
            ),
            Err(PolicyError::InvalidIncrementalConfig { .. })
        ));
        PolicyCompiler::compile(
            &wal_cdc_policy_spec(
                &table_id,
                IncrementalWriteStrategy::AppendOnly,
                WalDeleteMode::Tombstone,
                cols,
            ),
            &keyless,
            &classifications,
        )
        .expect("keyless WAL CDC tombstone + append_only must compile");
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn event_timestamps_compiler_validation_and_guardrails() {
        let table = TableId::new("dbo", "Encounters");
        let col =
            |ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool| ColumnMeta {
                name: name.to_owned(),
                ordinal,
                logical_type,
                nullable,
                native_type: unbak_types::NativeType::new("datetime2"),
                is_primary_key: false,
            };
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col(0, "department", LogicalType::Utf8, false),
                col(1, "patient_ssn", LogicalType::Utf8, false),
                col(2, "admitted_at", LogicalType::TimestampMicrosecond, true),
                col(3, "triage_at", LogicalType::TimestampMicrosecond, true),
                col(4, "discharged_at", LogicalType::Date32, true),
                col(5, "notes", LogicalType::Utf8, true),
            ],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let classifications = BTreeMap::from([
            ("department".to_owned(), ClassificationLabel::Public),
            ("patient_ssn".to_owned(), ClassificationLabel::PhiDirect),
            ("admitted_at".to_owned(), ClassificationLabel::PhiQuasi),
            ("triage_at".to_owned(), ClassificationLabel::PhiQuasi),
            ("discharged_at".to_owned(), ClassificationLabel::PhiQuasi),
            ("notes".to_owned(), ClassificationLabel::Public),
        ]);

        let build = |env: EnvironmentTag, columns: Vec<ColumnPolicy>| PolicySpec {
            id: "encounters-policy".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                table: table.clone(),
                mode: TableMode::DeIdentify,
                incremental: None,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns,
                row_rules: vec![],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        // 1. Valid 3-stage linked sequence with partition_by on public `keep` column in lower-env.
        let valid = build(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new("department", ColumnRule::Keep),
                ColumnPolicy::new(
                    "admitted_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: Some("encounter_flow".to_owned()),
                        sequence_order: Some(1),
                        partition_by: vec!["department".to_owned()],
                        max_partitions: Some(64),
                        consistent: true,
                        key_ref: Some("enc_key".to_owned()),
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
                ColumnPolicy::new(
                    "triage_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: Some("encounter_flow".to_owned()),
                        sequence_order: Some(2),
                        partition_by: vec!["department".to_owned()],
                        max_partitions: Some(64),
                        consistent: true,
                        key_ref: Some("enc_key".to_owned()),
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
                ColumnPolicy::new(
                    "discharged_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: Some("encounter_flow".to_owned()),
                        sequence_order: Some(3),
                        partition_by: vec!["department".to_owned()],
                        max_partitions: Some(64),
                        consistent: true,
                        key_ref: Some("enc_key".to_owned()),
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
            ],
        );
        PolicyCompiler::compile(&valid, &meta, &classifications)
            .expect("valid 3-stage EventTimestamps policy must compile in lower-env");

        // 2. Reject non-temporal column type.
        let non_temporal = build(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "notes",
                ColumnRule::EventTimestamps {
                    sequence_group: None,
                    sequence_order: None,
                    partition_by: vec![],
                    max_partitions: None,
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&non_temporal, &meta, &classifications),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 3. Reject duplicate sequence_order in same sequence_group.
        let dup_order = build(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "admitted_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: Some("flow".to_owned()),
                        sequence_order: Some(1),
                        partition_by: vec![],
                        max_partitions: None,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
                ColumnPolicy::new(
                    "triage_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: Some("flow".to_owned()),
                        sequence_order: Some(1),
                        partition_by: vec![],
                        max_partitions: None,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
            ],
        );
        assert!(matches!(
            PolicyCompiler::compile(&dup_order, &meta, &classifications),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 4. Reject lower-env partition_by on phi.direct column.
        let sensitive_partition = build(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new("patient_ssn", ColumnRule::Drop),
                ColumnPolicy::new(
                    "admitted_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: None,
                        sequence_order: None,
                        partition_by: vec!["patient_ssn".to_owned()],
                        max_partitions: None,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
            ],
        );
        assert!(matches!(
            PolicyCompiler::compile(&sensitive_partition, &meta, &classifications),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 5. Reject consistent: true without key_ref.
        let missing_key = build(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "admitted_at",
                ColumnRule::EventTimestamps {
                    sequence_group: None,
                    sequence_order: None,
                    partition_by: vec![],
                    max_partitions: None,
                    consistent: true,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&missing_key, &meta, &classifications),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 6. Reject EventTimestamps on phi.direct, free_text_possible_phi, and secret in lower-env,
        //    while allowing it on those labels in prod-analytics.
        for sensitive_label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            let mut sensitive_classes = classifications.clone();
            sensitive_classes.insert("discharged_at".to_owned(), sensitive_label);

            let lower_env_policy = build(
                EnvironmentTag::LowerEnv,
                vec![ColumnPolicy::new(
                    "discharged_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: None,
                        sequence_order: None,
                        partition_by: vec![],
                        max_partitions: None,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                )],
            );
            assert!(
                matches!(
                    PolicyCompiler::compile(&lower_env_policy, &meta, &sensitive_classes),
                    Err(PolicyError::LowerEnvKeepForbidden { label, .. }) if label == sensitive_label
                ),
                "expected LowerEnvKeepForbidden for EventTimestamps on {sensitive_label:?} in lower-env"
            );

            let prod_policy = build(
                EnvironmentTag::ProdAnalytics,
                vec![ColumnPolicy::new(
                    "discharged_at",
                    ColumnRule::EventTimestamps {
                        sequence_group: None,
                        sequence_order: None,
                        partition_by: vec![],
                        max_partitions: None,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                )],
            );
            PolicyCompiler::compile(&prod_policy, &meta, &sensitive_classes)
                .expect("EventTimestamps must still be permitted in prod-analytics");
        }
    }

    fn categorical_dp_test_meta() -> TableMeta {
        TableMeta {
            id: TableId::new("dbo", "patients"),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                    ordinal: 0,
                },
                ColumnMeta {
                    name: "diagnosis_category".to_owned(),
                    native_type: NativeType::new("nvarchar"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                    ordinal: 1,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(100),
            estimated_bytes: None,
        }
    }

    fn categorical_dp_test_policy(env: EnvironmentTag, rule: ColumnRule) -> PolicySpec {
        PolicySpec {
            id: "pol-dp".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                table: TableId::new("dbo", "patients"),
                mode: TableMode::default(),
                incremental: None,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new("diagnosis_category", rule),
                ],
                row_rules: Vec::new(),
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        }
    }

    fn categorical_dp_test_rule(
        dp: bool,
        eps: Option<f64>,
        min_count: Option<usize>,
    ) -> ColumnRule {
        ColumnRule::Categorical {
            consistent: false,
            key_ref: None,
            max_categories: None,
            consistent_with: None,
            partition_by: Vec::new(),
            max_partitions: None,
            differential_privacy: dp,
            dp_epsilon: eps.map(|v| crate::FiniteF64::new(v).expect("finite")),
            dp_min_category_count: min_count,
        }
    }

    #[test]
    fn categorical_dp_lower_env_guardrails() {
        let meta = categorical_dp_test_meta();

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
        ] {
            let mut cls = BTreeMap::new();
            cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
            cls.insert("diagnosis_category".to_owned(), label);

            for (eps, min_count) in [(Some(1.0), Some(15)), (Some(2.0), Some(15))] {
                let pol = categorical_dp_test_policy(
                    EnvironmentTag::LowerEnv,
                    categorical_dp_test_rule(true, eps, min_count),
                );
                PolicyCompiler::compile(&pol, &meta, &cls)
                    .expect("safe DP categorical must compile in lower-env");
            }

            for bad_rule in [
                categorical_dp_test_rule(false, None, None),
                categorical_dp_test_rule(true, Some(2.5), Some(15)),
                categorical_dp_test_rule(true, Some(1.0), Some(14)),
            ] {
                let pol = categorical_dp_test_policy(EnvironmentTag::LowerEnv, bad_rule);
                assert!(matches!(
                    PolicyCompiler::compile(&pol, &meta, &cls),
                    Err(PolicyError::LowerEnvKeepForbidden { .. })
                ));
            }
        }

        // Secret columns remain unconditionally blocked in lower-env even with DP enabled.
        let mut secret_cls = BTreeMap::new();
        secret_cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        secret_cls.insert("diagnosis_category".to_owned(), ClassificationLabel::Secret);
        let secret_dp = categorical_dp_test_policy(
            EnvironmentTag::LowerEnv,
            categorical_dp_test_rule(true, Some(1.0), Some(15)),
        );
        assert!(matches!(
            PolicyCompiler::compile(&secret_dp, &meta, &secret_cls),
            Err(PolicyError::LowerEnvKeepForbidden { .. })
        ));
    }

    #[test]
    fn categorical_dp_param_validation() {
        let meta = categorical_dp_test_meta();
        let mut public_cls = BTreeMap::new();
        public_cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        public_cls.insert("diagnosis_category".to_owned(), ClassificationLabel::Public);
        for invalid in [
            categorical_dp_test_rule(false, Some(1.0), None),
            categorical_dp_test_rule(false, None, Some(15)),
            categorical_dp_test_rule(true, Some(0.05), Some(15)),
            categorical_dp_test_rule(true, Some(10.5), Some(15)),
            categorical_dp_test_rule(true, Some(1.0), Some(1)),
            categorical_dp_test_rule(true, Some(1.0), Some(10_001)),
        ] {
            let pol = categorical_dp_test_policy(EnvironmentTag::ProdAnalytics, invalid);
            assert!(matches!(
                PolicyCompiler::compile(&pol, &meta, &public_cls),
                Err(PolicyError::InvalidRule { .. })
            ));
        }
    }

    #[test]
    fn output_name_builder_normalizes_blank_and_source_equal_values() {
        assert_eq!(
            ColumnPolicy::new("PatID", ColumnRule::Keep)
                .with_output_name("   ")
                .output_name,
            None
        );
        assert_eq!(
            ColumnPolicy::new("PatID", ColumnRule::Keep)
                .with_output_name("PatID")
                .output_name,
            None
        );
        assert_eq!(
            ColumnPolicy::new("PatID", ColumnRule::Keep)
                .with_output_name("  patient_id  ")
                .output_name,
            Some("patient_id".to_owned())
        );
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn output_name_alias_compilation_schema_and_primary_key_remapping() {
        let meta = TableMeta {
            id: TableId::new("dbo", "Patients"),
            columns: vec![
                ColumnMeta {
                    name: "PatID".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "PatMRN".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("nvarchar(32)"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "Status".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("nvarchar(16)"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "SSN_Num".to_owned(),
                    ordinal: 3,
                    native_type: NativeType::new("nvarchar(16)"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["PatID".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(10),
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            id: "pol-alias".to_owned(),
            version: 1,
            environment: EnvironmentTag::LowerEnv,
            state: PolicyState::Approved,
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            tables: vec![TablePolicy {
                table: meta.id.clone(),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("PatID", ColumnRule::Keep).with_output_name("patient_id"),
                    ColumnPolicy::new(
                        "PatMRN",
                        ColumnRule::Tokenize {
                            key_ref: "k-mrn".to_owned(),
                            format_preserving: false,
                        },
                    )
                    .with_output_name("patient_mrn"),
                    ColumnPolicy::new("Status", ColumnRule::Keep),
                    ColumnPolicy::new("SSN_Num", ColumnRule::Drop),
                ],
                row_rules: vec![RowRule::ExcludeWhen(
                    RowPredicate::parse("Status = 'archived'").expect("predicate"),
                )],
                entity_binding: Some(EntityBinding {
                    table: meta.id.clone(),
                    primary_entity: EntityType::Patient,
                    key_column: "PatID".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };

        let cls = BTreeMap::from([
            ("PatID".to_owned(), ClassificationLabel::Public),
            ("PatMRN".to_owned(), ClassificationLabel::PhiDirect),
            ("Status".to_owned(), ClassificationLabel::Public),
        ]);

        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        assert_eq!(plan.primary_key, vec!["patient_id".to_owned()]);
        let out_schema = plan.output_schema().expect("output_schema");
        let field_names: Vec<&str> = out_schema
            .fields()
            .iter()
            .map(|f| f.name().as_str())
            .collect();
        assert_eq!(field_names, vec!["patient_id", "patient_mrn", "Status"]);
        assert_eq!(
            out_schema
                .field(0)
                .metadata()
                .get(unbak_types::SOURCE_COLUMN_METADATA_KEY)
                .map(String::as_str),
            Some("PatID")
        );
        assert_eq!(
            out_schema
                .field(1)
                .metadata()
                .get(unbak_types::SOURCE_COLUMN_METADATA_KEY)
                .map(String::as_str),
            Some("PatMRN")
        );
        assert!(
            !out_schema
                .field(2)
                .metadata()
                .contains_key(unbak_types::SOURCE_COLUMN_METADATA_KEY)
        );
        assert_eq!(
            plan.selection.projection.columns(),
            &["PatID", "PatMRN", "Status"]
        );

        // Truncate mode also remaps primary_key to output_name.
        let mut trunc_policy = policy;
        trunc_policy.tables[0].mode = TableMode::Truncate;
        trunc_policy.tables[0].row_rules.clear();
        let trunc_plan = PolicyCompiler::compile(&trunc_policy, &meta, &cls).expect("truncate");
        assert_eq!(trunc_plan.primary_key, vec!["patient_id".to_owned()]);
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn output_name_rejects_duplicates_collisions_and_invalid_identifiers() {
        let meta = TableMeta {
            id: TableId::new("dbo", "Patients"),
            columns: vec![
                ColumnMeta {
                    name: "PatID".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "PatMRN".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("nvarchar(32)"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "LegacyID".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("nvarchar(32)"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["PatID".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let cls = BTreeMap::from([
            ("PatID".to_owned(), ClassificationLabel::Public),
            ("PatMRN".to_owned(), ClassificationLabel::Public),
            ("LegacyID".to_owned(), ClassificationLabel::Public),
        ]);
        let make_policy = |columns: Vec<ColumnPolicy>| PolicySpec {
            id: "pol-dup".to_owned(),
            version: 1,
            environment: EnvironmentTag::ProdAnalytics,
            state: PolicyState::Approved,
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            tables: vec![TablePolicy {
                table: meta.id.clone(),
                mode: TableMode::DeIdentify,
                columns,
                row_rules: Vec::new(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };

        // Two columns renamed to the same output_name -> DuplicateColumn.
        let dup_alias = make_policy(vec![
            ColumnPolicy::new("PatID", ColumnRule::Keep).with_output_name("id"),
            ColumnPolicy::new("PatMRN", ColumnRule::Keep).with_output_name("id"),
        ]);
        assert!(matches!(
            PolicyCompiler::compile(&dup_alias, &meta, &cls),
            Err(PolicyError::DuplicateColumn { ref column, .. }) if column == "id"
        ));

        // Case-insensitive alias collision (PatientID vs patientid) -> DuplicateColumn.
        let case_dup_alias = make_policy(vec![
            ColumnPolicy::new("PatID", ColumnRule::Keep).with_output_name("PatientID"),
            ColumnPolicy::new("PatMRN", ColumnRule::Keep).with_output_name("patientid"),
        ]);
        assert!(matches!(
            PolicyCompiler::compile(&case_dup_alias, &meta, &cls),
            Err(PolicyError::DuplicateColumn { ref column, .. }) if column == "patientid"
        ));

        // Alias colliding case-insensitively with an unrenamed allowed column -> DuplicateColumn.
        let collide_source = make_policy(vec![
            ColumnPolicy::new("PatID", ColumnRule::Keep),
            ColumnPolicy::new("PatMRN", ColumnRule::Keep).with_output_name("patid"),
        ]);
        assert!(matches!(
            PolicyCompiler::compile(&collide_source, &meta, &cls),
            Err(PolicyError::DuplicateColumn { ref column, .. }) if column == "patid"
        ));

        // Blank, invalid, and reserved `_unbak_` prefix identifiers -> InvalidRule.
        for bad in [
            "",
            "   ",
            "1bad",
            "bad-name",
            "bad name",
            "_unbak_run_id",
            "_unbak_extracted_at",
            "_UNBAK_custom",
        ] {
            let mut col = ColumnPolicy::new("PatID", ColumnRule::Keep);
            col.output_name = Some(bad.to_owned());
            let bad_pol = make_policy(vec![col]);
            assert!(
                matches!(
                    PolicyCompiler::compile(&bad_pol, &meta, &cls),
                    Err(PolicyError::InvalidRule { .. })
                ),
                "expected InvalidRule for output_name `{bad}`"
            );
        }

        // Reusing a dropped column's name as another column's output_name is allowed.
        let reuse_dropped = make_policy(vec![
            ColumnPolicy::new("PatID", ColumnRule::Keep).with_output_name("LegacyID"),
            ColumnPolicy::new("LegacyID", ColumnRule::Drop),
        ]);
        let compiled = PolicyCompiler::compile(&reuse_dropped, &meta, &cls)
            .expect("reusing dropped column name must compile");
        assert_eq!(compiled.output_columns.len(), 1);
        assert_eq!(compiled.output_columns[0].output_name, "LegacyID");
    }

    fn geo_test_meta() -> TableMeta {
        TableMeta {
            id: TableId::new("dbo", "patient_visits"),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                    ordinal: 0,
                },
                ColumnMeta {
                    name: "patient_lat".to_owned(),
                    native_type: NativeType::new("float"),
                    logical_type: LogicalType::Float64,
                    nullable: true,
                    is_primary_key: false,
                    ordinal: 1,
                },
                ColumnMeta {
                    name: "patient_lon".to_owned(),
                    native_type: NativeType::new("real"),
                    logical_type: LogicalType::Float32,
                    nullable: false,
                    is_primary_key: false,
                    ordinal: 2,
                },
                ColumnMeta {
                    name: "alt_lat".to_owned(),
                    native_type: NativeType::new("decimal(9,6)"),
                    logical_type: LogicalType::Decimal {
                        precision: 9,
                        scale: 6,
                    },
                    nullable: true,
                    is_primary_key: false,
                    ordinal: 3,
                },
                ColumnMeta {
                    name: "label_text".to_owned(),
                    native_type: NativeType::new("nvarchar"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                    ordinal: 4,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(1_000),
            estimated_bytes: None,
        }
    }

    fn geo_rule(
        role: GeoRole,
        group: &str,
        grid_size_km: f64,
        min_cell_count: usize,
        consistent: bool,
        key_ref: Option<&str>,
    ) -> ColumnRule {
        ColumnRule::Geo {
            role,
            geo_group: group.to_owned(),
            grid_size_km: crate::model::FiniteF64::new(grid_size_km).unwrap(),
            min_cell_count,
            consistent,
            key_ref: key_ref.map(str::to_owned),
            consistent_with: None,
            preserve_nulls: true,
        }
    }

    fn geo_test_policy(
        env: EnvironmentTag,
        columns: Vec<ColumnPolicy>,
        row_rules: Vec<RowRule>,
    ) -> PolicySpec {
        PolicySpec {
            id: "pol-geo".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                table: TableId::new("dbo", "patient_visits"),
                mode: TableMode::default(),
                entity_binding: Some(EntityBinding {
                    table: TableId::new("dbo", "patient_visits"),
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns,
                row_rules,
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn geo_paired_columns_compile_and_unpaired_or_mismatched_fail() {
        let meta = geo_test_meta();
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("patient_lat".to_owned(), ClassificationLabel::PhiDirect);
        cls.insert("patient_lon".to_owned(), ClassificationLabel::PhiDirect);
        cls.insert("alt_lat".to_owned(), ClassificationLabel::PhiDirect);
        cls.insert("label_text".to_owned(), ClassificationLabel::Public);

        // 1. Valid paired Float64 + Float32 in lower-env with min_cell_count=15 and consistent key.
        let valid = geo_test_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "patient_lat",
                    geo_rule(
                        GeoRole::Latitude,
                        "patient_home",
                        4.9,
                        15,
                        true,
                        Some("geo-hmac-v1"),
                    ),
                ),
                ColumnPolicy::new(
                    "patient_lon",
                    geo_rule(
                        GeoRole::Longitude,
                        "patient_home",
                        4.9,
                        15,
                        true,
                        Some("geo-hmac-v1"),
                    ),
                ),
            ],
            vec![],
        );
        let plan = PolicyCompiler::compile(&valid, &meta, &cls)
            .expect("paired Geo policy should compile cleanly");
        assert!(plan.required_key_refs.contains("geo-hmac-v1"));
        // Because patient_lat is nullable and preserve_nulls=true, patient_lon output becomes nullable too.
        let lon_plan = plan
            .output_columns
            .iter()
            .find(|c| c.name == "patient_lon")
            .unwrap();
        assert!(lon_plan.nullable);

        // 2. Unpaired latitude column fails.
        let unpaired = geo_test_policy(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "patient_lat",
                geo_rule(GeoRole::Latitude, "patient_home", 4.9, 15, false, None),
            )],
            vec![],
        );
        assert!(matches!(
            PolicyCompiler::compile(&unpaired, &meta, &cls),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 3. Duplicate role (two latitudes in same geo_group) fails.
        let dup_role = geo_test_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "patient_lat",
                    geo_rule(GeoRole::Latitude, "patient_home", 4.9, 15, false, None),
                ),
                ColumnPolicy::new(
                    "alt_lat",
                    geo_rule(GeoRole::Latitude, "patient_home", 4.9, 15, false, None),
                ),
            ],
            vec![],
        );
        assert!(matches!(
            PolicyCompiler::compile(&dup_role, &meta, &cls),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 4. Mismatched grid_size_km between lat and lon fails.
        let mismatched = geo_test_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "patient_lat",
                    geo_rule(GeoRole::Latitude, "patient_home", 4.9, 15, false, None),
                ),
                ColumnPolicy::new(
                    "patient_lon",
                    geo_rule(GeoRole::Longitude, "patient_home", 10.0, 15, false, None),
                ),
            ],
            vec![],
        );
        assert!(matches!(
            PolicyCompiler::compile(&mismatched, &meta, &cls),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 5. Non-numeric column fails.
        let non_numeric = geo_test_policy(
            EnvironmentTag::ProdAnalytics,
            vec![
                ColumnPolicy::new(
                    "label_text",
                    geo_rule(GeoRole::Latitude, "g1", 4.9, 15, false, None),
                ),
                ColumnPolicy::new(
                    "patient_lon",
                    geo_rule(GeoRole::Longitude, "g1", 4.9, 15, false, None),
                ),
            ],
            vec![],
        );
        assert!(matches!(
            PolicyCompiler::compile(&non_numeric, &meta, &cls),
            Err(PolicyError::InvalidRule { .. })
        ));

        // 6. Conditional row override with Geo fails.
        let cond_geo = geo_test_policy(
            EnvironmentTag::ProdAnalytics,
            vec![
                ColumnPolicy::new("patient_lat", ColumnRule::Keep),
                ColumnPolicy::new("patient_lon", ColumnRule::Keep),
            ],
            vec![RowRule::ConditionalColumn {
                when: RowPredicate::parse("patient_id > 0").unwrap(),
                column: "patient_lat".to_owned(),
                rule: geo_rule(GeoRole::Latitude, "g1", 4.9, 15, false, None),
            }],
        );
        assert!(matches!(
            PolicyCompiler::compile(&cond_geo, &meta, &cls),
            Err(PolicyError::InvalidRule { .. })
        ));
    }

    #[test]
    fn geo_lower_env_guardrails() {
        let meta = geo_test_meta();

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
        ] {
            let mut cls = BTreeMap::new();
            cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
            cls.insert("patient_lat".to_owned(), label);
            cls.insert("patient_lon".to_owned(), label);

            // min_cell_count < 15 rejected on phi.direct / free_text_possible_phi in lower-env.
            let low_density = geo_test_policy(
                EnvironmentTag::LowerEnv,
                vec![
                    ColumnPolicy::new(
                        "patient_lat",
                        geo_rule(GeoRole::Latitude, "g1", 4.9, 14, false, None),
                    ),
                    ColumnPolicy::new(
                        "patient_lon",
                        geo_rule(GeoRole::Longitude, "g1", 4.9, 14, false, None),
                    ),
                ],
                vec![],
            );
            assert!(matches!(
                PolicyCompiler::compile(&low_density, &meta, &cls),
                Err(PolicyError::LowerEnvKeepForbidden { .. })
            ));

            // min_cell_count >= 15 succeeds.
            let safe_density = geo_test_policy(
                EnvironmentTag::LowerEnv,
                vec![
                    ColumnPolicy::new(
                        "patient_lat",
                        geo_rule(GeoRole::Latitude, "g1", 4.9, 15, false, None),
                    ),
                    ColumnPolicy::new(
                        "patient_lon",
                        geo_rule(GeoRole::Longitude, "g1", 4.9, 15, false, None),
                    ),
                ],
                vec![],
            );
            PolicyCompiler::compile(&safe_density, &meta, &cls)
                .expect("min_cell_count >= 15 should compile on PHI in lower-env");
        }

        // Secret column unconditionally forbidden in lower-env even with min_cell_count >= 15.
        let mut secret_cls = BTreeMap::new();
        secret_cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        secret_cls.insert("patient_lat".to_owned(), ClassificationLabel::Secret);
        secret_cls.insert("patient_lon".to_owned(), ClassificationLabel::Secret);
        let secret_pol = geo_test_policy(
            EnvironmentTag::LowerEnv,
            vec![
                ColumnPolicy::new(
                    "patient_lat",
                    geo_rule(GeoRole::Latitude, "g1", 4.9, 25, false, None),
                ),
                ColumnPolicy::new(
                    "patient_lon",
                    geo_rule(GeoRole::Longitude, "g1", 4.9, 25, false, None),
                ),
            ],
            vec![],
        );
        assert!(matches!(
            PolicyCompiler::compile(&secret_pol, &meta, &secret_cls),
            Err(PolicyError::LowerEnvKeepForbidden { .. })
        ));
    }

    fn array_map_test_table() -> TableMeta {
        TableMeta {
            id: TableId::new("public", "contacts"),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int8"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "contact_tags".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text[]"),
                    logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                    nullable: true,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "scalar_name".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(1_000),
            estimated_bytes: None,
        }
    }

    fn array_map_policy(env: EnvironmentTag, columns: Vec<ColumnPolicy>) -> PolicySpec {
        PolicySpec {
            id: "pol-array-map".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                table: TableId::new("public", "contacts"),
                mode: TableMode::default(),
                entity_binding: Some(EntityBinding {
                    table: TableId::new("public", "contacts"),
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns,
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        }
    }

    #[test]
    fn array_map_compiles_valid_element_rules_and_preserves_list_output_type() {
        let meta = array_map_test_table();
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("contact_tags".to_owned(), ClassificationLabel::PhiDirect);
        cls.insert("scalar_name".to_owned(), ClassificationLabel::Public);

        let pol = array_map_policy(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "contact_tags",
                ColumnRule::ArrayMap {
                    element_rule: Box::new(ColumnRule::CharacterScramble {
                        preserve_case: true,
                        consistent: true,
                        key_ref: Some("patient_scramble_key".to_owned()),
                        consistent_with: None,
                    }),
                    preserve_null_elements: true,
                    on_element_error: ParseErrorFallback::Null,
                },
            )],
        );

        let plan = PolicyCompiler::compile(&pol, &meta, &cls).expect("valid array_map compiles");
        let tags_col = plan
            .output_columns
            .iter()
            .find(|c| c.name == "contact_tags")
            .expect("contact_tags output column");
        assert_eq!(
            tags_col.output_type,
            LogicalType::list(LogicalType::Utf8).unwrap()
        );
        assert!(plan.required_key_refs.contains("patient_scramble_key"));
    }

    #[test]
    fn array_map_rejects_nested_array_map_non_list_and_out_of_scope_inner_rules() {
        let meta = array_map_test_table();
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("contact_tags".to_owned(), ClassificationLabel::Public);
        cls.insert("scalar_name".to_owned(), ClassificationLabel::Public);

        // Non-list column rejected.
        let non_list = array_map_policy(
            EnvironmentTag::ProdAnalytics,
            vec![ColumnPolicy::new(
                "scalar_name",
                ColumnRule::ArrayMap {
                    element_rule: Box::new(ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    }),
                    preserve_null_elements: true,
                    on_element_error: ParseErrorFallback::Null,
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&non_list, &meta, &cls),
            Err(PolicyError::InvalidRule { .. })
        ));

        // Nested ArrayMap rejected.
        let nested = array_map_policy(
            EnvironmentTag::ProdAnalytics,
            vec![ColumnPolicy::new(
                "contact_tags",
                ColumnRule::ArrayMap {
                    element_rule: Box::new(ColumnRule::ArrayMap {
                        element_rule: Box::new(ColumnRule::Keep),
                        preserve_null_elements: true,
                        on_element_error: ParseErrorFallback::Null,
                    }),
                    preserve_null_elements: true,
                    on_element_error: ParseErrorFallback::Null,
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&nested, &meta, &cls),
            Err(PolicyError::InvalidRule { .. })
        ));

        // Out-of-scope inner rules rejected.
        let forbidden_rules = vec![
            ColumnRule::Drop,
            ColumnRule::SequentialInteger {
                start: 1,
                step: 1,
                preserve_nulls: true,
            },
            ColumnRule::Template {
                template: "{patient_id}".to_owned(),
                on_null_reference: crate::model::NullReferenceBehavior::Empty,
                preserve_nulls: true,
            },
        ];
        for inner in forbidden_rules {
            let pol = array_map_policy(
                EnvironmentTag::ProdAnalytics,
                vec![ColumnPolicy::new(
                    "contact_tags",
                    ColumnRule::ArrayMap {
                        element_rule: Box::new(inner),
                        preserve_null_elements: true,
                        on_element_error: ParseErrorFallback::Null,
                    },
                )],
            );
            assert!(matches!(
                PolicyCompiler::compile(&pol, &meta, &cls),
                Err(PolicyError::InvalidRule { .. })
            ));
        }
    }

    #[test]
    fn array_map_enforces_lower_env_guardrails_on_element_rule_and_error_fallback() {
        let meta = array_map_test_table();
        let mut phi_cls = BTreeMap::new();
        phi_cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        phi_cls.insert("contact_tags".to_owned(), ClassificationLabel::PhiDirect);
        phi_cls.insert("scalar_name".to_owned(), ClassificationLabel::Public);

        // Inner Keep forbidden on phi.direct in lower-env.
        let keep_inner = array_map_policy(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "contact_tags",
                ColumnRule::ArrayMap {
                    element_rule: Box::new(ColumnRule::Keep),
                    preserve_null_elements: true,
                    on_element_error: ParseErrorFallback::Null,
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&keep_inner, &meta, &phi_cls),
            Err(PolicyError::LowerEnvKeepForbidden { .. })
        ));

        // on_element_error: Keep forbidden on phi.direct in lower-env.
        let keep_fallback = array_map_policy(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "contact_tags",
                ColumnRule::ArrayMap {
                    element_rule: Box::new(ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    }),
                    preserve_null_elements: true,
                    on_element_error: ParseErrorFallback::Keep,
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&keep_fallback, &meta, &phi_cls),
            Err(PolicyError::LowerEnvKeepForbidden { .. })
        ));

        // on_element_error: Redact forbidden on secret in lower-env.
        let mut secret_cls = BTreeMap::new();
        secret_cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        secret_cls.insert("contact_tags".to_owned(), ClassificationLabel::Secret);
        secret_cls.insert("scalar_name".to_owned(), ClassificationLabel::Public);

        let redact_fallback_secret = array_map_policy(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "contact_tags",
                ColumnRule::ArrayMap {
                    element_rule: Box::new(ColumnRule::Null),
                    preserve_null_elements: true,
                    on_element_error: ParseErrorFallback::Redact,
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&redact_fallback_secret, &meta, &secret_cls),
            Err(PolicyError::LowerEnvKeepForbidden { .. })
        ));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn where_filter_projects_hidden_columns_and_combines_with_exclude_when() {
        let meta = sample_table("is_test", "boolean");
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("is_test".to_owned(), ClassificationLabel::Public);

        let make_policy = |mode: TableMode,
                           where_filter: Option<&str>,
                           row_rules: Vec<RowRule>,
                           incremental: Option<IncrementalTableConfig>| {
            PolicySpec {
                id: "pol-wf".to_owned(),
                version: 1,
                state: PolicyState::Approved,
                environment: EnvironmentTag::ProdAnalytics,
                tables: vec![TablePolicy {
                    table: meta.id.clone(),
                    mode,
                    columns: vec![ColumnPolicy::new("patient_id", ColumnRule::Keep)],
                    row_rules,
                    entity_binding: None,
                    extra_entity_keys: BTreeMap::new(),
                    incremental,
                    where_filter: where_filter.map(str::to_owned),
                }],
                subsetting: None,
                virtual_foreign_keys: Vec::new(),
            }
        };

        // 1. Standalone where_filter on DeIdentify projects un-emitted `is_test` as hidden column.
        let p_only = make_policy(
            TableMode::DeIdentify,
            Some("is_test = false AND patient_id > 0"),
            vec![],
            None,
        );
        let plan_only = PolicyCompiler::compile(&p_only, &meta, &cls).expect("compile");
        assert_eq!(
            plan_only.where_filter.as_ref().map(RowPredicate::as_str),
            Some("is_test = false AND patient_id > 0")
        );
        assert_eq!(plan_only.hidden_columns, vec!["is_test".to_owned()]);
        assert_eq!(
            plan_only.selection.row_predicate.as_deref(),
            Some("is_test = false AND patient_id > 0")
        );

        // 2. Combined where_filter + ExcludeWhen wraps where_filter in parens and appends NOT COALESCE.
        let p_both = make_policy(
            TableMode::DeIdentify,
            Some("patient_id > 10 OR patient_id = 1"),
            vec![RowRule::ExcludeWhen(
                RowPredicate::parse("is_test = true").expect("pred"),
            )],
            None,
        );
        let plan_both = PolicyCompiler::compile(&p_both, &meta, &cls).expect("compile both");
        assert_eq!(
            plan_both.selection.row_predicate.as_deref(),
            Some("(patient_id > 10 OR patient_id = 1) AND NOT COALESCE((is_test = true), FALSE)")
        );

        // 3. Allowed on Incremental mode.
        let p_inc = make_policy(
            TableMode::Incremental,
            Some("is_test = false"),
            vec![],
            Some(IncrementalTableConfig {
                replication_method: IncrementalReplicationMethod::Watermark,
                watermark_column: "patient_id".to_owned(),
                write_strategy: IncrementalWriteStrategy::Upsert,
                lookback_seconds: 0,
                delete_mode: WalDeleteMode::Tombstone,
            }),
        );
        let plan_inc = PolicyCompiler::compile(&p_inc, &meta, &cls).expect("compile incremental");
        assert!(plan_inc.where_filter.is_some());

        // 4. Rejected on Truncate and PreserveDestination.
        let p_trunc = make_policy(TableMode::Truncate, Some("is_test = false"), vec![], None);
        assert!(matches!(
            PolicyCompiler::compile(&p_trunc, &meta, &cls),
            Err(PolicyError::InvalidPredicate { .. })
        ));
        let p_preserve = make_policy(
            TableMode::PreserveDestination,
            Some("is_test = false"),
            vec![],
            None,
        );
        assert!(matches!(
            PolicyCompiler::compile(&p_preserve, &meta, &cls),
            Err(PolicyError::InvalidPredicate { .. })
        ));

        // 5. Rejected on unknown column and invalid syntax.
        let p_unknown = make_policy(
            TableMode::DeIdentify,
            Some("nonexistent_col = 'x'"),
            vec![],
            None,
        );
        assert!(matches!(
            PolicyCompiler::compile(&p_unknown, &meta, &cls),
            Err(PolicyError::UnknownColumn { ref column, .. }) if column == "nonexistent_col"
        ));
        let p_syntax = make_policy(
            TableMode::DeIdentify,
            Some("patient_id === 1"),
            vec![],
            None,
        );
        assert!(matches!(
            PolicyCompiler::compile(&p_syntax, &meta, &cls),
            Err(PolicyError::InvalidPredicate { .. })
        ));
    }
}
