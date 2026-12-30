//! Deterministic parent-child policy inheritance resolution, override patch computation,
//! conflict reporting, and per-column origin classification.

use std::collections::{BTreeMap, BTreeSet};

use crate::models::{
    ClassificationLabel, ColumnAction, PolicyColumnOrigin, PolicyColumnOriginKind,
    PolicyColumnOverride, PolicyColumnRule, PolicyDefinition, PolicyEnvironment,
    PolicyInheritanceConflict, PolicyInheritanceConflictKind, PolicyOverridePatch,
    PolicyRowOverride, PolicySubsettingOverride, PolicyTableOverride, PolicyTableRule, TableMode,
};

type TableKey = (String, String);
type ColumnKey = (String, String, String);

fn table_key(schema: &str, table: &str) -> TableKey {
    (schema.to_ascii_lowercase(), table.to_ascii_lowercase())
}

fn column_key(schema: &str, table: &str, column: &str) -> ColumnKey {
    (
        schema.to_ascii_lowercase(),
        table.to_ascii_lowercase(),
        column.to_ascii_lowercase(),
    )
}

/// Compare two [`PolicyColumnRule`] values for semantic equality, ignoring the parent-only
/// `locked_for_children` directive.
#[must_use]
pub fn column_rules_semantically_equal(a: &PolicyColumnRule, b: &PolicyColumnRule) -> bool {
    a.column.eq_ignore_ascii_case(&b.column)
        && a.output_name == b.output_name
        && a.classification == b.classification
        && a.action == b.action
        && a.entity_type == b.entity_type
        && a.key_name == b.key_name
        && a.transform_params == b.transform_params
        && a.preset_id == b.preset_id
        && a.comment == b.comment
        && a.fk_override == b.fk_override
}

fn strip_parent_lock(mut rule: PolicyColumnRule) -> PolicyColumnRule {
    rule.locked_for_children = false;
    rule
}

