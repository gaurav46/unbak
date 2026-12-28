//! Primary-key generator propagation across physical and virtual foreign keys.
//!
//! Deterministic, key-preserving rules ([`ColumnRule::Tokenize`] and self-keyed consistent
//! [`ColumnRule::CharacterScramble`]) configured on a referenced parent column are propagated
//! transitively to referencing child foreign-key columns across all active row-emitting tables
//! ([`TableMode::DeIdentify`] and [`TableMode::Incremental`]), regardless of whether percentage
//! subsetting is configured.
//!
//! [`propagate_fk_diagnostics`] is the single shared propagation engine used by both
//! [`crate::PolicyCompiler`] (via `propagate_fk_rules`, which fails fast on the first conflict)
//! and control-plane privacy reporting (which surfaces all inherited, overridden, and conflicting
//! columns without short-circuiting).

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};

use unbak_core::{TableId, TableMeta};

use crate::error::{PolicyError, Result};
use crate::model::{ColumnRule, TableMode, TablePolicy, VirtualForeignKey};

/// Canonical representation of a deterministic, key-preserving column generator eligible for
/// automatic transitive propagation across foreign keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PropagatableGenerator {
    /// Deterministic HMAC-SHA256 tokenization (optionally format-preserving).
    ///
    /// `key_ref` may be `None` for unsaved draft policies that have not yet selected a key.
    Tokenize {
        /// Optional logical key identifier.
        key_ref: Option<String>,
        /// Preserve punctuation/length using digit/letter Feistel FPE when `true`.
        format_preserving: bool,
    },
    /// Self-keyed deterministic character scramble (`consistent = true`, `consistent_with = None`).
    CharacterScramble {
        /// Preserve uppercase/lowercase letter casing when `true`.
        preserve_case: bool,
        /// Logical key identifier.
        key_ref: String,
    },
}

impl PropagatableGenerator {
    /// Construct a canonical [`PropagatableGenerator::Tokenize`] generator, trimming and
    /// normalizing empty key references to `None`.
    #[must_use]
    pub fn tokenize(key_ref: Option<&str>, format_preserving: bool) -> Self {
        let key_ref = key_ref
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Self::Tokenize {
            key_ref,
            format_preserving,
        }
    }

    /// Construct a canonical [`PropagatableGenerator::CharacterScramble`] generator if and only if
    /// it is self-keyed and consistent (`consistent == true`, non-empty `key_ref`, and empty
    /// `consistent_with`).
    #[must_use]
    pub fn character_scramble(
        preserve_case: bool,
        consistent: bool,
        key_ref: Option<&str>,
        consistent_with: Option<&str>,
    ) -> Option<Self> {
        if !consistent {
            return None;
        }
        let key_ref = key_ref.map(str::trim).filter(|s| !s.is_empty())?;
        let has_consistent_with = consistent_with
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if has_consistent_with {
            return None;
        }
        Some(Self::CharacterScramble {
            preserve_case,
            key_ref: key_ref.to_owned(),
        })
    }

    /// Extract a canonical [`PropagatableGenerator`] from a [`ColumnRule`] if eligible.
    #[must_use]
    pub fn from_column_rule(rule: &ColumnRule) -> Option<Self> {
        match rule {
            ColumnRule::Tokenize {
                key_ref,
                format_preserving,
            } => Some(Self::tokenize(Some(key_ref.as_str()), *format_preserving)),
            ColumnRule::CharacterScramble {
                preserve_case,
                consistent,
                key_ref,
                consistent_with,
            } => Self::character_scramble(
                *preserve_case,
                *consistent,
                key_ref.as_deref(),
                consistent_with.as_deref(),
            ),
            _ => None,
        }
    }

    /// Convert this generator back into an executable [`ColumnRule`].
    #[must_use]
    pub fn to_column_rule(&self) -> ColumnRule {
        match self {
            Self::Tokenize {
                key_ref,
                format_preserving,
            } => ColumnRule::Tokenize {
                key_ref: key_ref.clone().unwrap_or_default(),
                format_preserving: *format_preserving,
            },
            Self::CharacterScramble {
                preserve_case,
                key_ref,
            } => ColumnRule::CharacterScramble {
                preserve_case: *preserve_case,
                consistent: true,
                key_ref: Some(key_ref.clone()),
                consistent_with: None,
            },
        }
    }

    /// Logical key identifier configured on this generator, if present.
    #[must_use]
    pub fn key_ref(&self) -> Option<&str> {
        match self {
            Self::Tokenize { key_ref, .. } => key_ref.as_deref(),
            Self::CharacterScramble { key_ref, .. } => Some(key_ref.as_str()),
        }
    }

