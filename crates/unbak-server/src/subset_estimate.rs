//! Server-side subset row-count and data-volume estimator.
//!
//! Computes deterministic pre-subset and estimated post-subset row counts and byte volumes for
//! every table in a [`CompiledPolicyPlan`] (`unbak-policy`) using [`CatalogTableDto`] metadata,
//! optionally calibrated from the latest completed run manifest for the same policy and
//! connection.
//!
//! # Data safety
//!
//! This module operates strictly on catalog metadata, compiled subsetting topology, and aggregate
//! partition row/byte counters. It never reads source backup pages or raw/unmasked cell values.

use std::collections::BTreeMap;
use std::sync::Arc;

use unbak_core::{Catalog, ColumnMeta, ForeignKeyMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel as PolicyClassificationLabel, ColumnPolicy, ColumnRule, CompiledPolicyPlan,
    CycleBreakEdge, EnvironmentTag, LookupTableMode, OutOfSubsetTableMode, PolicyCompiler,
    PolicySpec, PolicyState, RowPredicate, SubsetTableRole, SubsetTarget, SubsettingConfig,
    TableMode as PolicyTableMode, TablePolicy, VirtualForeignKey,
};
use unbak_types::{LogicalType, NativeType};
use uuid::Uuid;

use crate::error::{Result, ServerError};
use crate::models::{
    CatalogTableDto, LookupTableMode as ServerLookupTableMode,
    OutOfSubsetTableMode as ServerOutOfSubsetTableMode, PolicyDefinition, PolicyEnvironment,
    PolicySubsetEstimateResponse, SubsetEstimateProvenance, SubsetEstimateRole,
    TableMode as ServerTableMode, TableSubsetEstimate,
};

/// Observed per-table row and byte counters aggregated from completed partitions of a prior run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TableRunStats {
    /// Total rows read from the source across completed partitions of this table.
    pub rows_in: u64,
    /// Total rows written to the sink across completed partitions of this table.
    pub rows_out: u64,
    /// Total bytes written to the sink across completed partitions of this table.
    pub bytes_written: u64,
}

/// Calibration snapshot extracted from the latest completed run for the same policy and connection.
#[derive(Debug, Clone, PartialEq)]
pub struct RunCalibrationData {
    /// Completed run identifier used for calibration.
    pub run_id: Uuid,
    /// Target sample percentage configured on the run's policy version, if subsetting was enabled.
    pub sample_percent: Option<f64>,
    /// Root predicate configured on the run's policy version, if any.
    pub root_predicate: Option<String>,
    /// Observed per-table aggregate counters keyed by `(schema_name, table_name)`.
    pub per_table: BTreeMap<(String, String), TableRunStats>,
}

/// Borrowed inputs for [`compute_policy_subset_estimate`].
#[derive(Debug)]
pub struct PolicySubsetEstimateInput<'a> {
    /// Target policy identifier.
    pub policy_id: Uuid,
    /// Target policy version number (or `0` for unsaved drafts without a version).
    pub policy_version: u32,
    /// Resolved snapshot identifier, if any snapshot exists for the policy connection.
    pub snapshot_id: Option<Uuid>,
    /// Policy target environment.
    pub environment: PolicyEnvironment,
    /// Policy definition to evaluate (saved version or unsaved draft).
    pub definition: &'a PolicyDefinition,
    /// Catalog tables discovered in the resolved snapshot.
    pub catalog_tables: &'a [CatalogTableDto],
    /// Optional calibration data from the latest completed run for this policy and connection.
    pub run_calibration: Option<&'a RunCalibrationData>,
}

/// Owned metadata snapshot loaded from [`crate::store::MetadataStore`] so
/// [`compute_policy_subset_estimate`] can run on a blocking worker thread after the store read
/// lock is dropped.
#[derive(Debug)]
pub struct PolicySubsetEstimateContext {
    /// Target policy identifier.
    pub policy_id: Uuid,
    /// Target policy version number.
    pub policy_version: u32,
    /// Resolved snapshot identifier, if any snapshot exists for the policy connection.
    pub snapshot_id: Option<Uuid>,
    /// Policy target environment.
    pub environment: PolicyEnvironment,
    /// Policy definition to evaluate.
    pub definition: PolicyDefinition,
    /// Catalog tables discovered in the resolved snapshot (shared via `Arc` for O(1) read-lock cloning).
    pub catalog_tables: Arc<Vec<CatalogTableDto>>,
    /// Optional calibration data from the latest completed run for this policy and connection.
    pub run_calibration: Option<RunCalibrationData>,
}

impl PolicySubsetEstimateContext {
    /// Borrow this owned context as a [`PolicySubsetEstimateInput`].
    #[must_use]
    pub fn as_input(&self) -> PolicySubsetEstimateInput<'_> {
        PolicySubsetEstimateInput {
            policy_id: self.policy_id,
            policy_version: self.policy_version,
            snapshot_id: self.snapshot_id,
            environment: self.environment,
            definition: &self.definition,
            catalog_tables: self.catalog_tables.as_slice(),
            run_calibration: self.run_calibration.as_ref(),
        }
    }
}

/// Round a `[0.0, 1.0]` ratio to a percentage in `[0.0, 100.0]` with 1 decimal place.
#[must_use]
fn ratio_to_pct(ratio: f64) -> f64 {
    ((ratio.clamp(0.0, 1.0) * 1000.0).round()) / 10.0
}

/// Scale a catalog count by a `[0.0, 1.0]` retention ratio, clamping to `[0, source]`.
#[must_use]
#[expect(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]
fn scale_count(source: u64, ratio: f64) -> u64 {
    let clamped = ratio.clamp(0.0, 1.0);
    let scaled = ((source as f64) * clamped).round();
    if !scaled.is_finite() || scaled <= 0.0 {
        0
    } else {
        (scaled as u64).min(source)
    }
}

/// Compute reduction percentage `(1 - output / source) * 100` rounded to 1 decimal place.
#[must_use]
#[expect(clippy::cast_precision_loss)]
fn reduction_pct(source: Option<u64>, output: Option<u64>) -> Option<f64> {
    let (src, out) = (source?, output?);
    if src == 0 {
        return Some(0.0);
    }
    let ratio = 1.0 - (out.min(src) as f64 / src as f64);
    Some(ratio_to_pct(ratio))
}

