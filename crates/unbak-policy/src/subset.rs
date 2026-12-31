//! Multi-table FK-graph subsetting planner and topological wave compiler.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use unbak_core::{Catalog, ForeignKeyMeta, TableId, TableMeta};

use crate::compiler::{
    CompiledTablePlan, PolicyCompiler, enforce_lower_env_rule, is_numeric_logical_type,
};
use crate::error::{PolicyError, Result};
use crate::fk_propagation::{ResolvedFkInheritance, propagate_fk_rules};
use crate::model::{
    ClassificationLabel, ColumnRule, CycleBreakEdge, EmptyGroupFallback, EnvironmentTag,
    LookupTableMode, OutOfSubsetTableMode, PolicySpec, PolicyState, SubsetTarget, SubsettingConfig,
    TableMode, TablePolicy, VirtualForeignKey,
};
use crate::predicate::RowPredicate;

/// Canonical identifier for a kept-key set exported by one table and consumed by another.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct KeySetId {
    /// Table that produces this kept-key set during its execution wave.
    pub source_table: TableId,
    /// Ordered source column names encoded in each key tuple.
    pub columns: Vec<String>,
}

/// Key-set export directive attached to a [`TableExecutionStep`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeySetExport {
    /// Identifier under which the worker stores the kept key tuples.
    pub id: KeySetId,
}

/// Canonical identifier for a cross-table numeric sum exported by a child table and imported by
/// a parent table in a later execution wave.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AggregateId {
    /// Child table whose masked numeric column is accumulated.
    pub child_table: TableId,
    /// Numeric column on `child_table` whose masked values are summed.
    pub child_column: String,
    /// Ordered foreign-key columns on `child_table` encoded as the group key.
    pub child_key_columns: Vec<String>,
}

/// Cross-table aggregate export directive attached to a child [`TableExecutionStep`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AggregateExport {
    /// Identifier under which the worker accumulates per-key masked child sums.
    pub id: AggregateId,
}

/// Cross-table aggregate import directive attached to a parent [`TableExecutionStep`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AggregateImport {
    /// Identifier of the sealed aggregate exported by a prior wave's child table.
    pub id: AggregateId,
    /// Ordered key columns on this parent table matching `id.child_key_columns`.
    pub parent_key_columns: Vec<String>,
    /// Target rollup column on this parent table overwritten with the recomputed sum.
    pub target_column: String,
    /// Fallback when a parent key has zero matching non-null child rows.
    pub on_empty_group: EmptyGroupFallback,
    /// Preserve existing `NULL` values in `target_column` when `true`.
    pub preserve_nulls: bool,
}

/// Foreign-key membership filter matching local column tuples against a previously collected
/// [`KeySetId`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignKeyFilter {
    /// Foreign-key constraint name from source catalog metadata.
    pub constraint_name: String,
    /// Ordered local column names on the filtered table.
    pub local_columns: Vec<String>,
    /// Key set exported by the upstream/downstream peer table.
    pub referenced_key_set: KeySetId,
}

/// Subsetting role assigned to a table within a [`CompiledPolicyPlan`].
#[derive(Debug, Clone, PartialEq)]
pub enum SubsetTableRole {
    /// Retain all rows (subject to the table's own `ExcludeWhen` rules).
    Full,
    /// Process only source rows newer than the last committed control-plane watermark.
    Incremental,
    /// Skip source scanning and emit an empty table matching the compiled Arrow schema.
    Truncate,
    /// Skip source scanning and sink writes, leaving existing destination rows untouched.
    PreserveDestination,
    /// Target root table sampled deterministically by percentage and optional root predicate.
    ///
    /// When another target table (or its downstream subgraph) is an ancestor of this target in the
    /// active FK graph, `parent_filters` contains the incoming parent FK filters and the worker
    /// retains rows matching the union (logical OR) of this target's own root rule and its
    /// `parent_filters`.
    Root {
        /// Deterministic sample percentage (`0.01..=100.0`).
        sample_percent: f64,
        /// Deterministic seed reference.
        seed_ref: String,
        /// Ordered key columns hashed to compute deterministic row membership.
        key_columns: Vec<String>,
        /// Optional root filter predicate applied before percentage sampling.
        root_predicate: Option<RowPredicate>,
        /// Optional parent FK filters when this target is also downstream of another target.
        parent_filters: Vec<ForeignKeyFilter>,
    },
    /// Downstream dependent table retaining only rows matching ALL `parent_filters`.
    Downstream {
        /// Foreign-key filters against kept parent key sets (logical AND).
        parent_filters: Vec<ForeignKeyFilter>,
    },
    /// Upstream lookup table retaining only rows matching ANY `child_filters`.
    UpstreamLookup {
        /// Reverse foreign-key filters against kept child reference sets (logical OR).
        child_filters: Vec<ForeignKeyFilter>,
    },
}

/// One table scheduled inside an [`ExecutionWave`].
#[derive(Debug, Clone, PartialEq)]
pub struct TableExecutionStep {
    /// Target table identifier.
    pub table: TableId,
    /// Table execution mode (`DeIdentify`, `Truncate`, or `PreserveDestination`).
    pub mode: TableMode,
    /// Subsetting role for this table.
    pub role: SubsetTableRole,
    /// When `true`, this step runs only a lightweight source scan + subsetting filter to export
    /// `emit_key_sets` without writing or committing to the sink. A later wave runs the full
    /// write/commit step once dependent child cross-table sums have been accumulated.
    pub key_scan_only: bool,
    /// Kept-key sets this table must export for later waves.
    pub emit_key_sets: Vec<KeySetExport>,
    /// Masked child numeric aggregates this table must accumulate for later waves.
    pub emit_aggregates: Vec<AggregateExport>,
    /// Sealed child aggregates this table must import before sink writes.
    pub import_aggregates: Vec<AggregateImport>,
}

/// A set of independent tables that can execute concurrently before the next wave begins.
#[derive(Debug, Clone, PartialEq)]
pub struct ExecutionWave {
    /// Zero-based topological wave index.
    pub index: usize,
    /// Tables executing in this wave in deterministic `TableId` order.
    pub tables: Vec<TableExecutionStep>,
}

/// Compiled multi-table execution plan produced by [`PolicyCompiler::compile_policy`].
#[derive(Debug, Clone, PartialEq)]
pub struct CompiledPolicyPlan {
    /// Source policy identifier.
    pub policy_id: String,
    /// Source policy version.
    pub policy_version: u32,
    /// Target environment tag.
    pub environment: EnvironmentTag,
    /// Compiled per-table plans keyed by [`TableId`].
    pub tables: BTreeMap<TableId, CompiledTablePlan>,
    /// Ordered topological execution waves.
    pub waves: Vec<ExecutionWave>,
    /// Resolved foreign-key generator inheritance provenance keyed by `(child_table, child_column)`.
    pub fk_inheritance: BTreeMap<(TableId, String), ResolvedFkInheritance>,
}

type TableColumnCache<'a> = HashMap<&'a TableId, HashSet<&'a str>>;

fn cached_table_columns<'a, 'c>(
    cache: &'c mut TableColumnCache<'a>,
    table: &'a TableMeta,
) -> &'c HashSet<&'a str> {
    cache
        .entry(&table.id)
        .or_insert_with(|| table.columns.iter().map(|c| c.name.as_str()).collect())
}

#[derive(Debug, Clone)]
struct ActiveFkEdge<'a> {
    child: &'a TableId,
    parent: &'a TableId,
    fk: &'a ForeignKeyMeta,
}