    /// Snake-case rule label used in conflict diagnostic messages.
    #[must_use]
    pub const fn rule_label(&self) -> &'static str {
        match self {
            Self::Tokenize { .. } => "tokenize",
            Self::CharacterScramble { .. } => "character_scramble",
        }
    }
}

/// Input classification of a column's explicit rule for foreign-key propagation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FkColumnRuleState {
    /// Column passes values through unchanged (`keep`) and may inherit a parent generator.
    Keep,
    /// Column is dropped (`drop`) and excluded from propagation.
    Drop,
    /// Column has an explicit deterministic, key-preserving generator that propagates to children.
    Propagatable(PropagatableGenerator),
    /// Column has another explicit non-propagatable rule.
    Other {
        /// Snake-case rule label used in conflict diagnostics.
        label: String,
    },
}

impl FkColumnRuleState {
    /// Classify a [`ColumnRule`] into its propagation rule state.
    #[must_use]
    pub fn from_column_rule(rule: &ColumnRule) -> Self {
        match rule {
            ColumnRule::Keep => Self::Keep,
            ColumnRule::Drop => Self::Drop,
            other => PropagatableGenerator::from_column_rule(other).map_or_else(
                || Self::Other {
                    label: rule_kind_label(other).to_owned(),
                },
                Self::Propagatable,
            ),
        }
    }
}

/// Column entry supplied to [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationColumn {
    /// Column name within its table.
    pub name: String,
    /// Explicit rule state for propagation.
    pub rule: FkColumnRuleState,
    /// When `true`, explicitly detaches this child column from parent FK propagation.
    pub fk_override: bool,
}

/// Table entry supplied to [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationTable {
    /// Qualified table identifier.
    pub table: TableId,
    /// Table processing mode; only row-emitting tables ([`TableMode::DeIdentify`] and
    /// [`TableMode::Incremental`]) participate in propagation.
    pub mode: TableMode,
    /// Explicitly allow-listed columns on this table (deny-by-default).
    pub columns: Vec<FkPropagationColumn>,
}

/// Directed foreign-key edge from a referencing child table to a referenced parent table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationEdge {
    /// Referencing child table.
    pub child_table: TableId,
    /// Referenced parent table.
    pub parent_table: TableId,
    /// Foreign-key (or virtual foreign-key) constraint name.
    pub constraint_name: String,
    /// `true` for policy-scoped virtual foreign keys; `false` for catalog physical foreign keys.
    pub is_virtual: bool,
    /// Positional `(child_column, parent_column)` pairs.
    pub column_pairs: Vec<(String, String)>,
}

/// Input-neutral policy graph supplied to [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, Default)]
pub struct FkPropagationInput {
    /// All tables configured in the policy (filtered to row-emitting tables via
    /// [`TableMode::emits_source_rows`] internally).
    pub tables: Vec<FkPropagationTable>,
    /// Candidate physical and virtual foreign-key edges (filtered to active tables and minus
    /// `cycle_break_edges` internally).
    pub edges: Vec<FkPropagationEdge>,
    /// Cycle-break `(child_table, constraint_name)` pairs excluded from propagation.
    pub cycle_break_edges: BTreeSet<(TableId, String)>,
}

/// Specific reason a foreign-key propagation conflict was detected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FkPropagationConflict {
    /// Multiple foreign-key paths supplied incompatible generators for the same child column.
    Diamond {
        /// First parent table that supplied a generator.
        first_parent_table: TableId,
        /// First parent column that supplied a generator.
        first_parent_column: String,
        /// Second parent table that supplied a conflicting generator.
        second_parent_table: TableId,
        /// Second parent column that supplied a conflicting generator.
        second_parent_column: String,
    },
    /// An unflagged child column declared an explicit rule incompatible with its parent generator.
    ExplicitRule {
        /// Label of the child column's explicit rule (for example `"null"` or `"tokenize"`).
        child_rule_label: String,
        /// Label of the propagated parent generator (for example `"tokenize"`).
        parent_rule_label: String,
    },
}

/// Diagnostic status for a child column touched by foreign-key propagation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FkPropagationStatus {
    /// Child column inherits the parent's deterministic generator (from `Keep` or an identical
    /// explicit rule).
    Inherited,
    /// Child column explicitly opted out via `fk_override = true`.
    Overridden,
    /// Child column encountered a diamond or explicit child-rule conflict.
    Conflict(FkPropagationConflict),
}