/// Compute the minimal structured [`PolicyOverridePatch`] that transforms `parent_def` into
/// `child_def`, collecting any [`PolicyInheritanceConflictKind::LockedByParent`] violations
/// instead of discarding valid non-conflicting overrides.
#[must_use]
pub fn compute_override_patch_lenient(
    parent_def: &PolicyDefinition,
    child_def: &PolicyDefinition,
) -> (PolicyOverridePatch, Vec<PolicyInheritanceConflict>) {
    let mut conflicts = Vec::new();
    let mut table_overrides = Vec::new();
    let mut column_overrides = Vec::new();
    let mut row_overrides = Vec::new();

    let parent_tables: BTreeMap<TableKey, &PolicyTableRule> = parent_def
        .tables
        .iter()
        .map(|t| (table_key(&t.schema_name, &t.table_name), t))
        .collect();
    let child_tables: BTreeMap<TableKey, &PolicyTableRule> = child_def
        .tables
        .iter()
        .map(|t| (table_key(&t.schema_name, &t.table_name), t))
        .collect();

    // Check every parent table against child.
    for (tk, p_table) in &parent_tables {
        let locked_cols: Vec<&PolicyColumnRule> = p_table
            .columns
            .iter()
            .filter(|c| c.locked_for_children)
            .collect();
        let locked_col_names: BTreeSet<String> = locked_cols
            .iter()
            .map(|c| c.column.to_ascii_lowercase())
            .collect();

        match child_tables.get(tk) {
            None => {
                // Table removed in child: forbidden if any column in the table is parent-locked.
                if !locked_cols.is_empty() {
                    for locked in locked_cols {
                        conflicts.push(PolicyInheritanceConflict {
                            kind: PolicyInheritanceConflictKind::LockedByParent,
                            schema_name: Some(p_table.schema_name.clone()),
                            table_name: Some(p_table.table_name.clone()),
                            column: Some(locked.column.clone()),
                            message: format!(
                                "Cannot exclude table {}.{} because column `{}` is locked by the parent policy.",
                                p_table.schema_name, p_table.table_name, locked.column
                            ),
                        });
                    }
                } else {
                    table_overrides.push(PolicyTableOverride {
                        schema_name: p_table.schema_name.clone(),
                        table_name: p_table.table_name.clone(),
                        excluded: true,
                        mode: None,
                        incremental: None,
                        entity_type: None,
                        entity_key_column: None,
                    });
                }
            }
            Some(c_table) => {
                let raw_mode_diff = (c_table.mode != p_table.mode).then_some(c_table.mode);
                let mode_diff = if raw_mode_diff.is_some() && !locked_cols.is_empty() {
                    for locked in &locked_cols {
                        conflicts.push(PolicyInheritanceConflict {
                            kind: PolicyInheritanceConflictKind::LockedByParent,
                            schema_name: Some(p_table.schema_name.clone()),
                            table_name: Some(p_table.table_name.clone()),
                            column: Some(locked.column.clone()),
                            message: format!(
                                "Cannot change table mode on {}.{} because column `{}` is locked by the parent policy.",
                                p_table.schema_name, p_table.table_name, locked.column
                            ),
                        });
                    }
                    None
                } else {
                    raw_mode_diff
                };
                let inc_diff = (c_table.incremental != p_table.incremental)
                    .then(|| c_table.incremental.clone());
                let entity_type_diff = (c_table.entity_type != p_table.entity_type)
                    .then(|| c_table.entity_type.clone());
                let entity_key_diff = (c_table.entity_key_column != p_table.entity_key_column)
                    .then(|| c_table.entity_key_column.clone());
                if mode_diff.is_some()
                    || inc_diff.is_some()
                    || entity_type_diff.is_some()
                    || entity_key_diff.is_some()
                {
                    table_overrides.push(PolicyTableOverride {
                        schema_name: p_table.schema_name.clone(),
                        table_name: p_table.table_name.clone(),
                        excluded: false,
                        mode: mode_diff,
                        incremental: inc_diff,
                        entity_type: entity_type_diff,
                        entity_key_column: entity_key_diff,
                    });
                }

                let parent_cols: BTreeMap<String, &PolicyColumnRule> = p_table
                    .columns
                    .iter()
                    .map(|c| (c.column.to_ascii_lowercase(), c))
                    .collect();
                let child_cols: BTreeMap<String, &PolicyColumnRule> = c_table
                    .columns
                    .iter()
                    .map(|c| (c.column.to_ascii_lowercase(), c))
                    .collect();

                for (ck, p_col) in &parent_cols {
                    match child_cols.get(ck) {
                        None => {
                            if p_col.locked_for_children {
                                conflicts.push(PolicyInheritanceConflict {
                                    kind: PolicyInheritanceConflictKind::LockedByParent,
                                    schema_name: Some(p_table.schema_name.clone()),
                                    table_name: Some(p_table.table_name.clone()),
                                    column: Some(p_col.column.clone()),
                                    message: format!(
                                        "Column {}.{}.{} is locked by the parent policy and cannot be removed.",
                                        p_table.schema_name, p_table.table_name, p_col.column
                                    ),
                                });
                            } else {
                                column_overrides.push(PolicyColumnOverride {
                                    schema_name: p_table.schema_name.clone(),
                                    table_name: p_table.table_name.clone(),
                                    column: p_col.column.clone(),
                                    rule: None,
                                });
                            }
                        }
                        Some(c_col) => {
                            if !column_rules_semantically_equal(p_col, c_col) {
                                if p_col.locked_for_children {
                                    conflicts.push(PolicyInheritanceConflict {
                                        kind: PolicyInheritanceConflictKind::LockedByParent,
                                        schema_name: Some(p_table.schema_name.clone()),
                                        table_name: Some(p_table.table_name.clone()),
                                        column: Some(p_col.column.clone()),
                                        message: format!(
                                            "Column {}.{}.{} is locked by the parent policy and cannot be overridden.",
                                            p_table.schema_name, p_table.table_name, p_col.column
                                        ),
                                    });
                                } else {
                                    column_overrides.push(PolicyColumnOverride {
                                        schema_name: p_table.schema_name.clone(),
                                        table_name: p_table.table_name.clone(),
                                        column: c_col.column.clone(),
                                        rule: Some(strip_parent_lock((*c_col).clone())),
                                    });
                                }
                            }
                        }
                    }
                }

                // Child-only columns added on a parent table.
                for (ck, c_col) in &child_cols {
                    if !parent_cols.contains_key(ck) {
                        column_overrides.push(PolicyColumnOverride {
                            schema_name: p_table.schema_name.clone(),
                            table_name: p_table.table_name.clone(),
                            column: c_col.column.clone(),
                            rule: Some(strip_parent_lock((*c_col).clone())),
                        });
                    }
                }

                if c_table.rows != p_table.rows {
                    let mut cleaned_rows = Vec::with_capacity(c_table.rows.len());
                    for row_rule in &c_table.rows {
                        if p_table.rows.contains(row_rule) {
                            cleaned_rows.push(row_rule.clone());
                            continue;
                        }
                        let mut cleaned_rule = row_rule.clone();
                        let locked_keys: Vec<String> = cleaned_rule
                            .column_overrides
                            .keys()
                            .filter(|col_name| {
                                locked_col_names.contains(&col_name.to_ascii_lowercase())
                            })
                            .cloned()
                            .collect();
                        for col_name in locked_keys {
                            cleaned_rule.column_overrides.remove(&col_name);
                            conflicts.push(PolicyInheritanceConflict {
                                kind: PolicyInheritanceConflictKind::LockedByParent,
                                schema_name: Some(p_table.schema_name.clone()),
                                table_name: Some(p_table.table_name.clone()),
                                column: Some(col_name.clone()),
                                message: format!(
                                    "Row override on {}.{}.{} is forbidden because the column is locked by the parent policy.",
                                    p_table.schema_name, p_table.table_name, col_name
                                ),
                            });
                        }
                        if cleaned_rule.exclude_when.is_some()
                            || !cleaned_rule.column_overrides.is_empty()
                        {
                            cleaned_rows.push(cleaned_rule);
                        }
                    }
                    // Also reject dropping or altering any parent row rule that governs a locked column.
                    for p_row in &p_table.rows {
                        let parent_locked_keys: Vec<String> = p_row
                            .column_overrides
                            .keys()
                            .filter(|col_name| {
                                locked_col_names.contains(&col_name.to_ascii_lowercase())
                            })
                            .cloned()
                            .collect();
                        if !parent_locked_keys.is_empty() && !c_table.rows.contains(p_row) {
                            for col_name in parent_locked_keys {
                                conflicts.push(PolicyInheritanceConflict {
                                    kind: PolicyInheritanceConflictKind::LockedByParent,
                                    schema_name: Some(p_table.schema_name.clone()),
                                    table_name: Some(p_table.table_name.clone()),
                                    column: Some(col_name.clone()),
                                    message: format!(
                                        "Cannot modify or remove parent row rule affecting locked column {}.{}.{}.",
                                        p_table.schema_name, p_table.table_name, col_name
                                    ),
                                });
                            }
                            if !cleaned_rows.contains(p_row) {
                                cleaned_rows.push(p_row.clone());
                            }
                        }
                    }
                    if cleaned_rows != p_table.rows {
                        row_overrides.push(PolicyRowOverride {
                            schema_name: p_table.schema_name.clone(),
                            table_name: p_table.table_name.clone(),
                            rows: cleaned_rows,
                        });
                    }
                }
            }
        }
    }

    // Child-only tables not present in parent.
    for (tk, c_table) in &child_tables {
        if !parent_tables.contains_key(tk) {
            table_overrides.push(PolicyTableOverride {
                schema_name: c_table.schema_name.clone(),
                table_name: c_table.table_name.clone(),
                excluded: false,
                mode: Some(c_table.mode),
                incremental: Some(c_table.incremental.clone()),
                entity_type: Some(c_table.entity_type.clone()),
                entity_key_column: Some(c_table.entity_key_column.clone()),
            });
            for c_col in &c_table.columns {
                column_overrides.push(PolicyColumnOverride {
                    schema_name: c_table.schema_name.clone(),
                    table_name: c_table.table_name.clone(),
                    column: c_col.column.clone(),
                    rule: Some(strip_parent_lock(c_col.clone())),
                });
            }
            if !c_table.rows.is_empty() {
                row_overrides.push(PolicyRowOverride {
                    schema_name: c_table.schema_name.clone(),
                    table_name: c_table.table_name.clone(),
                    rows: c_table.rows.clone(),
                });
            }
        }
    }

    let subsetting_override = if child_def.subsetting != parent_def.subsetting {
        Some(PolicySubsettingOverride {
            config: child_def.subsetting.clone(),
        })
    } else {
        None
    };

    let virtual_foreign_keys_override =
        if child_def.virtual_foreign_keys != parent_def.virtual_foreign_keys {
            Some(child_def.virtual_foreign_keys.clone())
        } else {
            None
        };

    (
        PolicyOverridePatch {
            table_overrides,
            column_overrides,
            row_overrides,
            subsetting_override,
            virtual_foreign_keys_override,
        },
        conflicts,
    )
}

