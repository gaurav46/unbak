//! Compile-time primary-key generator propagation across physical and virtual foreign keys.
//!
//! Deterministic, key-preserving rules ([`ColumnRule::Tokenize`] and self-keyed consistent
//! [`ColumnRule::CharacterScramble`]) configured on a referenced parent column are propagated
//! transitively to referencing child foreign-key columns across all active
//! [`TableMode::DeIdentify`] tables, regardless of whether percentage subsetting is configured.

use std::collections::{BTreeMap, BTreeSet};

use unbak_core::{TableId, TableMeta};

use crate::error::{PolicyError, Result};
use crate::model::{ColumnRule, TableMode, TablePolicy, VirtualForeignKey};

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
pub const fn is_propagatable_pk_rule(rule: &ColumnRule) -> bool {
    matches!(
        rule,
        ColumnRule::Tokenize { .. }
            | ColumnRule::CharacterScramble {
                consistent: true,
                key_ref: Some(_),
                consistent_with: None,
                ..
            }
    )
}

#[derive(Debug, Clone)]
struct PropagationEdge {
    child_table: TableId,
    parent_table: TableId,
    constraint_name: String,
    is_virtual: bool,
    column_pairs: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
struct EffectiveRuleOrigin {
    source_table: TableId,
    source_column: String,
    rule: ColumnRule,
}

/// Collect active physical and virtual foreign-key edges between active (`DeIdentify`) tables.
fn collect_propagation_edges(
    active_tables: &BTreeSet<TableId>,
    catalog_map: &BTreeMap<TableId, &TableMeta>,
    virtual_foreign_keys: &[&VirtualForeignKey],
    cycle_break_set: &BTreeSet<(&TableId, &str)>,
) -> Vec<PropagationEdge> {
    let mut edges = Vec::new();
    for table_id in active_tables {
        let meta = catalog_map[table_id];
        for fk in &meta.foreign_keys {
            if !active_tables.contains(&fk.referenced_table) {
                continue;
            }
            if cycle_break_set.contains(&(table_id, fk.name.as_str())) {
                continue;
            }
            let column_pairs = fk
                .columns
                .iter()
                .zip(&fk.referenced_columns)
                .map(|(c, p)| (c.clone(), p.clone()))
                .collect();
            edges.push(PropagationEdge {
                child_table: meta.id.clone(),
                parent_table: fk.referenced_table.clone(),
                constraint_name: fk.name.clone(),
                is_virtual: false,
                column_pairs,
            });
        }
    }
    for vfk in virtual_foreign_keys {
        if !active_tables.contains(&vfk.child_table) || !active_tables.contains(&vfk.parent_table) {
            continue;
        }
        if cycle_break_set.contains(&(&vfk.child_table, vfk.name.as_str())) {
            continue;
        }
        let column_pairs = vfk
            .child_columns
            .iter()
            .zip(&vfk.parent_columns)
            .map(|(c, p)| (c.clone(), p.clone()))
            .collect();
        edges.push(PropagationEdge {
            child_table: vfk.child_table.clone(),
            parent_table: vfk.parent_table.clone(),
            constraint_name: vfk.name.clone(),
            is_virtual: true,
            column_pairs,
        });
    }
    edges.sort_by(|a, b| {
        a.child_table
            .cmp(&b.child_table)
            .then_with(|| a.is_virtual.cmp(&b.is_virtual))
            .then_with(|| a.constraint_name.cmp(&b.constraint_name))
            .then_with(|| a.parent_table.cmp(&b.parent_table))
    });
    edges
}

/// Propagate deterministic primary-key generators across all active `DeIdentify` tables.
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
    let active_tables: BTreeSet<TableId> = policy_tables
        .iter()
        .filter(|(_, tp)| tp.mode == TableMode::DeIdentify)
        .map(|(id, _)| id.clone())
        .collect();

    let mut effective_tables: BTreeMap<TableId, TablePolicy> = policy_tables
        .iter()
        .map(|(id, tp)| (id.clone(), (*tp).clone()))
        .collect();

    let edges = collect_propagation_edges(
        &active_tables,
        catalog_map,
        virtual_foreign_keys,
        cycle_break_set,
    );
    if edges.is_empty() {
        return Ok(FkPropagationResult {
            effective_tables,
            inheritance: BTreeMap::new(),
        });
    }