#[must_use]
const fn map_environment(env: PolicyEnvironment) -> EnvironmentTag {
    match env {
        PolicyEnvironment::LowerEnv => EnvironmentTag::LowerEnv,
        PolicyEnvironment::ProdAnalytics => EnvironmentTag::ProdAnalytics,
    }
}

#[must_use]
const fn map_table_mode(mode: ServerTableMode) -> PolicyTableMode {
    match mode {
        ServerTableMode::DeIdentify => PolicyTableMode::DeIdentify,
        ServerTableMode::FullRefreshAppend => PolicyTableMode::FullRefreshAppend,
        ServerTableMode::Truncate => PolicyTableMode::Truncate,
        ServerTableMode::PreserveDestination => PolicyTableMode::PreserveDestination,
        ServerTableMode::Incremental => PolicyTableMode::Incremental,
    }
}

#[must_use]
const fn unmap_table_mode(mode: PolicyTableMode) -> ServerTableMode {
    match mode {
        PolicyTableMode::DeIdentify => ServerTableMode::DeIdentify,
        PolicyTableMode::FullRefreshAppend => ServerTableMode::FullRefreshAppend,
        PolicyTableMode::Truncate => ServerTableMode::Truncate,
        PolicyTableMode::PreserveDestination => ServerTableMode::PreserveDestination,
        PolicyTableMode::Incremental => ServerTableMode::Incremental,
    }
}

#[must_use]
const fn map_lookup_mode(mode: ServerLookupTableMode) -> LookupTableMode {
    match mode {
        ServerLookupTableMode::Full => LookupTableMode::Full,
        ServerLookupTableMode::ReferencedOnly => LookupTableMode::ReferencedOnly,
    }
}

#[must_use]
const fn map_out_of_subset_mode(mode: ServerOutOfSubsetTableMode) -> OutOfSubsetTableMode {
    match mode {
        ServerOutOfSubsetTableMode::Full => OutOfSubsetTableMode::Full,
        ServerOutOfSubsetTableMode::Truncate => OutOfSubsetTableMode::Truncate,
    }
}

/// Parse a catalog logical-type string into a [`LogicalType`], falling back to `String` for
/// estimation-only catalog compilation where only column names and PK/FK topology are inspected.
#[must_use]
fn parse_logical_type(raw: &str) -> LogicalType {
    match raw.trim().to_ascii_lowercase().as_str() {
        "bool" | "boolean" => LogicalType::Boolean,
        "int8" => LogicalType::Int8,
        "int16" => LogicalType::Int16,
        "int32" => LogicalType::Int32,
        "int64" => LogicalType::Int64,
        "float32" => LogicalType::Float32,
        "float64" => LogicalType::Float64,
        "binary" => LogicalType::Binary,
        "date" | "date32" => LogicalType::Date32,
        "uuid" => LogicalType::Uuid,
        _ => LogicalType::Utf8,
    }
}