/// Compute the minimal structured [`PolicyOverridePatch`] that transforms `parent_def` into
/// `child_def`, rejecting any attempt to modify or remove a parent-locked column rule.
pub fn compute_override_patch(
    parent_def: &PolicyDefinition,
    child_def: &PolicyDefinition,
) -> std::result::Result<PolicyOverridePatch, Vec<PolicyInheritanceConflict>> {
    let (patch, conflicts) = compute_override_patch_lenient(parent_def, child_def);
    if !conflicts.is_empty() {
        return Err(conflicts);
    }
    Ok(patch)
}

/// Output of resolving a child policy definition against a target approved parent version.
#[derive(Debug, Clone)]
pub struct ResolvedChildMerge {
    /// Effective merged policy definition.
    pub definition: PolicyDefinition,
    /// Cleaned override patch after stripping invalid/locked overrides.
    pub cleaned_patch: PolicyOverridePatch,
    /// Count of newly added parent column rules compared to `previous_parent_def`.
    pub added_parent_rules: usize,
    /// Count of modified parent column rules compared to `previous_parent_def`.
    pub updated_parent_rules: usize,
    /// Count of preserved child overrides (columns, tables, rows, subsetting, VFKs).
    pub kept_overrides: usize,
    /// Conflicts and review notices generated during resolution.
    pub conflicts: Vec<PolicyInheritanceConflict>,
}