#[expect(clippy::too_many_lines)]
pub(crate) fn compile_policy_inner(
    policy: &PolicySpec,
    catalog: &Catalog,
    classifications: &BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
    require_approved: bool,
) -> Result<CompiledPolicyPlan> {
    if require_approved && policy.state != PolicyState::Approved {
        return Err(PolicyError::PolicyNotApproved {
            policy_id: policy.id.clone(),
            state: policy.state,
        });
    }

    // Reject duplicate tables in policy and build policy table lookup.
    let mut policy_tables: BTreeMap<TableId, &TablePolicy> = BTreeMap::new();
    for tbl in &policy.tables {
        if policy_tables.insert(tbl.table.clone(), tbl).is_some() {
            return Err(PolicyError::DuplicateTable {
                policy_id: policy.id.clone(),
                table: tbl.table.to_string(),
            });
        }
    }

    // Map catalog tables by TableId and verify every policy table exists in catalog.
    let catalog_map: BTreeMap<TableId, &TableMeta> =
        catalog.tables.iter().map(|t| (t.id.clone(), t)).collect();
    for table_id in policy_tables.keys() {
        if !catalog_map.contains_key(table_id) {
            return Err(PolicyError::InvalidSubsetting {
                reason: format!("policy table `{table_id}` does not exist in source catalog"),
            });
        }
    }

    let empty_cls = BTreeMap::new();
    let mut table_column_cache: TableColumnCache<'_> = HashMap::new();

    // Validate all policy-level and legacy subsetting virtual foreign keys regardless of whether
    // subsetting is enabled.
    let effective_vfks = policy.effective_virtual_foreign_keys();
    let mut seen_vfk_names: BTreeSet<&str> = BTreeSet::new();
    for vfk in &effective_vfks {
        validate_virtual_foreign_key(
            vfk,
            &mut seen_vfk_names,
            &policy_tables,
            &catalog_map,
            &mut table_column_cache,
        )?;
    }

    let break_set: BTreeSet<(&TableId, &str)> = policy.subsetting.as_ref().map_or_default(|s| {
        s.cycle_break_edges
            .iter()
            .map(|e| (&e.from_table, e.constraint_name.as_str()))
            .collect()
    });

    // Propagate deterministic PK rules across physical and virtual FKs for all active
    // row-emitting (`DeIdentify` and `Incremental`) tables, regardless of whether percentage
    // subsetting is configured.
    let fk_propagation =
        propagate_fk_rules(&policy_tables, &catalog_map, &effective_vfks, &break_set)?;

    // Validate all CrossTableSum rules across tables, collect aggregate exports/imports,
    // verify child numeric types and lower-env guardrails, and reject rollup cycles.
    let rollup_plan = collect_and_validate_cross_table_sums(
        policy,
        &fk_propagation.effective_tables,
        &catalog_map,
        classifications,
        &effective_vfks,
    )?;

    // If no subsetting is configured, schedule tables respecting cross-table rollup waves
    // (or collapse into Wave 0 when no cross-table sums exist).
    let Some(subsetting) = policy.subsetting.as_ref() else {
        let mut compiled_tables = BTreeMap::new();
        let mut roles: BTreeMap<TableId, SubsetTableRole> = BTreeMap::new();
        for (table_id, table_policy) in &fk_propagation.effective_tables {
            let catalog_table = catalog_map[table_id];
            let cls = classifications.get(table_id).unwrap_or(&empty_cls);
            let helpers = rollup_plan
                .helper_columns
                .get(table_id)
                .cloned()
                .unwrap_or_default();
            let plan = PolicyCompiler::compile_table_with_helpers(
                policy,
                table_policy,
                catalog_table,
                cls,
                &helpers,
            )?;
            let role = match table_policy.mode {
                TableMode::DeIdentify | TableMode::FullRefreshAppend => SubsetTableRole::Full,
                TableMode::Incremental => SubsetTableRole::Incremental,
                TableMode::Truncate => SubsetTableRole::Truncate,
                TableMode::PreserveDestination => SubsetTableRole::PreserveDestination,
            };
            roles.insert(table_id.clone(), role);
            compiled_tables.insert(table_id.clone(), plan);
        }
        let waves = schedule_waves_with_rollups(
            &policy_tables,
            &BTreeMap::new(),
            &rollup_plan.deps,
            &roles,
            &BTreeMap::new(),
            &rollup_plan.exports,
            &rollup_plan.imports,
        )?;
        return Ok(CompiledPolicyPlan {
            policy_id: policy.id.clone(),
            policy_version: policy.version,
            environment: policy.environment,
            tables: compiled_tables,
            waves,
            fk_inheritance: fk_propagation.inheritance,
        });
    };

    validate_subsetting_config(
        subsetting,
        &policy_tables,
        &catalog_map,
        &mut table_column_cache,
    )?;

    // Active (`DeIdentify`) tables participate in the FK dependency graph; `Truncate`,
    // `PreserveDestination`, and `Incremental` tables are excluded until incremental cascade
    // semantics are defined.
    let active_tables: BTreeSet<TableId> = policy_tables
        .iter()
        .filter(|(_, tp)| {
            !matches!(
                tp.mode,
                TableMode::Truncate | TableMode::PreserveDestination | TableMode::Incremental
            )
        })
        .map(|(id, _)| id.clone())
        .collect();

    // Materialize active policy-scoped virtual foreign keys as ForeignKeyMeta values so they
    // participate identically alongside physical catalog foreign keys.
    let virtual_fk_metas: Vec<(&TableId, ForeignKeyMeta)> = effective_vfks
        .iter()
        .filter(|vfk| {
            active_tables.contains(&vfk.child_table) && active_tables.contains(&vfk.parent_table)
        })
        .map(|vfk| {
            (
                &vfk.child_table,
                ForeignKeyMeta {
                    name: vfk.name.clone(),
                    columns: vfk.child_columns.clone(),
                    referenced_table: vfk.parent_table.clone(),
                    referenced_columns: vfk.parent_columns.clone(),
                },
            )
        })
        .collect();

    // Build active FK edges: child -> parent (child has FK referencing parent).
    let mut active_edges: Vec<ActiveFkEdge<'_>> = Vec::new();
    let mut children_of: BTreeMap<&TableId, Vec<&ActiveFkEdge<'_>>> = BTreeMap::new();
    let mut parents_of: BTreeMap<&TableId, Vec<&ActiveFkEdge<'_>>> = BTreeMap::new();

    for table_id in &active_tables {
        let meta = catalog_map[table_id];
        for fk in &meta.foreign_keys {
            if !active_tables.contains(&fk.referenced_table) {
                continue;
            }
            if break_set.contains(&(table_id, fk.name.as_str())) {
                continue;
            }
            validate_fk_columns(
                meta,
                catalog_map[&fk.referenced_table],
                &fk.name,
                &fk.columns,
                &fk.referenced_columns,
                &mut table_column_cache,
            )?;
            active_edges.push(ActiveFkEdge {
                child: &meta.id,
                parent: &fk.referenced_table,
                fk,
            });
        }
    }

    for (child_id, fk) in &virtual_fk_metas {
        let child_meta = catalog_map[*child_id];
        active_edges.push(ActiveFkEdge {
            child: &child_meta.id,
            parent: &fk.referenced_table,
            fk,
        });
    }

    for edge in &active_edges {
        children_of.entry(edge.parent).or_default().push(edge);
        parents_of.entry(edge.child).or_default().push(edge);
    }

    // Detect any cycle in the active FK graph.
    if let Some(cycle) = detect_fk_cycle(&active_tables, &parents_of) {
        return Err(PolicyError::ForeignKeyCycle { cycle });
    }

    // Index configured targets and determine all subsetted tables reachable downstream from any
    // target (following parent -> child).
    let target_map: BTreeMap<&TableId, &SubsetTarget> = subsetting
        .targets
        .iter()
        .map(|t| (&t.target_table, t))
        .collect();

    let mut subsetted_tables: BTreeSet<TableId> = subsetting
        .targets
        .iter()
        .map(|t| t.target_table.clone())
        .collect();
    let mut queue: VecDeque<&TableId> =
        subsetting.targets.iter().map(|t| &t.target_table).collect();
    while let Some(curr) = queue.pop_front() {
        if let Some(child_edges) = children_of.get(curr) {
            for edge in child_edges {
                if subsetted_tables.insert(edge.child.clone()) {
                    queue.push_back(edge.child);
                }
            }
        }
    }

    // Determine upstream lookup tables: non-subsetted active tables transitively referenced
    // by any subsetted table (following child -> parent). Computed for both `LookupTableMode::Full`
    // and `LookupTableMode::ReferencedOnly` so upstream lookups remain protected even when
    // `out_of_subset_mode` is `Truncate`.
    let mut upstream_lookups: BTreeSet<TableId> = BTreeSet::new();
    let mut up_queue: VecDeque<&TableId> = subsetted_tables.iter().collect();
    while let Some(curr) = up_queue.pop_front() {
        if let Some(parent_edges) = parents_of.get(curr) {
            for edge in parent_edges {
                if !subsetted_tables.contains(edge.parent)
                    && upstream_lookups.insert(edge.parent.clone())
                {
                    up_queue.push_back(edge.parent);
                }
            }
        }
    }

    // Build execution dependencies (exec_deps[B] contains A if A must complete before B),
    // filters, and key-set exports.
    let mut exec_deps: BTreeMap<TableId, BTreeSet<TableId>> = BTreeMap::new();
    for id in policy_tables.keys() {
        exec_deps.insert(id.clone(), BTreeSet::new());
    }

    let mut parent_filters_map: BTreeMap<TableId, Vec<ForeignKeyFilter>> = BTreeMap::new();
    let mut child_filters_map: BTreeMap<TableId, Vec<ForeignKeyFilter>> = BTreeMap::new();
    let mut exports_map: BTreeMap<TableId, BTreeSet<KeySetId>> = BTreeMap::new();

    for edge in &active_edges {
        if subsetted_tables.contains(edge.parent) && subsetted_tables.contains(edge.child) {
            // Downstream cascade: parent runs before child (applies both to non-target downstream
            // tables and to related child target tables with union semantics).
            exec_deps
                .entry(edge.child.clone())
                .or_default()
                .insert(edge.parent.clone());
            let key_set_id = KeySetId {
                source_table: edge.parent.clone(),
                columns: edge.fk.referenced_columns.clone(),
            };
            exports_map
                .entry(edge.parent.clone())
                .or_default()
                .insert(key_set_id.clone());
            parent_filters_map
                .entry(edge.child.clone())
                .or_default()
                .push(ForeignKeyFilter {
                    constraint_name: edge.fk.name.clone(),
                    local_columns: edge.fk.columns.clone(),
                    referenced_key_set: key_set_id,
                });
        } else if subsetting.lookup_mode == LookupTableMode::ReferencedOnly
            && upstream_lookups.contains(edge.parent)
            && (subsetted_tables.contains(edge.child) || upstream_lookups.contains(edge.child))
        {
            // Upstream lookup (referenced-only): referencing child runs before lookup parent.
            exec_deps
                .entry(edge.parent.clone())
                .or_default()
                .insert(edge.child.clone());
            let key_set_id = KeySetId {
                source_table: edge.child.clone(),
                columns: edge.fk.columns.clone(),
            };
            exports_map
                .entry(edge.child.clone())
                .or_default()
                .insert(key_set_id.clone());
            child_filters_map
                .entry(edge.parent.clone())
                .or_default()
                .push(ForeignKeyFilter {
                    constraint_name: edge.fk.name.clone(),
                    local_columns: edge.fk.referenced_columns.clone(),
                    referenced_key_set: key_set_id,
                });
        }
    }

    // Compile each table with extra hidden helper columns required for subsetting & FK matching.
    let mut compiled_tables = BTreeMap::new();
    let mut roles: BTreeMap<TableId, SubsetTableRole> = BTreeMap::new();

    for (table_id, table_policy) in &fk_propagation.effective_tables {
        let catalog_table = catalog_map[table_id];
        let cls = classifications.get(table_id).unwrap_or(&empty_cls);
        let mut helpers = BTreeSet::new();

        let role = if table_policy.mode == TableMode::Truncate {
            SubsetTableRole::Truncate
        } else if table_policy.mode == TableMode::PreserveDestination {
            SubsetTableRole::PreserveDestination
        } else if table_policy.mode == TableMode::Incremental {
            SubsetTableRole::Incremental
        } else if let Some(target) = target_map.get(table_id) {
            let root_key_columns = if catalog_table.primary_key.is_empty() {
                table_policy
                    .columns
                    .iter()
                    .filter(|c| !matches!(c.rule, crate::model::ColumnRule::Drop))
                    .map(|c| c.name.clone())
                    .collect()
            } else {
                catalog_table.primary_key.clone()
            };
            for col in &root_key_columns {
                helpers.insert(col.clone());
            }
            if let Some(ref pred) = target.root_predicate {
                for col in pred.referenced_columns() {
                    helpers.insert(col);
                }
            }
            let parent_filters = parent_filters_map.remove(table_id).unwrap_or_default();
            for f in &parent_filters {
                for col in &f.local_columns {
                    helpers.insert(col.clone());
                }
            }
            SubsetTableRole::Root {
                sample_percent: target.sample_percent,
                seed_ref: subsetting.seed_ref.clone(),
                key_columns: root_key_columns,
                root_predicate: target.root_predicate.clone(),
                parent_filters,
            }
        } else if let Some(filters) = parent_filters_map.remove(table_id) {
            for f in &filters {
                for col in &f.local_columns {
                    helpers.insert(col.clone());
                }
            }
            SubsetTableRole::Downstream {
                parent_filters: filters,
            }
        } else if let Some(filters) = child_filters_map.remove(table_id) {
            for f in &filters {
                for col in &f.local_columns {
                    helpers.insert(col.clone());
                }
            }
            SubsetTableRole::UpstreamLookup {
                child_filters: filters,
            }
        } else if upstream_lookups.contains(table_id) {
            SubsetTableRole::Full
        } else if subsetting.out_of_subset_mode == OutOfSubsetTableMode::Truncate {
            SubsetTableRole::Truncate
        } else {
            SubsetTableRole::Full
        };

        if let Some(exports) = exports_map.get(table_id) {
            for key_set in exports {
                for col in &key_set.columns {
                    helpers.insert(col.clone());
                }
            }
        }
        if let Some(agg_helpers) = rollup_plan.helper_columns.get(table_id) {
            helpers.extend(agg_helpers.iter().cloned());
        }

        let plan = PolicyCompiler::compile_table_with_helpers(
            policy,
            table_policy,
            catalog_table,
            cls,
            &helpers,
        )?;
        compiled_tables.insert(table_id.clone(), plan);
        roles.insert(table_id.clone(), role);
    }

    // Topological wave scheduling (Kahn's algorithm in deterministic BTreeSet order), splitting
    // subsetted parent tables into a lightweight key-scan pass when child rollups depend on them.
    let waves = schedule_waves_with_rollups(
        &policy_tables,
        &exec_deps,
        &rollup_plan.deps,
        &roles,
        &exports_map,
        &rollup_plan.exports,
        &rollup_plan.imports,
    )?;

    Ok(CompiledPolicyPlan {
        policy_id: policy.id.clone(),
        policy_version: policy.version,
        environment: policy.environment,
        tables: compiled_tables,
        waves,
        fk_inheritance: fk_propagation.inheritance,
    })
}