/// Build a [`Catalog`] and [`PolicySpec`] suitable for compiling a [`CompiledPolicyPlan`] via
/// [`PolicyCompiler::compile_policy_preview`].
fn compile_subset_plan(
    input: &PolicySubsetEstimateInput<'_>,
    catalog_by_key: &BTreeMap<(&str, &str), &CatalogTableDto>,
) -> Result<CompiledPolicyPlan> {
    let mut catalog_tables = Vec::with_capacity(input.catalog_tables.len());
    for tbl in input.catalog_tables {
        let columns: Vec<ColumnMeta> = if tbl.columns.is_empty() {
            // Synthetic fallback column so tables without discovered columns still compile cleanly.
            vec![ColumnMeta {
                name: "_row_id".to_owned(),
                logical_type: LogicalType::Int64,
                nullable: false,
                native_type: NativeType::new("bigint"),
                is_primary_key: false,
                ordinal: 0,
            }]
        } else {
            tbl.columns
                .iter()
                .enumerate()
                .map(|(idx, c)| ColumnMeta {
                    name: c.name.clone(),
                    logical_type: parse_logical_type(&c.logical_type),
                    nullable: c.nullable,
                    native_type: NativeType::new(c.native_type.as_str()),
                    is_primary_key: c.is_primary_key,
                    ordinal: u32::try_from(idx).unwrap_or(u32::MAX),
                })
                .collect()
        };

        let foreign_keys: Vec<ForeignKeyMeta> = tbl
            .foreign_keys
            .iter()
            .map(|fk| ForeignKeyMeta {
                name: fk.constraint_name.clone(),
                columns: fk.columns.clone(),
                referenced_table: TableId::new(&fk.referenced_schema, &fk.referenced_table),
                referenced_columns: fk.referenced_columns.clone(),
            })
            .collect();

        catalog_tables.push(TableMeta {
            id: TableId::new(&tbl.schema_name, &tbl.table_name),
            columns,
            primary_key: tbl.primary_key.clone(),
            foreign_keys,
            estimated_rows: tbl.estimated_rows,
            estimated_bytes: tbl.estimated_bytes,
        });
    }

    let mut policy_tables = Vec::with_capacity(input.definition.tables.len());
    for rule in &input.definition.tables {
        let Some(cat_tbl) =
            catalog_by_key.get(&(rule.schema_name.as_str(), rule.table_name.as_str()))
        else {
            // Policy table is absent from the resolved snapshot catalog; synthesize a stub so
            // estimation can still report missing stats instead of failing on stale catalog data.
            let stub_id = TableId::new(&rule.schema_name, &rule.table_name);
            let stub_col = rule
                .columns
                .first()
                .map_or_else(|| "_row_id".to_owned(), |c| c.column.clone());
            catalog_tables.push(TableMeta {
                id: stub_id.clone(),
                columns: vec![ColumnMeta {
                    name: stub_col.clone(),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    native_type: NativeType::new("nvarchar"),
                    is_primary_key: false,
                    ordinal: 0,
                }],
                primary_key: Vec::new(),
                foreign_keys: Vec::new(),
                estimated_rows: None,
                estimated_bytes: None,
            });
            policy_tables.push(TablePolicy {
                table: stub_id,
                mode: map_table_mode(rule.mode),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![ColumnPolicy {
                    name: stub_col,
                    output_name: None,
                    rule: ColumnRule::Keep,
                    entity_override: None,
                    comment: None,
                    fk_override: false,
                }],
                row_rules: Vec::new(),
                incremental: None,
                where_filter: None,
            });
            continue;
        };

        // Pick a valid catalog column for compilation so unrelated draft column-rule states
        // (such as empty allow-lists or lower-env guard warnings) never block subset sizing.
        let valid_col_name = cat_tbl
            .columns
            .first()
            .map_or_else(|| "_row_id".to_owned(), |c| c.name.clone());

        policy_tables.push(TablePolicy {
            table: TableId::new(&rule.schema_name, &rule.table_name),
            mode: map_table_mode(rule.mode),
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: vec![ColumnPolicy {
                name: valid_col_name,
                output_name: None,
                rule: ColumnRule::Keep,
                entity_override: None,
                comment: None,
                fk_override: false,
            }],
            row_rules: Vec::new(),
            incremental: None,
            where_filter: None,
        });
    }

    let subsetting = match input.definition.subsetting.as_ref() {
        Some(cfg) => {
            let mut targets = Vec::with_capacity(cfg.targets.len());
            for target in &cfg.targets {
                let root_predicate = match target.root_predicate.as_deref().map(str::trim) {
                    Some(raw) if !raw.is_empty() => {
                        Some(RowPredicate::parse(raw).map_err(|err| {
                            ServerError::Validation(format!(
                                "invalid subsetting root_predicate for `{}.{}`: {err}",
                                target.target_schema, target.target_table
                            ))
                        })?)
                    }
                    _ => None,
                };
                targets.push(SubsetTarget {
                    target_table: TableId::new(&target.target_schema, &target.target_table),
                    sample_percent: target.sample_percent,
                    root_predicate,
                });
            }
            Some(SubsettingConfig {
                targets,
                seed_ref: cfg.seed_ref.clone(),
                lookup_mode: map_lookup_mode(cfg.lookup_mode),
                out_of_subset_mode: map_out_of_subset_mode(cfg.out_of_subset_mode),
                cycle_break_edges: cfg
                    .cycle_break_edges
                    .iter()
                    .map(|e| CycleBreakEdge {
                        from_table: TableId::new(&e.from_schema, &e.from_table),
                        constraint_name: e.constraint_name.clone(),
                    })
                    .collect(),
                virtual_foreign_keys: Vec::new(),
            })
        }
        None => None,
    };

    let virtual_foreign_keys: Vec<VirtualForeignKey> = input
        .definition
        .effective_virtual_foreign_keys()
        .into_iter()
        .map(|vfk| VirtualForeignKey {
            name: vfk.name.clone(),
            child_table: TableId::new(&vfk.child_schema, &vfk.child_table),
            child_columns: vfk.child_columns.clone(),
            parent_table: TableId::new(&vfk.parent_schema, &vfk.parent_table),
            parent_columns: vfk.parent_columns.clone(),
        })
        .collect();

    let catalog = Catalog {
        source_kind: "subset_estimate".to_owned(),
        database_name: Some("catalog".to_owned()),
        snapshot_id: input.snapshot_id.map(|id| id.to_string()),
        tables: catalog_tables,
    };
    let spec = PolicySpec {
        id: input.policy_id.to_string(),
        version: input.policy_version,
        environment: map_environment(input.environment),
        state: PolicyState::Draft,
        tables: policy_tables,
        subsetting,
        virtual_foreign_keys,
    };

    // Populate Public classification labels for all catalog columns so PolicyCompiler focuses
    // purely on subsetting topology, FK cycles, and root predicate validation without rejecting
    // unclassified draft columns.
    let mut classifications: BTreeMap<TableId, BTreeMap<String, PolicyClassificationLabel>> =
        BTreeMap::new();
    for tbl in &catalog.tables {
        let mut col_labels = BTreeMap::new();
        for col in &tbl.columns {
            col_labels.insert(col.name.clone(), PolicyClassificationLabel::Public);
        }
        classifications.insert(tbl.id.clone(), col_labels);
    }

    PolicyCompiler::compile_policy_preview(&spec, &catalog, &classifications)
        .map_err(|err| ServerError::Validation(format!("subsetting plan error: {err}")))
}

/// Compute calibrated retention ratio for a downstream or upstream lookup table using a prior
/// completed run's manifest counters, scaled linearly when `sample_percent` changed.
#[must_use]
#[expect(clippy::cast_precision_loss)]
fn calibrated_ratio_for_table(
    calibration: &RunCalibrationData,
    schema_name: &str,
    table_name: &str,
    current_sample_percent: f64,
) -> Option<f64> {
    let stats = calibration
        .per_table
        .get(&(schema_name.to_owned(), table_name.to_owned()))?;
    if stats.rows_in == 0 {
        return None;
    }
    let observed = (stats.rows_out as f64 / stats.rows_in as f64).clamp(0.0, 1.0);
    let scaled = match calibration.sample_percent {
        Some(prev_pct)
            if prev_pct.is_finite()
                && prev_pct > 0.0
                && (prev_pct - current_sample_percent).abs() > f64::EPSILON =>
        {
            let factor = current_sample_percent / prev_pct;
            (observed * factor).clamp(0.0, 1.0)
        }
        _ => observed,
    };
    Some(scaled)
}