/// Deterministically layer `patch` onto `target_parent_def`, optionally comparing against
/// `previous_parent_def` to compute added/updated parent rule counts and parent-vs-child conflicts.
#[must_use]
pub fn resolve_child_definition(
    target_parent_def: &PolicyDefinition,
    patch: &PolicyOverridePatch,
    previous_parent_def: Option<&PolicyDefinition>,
    child_environment: PolicyEnvironment,
) -> ResolvedChildMerge {
    let mut conflicts = Vec::new();
    let mut kept_table_overrides = Vec::new();
    let mut kept_column_overrides = Vec::new();
    let mut kept_row_overrides = Vec::new();
    let mut kept_overrides = 0usize;

    let prev_parent_cols: BTreeMap<ColumnKey, &PolicyColumnRule> = previous_parent_def
        .map(|def| {
            def.tables
                .iter()
                .flat_map(|t| {
                    t.columns
                        .iter()
                        .map(move |c| (column_key(&t.schema_name, &t.table_name, &c.column), c))
                })
                .collect()
        })
        .unwrap_or_default();

    let prev_parent_tables: BTreeSet<TableKey> = previous_parent_def
        .map(|def| {
            def.tables
                .iter()
                .map(|t| table_key(&t.schema_name, &t.table_name))
                .collect()
        })
        .unwrap_or_default();

    let table_override_map: BTreeMap<TableKey, &PolicyTableOverride> = patch
        .table_overrides
        .iter()
        .map(|t| (table_key(&t.schema_name, &t.table_name), t))
        .collect();
    let col_override_map: BTreeMap<ColumnKey, &PolicyColumnOverride> = patch
        .column_overrides
        .iter()
        .map(|c| (column_key(&c.schema_name, &c.table_name, &c.column), c))
        .collect();
    let row_override_map: BTreeMap<TableKey, &PolicyRowOverride> = patch
        .row_overrides
        .iter()
        .map(|r| (table_key(&r.schema_name, &r.table_name), r))
        .collect();

    let mut target_parent_table_keys = BTreeSet::new();
    let mut target_parent_col_keys = BTreeSet::new();
    let mut added_parent_rules = 0usize;
    let mut updated_parent_rules = 0usize;

    let mut resolved_tables = Vec::new();

    for p_table in &target_parent_def.tables {
        let tk = table_key(&p_table.schema_name, &p_table.table_name);
        target_parent_table_keys.insert(tk.clone());

        let t_ov = table_override_map.get(&tk).copied();
        let has_locked_col = p_table.columns.iter().any(|c| c.locked_for_children);

        if let Some(ov) = t_ov
            && ov.excluded
        {
            if has_locked_col {
                for locked in p_table.columns.iter().filter(|c| c.locked_for_children) {
                    conflicts.push(PolicyInheritanceConflict {
                        kind: PolicyInheritanceConflictKind::LockedByParent,
                        schema_name: Some(p_table.schema_name.clone()),
                        table_name: Some(p_table.table_name.clone()),
                        column: Some(locked.column.clone()),
                        message: format!(
                            "Parent locked {}.{}.{}; table exclusion override was reverted.",
                            p_table.schema_name, p_table.table_name, locked.column
                        ),
                    });
                }
            } else {
                kept_table_overrides.push(ov.clone());
                kept_overrides += 1;
                continue;
            }
        }

        let mut merged_table = p_table.clone();
        if let Some(ov) = t_ov
            && !ov.excluded
        {
            let mut cleaned_ov = ov.clone();
            if let Some(mode) = ov.mode {
                if mode != p_table.mode && has_locked_col {
                    for locked in p_table.columns.iter().filter(|c| c.locked_for_children) {
                        conflicts.push(PolicyInheritanceConflict {
                            kind: PolicyInheritanceConflictKind::LockedByParent,
                            schema_name: Some(p_table.schema_name.clone()),
                            table_name: Some(p_table.table_name.clone()),
                            column: Some(locked.column.clone()),
                            message: format!(
                                "Parent locked {}.{}.{}; table mode override was reverted.",
                                p_table.schema_name, p_table.table_name, locked.column
                            ),
                        });
                    }
                    cleaned_ov.mode = None;
                } else {
                    merged_table.mode = mode;
                }
            }
            if let Some(ref inc) = ov.incremental {
                merged_table.incremental = inc.clone();
            }
            if let Some(ref et) = ov.entity_type {
                merged_table.entity_type = et.clone();
            }
            if let Some(ref ek) = ov.entity_key_column {
                merged_table.entity_key_column = ek.clone();
            }
            if cleaned_ov.mode.is_some()
                || cleaned_ov.incremental.is_some()
                || cleaned_ov.entity_type.is_some()
                || cleaned_ov.entity_key_column.is_some()
            {
                kept_table_overrides.push(cleaned_ov);
                kept_overrides += 1;
            }
        }

        let mut merged_columns = Vec::new();
        for p_col in &p_table.columns {
            let ck = column_key(&p_table.schema_name, &p_table.table_name, &p_col.column);
            target_parent_col_keys.insert(ck.clone());

            let prev_col = prev_parent_cols.get(&ck).copied();
            let is_new_in_parent = previous_parent_def.is_some() && prev_col.is_none();
            let is_updated_in_parent =
                prev_col.is_some_and(|prev| !column_rules_semantically_equal(prev, p_col));
            if is_new_in_parent {
                added_parent_rules += 1;
            } else if is_updated_in_parent {
                updated_parent_rules += 1;
            }

            if let Some(c_ov) = col_override_map.get(&ck).copied() {
                if p_col.locked_for_children {
                    // Parent lock wins unconditionally.
                    conflicts.push(PolicyInheritanceConflict {
                        kind: PolicyInheritanceConflictKind::LockedByParent,
                        schema_name: Some(p_table.schema_name.clone()),
                        table_name: Some(p_table.table_name.clone()),
                        column: Some(p_col.column.clone()),
                        message: format!(
                            "Parent locked {}.{}.{}; child override was replaced with mandatory parent rule.",
                            p_table.schema_name, p_table.table_name, p_col.column
                        ),
                    });
                    merged_columns.push(strip_parent_lock(p_col.clone()));
                } else {
                    if is_updated_in_parent {
                        conflicts.push(PolicyInheritanceConflict {
                            kind: PolicyInheritanceConflictKind::ParentModifiedOverriddenColumn,
                            schema_name: Some(p_table.schema_name.clone()),
                            table_name: Some(p_table.table_name.clone()),
                            column: Some(p_col.column.clone()),
                            message: format!(
                                "Parent updated {}.{}.{}, but your local child override was kept; review before submitting.",
                                p_table.schema_name, p_table.table_name, p_col.column
                            ),
                        });
                    }
                    kept_column_overrides.push(c_ov.clone());
                    kept_overrides += 1;
                    if let Some(ref child_rule) = c_ov.rule {
                        merged_columns.push(strip_parent_lock(child_rule.clone()));
                    }
                }
            } else {
                let mut inherited_rule = strip_parent_lock(p_col.clone());
                // If newly inherited into lower-env and parent rule is unsafe (e.g. `keep` on direct PHI/secret),
                // auto-harden non-locked column so staged draft respects lower-env guardrails and flag for review.
                if child_environment == PolicyEnvironment::LowerEnv
                    && !p_col.locked_for_children
                    && let Some(safe_action) = lower_env_fallback_action(&inherited_rule)
                {
                    inherited_rule.action = safe_action;
                    inherited_rule.transform_params = None;
                    inherited_rule.key_name = None;
                    conflicts.push(PolicyInheritanceConflict {
                        kind: PolicyInheritanceConflictKind::LowerEnvGuardrailAdjusted,
                        schema_name: Some(p_table.schema_name.clone()),
                        table_name: Some(p_table.table_name.clone()),
                        column: Some(p_col.column.clone()),
                        message: format!(
                            "Inherited column {}.{}.{} was tightened to `{}` to satisfy lower-env guardrails.",
                            p_table.schema_name,
                            p_table.table_name,
                            p_col.column,
                            action_label(safe_action)
                        ),
                    });
                }
                merged_columns.push(inherited_rule);
            }
        }

        // Append child-only columns on this parent table in deterministic order.
        for c_ov in &patch.column_overrides {
            let ck = column_key(&c_ov.schema_name, &c_ov.table_name, &c_ov.column);
            if table_key(&c_ov.schema_name, &c_ov.table_name) == tk
                && !target_parent_col_keys.contains(&ck)
            {
                if prev_parent_cols.contains_key(&ck) {
                    conflicts.push(PolicyInheritanceConflict {
                        kind: PolicyInheritanceConflictKind::ParentRemovedColumn,
                        schema_name: Some(c_ov.schema_name.clone()),
                        table_name: Some(c_ov.table_name.clone()),
                        column: Some(c_ov.column.clone()),
                        message: format!(
                            "Parent removed column {}.{}.{}; child override was dropped.",
                            c_ov.schema_name, c_ov.table_name, c_ov.column
                        ),
                    });
                } else if let Some(ref child_rule) = c_ov.rule {
                    kept_column_overrides.push(c_ov.clone());
                    kept_overrides += 1;
                    merged_columns.push(strip_parent_lock(child_rule.clone()));
                }
            }
        }

        merged_table.columns = merged_columns;

        if let Some(r_ov) = row_override_map.get(&tk).copied() {
            let locked_col_names: BTreeSet<String> = p_table
                .columns
                .iter()
                .filter(|c| c.locked_for_children)
                .map(|c| c.column.to_ascii_lowercase())
                .collect();
            if locked_col_names.is_empty() {
                merged_table.rows = r_ov.rows.clone();
                kept_row_overrides.push(r_ov.clone());
                kept_overrides += 1;
            } else {
                let mut cleaned_rows = Vec::with_capacity(r_ov.rows.len());
                for row_rule in &r_ov.rows {
                    if p_table.rows.contains(row_rule) {
                        cleaned_rows.push(row_rule.clone());
                        continue;
                    }
                    let mut cleaned_rule = row_rule.clone();
                    let locked_keys: Vec<String> = cleaned_rule
                        .column_overrides
                        .keys()
                        .filter(|col_name| {
                            locked_col_names.contains(&col_name.to_ascii_lowercase())
                        })
                        .cloned()
                        .collect();
                    for col_name in locked_keys {
                        cleaned_rule.column_overrides.remove(&col_name);
                        conflicts.push(PolicyInheritanceConflict {
                            kind: PolicyInheritanceConflictKind::LockedByParent,
                            schema_name: Some(p_table.schema_name.clone()),
                            table_name: Some(p_table.table_name.clone()),
                            column: Some(col_name.clone()),
                            message: format!(
                                "Parent locked {}.{}.{}; row override on locked column was stripped.",
                                p_table.schema_name, p_table.table_name, col_name
                            ),
                        });
                    }
                    if cleaned_rule.exclude_when.is_some()
                        || !cleaned_rule.column_overrides.is_empty()
                    {
                        cleaned_rows.push(cleaned_rule);
                    }
                }
                for p_row in &p_table.rows {
                    let parent_locked_keys: Vec<String> = p_row
                        .column_overrides
                        .keys()
                        .filter(|col_name| {
                            locked_col_names.contains(&col_name.to_ascii_lowercase())
                        })
                        .cloned()
                        .collect();
                    if !parent_locked_keys.is_empty() && !r_ov.rows.contains(p_row) {
                        for col_name in parent_locked_keys {
                            conflicts.push(PolicyInheritanceConflict {
                                kind: PolicyInheritanceConflictKind::LockedByParent,
                                schema_name: Some(p_table.schema_name.clone()),
                                table_name: Some(p_table.table_name.clone()),
                                column: Some(col_name.clone()),
                                message: format!(
                                    "Parent locked {}.{}.{}; parent row rule was restored.",
                                    p_table.schema_name, p_table.table_name, col_name
                                ),
                            });
                        }
                        if !cleaned_rows.contains(p_row) {
                            cleaned_rows.push(p_row.clone());
                        }
                    }
                }
                if cleaned_rows != p_table.rows {
                    merged_table.rows = cleaned_rows.clone();
                    kept_row_overrides.push(PolicyRowOverride {
                        schema_name: r_ov.schema_name.clone(),
                        table_name: r_ov.table_name.clone(),
                        rows: cleaned_rows,
                    });
                    kept_overrides += 1;
                } else {
                    merged_table.rows = p_table.rows.clone();
                }
            }
        }

        resolved_tables.push(merged_table);
    }

    // Handle child-only tables (or tables removed by parent).
    for t_ov in &patch.table_overrides {
        let tk = table_key(&t_ov.schema_name, &t_ov.table_name);
        if target_parent_table_keys.contains(&tk) {
            continue;
        }
        if prev_parent_tables.contains(&tk) {
            conflicts.push(PolicyInheritanceConflict {
                kind: PolicyInheritanceConflictKind::ParentRemovedTable,
                schema_name: Some(t_ov.schema_name.clone()),
                table_name: Some(t_ov.table_name.clone()),
                column: None,
                message: format!(
                    "Parent removed table {}.{}; child table override was dropped.",
                    t_ov.schema_name, t_ov.table_name
                ),
            });
            continue;
        }
        if t_ov.excluded {
            continue;
        }
        let child_cols: Vec<PolicyColumnRule> = patch
            .column_overrides
            .iter()
            .filter(|c| table_key(&c.schema_name, &c.table_name) == tk)
            .filter_map(|c| {
                c.rule.as_ref().map(|r| {
                    kept_column_overrides.push(c.clone());
                    kept_overrides += 1;
                    strip_parent_lock(r.clone())
                })
            })
            .collect();
        let child_rows = row_override_map
            .get(&tk)
            .map(|r| {
                kept_row_overrides.push((*r).clone());
                kept_overrides += 1;
                r.rows.clone()
            })
            .unwrap_or_default();
        kept_table_overrides.push(t_ov.clone());
        kept_overrides += 1;
        resolved_tables.push(PolicyTableRule {
            schema_name: t_ov.schema_name.clone(),
            table_name: t_ov.table_name.clone(),
            mode: t_ov.mode.unwrap_or(TableMode::DeIdentify),
            incremental: t_ov.incremental.clone().flatten(),
            entity_type: t_ov.entity_type.clone().flatten(),
            entity_key_column: t_ov.entity_key_column.clone().flatten(),
            columns: child_cols,
            rows: child_rows,
        });
    }

    let (subsetting, kept_subsetting_override) = match &patch.subsetting_override {
        Some(ov) => {
            kept_overrides += 1;
            (ov.config.clone(), Some(ov.clone()))
        }
        None => (target_parent_def.subsetting.clone(), None),
    };

    let (virtual_foreign_keys, kept_vfk_override) = match &patch.virtual_foreign_keys_override {
        Some(vfks) => {
            kept_overrides += 1;
            (vfks.clone(), Some(vfks.clone()))
        }
        None => (target_parent_def.virtual_foreign_keys.clone(), None),
    };

    ResolvedChildMerge {
        definition: PolicyDefinition {
            tables: resolved_tables,
            subsetting,
            virtual_foreign_keys,
        },
        cleaned_patch: PolicyOverridePatch {
            table_overrides: kept_table_overrides,
            column_overrides: kept_column_overrides,
            row_overrides: kept_row_overrides,
            subsetting_override: kept_subsetting_override,
            virtual_foreign_keys_override: kept_vfk_override,
        },
        added_parent_rules,
        updated_parent_rules,
        kept_overrides,
        conflicts,
    }
}