fn validate_subsetting_config<'c>(
    subsetting: &SubsettingConfig,
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    catalog_map: &BTreeMap<TableId, &'c TableMeta>,
    column_cache: &mut TableColumnCache<'c>,
) -> Result<()> {
    if subsetting.targets.is_empty() {
        return Err(PolicyError::InvalidSubsetting {
            reason: "subsetting targets must be non-empty".to_owned(),
        });
    }
    if subsetting.seed_ref.trim().is_empty() {
        return Err(PolicyError::InvalidSubsetting {
            reason: "seed_ref must be non-empty".to_owned(),
        });
    }
    let mut seen_targets: BTreeSet<&TableId> = BTreeSet::new();
    for target in &subsetting.targets {
        if !target.sample_percent.is_finite() || !(0.01..=100.0).contains(&target.sample_percent) {
            return Err(PolicyError::InvalidSubsetting {
                reason: format!(
                    "sample_percent for target table `{}` must be a finite number between 0.01 and 100, got {}",
                    target.target_table, target.sample_percent
                ),
            });
        }
        if !seen_targets.insert(&target.target_table) {
            return Err(PolicyError::InvalidSubsetting {
                reason: format!(
                    "duplicate subsetting target table `{}`",
                    target.target_table
                ),
            });
        }
        let Some(target_policy) = policy_tables.get(&target.target_table) else {
            return Err(PolicyError::InvalidSubsetting {
                reason: format!(
                    "target table `{}` is not allow-listed in the policy",
                    target.target_table
                ),
            });
        };
        if matches!(
            target_policy.mode,
            TableMode::Truncate | TableMode::PreserveDestination | TableMode::Incremental
        ) {
            let mode_name = match target_policy.mode {
                TableMode::Truncate => "truncate",
                TableMode::PreserveDestination => "preserve_destination",
                TableMode::Incremental => "incremental",
                TableMode::DeIdentify => "de_identify",
                TableMode::FullRefreshAppend => "full_refresh_append",
            };
            return Err(PolicyError::InvalidSubsetting {
                reason: format!(
                    "target table `{}` cannot be in `{mode_name}` mode",
                    target.target_table,
                ),
            });
        }
        let target_meta = catalog_map[&target.target_table];
        if let Some(ref pred) = target.root_predicate {
            let target_cols = cached_table_columns(column_cache, target_meta);
            for col in pred.referenced_columns() {
                if !target_cols.contains(col.as_str()) {
                    return Err(PolicyError::UnknownColumn {
                        table: target.target_table.to_string(),
                        column: col,
                    });
                }
            }
        }
    }
    for edge in &subsetting.cycle_break_edges {
        validate_cycle_break_edge(edge, policy_tables, catalog_map)?;
    }
    Ok(())
}