/// Compute a deterministic, server-authoritative subset row and byte estimate for a policy
/// definition against catalog metadata and optional prior-run calibration stats.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the policy's subsetting configuration is invalid
/// (for example, an unresolved FK cycle, invalid `sample_percent`, or invalid `root_predicate`).
#[expect(clippy::too_many_lines)]
pub fn compute_policy_subset_estimate(
    input: &PolicySubsetEstimateInput<'_>,
) -> Result<PolicySubsetEstimateResponse> {
    let catalog_by_key: BTreeMap<(&str, &str), &CatalogTableDto> = input
        .catalog_tables
        .iter()
        .map(|t| ((t.schema_name.as_str(), t.table_name.as_str()), t))
        .collect();

    let compiled = compile_subset_plan(input, &catalog_by_key)?;
    let subsetting_cfg = input.definition.subsetting.as_ref();
    let default_sample_percent = subsetting_cfg
        .and_then(|c| c.targets.first())
        .map_or(100.0_f64, |t| t.sample_percent);
    let default_proportional_ratio = (default_sample_percent / 100.0).clamp(0.0, 1.0);
    let has_root_predicate = subsetting_cfg.is_some_and(|c| {
        c.targets.iter().any(|t| {
            t.root_predicate
                .as_deref()
                .is_some_and(|p| !p.trim().is_empty())
        })
    });

    let mut tables = Vec::new();
    let mut ratio_by_table: BTreeMap<TableId, f64> = BTreeMap::new();
    let mut used_run_calibration = false;

    let mut sum_source_rows: u64 = 0;
    let mut any_source_rows = false;
    let mut sum_output_rows: u64 = 0;
    let mut any_output_rows = false;

    let mut sum_source_bytes: u64 = 0;
    let mut any_source_bytes = false;
    let mut sum_output_bytes: u64 = 0;
    let mut any_output_bytes = false;

    let mut missing_stats_tables: Vec<String> = Vec::new();

    for wave in &compiled.waves {
        let wave_index = u32::try_from(wave.index).unwrap_or(u32::MAX);
        for step in &wave.tables {
            let schema_name = step.table.schema.as_str();
            let table_name = step.table.name.as_str();
            let table_ref = format!("{schema_name}.{table_name}");
            let cat_tbl = catalog_by_key.get(&(schema_name, table_name)).copied();

            let source_rows = cat_tbl.and_then(|t| t.estimated_rows);
            let source_bytes = cat_tbl.and_then(|t| t.estimated_bytes);
            if source_rows.is_none() || source_bytes.is_none() {
                missing_stats_tables.push(table_ref.clone());
            }

            let (role, ratio, calibrated) = match &step.role {
                SubsetTableRole::Truncate => (SubsetEstimateRole::Truncate, 0.0, false),
                SubsetTableRole::PreserveDestination => {
                    (SubsetEstimateRole::PreserveDestination, 0.0, false)
                }
                SubsetTableRole::Incremental => (SubsetEstimateRole::Incremental, 1.0, false),
                SubsetTableRole::Full => (SubsetEstimateRole::Full, 1.0, false),
                SubsetTableRole::Root {
                    sample_percent: root_pct,
                    parent_filters,
                    ..
                } => {
                    let root_ratio = (*root_pct / 100.0).clamp(0.0, 1.0);
                    let combined_ratio = if parent_filters.is_empty() {
                        root_ratio
                    } else {
                        let parent_ratio = parent_filters.iter().fold(1.0_f64, |acc, f| {
                            acc * ratio_by_table
                                .get(&f.referenced_key_set.source_table)
                                .copied()
                                .unwrap_or(default_proportional_ratio)
                        });
                        // Independent union approximation: P(root OR parent) = 1 - (1 - r)(1 - p).
                        (1.0 - (1.0 - root_ratio) * (1.0 - parent_ratio)).clamp(0.0, 1.0)
                    };
                    (SubsetEstimateRole::Root, combined_ratio, false)
                }
                SubsetTableRole::Downstream { parent_filters } => {
                    if let Some(cal_ratio) = input.run_calibration.and_then(|cal| {
                        calibrated_ratio_for_table(
                            cal,
                            schema_name,
                            table_name,
                            default_sample_percent,
                        )
                    }) {
                        used_run_calibration = true;
                        (SubsetEstimateRole::Downstream, cal_ratio, true)
                    } else {
                        let propagated = if parent_filters.is_empty() {
                            default_proportional_ratio
                        } else {
                            parent_filters.iter().fold(1.0_f64, |acc, f| {
                                acc * ratio_by_table
                                    .get(&f.referenced_key_set.source_table)
                                    .copied()
                                    .unwrap_or(default_proportional_ratio)
                            })
                        };
                        (SubsetEstimateRole::Downstream, propagated, false)
                    }
                }
                SubsetTableRole::UpstreamLookup { child_filters } => {
                    if let Some(cal_ratio) = input.run_calibration.and_then(|cal| {
                        calibrated_ratio_for_table(
                            cal,
                            schema_name,
                            table_name,
                            default_sample_percent,
                        )
                    }) {
                        used_run_calibration = true;
                        (SubsetEstimateRole::UpstreamLookup, cal_ratio, true)
                    } else {
                        let propagated = if child_filters.is_empty() {
                            default_proportional_ratio
                        } else {
                            // Lookup retains rows referenced by ANY child (union approximation).
                            let none_kept = child_filters.iter().fold(1.0_f64, |acc, f| {
                                let child_r = ratio_by_table
                                    .get(&f.referenced_key_set.source_table)
                                    .copied()
                                    .unwrap_or(default_proportional_ratio);
                                acc * (1.0 - child_r)
                            });
                            (1.0 - none_kept).clamp(0.0, 1.0)
                        };
                        (SubsetEstimateRole::UpstreamLookup, propagated, false)
                    }
                }
            };
            ratio_by_table.insert(step.table.clone(), ratio);

            let (estimated_output_rows, estimated_output_bytes) = if matches!(
                role,
                SubsetEstimateRole::Truncate | SubsetEstimateRole::PreserveDestination
            ) {
                (Some(0), Some(0))
            } else {
                (
                    source_rows.map(|r| scale_count(r, ratio)),
                    source_bytes.map(|b| scale_count(b, ratio)),
                )
            };

            if let Some(r) = source_rows {
                sum_source_rows = sum_source_rows.saturating_add(r);
                any_source_rows = true;
            }
            if let Some(r) = estimated_output_rows {
                sum_output_rows = sum_output_rows.saturating_add(r);
                any_output_rows = true;
            }
            if let Some(b) = source_bytes {
                sum_source_bytes = sum_source_bytes.saturating_add(b);
                any_source_bytes = true;
            }
            if let Some(b) = estimated_output_bytes {
                sum_output_bytes = sum_output_bytes.saturating_add(b);
                any_output_bytes = true;
            }

            tables.push(TableSubsetEstimate {
                schema_name: schema_name.to_owned(),
                table_name: table_name.to_owned(),
                table_ref,
                wave_index,
                mode: unmap_table_mode(step.mode),
                role,
                source_rows,
                source_bytes,
                estimated_output_rows,
                estimated_output_bytes,
                row_retention_pct: ratio_to_pct(ratio),
                calibrated,
            });
        }
    }

    let is_empty = tables.is_empty();
    let total_source_rows = if is_empty {
        Some(0)
    } else if any_source_rows {
        Some(sum_source_rows)
    } else {
        None
    };
    let total_estimated_output_rows = if is_empty {
        Some(0)
    } else if any_output_rows {
        Some(sum_output_rows)
    } else {
        None
    };
    let total_source_bytes = if is_empty {
        Some(0)
    } else if any_source_bytes {
        Some(sum_source_bytes)
    } else {
        None
    };
    let total_estimated_output_bytes = if is_empty {
        Some(0)
    } else if any_output_bytes {
        Some(sum_output_bytes)
    } else {
        None
    };

    let mut caveats = Vec::new();
    if has_root_predicate {
        caveats.push(
            "Root filter predicate is active: row and byte estimates are approximations because predicate selectivity is not evaluated against source backup pages."
                .to_owned(),
        );
    }
    if input.snapshot_id.is_none() || input.catalog_tables.is_empty() {
        caveats.push(
            "No discovered catalog snapshot statistics are available for this connection; row and byte totals are unknown until discovery completes."
                .to_owned(),
        );
    } else if !missing_stats_tables.is_empty() {
        let count = missing_stats_tables.len();
        let preview_names: Vec<&str> = missing_stats_tables
            .iter()
            .take(3)
            .map(String::as_str)
            .collect();
        let suffix = if count > 3 {
            format!(" and {} more", count - 3)
        } else {
            String::new()
        };
        caveats.push(format!(
            "Partial catalog coverage: {count} table{} ({}{}) {} missing row or byte statistics and {} excluded from totals rather than counted as 0.",
            if count == 1 { "" } else { "s" },
            preview_names.join(", "),
            suffix,
            if count == 1 { "is" } else { "are" },
            if count == 1 { "is" } else { "are" },
        ));
    }

    let (provenance, calibrated_run_id) = if used_run_calibration {
        (
            SubsetEstimateProvenance::RunCalibrated,
            input.run_calibration.map(|c| c.run_id),
        )
    } else {
        (SubsetEstimateProvenance::CatalogHeuristic, None)
    };

    Ok(PolicySubsetEstimateResponse {
        policy_id: input.policy_id,
        snapshot_id: input.snapshot_id,
        provenance,
        calibrated_run_id,
        subsetting_enabled: subsetting_cfg.is_some(),
        total_source_rows,
        total_estimated_output_rows,
        total_source_bytes,
        total_estimated_output_bytes,
        row_reduction_pct: reduction_pct(total_source_rows, total_estimated_output_rows),
        byte_reduction_pct: reduction_pct(total_source_bytes, total_estimated_output_bytes),
        tables_with_missing_stats: u32::try_from(missing_stats_tables.len()).unwrap_or(u32::MAX),
        wave_count: u32::try_from(compiled.waves.len()).unwrap_or(u32::MAX),
        tables,
        caveats,
    })
}