fn lower_env_fallback_action(rule: &PolicyColumnRule) -> Option<ColumnAction> {
    let label = rule.classification?;
    let unsafe_for_phi = matches!(
        rule.action,
        ColumnAction::Keep
            | ColumnAction::Cast
            | ColumnAction::Generalize
            | ColumnAction::Noise
            | ColumnAction::FindAndReplace
            | ColumnAction::EventTimestamps
    );
    match label {
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi
            if unsafe_for_phi =>
        {
            Some(ColumnAction::Redact)
        }
        ClassificationLabel::Secret
            if unsafe_for_phi
                || matches!(
                    rule.action,
                    ColumnAction::Redact | ColumnAction::Categorical | ColumnAction::Continuous
                ) =>
        {
            Some(ColumnAction::Null)
        }
        _ => None,
    }
}

const fn action_label(action: ColumnAction) -> &'static str {
    match action {
        ColumnAction::Redact => "redact",
        ColumnAction::Null => "null",
        _ => "masked",
    }
}

/// Compute per-column rule origin metadata comparing a child definition against its referenced
/// parent definition (and optionally an earlier parent version to highlight newly inherited rules).
#[must_use]
pub fn compute_column_origins(
    parent_def: &PolicyDefinition,
    child_def: &PolicyDefinition,
    previous_parent_def: Option<&PolicyDefinition>,
    inherited_parent_version: Option<u32>,
) -> Vec<PolicyColumnOrigin> {
    let parent_cols: BTreeMap<ColumnKey, &PolicyColumnRule> = parent_def
        .tables
        .iter()
        .flat_map(|t| {
            t.columns
                .iter()
                .map(move |c| (column_key(&t.schema_name, &t.table_name, &c.column), c))
        })
        .collect();
    let prev_parent_cols: BTreeSet<ColumnKey> = previous_parent_def
        .map(|def| {
            def.tables
                .iter()
                .flat_map(|t| {
                    t.columns
                        .iter()
                        .map(move |c| column_key(&t.schema_name, &t.table_name, &c.column))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut origins = Vec::new();
    for c_table in &child_def.tables {
        for c_col in &c_table.columns {
            let ck = column_key(&c_table.schema_name, &c_table.table_name, &c_col.column);
            match parent_cols.get(&ck).copied() {
                Some(p_col) => {
                    let (origin, introduced_in) = if p_col.locked_for_children {
                        (PolicyColumnOriginKind::LockedByParent, None)
                    } else if !column_rules_semantically_equal(p_col, c_col) {
                        (PolicyColumnOriginKind::Overridden, None)
                    } else if previous_parent_def.is_some() && !prev_parent_cols.contains(&ck) {
                        (
                            PolicyColumnOriginKind::InheritedNew,
                            inherited_parent_version,
                        )
                    } else {
                        (PolicyColumnOriginKind::Inherited, None)
                    };
                    origins.push(PolicyColumnOrigin {
                        schema_name: c_table.schema_name.clone(),
                        table_name: c_table.table_name.clone(),
                        column: c_col.column.clone(),
                        origin,
                        parent_rule: Some(p_col.clone()),
                        introduced_in_parent_version: introduced_in,
                    });
                }
                None => {
                    origins.push(PolicyColumnOrigin {
                        schema_name: c_table.schema_name.clone(),
                        table_name: c_table.table_name.clone(),
                        column: c_col.column.clone(),
                        origin: PolicyColumnOriginKind::ChildOnly,
                        parent_rule: None,
                        introduced_in_parent_version: None,
                    });
                }
            }
        }
    }
    origins
}

/// Count new and updated parent column rules between `from_parent_def` and `to_parent_def`.
#[must_use]
pub fn count_parent_rule_deltas(
    from_parent_def: &PolicyDefinition,
    to_parent_def: &PolicyDefinition,
) -> (usize, usize) {
    let from_cols: BTreeMap<ColumnKey, &PolicyColumnRule> = from_parent_def
        .tables
        .iter()
        .flat_map(|t| {
            t.columns
                .iter()
                .map(move |c| (column_key(&t.schema_name, &t.table_name, &c.column), c))
        })
        .collect();

    let mut added = 0usize;
    let mut updated = 0usize;
    for t in &to_parent_def.tables {
        for c in &t.columns {
            let ck = column_key(&t.schema_name, &t.table_name, &c.column);
            match from_cols.get(&ck) {
                None => added += 1,
                Some(prev) if !column_rules_semantically_equal(prev, c) => updated += 1,
                Some(_) => {}
            }
        }
    }
    (added, updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{PolicyColumnRule, PolicyDefinition, PolicyTableRule};

    fn col(name: &str, action: ColumnAction, locked: bool) -> PolicyColumnRule {
        PolicyColumnRule {
            column: name.to_owned(),
            output_name: None,
            classification: None,
            action,
            entity_type: None,
            key_name: None,
            transform_params: None,
            preset_id: None,
            comment: None,
            fk_override: false,
            locked_for_children: locked,
        }
    }

    fn base_def(cols: Vec<PolicyColumnRule>) -> PolicyDefinition {
        PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "public".to_owned(),
                table_name: "customers".to_owned(),
                mode: TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: cols,
                rows: vec![],
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        }
    }

    #[test]
    fn compute_patch_rejects_locked_column_override() {
        let parent = base_def(vec![
            col("customer_id", ColumnAction::Keep, false),
            col("ssn", ColumnAction::Redact, true),
        ]);
        let child = base_def(vec![
            col("customer_id", ColumnAction::Keep, false),
            col("ssn", ColumnAction::Keep, false),
        ]);
        let err = compute_override_patch(&parent, &child).expect_err("must reject locked override");
        assert_eq!(err.len(), 1);
        assert_eq!(err[0].kind, PolicyInheritanceConflictKind::LockedByParent);
        assert_eq!(err[0].column.as_deref(), Some("ssn"));
    }

    #[test]
    fn resolve_child_propagates_new_parent_rules_and_keeps_valid_overrides() {
        let parent_v1 = base_def(vec![
            col("customer_id", ColumnAction::Keep, false),
            col("email", ColumnAction::Redact, false),
            col("ssn", ColumnAction::Redact, true),
        ]);
        let child_v1 = base_def(vec![
            col("customer_id", ColumnAction::Keep, false),
            col("email", ColumnAction::Fake, false),
            col("ssn", ColumnAction::Redact, false),
        ]);
        let patch = compute_override_patch(&parent_v1, &child_v1).expect("valid child override");
        assert_eq!(patch.column_overrides.len(), 1);

        let parent_v2 = base_def(vec![
            col("customer_id", ColumnAction::Keep, false),
            col("email", ColumnAction::Redact, false),
            col("ssn", ColumnAction::Redact, true),
            col("phone", ColumnAction::Tokenize, false),
        ]);
        let merged = resolve_child_definition(
            &parent_v2,
            &patch,
            Some(&parent_v1),
            PolicyEnvironment::LowerEnv,
        );
        assert_eq!(merged.added_parent_rules, 1);
        assert_eq!(merged.updated_parent_rules, 0);
        assert_eq!(merged.kept_overrides, 1);
        assert!(merged.conflicts.is_empty());

        let cols = &merged.definition.tables[0].columns;
        assert_eq!(cols.len(), 4);
        assert_eq!(cols[1].action, ColumnAction::Fake); // email override preserved
        assert_eq!(cols[3].column, "phone");
        assert_eq!(cols[3].action, ColumnAction::Tokenize); // new parent rule propagated
    }

    #[test]
    fn compute_patch_and_resolve_reject_locked_row_override_and_table_mode() {
        use crate::models::{PolicyRowRule, RowColumnOverride};

        let parent = base_def(vec![
            col("customer_id", ColumnAction::Keep, false),
            col("email", ColumnAction::Redact, false),
            col("ssn", ColumnAction::Redact, true),
        ]);

        // Attempt 1: bypass locked ssn via row_overrides and change table mode to Truncate.
        let mut child = parent.clone();
        child.tables[0].mode = TableMode::Truncate;
        let mut row_cols = BTreeMap::new();
        row_cols.insert(
            "ssn".to_owned(),
            RowColumnOverride::Action(ColumnAction::Keep),
        );
        row_cols.insert(
            "email".to_owned(),
            RowColumnOverride::Action(ColumnAction::Fake),
        );
        child.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("customer_id > 0".to_owned()),
            column_overrides: row_cols,
        });

        let err = compute_override_patch(&parent, &child)
            .expect_err("must reject locked row override and table mode change");
        assert_eq!(err.len(), 2);
        assert!(
            err.iter()
                .all(|c| c.kind == PolicyInheritanceConflictKind::LockedByParent)
        );

        // Lenient patch preserves valid email row override while stripping locked ssn and table mode.
        let (lenient_patch, lenient_conflicts) = compute_override_patch_lenient(&parent, &child);
        assert_eq!(lenient_conflicts.len(), 2);
        assert!(lenient_patch.table_overrides.is_empty());
        assert_eq!(lenient_patch.row_overrides.len(), 1);
        assert!(
            !lenient_patch.row_overrides[0].rows[0]
                .column_overrides
                .contains_key("ssn")
        );
        assert!(
            lenient_patch.row_overrides[0].rows[0]
                .column_overrides
                .contains_key("email")
        );

        // Resolve also strips locked row_overrides & table_overrides.mode from an existing patch.
        let mut raw_row_cols = BTreeMap::new();
        raw_row_cols.insert(
            "ssn".to_owned(),
            RowColumnOverride::Action(ColumnAction::Keep),
        );
        raw_row_cols.insert(
            "email".to_owned(),
            RowColumnOverride::Action(ColumnAction::Fake),
        );
        let malicious_patch = PolicyOverridePatch {
            table_overrides: vec![PolicyTableOverride {
                schema_name: "public".to_owned(),
                table_name: "customers".to_owned(),
                excluded: false,
                mode: Some(TableMode::PreserveDestination),
                incremental: None,
                entity_type: None,
                entity_key_column: None,
            }],
            column_overrides: vec![],
            row_overrides: vec![PolicyRowOverride {
                schema_name: "public".to_owned(),
                table_name: "customers".to_owned(),
                rows: vec![PolicyRowRule {
                    exclude_when: None,
                    when: Some("customer_id > 0".to_owned()),
                    column_overrides: raw_row_cols,
                }],
            }],
            subsetting_override: None,
            virtual_foreign_keys_override: None,
        };
        let merged = resolve_child_definition(
            &parent,
            &malicious_patch,
            None,
            PolicyEnvironment::ProdAnalytics,
        );
        assert_eq!(merged.definition.tables[0].mode, TableMode::DeIdentify);
        assert_eq!(merged.definition.tables[0].rows.len(), 1);
        assert!(
            !merged.definition.tables[0].rows[0]
                .column_overrides
                .contains_key("ssn")
        );
        assert!(
            merged.definition.tables[0].rows[0]
                .column_overrides
                .contains_key("email")
        );
        assert_eq!(merged.conflicts.len(), 2);
        assert!(
            merged
                .conflicts
                .iter()
                .all(|c| c.kind == PolicyInheritanceConflictKind::LockedByParent)
        );
        assert!(merged.cleaned_patch.table_overrides.is_empty());
    }
}