fn validate_virtual_foreign_key<'a, 'c>(
    vfk: &'a VirtualForeignKey,
    seen_names: &mut BTreeSet<&'a str>,
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    catalog_map: &BTreeMap<TableId, &'c TableMeta>,
    column_cache: &mut TableColumnCache<'c>,
) -> Result<()> {
    let trimmed_name = vfk.name.trim();
    if trimmed_name.is_empty() {
        return Err(PolicyError::InvalidSubsetting {
            reason: "virtual_foreign_keys name must be non-empty".to_owned(),
        });
    }
    if !seen_names.insert(trimmed_name) {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!("duplicate virtual foreign key name `{trimmed_name}`"),
        });
    }
    if vfk.child_table.schema.trim().is_empty() || vfk.child_table.name.trim().is_empty() {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "virtual foreign key `{trimmed_name}` must have non-empty child table schema and name"
            ),
        });
    }
    if vfk.parent_table.schema.trim().is_empty() || vfk.parent_table.name.trim().is_empty() {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "virtual foreign key `{trimmed_name}` must have non-empty parent table schema and name"
            ),
        });
    }
    if !policy_tables.contains_key(&vfk.child_table) {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "virtual foreign key `{trimmed_name}` references child table `{}` which is not allow-listed in the policy",
                vfk.child_table
            ),
        });
    }
    if !policy_tables.contains_key(&vfk.parent_table) {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "virtual foreign key `{trimmed_name}` references parent table `{}` which is not allow-listed in the policy",
                vfk.parent_table
            ),
        });
    }
    if vfk.child_columns.iter().any(|c| c.trim().is_empty())
        || vfk.parent_columns.iter().any(|c| c.trim().is_empty())
    {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "virtual foreign key `{trimmed_name}` contains an empty column identifier"
            ),
        });
    }
    validate_fk_columns(
        catalog_map[&vfk.child_table],
        catalog_map[&vfk.parent_table],
        &vfk.name,
        &vfk.child_columns,
        &vfk.parent_columns,
        column_cache,
    )
}

fn validate_cycle_break_edge(
    edge: &CycleBreakEdge,
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    catalog_map: &BTreeMap<TableId, &TableMeta>,
) -> Result<()> {
    if edge.constraint_name.trim().is_empty() {
        return Err(PolicyError::InvalidSubsetting {
            reason: "cycle_break_edges constraint_name must be non-empty".to_owned(),
        });
    }
    if !policy_tables.contains_key(&edge.from_table) {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "cycle-breaking edge references table `{}` which is not allow-listed in the policy",
                edge.from_table
            ),
        });
    }
    let meta = catalog_map[&edge.from_table];
    if !meta
        .foreign_keys
        .iter()
        .any(|fk| fk.name == edge.constraint_name)
    {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "cycle-breaking edge constraint `{}` does not exist on table `{}`",
                edge.constraint_name, edge.from_table
            ),
        });
    }
    Ok(())
}