/// Diagnostic outcome recorded for a referencing child column during FK propagation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationOutcome {
    /// Resolution status (`Inherited`, `Overridden`, or `Conflict`).
    pub status: FkPropagationStatus,
    /// Root parent table where the propagated generator originates.
    pub source_table: TableId,
    /// Root parent column where the propagated generator originates.
    pub source_column: String,
    /// Foreign-key (or virtual foreign-key) constraint name along which the rule arrived.
    pub constraint_name: String,
    /// Whether the direct incoming foreign-key edge is a policy-scoped virtual foreign key.
    pub is_virtual: bool,
    /// Deterministic generator from the root parent column.
    pub generator: PropagatableGenerator,
}

/// Complete non-short-circuiting diagnostic output of [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FkPropagationDiagnostics {
    /// Per-column diagnostic outcomes keyed by `(child_table, child_column)`.
    pub outcomes: BTreeMap<(TableId, String), FkPropagationOutcome>,
    /// Keys of conflicting columns in first-detection order.
    pub conflict_order: Vec<(TableId, String)>,
}

/// Resolved foreign-key inheritance provenance recorded for a child column during compilation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedFkInheritance {
    /// Root parent table where the propagated generator originates.
    pub source_table: TableId,
    /// Root parent column where the propagated generator originates.
    pub source_column: String,
    /// Foreign-key constraint (or virtual foreign-key) name along which the rule arrived.
    pub constraint_name: String,
    /// Whether the direct incoming foreign-key edge is a policy-scoped virtual foreign key.
    pub is_virtual: bool,
    /// Effective deterministic rule propagated to the child column.
    pub rule: ColumnRule,
}

/// Output of the multi-table foreign-key propagation pass.
#[derive(Debug, Clone)]
pub(crate) struct FkPropagationResult {
    /// Effective table policies with propagated rules applied to inherited child columns.
    pub effective_tables: BTreeMap<TableId, TablePolicy>,
    /// Resolved inheritance provenance keyed by `(child_table, child_column)`.
    pub inheritance: BTreeMap<(TableId, String), ResolvedFkInheritance>,
}

/// Returns `true` when `rule` is a deterministic, key-preserving generator eligible for
/// automatic propagation from a referenced parent column to referencing child foreign keys.
#[must_use]
pub fn is_propagatable_pk_rule(rule: &ColumnRule) -> bool {
    PropagatableGenerator::from_column_rule(rule).is_some()
}

#[derive(Debug, Clone)]
struct PropagatedOrigin {
    source_table: TableId,
    source_column: String,
    generator: PropagatableGenerator,
}