    // Seed known propagatable rules from explicit column policies on active tables.
    let mut active_rules: BTreeMap<(TableId, String), EffectiveRuleOrigin> = BTreeMap::new();
    for table_id in &active_tables {
        let tp = &effective_tables[table_id];
        for col in &tp.columns {
            if is_propagatable_pk_rule(&col.rule) {
                active_rules.insert(
                    (table_id.clone(), col.name.clone()),
                    EffectiveRuleOrigin {
                        source_table: table_id.clone(),
                        source_column: col.name.clone(),
                        rule: col.rule.clone(),
                    },
                );
            }
        }
    }

    let mut inheritance: BTreeMap<(TableId, String), ResolvedFkInheritance> = BTreeMap::new();
    let total_column_pairs: usize = edges.iter().map(|edge| edge.column_pairs.len()).sum();
    let max_iterations = total_column_pairs.saturating_add(2);

    for _ in 0..max_iterations {
        let mut changed = false;
        for edge in &edges {
            for (child_col, parent_col) in &edge.column_pairs {
                let Some(parent_origin) = active_rules
                    .get(&(edge.parent_table.clone(), parent_col.clone()))
                    .cloned()
                else {
                    continue;
                };
                if apply_edge_propagation(
                    edge,
                    child_col,
                    &parent_origin,
                    &mut effective_tables,
                    &mut active_rules,
                    &mut inheritance,
                )? {
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }

    Ok(FkPropagationResult {
        effective_tables,
        inheritance,
    })
}

fn apply_edge_propagation(
    edge: &PropagationEdge,
    child_col: &str,
    parent_origin: &EffectiveRuleOrigin,
    effective_tables: &mut BTreeMap<TableId, TablePolicy>,
    active_rules: &mut BTreeMap<(TableId, String), EffectiveRuleOrigin>,
    inheritance: &mut BTreeMap<(TableId, String), ResolvedFkInheritance>,
) -> Result<bool> {
    let Some(child_table_policy) = effective_tables.get_mut(&edge.child_table) else {
        return Ok(false);
    };
    let Some(child_col_policy) = child_table_policy
        .columns
        .iter_mut()
        .find(|c| c.name == child_col)
    else {
        // Deny-by-default (ADR 0006): never auto-add unlisted columns.
        return Ok(false);
    };

    if matches!(child_col_policy.rule, ColumnRule::Drop) || child_col_policy.fk_override {
        return Ok(false);
    }

    // Avoid recording self-referential inheritance on cyclic (A.id -> B.id -> A.id) or self-FK edges.
    if parent_origin.source_table == edge.child_table && parent_origin.source_column == child_col {
        return Ok(false);
    }

    let child_key = (edge.child_table.clone(), child_col.to_owned());

    // Check diamond FK conflict against a previously propagated rule on this child column.
    if let Some(existing) = inheritance.get(&child_key) {
        if existing.rule != parent_origin.rule {
            return Err(PolicyError::DiamondForeignKeyConflict {
                child_table: edge.child_table.to_string().into_boxed_str(),
                child_column: child_col.into(),
                first_parent_table: existing.source_table.to_string().into_boxed_str(),
                first_parent_column: existing.source_column.clone().into_boxed_str(),
                second_parent_table: parent_origin.source_table.to_string().into_boxed_str(),
                second_parent_column: parent_origin.source_column.clone().into_boxed_str(),
            });
        }
        return Ok(false);
    }

    // Check explicit child rule compatibility.
    if child_col_policy.rule == ColumnRule::Keep {
        child_col_policy.rule = parent_origin.rule.clone();
    } else if child_col_policy.rule != parent_origin.rule {
        return Err(PolicyError::ForeignKeyRuleConflict {
            parent_table: parent_origin.source_table.to_string().into_boxed_str(),
            parent_column: parent_origin.source_column.clone().into_boxed_str(),
            child_table: edge.child_table.to_string().into_boxed_str(),
            child_column: child_col.into(),
            constraint_name: edge.constraint_name.clone().into_boxed_str(),
            reason: format!(
                "child rule `{}` does not match propagated parent rule `{}`",
                rule_kind_label(&child_col_policy.rule),
                rule_kind_label(&parent_origin.rule),
            )
            .into_boxed_str(),
        });
    }

    inheritance.insert(
        child_key.clone(),
        ResolvedFkInheritance {
            source_table: parent_origin.source_table.clone(),
            source_column: parent_origin.source_column.clone(),
            constraint_name: edge.constraint_name.clone(),
            is_virtual: edge.is_virtual,
            rule: parent_origin.rule.clone(),
        },
    );
    active_rules.insert(child_key, parent_origin.clone());
    Ok(true)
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
    }
}