fn validate_fk_columns<'a>(
    child: &'a TableMeta,
    parent: &'a TableMeta,
    fk_name: &str,
    child_columns: &[String],
    parent_columns: &[String],
    column_cache: &mut TableColumnCache<'a>,
) -> Result<()> {
    if child_columns.is_empty() || child_columns.len() != parent_columns.len() {
        return Err(PolicyError::InvalidSubsetting {
            reason: format!(
                "foreign key `{fk_name}` on `{}` has mismatched or empty column lists",
                child.id
            ),
        });
    }
    let child_cols = cached_table_columns(column_cache, child);
    for col in child_columns {
        if !child_cols.contains(col.as_str()) {
            return Err(PolicyError::UnknownColumn {
                table: child.id.to_string(),
                column: col.clone(),
            });
        }
    }
    let parent_cols = cached_table_columns(column_cache, parent);
    for col in parent_columns {
        if !parent_cols.contains(col.as_str()) {
            return Err(PolicyError::UnknownColumn {
                table: parent.id.to_string(),
                column: col.clone(),
            });
        }
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VisitState {
    Visiting,
    Visited,
}

fn detect_fk_cycle(
    active_tables: &BTreeSet<TableId>,
    parents_of: &BTreeMap<&TableId, Vec<&ActiveFkEdge<'_>>>,
) -> Option<Vec<String>> {
    let mut state: BTreeMap<&TableId, VisitState> = BTreeMap::new();
    let mut stack: Vec<&TableId> = Vec::new();

    for table_id in active_tables {
        if !state.contains_key(table_id)
            && let Some(cycle) = dfs_cycle(table_id, parents_of, &mut state, &mut stack)
        {
            return Some(cycle);
        }
    }
    None
}

fn dfs_cycle<'a>(
    node: &'a TableId,
    parents_of: &BTreeMap<&'a TableId, Vec<&ActiveFkEdge<'a>>>,
    state: &mut BTreeMap<&'a TableId, VisitState>,
    stack: &mut Vec<&'a TableId>,
) -> Option<Vec<String>> {
    state.insert(node, VisitState::Visiting);
    stack.push(node);

    if let Some(edges) = parents_of.get(node) {
        let mut neighbors: Vec<&'a TableId> = edges.iter().map(|e| e.parent).collect();
        neighbors.sort();
        neighbors.dedup();
        for next in neighbors {
            match state.get(next).copied() {
                Some(VisitState::Visiting) => {
                    if let Some(pos) = stack.iter().position(|t| *t == next) {
                        let mut cycle: Vec<String> =
                            stack[pos..].iter().map(ToString::to_string).collect();
                        cycle.push(next.to_string());
                        return Some(cycle);
                    }
                }
                Some(VisitState::Visited) => {}
                None => {
                    if let Some(cycle) = dfs_cycle(next, parents_of, state, stack) {
                        return Some(cycle);
                    }
                }
            }
        }
    }

    stack.pop();
    state.insert(node, VisitState::Visited);
    None
}

#[derive(Default)]
struct RollupPlan {
    deps: BTreeMap<TableId, BTreeSet<TableId>>,
    exports: BTreeMap<TableId, BTreeSet<AggregateId>>,
    imports: BTreeMap<TableId, Vec<AggregateImport>>,
    helper_columns: BTreeMap<TableId, BTreeSet<String>>,
}

#[expect(clippy::too_many_lines)]
fn collect_and_validate_cross_table_sums(
    policy: &PolicySpec,
    effective_tables: &BTreeMap<TableId, TablePolicy>,
    catalog_map: &BTreeMap<TableId, &TableMeta>,
    classifications: &BTreeMap<TableId, BTreeMap<String, ClassificationLabel>>,
    effective_vfks: &[&VirtualForeignKey],
) -> Result<RollupPlan> {
    let mut plan = RollupPlan::default();
    let empty_cls = BTreeMap::new();

    for (parent_id, parent_policy) in effective_tables {
        if matches!(
            parent_policy.mode,
            TableMode::Truncate | TableMode::PreserveDestination
        ) {
            continue;
        }
        let parent_meta = catalog_map[parent_id];
        let parent_col_names: HashSet<&str> = parent_meta
            .columns
            .iter()
            .map(|c| c.name.as_str())
            .collect();

        for col in &parent_policy.columns {
            let ColumnRule::CrossTableSum {
                child_table,
                child_column,
                child_key_columns,
                parent_key_columns,
                foreign_key_name,
                on_empty_group,
                preserve_nulls,
            } = &col.rule
            else {
                continue;
            };

            if child_table == parent_id {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: format!("`cross_table_sum` cycle detected: {parent_id} -> {parent_id}"),
                });
            }

            let Some(child_policy) = effective_tables.get(child_table) else {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: format!(
                        "`cross_table_sum` references child table `{child_table}` which is not allow-listed in the policy"
                    ),
                });
            };
            if matches!(
                child_policy.mode,
                TableMode::Truncate | TableMode::PreserveDestination
            ) {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: format!(
                        "`cross_table_sum` cannot aggregate from `{child_table}` because its table mode does not emit rows"
                    ),
                });
            }

            let child_meta = catalog_map[child_table];
            let child_cols_by_name: HashMap<&str, &unbak_core::ColumnMeta> = child_meta
                .columns
                .iter()
                .map(|c| (c.name.as_str(), c))
                .collect();

            let Some(child_col_meta) = child_cols_by_name.get(child_column.as_str()).copied()
            else {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: format!(
                        "`cross_table_sum` references unknown child column `{child_table}.{child_column}`"
                    ),
                });
            };

            let Some(child_col_policy) = child_policy
                .columns
                .iter()
                .find(|c| c.name == *child_column)
            else {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: format!(
                        "`cross_table_sum` references child column `{child_table}.{child_column}` which is not allow-listed in the policy"
                    ),
                });
            };

            if matches!(child_col_policy.rule, ColumnRule::Drop) {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: format!(
                        "`cross_table_sum` references dropped child column `{child_table}.{child_column}`"
                    ),
                });
            }

            let child_output_type = match &child_col_policy.rule {
                ColumnRule::Cast(target_ty) => target_ty,
                _ => &child_col_meta.logical_type,
            };
            if !is_numeric_logical_type(child_output_type) {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: format!(
                        "`cross_table_sum` requires numeric child column `{child_table}.{child_column}`, got `{child_output_type}`"
                    ),
                });
            }

            // Enforce lower-env privacy guardrails on the referenced child column.
            let child_cls_map = classifications.get(child_table).unwrap_or(&empty_cls);
            if let Some(&child_label) = child_cls_map.get(child_column) {
                enforce_lower_env_rule(
                    policy.environment,
                    &child_table.to_string(),
                    child_column,
                    child_label,
                    &child_col_policy.rule,
                )?;
                for row_rule in &child_policy.row_rules {
                    if let crate::model::RowRule::ConditionalColumn {
                        column: cond_col,
                        rule: cond_rule,
                        ..
                    } = row_rule
                        && cond_col == child_column
                    {
                        enforce_lower_env_rule(
                            policy.environment,
                            &child_table.to_string(),
                            child_column,
                            child_label,
                            cond_rule,
                        )?;
                    }
                }
            }

            if child_key_columns.is_empty()
                || parent_key_columns.is_empty()
                || child_key_columns.len() != parent_key_columns.len()
            {
                return Err(PolicyError::InvalidRule {
                    table: parent_id.to_string(),
                    column: col.name.clone(),
                    reason: "`cross_table_sum` requires non-empty `child_key_columns` and `parent_key_columns` of equal length"
                        .to_owned(),
                });
            }

            for ck in child_key_columns {
                if !child_cols_by_name.contains_key(ck.as_str()) {
                    return Err(PolicyError::InvalidRule {
                        table: parent_id.to_string(),
                        column: col.name.clone(),
                        reason: format!(
                            "`cross_table_sum` references unknown child key column `{child_table}.{ck}`"
                        ),
                    });
                }
            }
            for pk in parent_key_columns {
                if !parent_col_names.contains(pk.as_str()) {
                    return Err(PolicyError::InvalidRule {
                        table: parent_id.to_string(),
                        column: col.name.clone(),
                        reason: format!(
                            "`cross_table_sum` references unknown parent key column `{parent_id}.{pk}`"
                        ),
                    });
                }
            }

            if let Some(fk_name) = foreign_key_name {
                let matches_physical = child_meta.foreign_keys.iter().any(|fk| {
                    fk.name == *fk_name
                        && fk.referenced_table == *parent_id
                        && fk.columns == *child_key_columns
                        && fk.referenced_columns == *parent_key_columns
                });
                let matches_virtual = effective_vfks.iter().any(|vfk| {
                    vfk.name == *fk_name
                        && vfk.child_table == *child_table
                        && vfk.parent_table == *parent_id
                        && vfk.child_columns == *child_key_columns
                        && vfk.parent_columns == *parent_key_columns
                });
                if !matches_physical && !matches_virtual {
                    return Err(PolicyError::InvalidRule {
                        table: parent_id.to_string(),
                        column: col.name.clone(),
                        reason: format!(
                            "`cross_table_sum` foreign_key_name `{fk_name}` does not match any physical or virtual FK from `{child_table}` to `{parent_id}` with the specified key columns"
                        ),
                    });
                }
            }

            let agg_id = AggregateId {
                child_table: child_table.clone(),
                child_column: child_column.clone(),
                child_key_columns: child_key_columns.clone(),
            };
            plan.exports
                .entry(child_table.clone())
                .or_default()
                .insert(agg_id.clone());
            plan.imports
                .entry(parent_id.clone())
                .or_default()
                .push(AggregateImport {
                    id: agg_id,
                    parent_key_columns: parent_key_columns.clone(),
                    target_column: col.name.clone(),
                    on_empty_group: *on_empty_group,
                    preserve_nulls: *preserve_nulls,
                });
            plan.deps
                .entry(parent_id.clone())
                .or_default()
                .insert(child_table.clone());
            plan.helper_columns
                .entry(child_table.clone())
                .or_default()
                .extend(child_key_columns.iter().cloned());
            plan.helper_columns
                .entry(parent_id.clone())
                .or_default()
                .extend(parent_key_columns.iter().cloned());
        }
    }

    // Reject cycles across cross-table rollup edges.
    if let Some(cycle) = detect_table_dep_cycle(&plan.deps) {
        let first_table = cycle
            .first()
            .cloned()
            .unwrap_or_else(|| "<unknown>".to_owned());
        return Err(PolicyError::InvalidRule {
            table: first_table,
            column: "*".to_owned(),
            reason: format!(
                "`cross_table_sum` rollup cycle detected: {}",
                cycle.join(" -> ")
            ),
        });
    }

    Ok(plan)
}