/// Run the shared fixed-point foreign-key propagation engine without short-circuiting.
///
/// Filters `input.tables` to active row-emitting tables ([`TableMode::emits_source_rows`]),
/// filters `input.edges` to edges between active tables minus `input.cycle_break_edges`, seeds
/// propagatable generators, and iterates to a fixed point bounded by `edges.len().saturating_add(2)`
/// while recording every `Inherited`, `Overridden`, and `Conflict` outcome.
#[must_use]
pub fn propagate_fk_diagnostics(input: &FkPropagationInput) -> FkPropagationDiagnostics {
    let mut active_tables: BTreeMap<TableId, BTreeMap<String, &FkPropagationColumn>> =
        BTreeMap::new();
    for table in &input.tables {
        if !table.mode.emits_source_rows() {
            continue;
        }
        let cols = table.columns.iter().map(|c| (c.name.clone(), c)).collect();
        active_tables.insert(table.table.clone(), cols);
    }

    let active_edges: Vec<&FkPropagationEdge> = input
        .edges
        .iter()
        .filter(|edge| {
            active_tables.contains_key(&edge.child_table)
                && active_tables.contains_key(&edge.parent_table)
                && !input
                    .cycle_break_edges
                    .contains(&(edge.child_table.clone(), edge.constraint_name.clone()))
        })
        .collect();

    if active_edges.is_empty() {
        return FkPropagationDiagnostics::default();
    }

    let mut active_rules: BTreeMap<(TableId, String), PropagatedOrigin> = BTreeMap::new();
    for (table_id, cols) in &active_tables {
        for (col_name, col) in cols {
            if let FkColumnRuleState::Propagatable(generator) = &col.rule {
                active_rules.insert(
                    (table_id.clone(), col_name.clone()),
                    PropagatedOrigin {
                        source_table: table_id.clone(),
                        source_column: col_name.clone(),
                        generator: generator.clone(),
                    },
                );
            }
        }
    }

    let mut diagnostics = FkPropagationDiagnostics::default();
    let mut resolved_gen: BTreeMap<(TableId, String), PropagatableGenerator> = BTreeMap::new();
    let max_iterations = active_edges.len().saturating_add(2);

    for _ in 0..max_iterations {
        let mut changed = false;
        for edge in &active_edges {
            for (child_col, parent_col) in &edge.column_pairs {
                let Some(parent_origin) = active_rules
                    .get(&(edge.parent_table.clone(), parent_col.clone()))
                    .cloned()
                else {
                    continue;
                };
                if apply_diagnostic_edge(
                    edge,
                    child_col,
                    &parent_origin,
                    &active_tables,
                    &mut active_rules,
                    &mut resolved_gen,
                    &mut diagnostics,
                ) {
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }

    diagnostics
}

fn apply_diagnostic_edge(
    edge: &FkPropagationEdge,
    child_col: &str,
    parent_origin: &PropagatedOrigin,
    active_tables: &BTreeMap<TableId, BTreeMap<String, &FkPropagationColumn>>,
    active_rules: &mut BTreeMap<(TableId, String), PropagatedOrigin>,
    resolved_gen: &mut BTreeMap<(TableId, String), PropagatableGenerator>,
    diagnostics: &mut FkPropagationDiagnostics,
) -> bool {
    let Some(child_cols) = active_tables.get(&edge.child_table) else {
        return false;
    };
    let Some(child_col_entry) = child_cols.get(child_col).copied() else {
        // Deny-by-default (ADR 0006): never auto-add unlisted columns.
        return false;
    };
    if matches!(child_col_entry.rule, FkColumnRuleState::Drop) {
        return false;
    }

    let child_key = (edge.child_table.clone(), child_col.to_owned());

    if child_col_entry.fk_override {
        if let Entry::Vacant(entry) = diagnostics.outcomes.entry(child_key) {
            entry.insert(FkPropagationOutcome {
                status: FkPropagationStatus::Overridden,
                source_table: parent_origin.source_table.clone(),
                source_column: parent_origin.source_column.clone(),
                constraint_name: edge.constraint_name.clone(),
                is_virtual: edge.is_virtual,
                generator: parent_origin.generator.clone(),
            });
            return true;
        }
        return false;
    }

    if let Some(prev_gen) = resolved_gen.get(&child_key) {
        if *prev_gen != parent_origin.generator
            && let Some(entry) = diagnostics.outcomes.get_mut(&child_key)
            && !matches!(entry.status, FkPropagationStatus::Conflict(_))
        {
            entry.status = FkPropagationStatus::Conflict(FkPropagationConflict::Diamond {
                first_parent_table: entry.source_table.clone(),
                first_parent_column: entry.source_column.clone(),
                second_parent_table: parent_origin.source_table.clone(),
                second_parent_column: parent_origin.source_column.clone(),
            });
            diagnostics.conflict_order.push(child_key);
            return true;
        }
        return false;
    }

    let status = match &child_col_entry.rule {
        FkColumnRuleState::Keep => FkPropagationStatus::Inherited,
        FkColumnRuleState::Propagatable(child_gen) if *child_gen == parent_origin.generator => {
            FkPropagationStatus::Inherited
        }
        FkColumnRuleState::Propagatable(child_gen) => {
            FkPropagationStatus::Conflict(FkPropagationConflict::ExplicitRule {
                child_rule_label: child_gen.rule_label().to_owned(),
                parent_rule_label: parent_origin.generator.rule_label().to_owned(),
            })
        }
        FkColumnRuleState::Other { label } => {
            FkPropagationStatus::Conflict(FkPropagationConflict::ExplicitRule {
                child_rule_label: label.clone(),
                parent_rule_label: parent_origin.generator.rule_label().to_owned(),
            })
        }
        FkColumnRuleState::Drop => return false,
    };

    if matches!(status, FkPropagationStatus::Inherited) {
        active_rules.insert(child_key.clone(), parent_origin.clone());
    } else {
        diagnostics.conflict_order.push(child_key.clone());
    }
    resolved_gen.insert(child_key.clone(), parent_origin.generator.clone());
    diagnostics.outcomes.insert(
        child_key,
        FkPropagationOutcome {
            status,
            source_table: parent_origin.source_table.clone(),
            source_column: parent_origin.source_column.clone(),
            constraint_name: edge.constraint_name.clone(),
            is_virtual: edge.is_virtual,
            generator: parent_origin.generator.clone(),
        },
    );
    true
}

/// Propagate deterministic primary-key generators across all active row-emitting tables
/// ([`TableMode::DeIdentify`] and [`TableMode::Incremental`]).
///
/// # Errors
/// Returns [`PolicyError::DiamondForeignKeyConflict`] if multiple FK paths supply conflicting
/// generators for the same unflagged child column, or [`PolicyError::ForeignKeyRuleConflict`] if
/// an unflagged child column declares an explicit rule incompatible with its parent generator.
pub(crate) fn propagate_fk_rules(
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    catalog_map: &BTreeMap<TableId, &TableMeta>,
    virtual_foreign_keys: &[&VirtualForeignKey],
    cycle_break_set: &BTreeSet<(&TableId, &str)>,
) -> Result<FkPropagationResult> {
    let tables = policy_tables
        .iter()
        .map(|(table_id, tp)| FkPropagationTable {
            table: table_id.clone(),
            mode: tp.mode,
            columns: tp
                .columns
                .iter()
                .map(|col| FkPropagationColumn {
                    name: col.name.clone(),
                    rule: FkColumnRuleState::from_column_rule(&col.rule),
                    fk_override: col.fk_override,
                })
                .collect(),
        })
        .collect();

    let mut edges = Vec::new();
    for meta in catalog_map.values() {
        for fk in &meta.foreign_keys {
            edges.push(FkPropagationEdge {
                child_table: meta.id.clone(),
                parent_table: fk.referenced_table.clone(),
                constraint_name: fk.name.clone(),
                is_virtual: false,
                column_pairs: fk
                    .columns
                    .iter()
                    .zip(&fk.referenced_columns)
                    .map(|(c, p)| (c.clone(), p.clone()))
                    .collect(),
            });
        }
    }
    for vfk in virtual_foreign_keys {
        edges.push(FkPropagationEdge {
            child_table: vfk.child_table.clone(),
            parent_table: vfk.parent_table.clone(),
            constraint_name: vfk.name.clone(),
            is_virtual: true,
            column_pairs: vfk
                .child_columns
                .iter()
                .zip(&vfk.parent_columns)
                .map(|(c, p)| (c.clone(), p.clone()))
                .collect(),
        });
    }

    let cycle_break_edges = cycle_break_set
        .iter()
        .map(|(table_id, name)| ((*table_id).clone(), (*name).to_owned()))
        .collect();

    let diagnostics = propagate_fk_diagnostics(&FkPropagationInput {
        tables,
        edges,
        cycle_break_edges,
    });

    if let Some(first_key) = diagnostics.conflict_order.first()
        && let Some(outcome) = diagnostics.outcomes.get(first_key)
        && let FkPropagationStatus::Conflict(conflict) = &outcome.status
    {
        return Err(conflict_to_policy_error(
            &first_key.0,
            &first_key.1,
            outcome,
            conflict,
        ));
    }

    let mut effective_tables: BTreeMap<TableId, TablePolicy> = policy_tables
        .iter()
        .map(|(id, tp)| (id.clone(), (*tp).clone()))
        .collect();
    let mut inheritance: BTreeMap<(TableId, String), ResolvedFkInheritance> = BTreeMap::new();

    for ((child_table, child_col), outcome) in diagnostics.outcomes {
        if outcome.status != FkPropagationStatus::Inherited {
            continue;
        }
        let rule = outcome.generator.to_column_rule();
        if let Some(tp) = effective_tables.get_mut(&child_table)
            && let Some(col_policy) = tp.columns.iter_mut().find(|c| c.name == child_col)
            && col_policy.rule == ColumnRule::Keep
        {
            col_policy.rule = rule.clone();
        }
        inheritance.insert(
            (child_table, child_col),
            ResolvedFkInheritance {
                source_table: outcome.source_table,
                source_column: outcome.source_column,
                constraint_name: outcome.constraint_name,
                is_virtual: outcome.is_virtual,
                rule,
            },
        );
    }

    Ok(FkPropagationResult {
        effective_tables,
        inheritance,
    })
}

fn conflict_to_policy_error(
    child_table: &TableId,
    child_column: &str,
    outcome: &FkPropagationOutcome,
    conflict: &FkPropagationConflict,
) -> PolicyError {
    match conflict {
        FkPropagationConflict::Diamond {
            first_parent_table,
            first_parent_column,
            second_parent_table,
            second_parent_column,
        } => PolicyError::DiamondForeignKeyConflict {
            child_table: child_table.to_string().into_boxed_str(),
            child_column: child_column.into(),
            first_parent_table: first_parent_table.to_string().into_boxed_str(),
            first_parent_column: first_parent_column.clone().into_boxed_str(),
            second_parent_table: second_parent_table.to_string().into_boxed_str(),
            second_parent_column: second_parent_column.clone().into_boxed_str(),
        },
        FkPropagationConflict::ExplicitRule {
            child_rule_label,
            parent_rule_label,
        } => PolicyError::ForeignKeyRuleConflict {
            parent_table: outcome.source_table.to_string().into_boxed_str(),
            parent_column: outcome.source_column.clone().into_boxed_str(),
            child_table: child_table.to_string().into_boxed_str(),
            child_column: child_column.into(),
            constraint_name: outcome.constraint_name.clone().into_boxed_str(),
            reason: format!(
                "child rule `{child_rule_label}` does not match propagated parent rule `{parent_rule_label}`",
            )
            .into_boxed_str(),
        },
    }
}

const fn rule_kind_label(rule: &ColumnRule) -> &'static str {
    match rule {
        ColumnRule::Keep => "keep",
        ColumnRule::Drop => "drop",
        ColumnRule::Null => "null",
        ColumnRule::Redact { .. } => "redact",
        ColumnRule::CharacterScramble { .. } => "character_scramble",
        ColumnRule::Tokenize { .. } => "tokenize",
        ColumnRule::Fake { .. } => "fake",
        ColumnRule::DateShift { .. } => "date_shift",
        ColumnRule::Generalize { .. } => "generalize",
        ColumnRule::Cast(_) => "cast",
        ColumnRule::JsonMask { .. } => "json_mask",
        ColumnRule::XmlMask { .. } => "xml_mask",
        ColumnRule::RegexMask { .. } => "regex_mask",
        ColumnRule::Noise { .. } => "noise",
        ColumnRule::Constant { .. } => "constant",
        ColumnRule::Categorical { .. } => "categorical",
        ColumnRule::CustomCategorical { .. } => "custom_categorical",
        ColumnRule::SequentialInteger { .. } => "sequential_integer",
        ColumnRule::RandomNumber { .. } => "random_number",
        ColumnRule::Template { .. } => "template",
        ColumnRule::Algebraic { .. } => "algebraic",
        ColumnRule::CrossTableSum { .. } => "cross_table_sum",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, rule: FkColumnRuleState, fk_override: bool) -> FkPropagationColumn {
        FkPropagationColumn {
            name: name.to_owned(),
            rule,
            fk_override,
        }
    }

    fn edge(
        child_table: &TableId,
        parent_table: &TableId,
        constraint_name: &str,
        is_virtual: bool,
        pairs: &[(&str, &str)],
    ) -> FkPropagationEdge {
        FkPropagationEdge {
            child_table: child_table.clone(),
            parent_table: parent_table.clone(),
            constraint_name: constraint_name.to_owned(),
            is_virtual,
            column_pairs: pairs
                .iter()
                .map(|(c, p)| ((*c).to_owned(), (*p).to_owned()))
                .collect(),
        }
    }

    fn table(
        id: &TableId,
        mode: TableMode,
        columns: Vec<FkPropagationColumn>,
    ) -> FkPropagationTable {
        FkPropagationTable {
            table: id.clone(),
            mode,
            columns,
        }
    }

    fn diagnostic_fixture_tables(
        gen_a: &PropagatableGenerator,
        gen_b: &PropagatableGenerator,
    ) -> Vec<FkPropagationTable> {
        let parent_a = TableId::new("dbo", "parent_a");
        let parent_b = TableId::new("dbo", "parent_b");
        let child = TableId::new("dbo", "child");
        let grandchild = TableId::new("dbo", "grandchild");
        let truncated = TableId::new("dbo", "truncated");

        vec![
            table(
                &parent_a,
                TableMode::DeIdentify,
                vec![col(
                    "id",
                    FkColumnRuleState::Propagatable(gen_a.clone()),
                    false,
                )],
            ),
            table(
                &parent_b,
                TableMode::DeIdentify,
                vec![col(
                    "id",
                    FkColumnRuleState::Propagatable(gen_b.clone()),
                    false,
                )],
            ),
            table(
                &child,
                TableMode::DeIdentify,
                vec![
                    col("inherited_id", FkColumnRuleState::Keep, false),
                    col(
                        "overridden_id",
                        FkColumnRuleState::Other {
                            label: "null".to_owned(),
                        },
                        true,
                    ),
                    col(
                        "explicit_conflict_id",
                        FkColumnRuleState::Other {
                            label: "redact".to_owned(),
                        },
                        false,
                    ),
                    col("diamond_id", FkColumnRuleState::Keep, false),
                    col("dropped_id", FkColumnRuleState::Drop, false),
                    col("broken_cycle_id", FkColumnRuleState::Keep, false),
                ],
            ),
            table(
                &grandchild,
                TableMode::DeIdentify,
                vec![col("gc_inherited_id", FkColumnRuleState::Keep, false)],
            ),
            table(
                &truncated,
                TableMode::Truncate,
                vec![col("parent_a_id", FkColumnRuleState::Keep, false)],
            ),
        ]
    }

    fn diagnostic_fixture_edges() -> Vec<FkPropagationEdge> {
        let parent_a = TableId::new("dbo", "parent_a");
        let parent_b = TableId::new("dbo", "parent_b");
        let child = TableId::new("dbo", "child");
        let grandchild = TableId::new("dbo", "grandchild");
        let truncated = TableId::new("dbo", "truncated");

        vec![
            edge(
                &child,
                &parent_a,
                "fk_child_inherited",
                false,
                &[
                    ("inherited_id", "id"),
                    ("dropped_id", "id"),
                    ("unlisted_id", "id"),
                ],
            ),
            edge(
                &child,
                &parent_a,
                "vfk_child_overridden",
                true,
                &[("overridden_id", "id")],
            ),
            edge(
                &child,
                &parent_a,
                "fk_child_explicit_conflict",
                false,
                &[("explicit_conflict_id", "id")],
            ),
            edge(
                &child,
                &parent_a,
                "fk_diamond_a",
                false,
                &[("diamond_id", "id")],
            ),
            edge(
                &child,
                &parent_b,
                "fk_diamond_b",
                false,
                &[("diamond_id", "id")],
            ),
            edge(
                &child,
                &parent_a,
                "fk_cycle_break",
                false,
                &[("broken_cycle_id", "id")],
            ),
            edge(
                &grandchild,
                &child,
                "fk_grandchild_child",
                false,
                &[("gc_inherited_id", "inherited_id")],
            ),
            edge(
                &truncated,
                &parent_a,
                "fk_truncated_parent",
                false,
                &[("parent_a_id", "id")],
            ),
        ]
    }

    fn diagnostic_fixture_input(
        gen_a: &PropagatableGenerator,
        gen_b: &PropagatableGenerator,
    ) -> FkPropagationInput {
        let child = TableId::new("dbo", "child");
        FkPropagationInput {
            tables: diagnostic_fixture_tables(gen_a, gen_b),
            edges: diagnostic_fixture_edges(),
            cycle_break_edges: BTreeSet::from([(child, "fk_cycle_break".to_owned())]),
        }
    }

    #[test]
    fn diagnostics_collects_all_outcomes_without_short_circuiting() {
        let parent_a = TableId::new("dbo", "parent_a");
        let parent_b = TableId::new("dbo", "parent_b");
        let child = TableId::new("dbo", "child");
        let grandchild = TableId::new("dbo", "grandchild");
        let truncated = TableId::new("dbo", "truncated");

        let gen_a = PropagatableGenerator::tokenize(Some("key_a"), true);
        let gen_b = PropagatableGenerator::character_scramble(false, true, Some("key_b"), None)
            .expect("self-keyed consistent scramble");

        let diag = propagate_fk_diagnostics(&diagnostic_fixture_input(&gen_a, &gen_b));

        let inherited = &diag.outcomes[&(child.clone(), "inherited_id".to_owned())];
        assert_eq!(inherited.status, FkPropagationStatus::Inherited);
        assert_eq!(inherited.source_table, parent_a);
        assert_eq!(inherited.generator, gen_a);

        let transitive = &diag.outcomes[&(grandchild, "gc_inherited_id".to_owned())];
        assert_eq!(transitive.status, FkPropagationStatus::Inherited);
        assert_eq!(transitive.source_table, parent_a);
        assert_eq!(transitive.source_column, "id");
        assert_eq!(transitive.generator, gen_a);

        let overridden = &diag.outcomes[&(child.clone(), "overridden_id".to_owned())];
        assert_eq!(overridden.status, FkPropagationStatus::Overridden);
        assert!(overridden.is_virtual);

        let explicit = &diag.outcomes[&(child.clone(), "explicit_conflict_id".to_owned())];
        assert_eq!(
            explicit.status,
            FkPropagationStatus::Conflict(FkPropagationConflict::ExplicitRule {
                child_rule_label: "redact".to_owned(),
                parent_rule_label: "tokenize".to_owned(),
            })
        );

        let diamond = &diag.outcomes[&(child.clone(), "diamond_id".to_owned())];
        assert_eq!(
            diamond.status,
            FkPropagationStatus::Conflict(FkPropagationConflict::Diamond {
                first_parent_table: parent_a,
                first_parent_column: "id".to_owned(),
                second_parent_table: parent_b,
                second_parent_column: "id".to_owned(),
            })
        );

        assert_eq!(
            diag.conflict_order,
            vec![
                (child.clone(), "explicit_conflict_id".to_owned()),
                (child.clone(), "diamond_id".to_owned()),
            ]
        );

        assert!(
            !diag
                .outcomes
                .contains_key(&(child.clone(), "dropped_id".to_owned()))
        );
        assert!(
            !diag
                .outcomes
                .contains_key(&(child.clone(), "unlisted_id".to_owned()))
        );
        assert!(
            !diag
                .outcomes
                .contains_key(&(child, "broken_cycle_id".to_owned()))
        );
        assert!(
            !diag
                .outcomes
                .contains_key(&(truncated, "parent_a_id".to_owned()))
        );
    }

    #[test]
    fn draft_tokenize_without_key_propagates_and_non_self_keyed_scramble_is_ineligible() {
        let parent = TableId::new("dbo", "parent");
        let child = TableId::new("dbo", "child");

        assert!(
            PropagatableGenerator::character_scramble(true, true, Some("k"), Some("other_col"))
                .is_none()
        );
        assert!(PropagatableGenerator::character_scramble(true, false, Some("k"), None).is_none());
        assert!(PropagatableGenerator::character_scramble(true, true, Some("  "), None).is_none());

        let draft_tok = PropagatableGenerator::tokenize(Some("  "), false);
        assert_eq!(draft_tok.key_ref(), None);

        let input = FkPropagationInput {
            tables: vec![
                FkPropagationTable {
                    table: parent.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col(
                        "id",
                        FkColumnRuleState::Propagatable(draft_tok.clone()),
                        false,
                    )],
                },
                FkPropagationTable {
                    table: child.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col("parent_id", FkColumnRuleState::Keep, false)],
                },
            ],
            edges: vec![FkPropagationEdge {
                child_table: child.clone(),
                parent_table: parent,
                constraint_name: "fk_child_parent".to_owned(),
                is_virtual: false,
                column_pairs: vec![("parent_id".to_owned(), "id".to_owned())],
            }],
            cycle_break_edges: BTreeSet::new(),
        };

        let diag = propagate_fk_diagnostics(&input);
        let outcome = &diag.outcomes[&(child, "parent_id".to_owned())];
        assert_eq!(outcome.status, FkPropagationStatus::Inherited);
        assert_eq!(outcome.generator, draft_tok);
    }

    #[test]
    fn incremental_tables_participate_in_diagnostics_and_non_emitting_modes_remain_excluded() {
        let parent = TableId::new("dbo", "patients");
        let child = TableId::new("dbo", "encounters");
        let preserved = TableId::new("dbo", "audit_archive");
        let generator = PropagatableGenerator::tokenize(Some("patient_key"), true);

        let input = FkPropagationInput {
            tables: vec![
                table(
                    &parent,
                    TableMode::Incremental,
                    vec![col(
                        "patient_id",
                        FkColumnRuleState::Propagatable(generator.clone()),
                        false,
                    )],
                ),
                table(
                    &child,
                    TableMode::Incremental,
                    vec![col("patient_id", FkColumnRuleState::Keep, false)],
                ),
                table(
                    &preserved,
                    TableMode::PreserveDestination,
                    vec![col("patient_id", FkColumnRuleState::Keep, false)],
                ),
            ],
            edges: vec![
                edge(
                    &child,
                    &parent,
                    "fk_encounters_patients",
                    false,
                    &[("patient_id", "patient_id")],
                ),
                edge(
                    &preserved,
                    &parent,
                    "fk_archive_patients",
                    false,
                    &[("patient_id", "patient_id")],
                ),
            ],
            cycle_break_edges: BTreeSet::new(),
        };

        let diag = propagate_fk_diagnostics(&input);
        let outcome = &diag.outcomes[&(child, "patient_id".to_owned())];
        assert_eq!(outcome.status, FkPropagationStatus::Inherited);
        assert_eq!(outcome.source_table, parent);
        assert_eq!(outcome.generator, generator);
        assert!(
            !diag
                .outcomes
                .contains_key(&(preserved, "patient_id".to_owned()))
        );
    }

    #[test]
    fn is_propagatable_pk_rule_matches_from_column_rule_on_whitespace() {
        let blank_key = ColumnRule::CharacterScramble {
            preserve_case: true,
            consistent: true,
            key_ref: Some("   ".to_owned()),
            consistent_with: None,
        };
        assert!(!is_propagatable_pk_rule(&blank_key));
        assert!(PropagatableGenerator::from_column_rule(&blank_key).is_none());

        let blank_consistent_with = ColumnRule::CharacterScramble {
            preserve_case: true,
            consistent: true,
            key_ref: Some("k1".to_owned()),
            consistent_with: Some("   ".to_owned()),
        };
        assert!(is_propagatable_pk_rule(&blank_consistent_with));
        assert!(PropagatableGenerator::from_column_rule(&blank_consistent_with).is_some());
    }
}