/// Compute the deterministic topological table wave order for a pipeline run using the same
/// [`PolicyCompiler::compile_policy_preview`] wave schedule executed by `unbak-worker`.
///
/// When `selected_tables` is provided for a selective run, waves are filtered to only the selected
/// tables and empty waves are omitted so returned wave indices remain contiguous (`0..waves.len()`).
/// Falls back to a single wave containing all planned tables if policy compilation fails.
#[must_use]
pub(crate) fn compute_table_wave_order(
    input: &PolicySubsetEstimateInput<'_>,
    selected_tables: Option<&std::collections::HashSet<String>>,
) -> Vec<Vec<String>> {
    let catalog_by_key: BTreeMap<(&str, &str), &CatalogTableDto> = input
        .catalog_tables
        .iter()
        .map(|t| ((t.schema_name.as_str(), t.table_name.as_str()), t))
        .collect();

    if let Ok(compiled) = compile_subset_plan(input, &catalog_by_key) {
        let mut waves: Vec<Vec<String>> = Vec::with_capacity(compiled.waves.len());
        for wave in &compiled.waves {
            let mut wave_tables: Vec<String> = wave
                .tables
                .iter()
                .map(|step| format!("{}.{}", step.table.schema, step.table.name))
                .filter(|table_ref| {
                    selected_tables
                        .is_none_or(|selected| selected.contains(&table_ref.to_ascii_lowercase()))
                })
                .collect();
            if !wave_tables.is_empty() {
                wave_tables.sort();
                wave_tables.dedup();
                waves.push(wave_tables);
            }
        }
        if !waves.is_empty() {
            return waves;
        }
    }

    let mut fallback: Vec<String> = input
        .definition
        .tables
        .iter()
        .map(|t| format!("{}.{}", t.schema_name, t.table_name))
        .filter(|table_ref| {
            selected_tables
                .is_none_or(|selected| selected.contains(&table_ref.to_ascii_lowercase()))
        })
        .collect();
    fallback.sort();
    fallback.dedup();
    if fallback.is_empty() {
        Vec::new()
    } else {
        vec![fallback]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        CatalogColumnDto, CatalogFkDto, ColumnAction, PolicyColumnRule, PolicySubsettingConfig,
        PolicyTableRule,
    };

    fn make_col(name: &str, logical_type: &str) -> CatalogColumnDto {
        CatalogColumnDto {
            id: Uuid::new_v4(),
            name: name.to_owned(),
            logical_type: logical_type.to_owned(),
            native_type: logical_type.to_owned(),
            nullable: false,
            is_primary_key: false,
            ordinal: 1,
            unsupported_reason: None,
            description: None,
            classification_label: None,
        }
    }

    fn sample_catalog() -> Vec<CatalogTableDto> {
        vec![
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                estimated_rows: Some(500_000),
                estimated_bytes: Some(380_000_000),
                description: None,
                columns: vec![
                    make_col("patient_id", "int64"),
                    make_col("region_code", "string"),
                ],
                foreign_keys: vec![CatalogFkDto {
                    constraint_name: "FK_Patients_Regions".to_owned(),
                    columns: vec!["region_code".to_owned()],
                    referenced_schema: "dbo".to_owned(),
                    referenced_table: "Regions".to_owned(),
                    referenced_columns: vec!["region_code".to_owned()],
                }],
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Encounters".to_owned(),
                primary_key: vec!["encounter_id".to_owned()],
                estimated_rows: Some(1_850_000),
                estimated_bytes: Some(1_380_000_000),
                description: None,
                columns: vec![
                    make_col("encounter_id", "int64"),
                    make_col("patient_id", "int64"),
                ],
                foreign_keys: vec![CatalogFkDto {
                    constraint_name: "FK_Encounters_Patients".to_owned(),
                    columns: vec!["patient_id".to_owned()],
                    referenced_schema: "dbo".to_owned(),
                    referenced_table: "Patients".to_owned(),
                    referenced_columns: vec!["patient_id".to_owned()],
                }],
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Regions".to_owned(),
                primary_key: vec!["region_code".to_owned()],
                estimated_rows: Some(100),
                estimated_bytes: Some(10_000),
                description: None,
                columns: vec![make_col("region_code", "string")],
                foreign_keys: Vec::new(),
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "FeatureKeys".to_owned(),
                primary_key: vec!["key_id".to_owned()],
                estimated_rows: Some(100_000),
                estimated_bytes: Some(80_000_000),
                description: None,
                columns: vec![make_col("key_id", "int64")],
                foreign_keys: Vec::new(),
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "AuditLogs".to_owned(),
                primary_key: vec!["log_id".to_owned()],
                estimated_rows: Some(250_000),
                estimated_bytes: Some(120_000_000),
                description: None,
                columns: vec![make_col("log_id", "int64")],
                foreign_keys: Vec::new(),
            },
        ]
    }

    fn rule(table: &str, col: &str, mode: ServerTableMode) -> PolicyTableRule {
        PolicyTableRule {
            schema_name: "dbo".to_owned(),
            table_name: table.to_owned(),
            mode,
            entity_type: None,
            entity_key_column: None,
            incremental: None,
            columns: vec![PolicyColumnRule {
                column: col.to_owned(),
                output_name: None,
                action: ColumnAction::Keep,
                classification: None,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            }],
            rows: Vec::new(),
            where_filter: None,
        }
    }

    #[test]
    fn computes_catalog_heuristic_across_all_roles() {
        let catalog = sample_catalog();
        let def = PolicyDefinition {
            tables: vec![
                rule("Patients", "patient_id", ServerTableMode::DeIdentify),
                rule("Encounters", "encounter_id", ServerTableMode::DeIdentify),
                rule("Regions", "region_code", ServerTableMode::DeIdentify),
                rule("FeatureKeys", "key_id", ServerTableMode::DeIdentify),
                rule("AuditLogs", "log_id", ServerTableMode::Truncate),
            ],
            subsetting: Some(PolicySubsettingConfig {
                targets: vec![crate::models::PolicySubsetTarget {
                    target_schema: "dbo".to_owned(),
                    target_table: "Patients".to_owned(),
                    sample_percent: 10.0,
                    root_predicate: None,
                }],
                seed_ref: "lower-env-seed-v1".to_owned(),
                lookup_mode: ServerLookupTableMode::ReferencedOnly,
                out_of_subset_mode: ServerOutOfSubsetTableMode::Full,
                cycle_break_edges: Vec::new(),
                virtual_foreign_keys: Vec::new(),
            }),
            virtual_foreign_keys: Vec::new(),
        };

        let est = compute_policy_subset_estimate(&PolicySubsetEstimateInput {
            policy_id: Uuid::new_v4(),
            policy_version: 1,
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &def,
            catalog_tables: &catalog,
            run_calibration: None,
        })
        .expect("estimate succeeds");

        assert_eq!(est.provenance, SubsetEstimateProvenance::CatalogHeuristic);
        assert!(est.calibrated_run_id.is_none());
        assert!(est.subsetting_enabled);
        assert!(est.caveats.is_empty());
        assert_eq!(est.tables_with_missing_stats, 0);

        let by_ref: BTreeMap<&str, &TableSubsetEstimate> = est
            .tables
            .iter()
            .map(|t| (t.table_ref.as_str(), t))
            .collect();
        assert_eq!(by_ref["dbo.Patients"].role, SubsetEstimateRole::Root);
        assert_eq!(by_ref["dbo.Patients"].estimated_output_rows, Some(50_000));
        assert_eq!(
            by_ref["dbo.Encounters"].role,
            SubsetEstimateRole::Downstream
        );
        assert_eq!(
            by_ref["dbo.Encounters"].estimated_output_rows,
            Some(185_000)
        );
        assert_eq!(
            by_ref["dbo.Regions"].role,
            SubsetEstimateRole::UpstreamLookup
        );
        assert_eq!(by_ref["dbo.Regions"].estimated_output_rows, Some(10));
        assert_eq!(by_ref["dbo.FeatureKeys"].role, SubsetEstimateRole::Full);
        assert_eq!(
            by_ref["dbo.FeatureKeys"].estimated_output_rows,
            Some(100_000)
        );
        assert_eq!(by_ref["dbo.AuditLogs"].role, SubsetEstimateRole::Truncate);
        assert_eq!(by_ref["dbo.AuditLogs"].estimated_output_rows, Some(0));
        assert_eq!(by_ref["dbo.AuditLogs"].estimated_output_bytes, Some(0));

        assert_eq!(est.total_source_rows, Some(2_700_100));
        assert_eq!(est.total_estimated_output_rows, Some(335_010));
    }

    #[test]
    fn preserve_destination_table_reports_preserved_role_and_zero_output() {
        let catalog = sample_catalog();
        let def = PolicyDefinition {
            tables: vec![
                rule("Patients", "patient_id", ServerTableMode::DeIdentify),
                rule("AuditLogs", "log_id", ServerTableMode::PreserveDestination),
            ],
            subsetting: Some(PolicySubsettingConfig {
                targets: vec![crate::models::PolicySubsetTarget {
                    target_schema: "dbo".to_owned(),
                    target_table: "Patients".to_owned(),
                    sample_percent: 10.0,
                    root_predicate: None,
                }],
                seed_ref: "lower-env-seed-v1".to_owned(),
                lookup_mode: ServerLookupTableMode::Full,
                out_of_subset_mode: ServerOutOfSubsetTableMode::Full,
                cycle_break_edges: Vec::new(),
                virtual_foreign_keys: Vec::new(),
            }),
            virtual_foreign_keys: Vec::new(),
        };

        let est = compute_policy_subset_estimate(&PolicySubsetEstimateInput {
            policy_id: Uuid::new_v4(),
            policy_version: 1,
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &def,
            catalog_tables: &catalog,
            run_calibration: None,
        })
        .expect("estimate succeeds");

        let audit = est
            .tables
            .iter()
            .find(|t| t.table_ref == "dbo.AuditLogs")
            .expect("AuditLogs estimate");
        assert_eq!(audit.mode, ServerTableMode::PreserveDestination);
        assert_eq!(audit.role, SubsetEstimateRole::PreserveDestination);
        assert_eq!(audit.estimated_output_rows, Some(0));
        assert_eq!(audit.estimated_output_bytes, Some(0));
        assert!((audit.row_retention_pct - 0.0).abs() < f64::EPSILON);
    }

    #[test]
    fn calibrates_downstream_and_lookup_from_completed_run() {
        let catalog = sample_catalog();
        let def = PolicyDefinition {
            tables: vec![
                rule("Patients", "patient_id", ServerTableMode::DeIdentify),
                rule("Encounters", "encounter_id", ServerTableMode::DeIdentify),
                rule("Regions", "region_code", ServerTableMode::DeIdentify),
            ],
            subsetting: Some(PolicySubsettingConfig {
                targets: vec![crate::models::PolicySubsetTarget {
                    target_schema: "dbo".to_owned(),
                    target_table: "Patients".to_owned(),
                    sample_percent: 10.0,
                    root_predicate: Some("region_code = 'US'".to_owned()),
                }],
                seed_ref: "lower-env-seed-v1".to_owned(),
                lookup_mode: ServerLookupTableMode::ReferencedOnly,
                out_of_subset_mode: ServerOutOfSubsetTableMode::Full,
                cycle_break_edges: Vec::new(),
                virtual_foreign_keys: Vec::new(),
            }),
            virtual_foreign_keys: Vec::new(),
        };

        let run_id = Uuid::new_v4();
        let mut per_table = BTreeMap::new();
        per_table.insert(
            ("dbo".to_owned(), "Encounters".to_owned()),
            TableRunStats {
                rows_in: 1_000_000,
                rows_out: 150_000, // 15% observed retention
                bytes_written: 100_000_000,
            },
        );
        per_table.insert(
            ("dbo".to_owned(), "Regions".to_owned()),
            TableRunStats {
                rows_in: 100,
                rows_out: 40, // 40% observed retention
                bytes_written: 4_000,
            },
        );
        let calibration = RunCalibrationData {
            run_id,
            sample_percent: Some(10.0),
            root_predicate: Some("region_code = 'US'".to_owned()),
            per_table,
        };

        let est = compute_policy_subset_estimate(&PolicySubsetEstimateInput {
            policy_id: Uuid::new_v4(),
            policy_version: 2,
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &def,
            catalog_tables: &catalog,
            run_calibration: Some(&calibration),
        })
        .expect("calibrated estimate succeeds");

        assert_eq!(est.provenance, SubsetEstimateProvenance::RunCalibrated);
        assert_eq!(est.calibrated_run_id, Some(run_id));
        assert!(
            est.caveats
                .iter()
                .any(|c| c.contains("Root filter predicate")),
            "expected root_predicate caveat, got {:?}",
            est.caveats
        );

        let by_ref: BTreeMap<&str, &TableSubsetEstimate> = est
            .tables
            .iter()
            .map(|t| (t.table_ref.as_str(), t))
            .collect();
        assert!(by_ref["dbo.Encounters"].calibrated);
        assert_eq!(
            by_ref["dbo.Encounters"].estimated_output_rows,
            Some(277_500)
        );
        assert!(by_ref["dbo.Regions"].calibrated);
        assert_eq!(by_ref["dbo.Regions"].estimated_output_rows, Some(40));
    }

    #[test]
    fn excludes_missing_stats_from_totals_and_emits_partial_coverage_caveat() {
        let mut catalog = sample_catalog();
        catalog[1].estimated_rows = None;
        catalog[1].estimated_bytes = None;

        let def = PolicyDefinition {
            tables: vec![
                rule("Patients", "patient_id", ServerTableMode::DeIdentify),
                rule("Encounters", "encounter_id", ServerTableMode::DeIdentify),
            ],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let est = compute_policy_subset_estimate(&PolicySubsetEstimateInput {
            policy_id: Uuid::new_v4(),
            policy_version: 1,
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::ProdAnalytics,
            definition: &def,
            catalog_tables: &catalog,
            run_calibration: None,
        })
        .expect("estimate succeeds");

        assert!(!est.subsetting_enabled);
        assert_eq!(est.tables_with_missing_stats, 1);
        assert_eq!(est.total_source_rows, Some(500_000));
        assert_eq!(est.total_estimated_output_rows, Some(500_000));
        let enc = est
            .tables
            .iter()
            .find(|t| t.table_ref == "dbo.Encounters")
            .expect("encounters");
        assert!(enc.source_rows.is_none());
        assert!(enc.estimated_output_rows.is_none());
        assert!(
            est.caveats
                .iter()
                .any(|c| c.contains("Partial catalog coverage") && c.contains("dbo.Encounters")),
            "expected partial coverage caveat, got {:?}",
            est.caveats
        );
    }

    #[test]
    fn estimates_sub_one_percent_and_scales_run_calibration_fractionally() {
        let catalog = sample_catalog();
        let def = PolicyDefinition {
            tables: vec![
                rule("Patients", "patient_id", ServerTableMode::DeIdentify),
                rule("Encounters", "encounter_id", ServerTableMode::DeIdentify),
                rule("Regions", "region_code", ServerTableMode::DeIdentify),
            ],
            subsetting: Some(PolicySubsettingConfig {
                targets: vec![crate::models::PolicySubsetTarget {
                    target_schema: "dbo".to_owned(),
                    target_table: "Patients".to_owned(),
                    sample_percent: 0.25,
                    root_predicate: None,
                }],
                seed_ref: "lower-env-seed-v1".to_owned(),
                lookup_mode: ServerLookupTableMode::ReferencedOnly,
                out_of_subset_mode: ServerOutOfSubsetTableMode::Full,
                cycle_break_edges: Vec::new(),
                virtual_foreign_keys: Vec::new(),
            }),
            virtual_foreign_keys: Vec::new(),
        };

        // Heuristic estimate for 0.25% of 500_000 Patients = 1_250 rows,
        // and 0.25% of 1_850_000 Encounters = 4_625 rows.
        let est = compute_policy_subset_estimate(&PolicySubsetEstimateInput {
            policy_id: Uuid::new_v4(),
            policy_version: 1,
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &def,
            catalog_tables: &catalog,
            run_calibration: None,
        })
        .expect("0.25% heuristic estimate succeeds");

        let by_ref: BTreeMap<&str, &TableSubsetEstimate> = est
            .tables
            .iter()
            .map(|t| (t.table_ref.as_str(), t))
            .collect();
        assert_eq!(by_ref["dbo.Patients"].estimated_output_rows, Some(1_250));
        assert_eq!(by_ref["dbo.Encounters"].estimated_output_rows, Some(4_625));

        // Run-calibrated scaling from a prior 10.0% run (observed 20% retention on Encounters)
        // down to 0.5% target => scaled ratio = 0.20 * (0.5 / 10.0) = 0.01 => 18_500 rows.
        let mut def_half = def;
        def_half.subsetting.as_mut().unwrap().targets[0].sample_percent = 0.5;
        let run_id = Uuid::new_v4();
        let mut per_table = BTreeMap::new();
        per_table.insert(
            ("dbo".to_owned(), "Encounters".to_owned()),
            TableRunStats {
                rows_in: 1_000_000,
                rows_out: 200_000,
                bytes_written: 100_000_000,
            },
        );
        let calibration = RunCalibrationData {
            run_id,
            sample_percent: Some(10.0),
            root_predicate: None,
            per_table,
        };

        let cal_est = compute_policy_subset_estimate(&PolicySubsetEstimateInput {
            policy_id: Uuid::new_v4(),
            policy_version: 2,
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &def_half,
            catalog_tables: &catalog,
            run_calibration: Some(&calibration),
        })
        .expect("0.5% calibrated estimate succeeds");

        let cal_by_ref: BTreeMap<&str, &TableSubsetEstimate> = cal_est
            .tables
            .iter()
            .map(|t| (t.table_ref.as_str(), t))
            .collect();
        assert_eq!(
            cal_by_ref["dbo.Patients"].estimated_output_rows,
            Some(2_500)
        );
        assert!(cal_by_ref["dbo.Encounters"].calibrated);
        assert_eq!(
            cal_by_ref["dbo.Encounters"].estimated_output_rows,
            Some(18_500)
        );
    }

    #[test]
    fn out_of_subset_mode_truncate_zeroes_unconnected_tables_and_protects_lookups() {
        let catalog = sample_catalog();
        let def = PolicyDefinition {
            tables: vec![
                rule("Patients", "patient_id", ServerTableMode::DeIdentify),
                rule("Encounters", "encounter_id", ServerTableMode::DeIdentify),
                rule("Regions", "region_code", ServerTableMode::DeIdentify),
                rule("FeatureKeys", "key_id", ServerTableMode::DeIdentify),
                rule("AuditLogs", "log_id", ServerTableMode::PreserveDestination),
            ],
            subsetting: Some(PolicySubsettingConfig {
                targets: vec![crate::models::PolicySubsetTarget {
                    target_schema: "dbo".to_owned(),
                    target_table: "Patients".to_owned(),
                    sample_percent: 10.0,
                    root_predicate: None,
                }],
                seed_ref: "lower-env-seed-v1".to_owned(),
                lookup_mode: ServerLookupTableMode::Full,
                out_of_subset_mode: ServerOutOfSubsetTableMode::Truncate,
                cycle_break_edges: Vec::new(),
                virtual_foreign_keys: Vec::new(),
            }),
            virtual_foreign_keys: Vec::new(),
        };

        let est = compute_policy_subset_estimate(&PolicySubsetEstimateInput {
            policy_id: Uuid::new_v4(),
            policy_version: 1,
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &def,
            catalog_tables: &catalog,
            run_calibration: None,
        })
        .expect("estimate succeeds");

        let by_ref: BTreeMap<&str, &TableSubsetEstimate> = est
            .tables
            .iter()
            .map(|t| (t.table_ref.as_str(), t))
            .collect();
        // Unconnected DeIdentify table `dbo.FeatureKeys` is truncated to 0 rows / 0 bytes.
        assert_eq!(by_ref["dbo.FeatureKeys"].role, SubsetEstimateRole::Truncate);
        assert_eq!(by_ref["dbo.FeatureKeys"].estimated_output_rows, Some(0));
        assert_eq!(by_ref["dbo.FeatureKeys"].estimated_output_bytes, Some(0));
        // Upstream lookup `dbo.Regions` stays Full under lookup_mode=Full.
        assert_eq!(by_ref["dbo.Regions"].role, SubsetEstimateRole::Full);
        assert_eq!(by_ref["dbo.Regions"].estimated_output_rows, Some(100));
        // Explicit PreserveDestination stays PreserveDestination.
        assert_eq!(
            by_ref["dbo.AuditLogs"].role,
            SubsetEstimateRole::PreserveDestination
        );
    }
}