fn detect_table_dep_cycle(deps: &BTreeMap<TableId, BTreeSet<TableId>>) -> Option<Vec<String>> {
    let mut state: BTreeMap<&TableId, VisitState> = BTreeMap::new();
    let mut stack: Vec<&TableId> = Vec::new();
    for node in deps.keys() {
        if !state.contains_key(node)
            && let Some(cycle) = dfs_table_dep_cycle(node, deps, &mut state, &mut stack)
        {
            return Some(cycle);
        }
    }
    None
}

fn dfs_table_dep_cycle<'a>(
    node: &'a TableId,
    deps: &'a BTreeMap<TableId, BTreeSet<TableId>>,
    state: &mut BTreeMap<&'a TableId, VisitState>,
    stack: &mut Vec<&'a TableId>,
) -> Option<Vec<String>> {
    state.insert(node, VisitState::Visiting);
    stack.push(node);

    if let Some(neighbors) = deps.get(node) {
        for next in neighbors {
            match state.get(next).copied() {
                Some(VisitState::Visiting) => {
                    if let Some(pos) = stack.iter().position(|t| *t == next) {
                        let mut cycle: Vec<String> =
                            stack[pos..].iter().map(ToString::to_string).collect();
                        cycle.push(next.to_string());
                        return Some(cycle);
                    }
                }
                Some(VisitState::Visited) => {}
                None => {
                    if let Some(cycle) = dfs_table_dep_cycle(next, deps, state, stack) {
                        return Some(cycle);
                    }
                }
            }
        }
    }

    stack.pop();
    state.insert(node, VisitState::Visited);
    None
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct WaveNode {
    table: TableId,
    key_scan_only: bool,
}

#[expect(clippy::too_many_lines)]
fn schedule_waves_with_rollups(
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    subset_deps: &BTreeMap<TableId, BTreeSet<TableId>>,
    rollup_deps: &BTreeMap<TableId, BTreeSet<TableId>>,
    roles: &BTreeMap<TableId, SubsetTableRole>,
    exports_map: &BTreeMap<TableId, BTreeSet<KeySetId>>,
    agg_exports_map: &BTreeMap<TableId, BTreeSet<AggregateId>>,
    agg_imports_map: &BTreeMap<TableId, Vec<AggregateImport>>,
) -> Result<Vec<ExecutionWave>> {
    if policy_tables.is_empty() {
        return Ok(Vec::new());
    }

    // Split every key-exporting table that has non-empty `rollup_deps` into a lightweight
    // `key_scan_only` pass followed by a write/commit pass. Because all `subset_deps` edges target
    // `KeyScan(T)` for split tables and `KeyScan` nodes only depend on `subset_deps` (never
    // `rollup_deps`), splitting these tables breaks every subsetting-versus-rollup cycle in
    // `node_deps` while keeping intermediate exporting tables without direct `rollup_deps` unsplit.
    let mut split_tables: BTreeSet<TableId> = BTreeSet::new();
    if !rollup_deps.is_empty() && !exports_map.is_empty() {
        for (table_id, deps) in rollup_deps {
            if !deps.is_empty() && exports_map.contains_key(table_id) {
                split_tables.insert(table_id.clone());
            }
        }
    }

    // Build unified node dependency graph.
    let mut node_deps: BTreeMap<WaveNode, BTreeSet<WaveNode>> = BTreeMap::new();
    for table_id in policy_tables.keys() {
        if split_tables.contains(table_id) {
            node_deps.insert(
                WaveNode {
                    table: table_id.clone(),
                    key_scan_only: true,
                },
                BTreeSet::new(),
            );
        }
        node_deps.insert(
            WaveNode {
                table: table_id.clone(),
                key_scan_only: false,
            },
            BTreeSet::new(),
        );
    }

    for table_id in policy_tables.keys() {
        let key_dep_target = |prereq: &TableId| WaveNode {
            table: prereq.clone(),
            key_scan_only: split_tables.contains(prereq),
        };

        if split_tables.contains(table_id) {
            let scan_node = WaveNode {
                table: table_id.clone(),
                key_scan_only: true,
            };
            if let Some(prereqs) = subset_deps.get(table_id) {
                let entry = node_deps.entry(scan_node.clone()).or_default();
                for p in prereqs {
                    entry.insert(key_dep_target(p));
                }
            }
            let write_node = WaveNode {
                table: table_id.clone(),
                key_scan_only: false,
            };
            let entry = node_deps.entry(write_node).or_default();
            entry.insert(scan_node);
            if let Some(prereqs) = subset_deps.get(table_id) {
                for p in prereqs {
                    entry.insert(key_dep_target(p));
                }
            }
            if let Some(r_prereqs) = rollup_deps.get(table_id) {
                for child in r_prereqs {
                    entry.insert(WaveNode {
                        table: child.clone(),
                        key_scan_only: false,
                    });
                }
            }
        } else {
            let write_node = WaveNode {
                table: table_id.clone(),
                key_scan_only: false,
            };
            let entry = node_deps.entry(write_node).or_default();
            if let Some(prereqs) = subset_deps.get(table_id) {
                for p in prereqs {
                    entry.insert(key_dep_target(p));
                }
            }
            if let Some(r_prereqs) = rollup_deps.get(table_id) {
                for child in r_prereqs {
                    entry.insert(WaveNode {
                        table: child.clone(),
                        key_scan_only: false,
                    });
                }
            }
        }
    }

    // Kahn's algorithm in deterministic WaveNode order.
    let mut in_degree: BTreeMap<WaveNode, usize> = BTreeMap::new();
    let mut dependents: BTreeMap<WaveNode, Vec<WaveNode>> = BTreeMap::new();
    for (node, deps) in &node_deps {
        in_degree.insert(node.clone(), deps.len());
        for prereq in deps {
            dependents
                .entry(prereq.clone())
                .or_default()
                .push(node.clone());
        }
    }

    let mut ready: Vec<WaveNode> = in_degree
        .iter()
        .filter(|(_, deg)| **deg == 0)
        .map(|(node, _)| node.clone())
        .collect();

    let mut waves = Vec::new();
    let mut scheduled = 0usize;

    while !ready.is_empty() {
        let mut steps = Vec::with_capacity(ready.len());
        let mut next_ready: Vec<WaveNode> = Vec::new();

        for node in &ready {
            scheduled += 1;
            let tp = policy_tables[&node.table];
            let role = roles[&node.table].clone();
            let is_split = split_tables.contains(&node.table);

            let emit_key_sets = if node.key_scan_only || !is_split {
                exports_map.get(&node.table).map_or_default(|set| {
                    set.iter()
                        .cloned()
                        .map(|id| KeySetExport { id })
                        .collect::<Vec<_>>()
                })
            } else {
                Vec::new()
            };

            let emit_aggregates = if node.key_scan_only {
                Vec::new()
            } else {
                agg_exports_map.get(&node.table).map_or_default(|set| {
                    set.iter()
                        .cloned()
                        .map(|id| AggregateExport { id })
                        .collect::<Vec<_>>()
                })
            };

            let import_aggregates = if node.key_scan_only {
                Vec::new()
            } else {
                agg_imports_map
                    .get(&node.table)
                    .cloned()
                    .unwrap_or_default()
            };

            steps.push(TableExecutionStep {
                table: node.table.clone(),
                mode: tp.mode,
                role,
                key_scan_only: node.key_scan_only,
                emit_key_sets,
                emit_aggregates,
                import_aggregates,
            });

            if let Some(children) = dependents.get(node) {
                for dependent in children {
                    if let Some(deg) = in_degree.get_mut(dependent) {
                        *deg = deg.saturating_sub(1);
                        if *deg == 0 {
                            next_ready.push(dependent.clone());
                        }
                    }
                }
            }
        }

        waves.push(ExecutionWave {
            index: waves.len(),
            tables: steps,
        });

        next_ready.sort_unstable();
        ready = next_ready;
    }

    if scheduled < node_deps.len() {
        let mut cycle_tables: Vec<String> = in_degree
            .iter()
            .filter(|(_, deg)| **deg > 0)
            .map(|(node, _)| node.table.to_string())
            .collect();
        cycle_tables.sort();
        cycle_tables.dedup();
        if !rollup_deps.is_empty() {
            let first = cycle_tables
                .first()
                .cloned()
                .unwrap_or_else(|| "<unknown>".to_owned());
            return Err(PolicyError::InvalidRule {
                table: first,
                column: "*".to_owned(),
                reason: format!(
                    "cross-table rollup and foreign-key dependency cycle detected involving: {}",
                    cycle_tables.join(" -> ")
                ),
            });
        }
        return Err(PolicyError::ForeignKeyCycle {
            cycle: cycle_tables,
        });
    }

    Ok(waves)
}

#[cfg(test)]
fn schedule_waves(
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    exec_deps: &BTreeMap<TableId, BTreeSet<TableId>>,
    roles: &BTreeMap<TableId, SubsetTableRole>,
    exports_map: &BTreeMap<TableId, BTreeSet<KeySetId>>,
) -> Result<Vec<ExecutionWave>> {
    schedule_waves_with_rollups(
        policy_tables,
        exec_deps,
        &BTreeMap::new(),
        roles,
        exports_map,
        &BTreeMap::new(),
        &BTreeMap::new(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_table_policy(id: &TableId) -> TablePolicy {
        TablePolicy {
            table: id.clone(),
            mode: TableMode::DeIdentify,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: Vec::new(),
            row_rules: Vec::new(),
            incremental: None,
            where_filter: None,
        }
    }

    fn run_schedule(
        table_names: &[&str],
        edges: &[(&str, &str)],
    ) -> Result<Vec<(usize, Vec<String>)>> {
        let ids: Vec<TableId> = table_names
            .iter()
            .map(|name| TableId::new("dbo", *name))
            .collect();
        let owned_policies: Vec<TablePolicy> = ids.iter().map(dummy_table_policy).collect();
        let policy_tables: BTreeMap<TableId, &TablePolicy> =
            ids.iter().cloned().zip(owned_policies.iter()).collect();
        let roles: BTreeMap<TableId, SubsetTableRole> = ids
            .iter()
            .cloned()
            .map(|id| (id, SubsetTableRole::Full))
            .collect();
        let mut exec_deps: BTreeMap<TableId, BTreeSet<TableId>> = ids
            .iter()
            .cloned()
            .map(|id| (id, BTreeSet::new()))
            .collect();
        for &(dependent, prereq) in edges {
            exec_deps
                .entry(TableId::new("dbo", dependent))
                .or_default()
                .insert(TableId::new("dbo", prereq));
        }

        let waves = schedule_waves(&policy_tables, &exec_deps, &roles, &BTreeMap::new())?;
        Ok(waves
            .into_iter()
            .map(|w| {
                (
                    w.index,
                    w.tables.into_iter().map(|t| t.table.name).collect(),
                )
            })
            .collect())
    }

    #[test]
    fn schedule_waves_diamond_graph_deterministic_order() {
        // root -> branch_b, branch_a -> leaf
        let waves = run_schedule(
            &["leaf", "branch_b", "branch_a", "root"],
            &[
                ("branch_b", "root"),
                ("branch_a", "root"),
                ("leaf", "branch_b"),
                ("leaf", "branch_a"),
            ],
        )
        .expect("diamond DAG should schedule cleanly");

        assert_eq!(
            waves,
            vec![
                (0, vec!["root".to_owned()]),
                (1, vec!["branch_a".to_owned(), "branch_b".to_owned()]),
                (2, vec!["leaf".to_owned()]),
            ]
        );
    }

    #[test]
    fn schedule_waves_chain_graph_respects_dependencies() {
        // z -> m -> a (dependency order opposite of alphabetical order)
        let waves = run_schedule(&["a", "m", "z", "independent"], &[("m", "z"), ("a", "m")])
            .expect("chain DAG should schedule cleanly");

        assert_eq!(
            waves,
            vec![
                (0, vec!["independent".to_owned(), "z".to_owned()]),
                (1, vec!["m".to_owned()]),
                (2, vec!["a".to_owned()]),
            ]
        );
    }

    #[test]
    fn schedule_waves_reports_sorted_foreign_key_cycle() {
        // `root` can run in wave 0; `c`, `a`, `b` form a 3-cycle and `tail` depends on `b`.
        let err = run_schedule(
            &["root", "c", "a", "b", "tail"],
            &[
                ("a", "root"),
                ("a", "c"),
                ("b", "a"),
                ("c", "b"),
                ("tail", "b"),
            ],
        )
        .expect_err("cyclic graph must return ForeignKeyCycle");

        match err {
            PolicyError::ForeignKeyCycle { cycle } => assert_eq!(
                cycle,
                vec![
                    "dbo.a".to_owned(),
                    "dbo.b".to_owned(),
                    "dbo.c".to_owned(),
                    "dbo.tail".to_owned(),
                ]
            ),
            other => panic!("expected ForeignKeyCycle, got {other:?}"),
        }
    }

    #[test]
    fn schedule_waves_empty_graph_returns_empty_waves() {
        let waves = run_schedule(&[], &[]).expect("empty graph should return no waves");
        assert_eq!(waves, Vec::new());
    }

    fn test_key_set_id(table: &str) -> KeySetId {
        KeySetId {
            source_table: TableId::new("dbo", table),
            columns: vec!["id".to_owned()],
        }
    }

    fn test_agg_id(child_table: &str) -> AggregateId {
        AggregateId {
            child_table: TableId::new("dbo", child_table),
            child_column: "amount".to_owned(),
            child_key_columns: vec!["parent_id".to_owned()],
        }
    }

    fn test_agg_import(child_table: &str) -> AggregateImport {
        AggregateImport {
            id: test_agg_id(child_table),
            parent_key_columns: vec!["id".to_owned()],
            target_column: "total_amount".to_owned(),
            on_empty_group: EmptyGroupFallback::Zero,
            preserve_nulls: false,
        }
    }

    #[test]
    fn schedule_waves_with_rollups_multi_hop_chain_and_direct_rollup() {
        // Subsetting chain: t0 -> t1 -> t2 (both t0 and intermediate t1 export key sets).
        // Direct rollup: t0 depends on t2; intermediate t1 has no direct rollup_deps and stays unsplit.
        let names = ["t0", "t1", "t2"];
        let ids: Vec<TableId> = names.iter().map(|n| TableId::new("dbo", *n)).collect();
        let owned_policies: Vec<TablePolicy> = ids.iter().map(dummy_table_policy).collect();
        let policy_tables: BTreeMap<TableId, &TablePolicy> =
            ids.iter().cloned().zip(owned_policies.iter()).collect();
        let roles: BTreeMap<TableId, SubsetTableRole> = ids
            .iter()
            .cloned()
            .map(|id| (id, SubsetTableRole::Full))
            .collect();

        let subset_deps = BTreeMap::from([
            (ids[0].clone(), BTreeSet::new()),
            (ids[1].clone(), BTreeSet::from([ids[0].clone()])),
            (ids[2].clone(), BTreeSet::from([ids[1].clone()])),
        ]);
        let rollup_deps = BTreeMap::from([(ids[0].clone(), BTreeSet::from([ids[2].clone()]))]);
        let exports_map = BTreeMap::from([
            (ids[0].clone(), BTreeSet::from([test_key_set_id("t0")])),
            (ids[1].clone(), BTreeSet::from([test_key_set_id("t1")])),
        ]);
        let agg_exports_map =
            BTreeMap::from([(ids[2].clone(), BTreeSet::from([test_agg_id("t2")]))]);
        let agg_imports_map = BTreeMap::from([(ids[0].clone(), vec![test_agg_import("t2")])]);

        let waves = schedule_waves_with_rollups(
            &policy_tables,
            &subset_deps,
            &rollup_deps,
            &roles,
            &exports_map,
            &agg_exports_map,
            &agg_imports_map,
        )
        .expect("multi-hop subsetting with direct rollup should schedule cleanly");

        let summary: Vec<(usize, Vec<(&str, bool)>)> = waves
            .iter()
            .map(|w| {
                (
                    w.index,
                    w.tables
                        .iter()
                        .map(|s| (s.table.name.as_str(), s.key_scan_only))
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (0, vec![("t0", true)]),
                (1, vec![("t1", false)]),
                (2, vec![("t2", false)]),
                (3, vec![("t0", false)]),
            ]
        );
        assert_eq!(waves[0].tables[0].emit_key_sets.len(), 1);
        assert_eq!(waves[0].tables[0].import_aggregates.len(), 0);
        assert_eq!(waves[1].tables[0].emit_key_sets.len(), 1);
        assert_eq!(waves[2].tables[0].emit_aggregates.len(), 1);
        assert_eq!(waves[3].tables[0].emit_key_sets.len(), 0);
        assert_eq!(waves[3].tables[0].import_aggregates.len(), 1);
    }

    #[test]
    fn schedule_waves_with_rollups_multi_hop_chain_and_multi_hop_rollups() {
        // Subsetting chain: t0 -> t1 -> t2 (t0 and t1 export keys).
        // Multi-hop rollup chain: t0 <- t1 <- t2 (both t0 and t1 have direct rollup_deps).
        let names = ["t0", "t1", "t2"];
        let ids: Vec<TableId> = names.iter().map(|n| TableId::new("dbo", *n)).collect();
        let owned_policies: Vec<TablePolicy> = ids.iter().map(dummy_table_policy).collect();
        let policy_tables: BTreeMap<TableId, &TablePolicy> =
            ids.iter().cloned().zip(owned_policies.iter()).collect();
        let roles: BTreeMap<TableId, SubsetTableRole> = ids
            .iter()
            .cloned()
            .map(|id| (id, SubsetTableRole::Full))
            .collect();

        let subset_deps = BTreeMap::from([
            (ids[0].clone(), BTreeSet::new()),
            (ids[1].clone(), BTreeSet::from([ids[0].clone()])),
            (ids[2].clone(), BTreeSet::from([ids[1].clone()])),
        ]);
        let rollup_deps = BTreeMap::from([
            (ids[0].clone(), BTreeSet::from([ids[1].clone()])),
            (ids[1].clone(), BTreeSet::from([ids[2].clone()])),
        ]);
        let exports_map = BTreeMap::from([
            (ids[0].clone(), BTreeSet::from([test_key_set_id("t0")])),
            (ids[1].clone(), BTreeSet::from([test_key_set_id("t1")])),
        ]);
        let agg_exports_map = BTreeMap::from([
            (ids[1].clone(), BTreeSet::from([test_agg_id("t1")])),
            (ids[2].clone(), BTreeSet::from([test_agg_id("t2")])),
        ]);
        let agg_imports_map = BTreeMap::from([
            (ids[0].clone(), vec![test_agg_import("t1")]),
            (ids[1].clone(), vec![test_agg_import("t2")]),
        ]);

        let waves = schedule_waves_with_rollups(
            &policy_tables,
            &subset_deps,
            &rollup_deps,
            &roles,
            &exports_map,
            &agg_exports_map,
            &agg_imports_map,
        )
        .expect("multi-hop subsetting with multi-hop rollups should schedule cleanly");

        let summary: Vec<(usize, Vec<(&str, bool)>)> = waves
            .iter()
            .map(|w| {
                (
                    w.index,
                    w.tables
                        .iter()
                        .map(|s| (s.table.name.as_str(), s.key_scan_only))
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (0, vec![("t0", true)]),
                (1, vec![("t1", true)]),
                (2, vec![("t2", false)]),
                (3, vec![("t1", false)]),
                (4, vec![("t0", false)]),
            ]
        );
        assert_eq!(waves[0].tables[0].emit_key_sets.len(), 1);
        assert_eq!(waves[0].tables[0].import_aggregates.len(), 0);
        assert_eq!(waves[1].tables[0].emit_key_sets.len(), 1);
        assert_eq!(waves[1].tables[0].emit_aggregates.len(), 0);
        assert_eq!(waves[1].tables[0].import_aggregates.len(), 0);
        assert_eq!(waves[2].tables[0].emit_aggregates.len(), 1);
        assert_eq!(waves[3].tables[0].emit_key_sets.len(), 0);
        assert_eq!(waves[3].tables[0].emit_aggregates.len(), 1);
        assert_eq!(waves[3].tables[0].import_aggregates.len(), 1);
        assert_eq!(waves[4].tables[0].emit_key_sets.len(), 0);
        assert_eq!(waves[4].tables[0].import_aggregates.len(), 1);
    }

    #[test]
    fn schedule_waves_with_rollups_ignores_empty_rollup_dep_entries() {
        let names = ["t0", "t1"];
        let ids: Vec<TableId> = names.iter().map(|n| TableId::new("dbo", *n)).collect();
        let owned_policies: Vec<TablePolicy> = ids.iter().map(dummy_table_policy).collect();
        let policy_tables: BTreeMap<TableId, &TablePolicy> =
            ids.iter().cloned().zip(owned_policies.iter()).collect();
        let roles: BTreeMap<TableId, SubsetTableRole> = ids
            .iter()
            .cloned()
            .map(|id| (id, SubsetTableRole::Full))
            .collect();

        let subset_deps = BTreeMap::from([
            (ids[0].clone(), BTreeSet::new()),
            (ids[1].clone(), BTreeSet::from([ids[0].clone()])),
        ]);
        // Explicit empty dependency set for t0 must not trigger a split pass.
        let rollup_deps = BTreeMap::from([(ids[0].clone(), BTreeSet::new())]);
        let exports_map =
            BTreeMap::from([(ids[0].clone(), BTreeSet::from([test_key_set_id("t0")]))]);

        let waves = schedule_waves_with_rollups(
            &policy_tables,
            &subset_deps,
            &rollup_deps,
            &roles,
            &exports_map,
            &BTreeMap::new(),
            &BTreeMap::new(),
        )
        .expect("empty rollup_deps entry should not split table");

        assert_eq!(waves.len(), 2);
        assert_eq!(waves[0].tables.len(), 1);
        assert_eq!(waves[0].tables[0].table, ids[0]);
        assert!(!waves[0].tables[0].key_scan_only);
        assert_eq!(waves[0].tables[0].emit_key_sets.len(), 1);
        assert_eq!(waves[1].tables.len(), 1);
        assert_eq!(waves[1].tables[0].table, ids[1]);
        assert!(!waves[1].tables[0].key_scan_only);
    }
}
