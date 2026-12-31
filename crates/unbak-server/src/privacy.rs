//! Privacy Hub protection coverage and recommended column rule resolver.
//!
//! Maps [`unbak_classify::recommended_v1_action`], catalog column logical types, and
//! [`PolicyEnvironment`] to concrete [`ColumnAction`] proposals, and computes policy-wide
//! At-Risk, Protected, and Not Sensitive coverage counts for both saved policy versions and
//! unsaved draft [`PolicyDefinition`] payloads.
//!
//! # Data safety
//!
//! This module operates strictly on catalog metadata, classification labels, detector metadata,
//! and policy rules. It never reads, accepts, or emits raw or unmasked sample cell values.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::Arc;

use jiff::Timestamp;
use sha2::{Digest, Sha256};
use unbak_classify::recommended_v1_action;
use unbak_core::TableId;
use unbak_policy::{
    FkColumnRuleState, FkPropagationColumn, FkPropagationConflict, FkPropagationEdge,
    FkPropagationInput, FkPropagationStatus, FkPropagationTable, PropagatableGenerator,
    TableMode as PolicyTableMode, propagate_fk_diagnostics,
};
use uuid::Uuid;

use crate::models::{
    CatalogTableDto, ClassificationLabel, ClassificationRulePackRecord, ClassificationSuggestion,
    ColumnAction, ColumnFkInheritanceDto, ColumnPrivacyStatus, FkInheritanceStatus,
    PolicyColumnRule, PolicyDefinition, PolicyEnvironment, PolicyPrivacySummaryResponse,
    PrivacyRankCounts, PrivacyStatus, RecommendedColumnRule, RunPrivacyReport,
    RunPrivacyReportColumn, SensitivityRecommendationGroup, SimilarColumnGroup,
    SimilarColumnMember, SuggestionStatus, TableMode, TablePrivacySummary, TransformParams,
    TransformPresetRecord,
};
use crate::store::is_lower_env_action_forbidden_with_params;

/// Default minimum pairwise similarity score in `[0.0, 1.0]` required to link two columns from
/// different tables into a [`SimilarColumnGroup`].
pub const DEFAULT_SIMILARITY_THRESHOLD: f64 = 0.60;

/// Returns `true` when `label` represents a sensitive classification that requires protection
/// (every [`ClassificationLabel`] variant except [`ClassificationLabel::Public`]).
#[must_use]
pub const fn is_sensitive_label(label: ClassificationLabel) -> bool {
    !matches!(label, ClassificationLabel::Public)
}

/// Deterministic severity ordering used to sort recommendation groups (highest severity first).
#[must_use]
const fn severity_rank(label: ClassificationLabel) -> u8 {
    match label {
        ClassificationLabel::Secret => 7,
        ClassificationLabel::PhiDirect => 6,
        ClassificationLabel::FreeTextPossiblePhi => 5,
        ClassificationLabel::Pii => 4,
        ClassificationLabel::PhiQuasi => 3,
        ClassificationLabel::Confidential => 2,
        ClassificationLabel::Public => 1,
    }
}

/// Returns `true` when a canonical `unbak-types` logical type string represents a date or
/// timestamp column suitable for [`ColumnAction::DateShift`].
#[must_use]
pub fn is_date_or_timestamp_logical_type(logical_type: &str) -> bool {
    let lower = logical_type.trim().to_ascii_lowercase();
    lower.starts_with("date")
        || lower.starts_with("timestamp")
        || lower.starts_with("datetime")
        || lower.contains("date")
        || lower.contains("timestamp")
}

/// Returns `true` when a column name strongly indicates human-readable text PII (such as email
/// or person name) where synthetic [`ColumnAction::Fake`] values are preferred in `lower-env`.
#[must_use]
fn prefers_fake_in_lower_env(column_name: &str) -> bool {
    let lower = column_name.trim().to_ascii_lowercase();
    lower.contains("email")
        || lower.contains("first_name")
        || lower.contains("last_name")
        || lower.contains("full_name")
        || lower == "name"
        || lower.ends_with("_name")
        || lower.contains("address")
        || lower.contains("street")
        || lower.contains("city")
}

/// Resolve a concrete [`ColumnAction`] proposal from [`unbak_classify::recommended_v1_action`],
/// the catalog column's `logical_type`, optional `column_name`, and the policy's
/// [`PolicyEnvironment`].
#[must_use]
pub fn resolve_recommended_action(
    label: ClassificationLabel,
    logical_type: &str,
    column_name: &str,
    environment: PolicyEnvironment,
) -> ColumnAction {
    match recommended_v1_action(label) {
        "drop" => ColumnAction::Drop,
        "tokenize_or_fake" => {
            if matches!(environment, PolicyEnvironment::LowerEnv)
                && matches!(label, ClassificationLabel::Pii)
                && prefers_fake_in_lower_env(column_name)
            {
                ColumnAction::Fake
            } else {
                ColumnAction::Tokenize
            }
        }
        "generalize_or_date_shift" => {
            if is_date_or_timestamp_logical_type(logical_type) {
                ColumnAction::DateShift
            } else {
                ColumnAction::Generalize
            }
        }
        "review" => ColumnAction::Redact,
        _ => ColumnAction::Keep,
    }
}

/// Build a concise non-sensitive rationale string explaining why `recommended_action` was chosen.
#[must_use]
fn build_recommendation_rationale(
    label: ClassificationLabel,
    logical_type: &str,
    v1_action: &str,
    recommended_action: ColumnAction,
    environment: PolicyEnvironment,
) -> String {
    let env_str = match environment {
        PolicyEnvironment::LowerEnv => "lower-env",
        PolicyEnvironment::ProdAnalytics => "prod-analytics",
    };
    format!(
        "{} ({logical_type}) maps via v1 rule `{v1_action}` to `{}` for {env_str}",
        label.as_str(),
        recommended_action.as_str()
    )
}

/// Compute a percentage in `[0.0, 100.0]` rounded to 1 decimal place (`0.0` when `total == 0`).
#[must_use]
fn pct(count: u32, total: u32) -> f64 {
    if total == 0 {
        0.0
    } else {
        ((f64::from(count) / f64::from(total)) * 1000.0).round() / 10.0
    }
}

/// Inputs for [`compute_policy_privacy_summary`], loaded from the metadata store.
#[derive(Debug)]
pub struct PolicyPrivacySummaryInput<'a> {
    /// Policy identifier.
    pub policy_id: Uuid,
    /// Resolved snapshot identifier, if any snapshot exists for the policy connection.
    pub snapshot_id: Option<Uuid>,
    /// Policy target environment.
    pub environment: PolicyEnvironment,
    /// Active policy definition (unsaved draft or saved version).
    pub definition: &'a PolicyDefinition,
    /// Catalog tables discovered in the resolved snapshot.
    pub catalog_tables: &'a [CatalogTableDto],
    /// Approved classifications keyed by catalog `column_id`.
    pub approved_labels: &'a BTreeMap<Uuid, ClassificationLabel>,
    /// Classification suggestions for the resolved snapshot (metadata only; samples ignored).
    pub suggestions: &'a [ClassificationSuggestion],
    /// Enabled custom classification rule packs used to resolve rule-bound transform presets.
    pub custom_rule_packs: &'a [ClassificationRulePackRecord],
    /// Workspace transform presets (built-in and custom) available for rule-bound resolution.
    pub transform_presets: &'a [TransformPresetRecord],
}

/// Owned metadata snapshot loaded from [`crate::store::MetadataStore`] so
/// [`compute_policy_privacy_summary`] can run on a blocking worker thread after the store
/// read lock is dropped.
///
/// Never holds raw or unmasked sample cell values.
#[derive(Debug)]
pub struct PolicyPrivacySummaryContext {
    /// Policy identifier.
    pub policy_id: Uuid,
    /// Resolved snapshot identifier, if any snapshot exists for the policy connection.
    pub snapshot_id: Option<Uuid>,
    /// Policy target environment.
    pub environment: PolicyEnvironment,
    /// Active policy definition (unsaved draft or saved version).
    pub definition: PolicyDefinition,
    /// Catalog tables discovered in the resolved snapshot (shared via `Arc` for O(1) read-lock cloning).
    pub catalog_tables: Arc<Vec<CatalogTableDto>>,
    /// Approved classifications keyed by catalog `column_id`.
    pub approved_labels: BTreeMap<Uuid, ClassificationLabel>,
    /// Non-rejected classification suggestions for the resolved snapshot (metadata only;
    /// samples stripped).
    pub suggestions: Vec<ClassificationSuggestion>,
    /// Enabled custom classification rule packs for rule-bound preset resolution.
    pub custom_rule_packs: Vec<ClassificationRulePackRecord>,
    /// Workspace transform presets (built-in and custom).
    pub transform_presets: Vec<TransformPresetRecord>,
}

impl PolicyPrivacySummaryContext {
    /// Borrow this owned context as a [`PolicyPrivacySummaryInput`] for
    /// [`compute_policy_privacy_summary`].
    #[must_use]
    pub fn as_input(&self) -> PolicyPrivacySummaryInput<'_> {
        PolicyPrivacySummaryInput {
            policy_id: self.policy_id,
            snapshot_id: self.snapshot_id,
            environment: self.environment,
            definition: &self.definition,
            catalog_tables: self.catalog_tables.as_slice(),
            approved_labels: &self.approved_labels,
            suggestions: &self.suggestions,
            custom_rule_packs: &self.custom_rule_packs,
            transform_presets: &self.transform_presets,
        }
    }
}

struct ResolvedRecommendation {
    action: ColumnAction,
    key_name: Option<String>,
    transform_params: Option<TransformParams>,
    preset_id: Option<Uuid>,
    preset_name: Option<String>,
    rationale: String,
}

struct PresetBindingIndex<'a> {
    bound_rules: &'a BTreeMap<&'a str, (&'a str, &'a str)>,
    presets_by_id: &'a BTreeMap<Uuid, &'a TransformPresetRecord>,
}

fn resolve_column_recommendation(
    label: ClassificationLabel,
    logical_type: &str,
    column_name: &str,
    v1_action: &str,
    environment: PolicyEnvironment,
    detector: Option<&str>,
    index: &PresetBindingIndex<'_>,
) -> ResolvedRecommendation {
    let fallback_action = resolve_recommended_action(label, logical_type, column_name, environment);
    let fallback_rationale = build_recommendation_rationale(
        label,
        logical_type,
        v1_action,
        fallback_action,
        environment,
    );

    let matched_rule = detector.and_then(|det| {
        det.split('+')
            .map(str::trim)
            .find_map(|token| index.bound_rules.get(token).copied())
    });

    let Some((rule_id, preset_id_str)) = matched_rule else {
        return ResolvedRecommendation {
            action: fallback_action,
            key_name: None,
            transform_params: None,
            preset_id: None,
            preset_name: None,
            rationale: fallback_rationale,
        };
    };

    let preset = Uuid::parse_str(preset_id_str.trim())
        .ok()
        .and_then(|id| index.presets_by_id.get(&id).copied());

    let Some(preset) = preset else {
        return ResolvedRecommendation {
            action: fallback_action,
            key_name: None,
            transform_params: None,
            preset_id: None,
            preset_name: None,
            rationale: format!(
                "custom rule `{rule_id}` bound preset is unavailable (deleted or missing); fell back to {fallback_rationale}"
            ),
        };
    };

    if matches!(environment, PolicyEnvironment::LowerEnv)
        && crate::store::is_lower_env_action_forbidden_with_params(
            label,
            preset.action,
            preset.transform_params.as_ref(),
        )
    {
        return ResolvedRecommendation {
            action: fallback_action,
            key_name: None,
            transform_params: None,
            preset_id: None,
            preset_name: None,
            rationale: format!(
                "custom rule `{rule_id}` bound preset `{}` (`{}`) is forbidden for {} in lower-env; fell back to {fallback_rationale}",
                preset.name,
                preset.action.as_str(),
                label.as_str()
            ),
        };
    }

    if preset.action == ColumnAction::Keep {
        return ResolvedRecommendation {
            action: fallback_action,
            key_name: None,
            transform_params: None,
            preset_id: None,
            preset_name: None,
            rationale: format!(
                "custom rule `{rule_id}` bound preset `{}` uses `keep` and does not protect sensitive columns; fell back to {fallback_rationale}",
                preset.name
            ),
        };
    }

    if matches!(environment, PolicyEnvironment::LowerEnv)
        && let Some(params) = preset.transform_params.as_ref()
        && let Err(err) = crate::store::validate_transform_params(
            preset.action,
            params,
            Some(environment),
            Some(label),
            &format!("preset `{}`", preset.name),
        )
    {
        let reason = match err {
            crate::error::ServerError::Validation(msg) => msg,
            other => other.to_string(),
        };
        return ResolvedRecommendation {
            action: fallback_action,
            key_name: None,
            transform_params: None,
            preset_id: None,
            preset_name: None,
            rationale: format!(
                "custom rule `{rule_id}` bound preset `{}` (`{}`) violates lower-env guardrails for {} ({reason}); fell back to {fallback_rationale}",
                preset.name,
                preset.action.as_str(),
                label.as_str()
            ),
        };
    }

    let key_suffix = preset
        .key_name
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(|k| format!(" with key `{k}`"))
        .unwrap_or_default();

    ResolvedRecommendation {
        action: preset.action,
        key_name: preset.key_name.clone(),
        transform_params: preset.transform_params.clone(),
        preset_id: Some(preset.id),
        preset_name: Some(preset.name.clone()),
        rationale: format!(
            "custom rule `{rule_id}` bound preset `{}` applies `{}`{key_suffix}",
            preset.name,
            preset.action.as_str()
        ),
    }
}

/// Compute policy-wide Privacy Hub coverage counts, per-table risk summaries, and grouped
/// column rule recommendations.
///
/// A catalog column is defined as **At-Risk** if and only if:
/// 1. Its effective sensitivity label (approved -> highest-confidence non-rejected suggestion ->
///    policy rule classification) is sensitive (`secret`, `phi.direct`, `free_text_possible_phi`,
///    `pii`, `phi.quasi`, or `confidential`), AND
/// 2. Its table is included in `input.definition.tables` in [`TableMode::DeIdentify`] mode (since
///    [`TableMode::Truncate`] and [`TableMode::PreserveDestination`] emit zero source rows), AND
/// 3. Its column rule is either missing or set to [`ColumnAction::Keep`].
#[must_use]
pub fn compute_policy_privacy_summary(
    input: &PolicyPrivacySummaryInput<'_>,
) -> PolicyPrivacySummaryResponse {
    // Index included table rules and execution modes by (schema_name, table_name).
    type ColumnRuleMap<'a> = BTreeMap<
        &'a str,
        (
            ColumnAction,
            Option<ClassificationLabel>,
            Option<String>,
            Option<&'a TransformParams>,
        ),
    >;
    let mut table_rules: BTreeMap<(&str, &str), (TableMode, ColumnRuleMap<'_>)> = BTreeMap::new();
    for table in &input.definition.tables {
        let mut col_map = BTreeMap::new();
        for col in &table.columns {
            let comment = crate::store::normalize_policy_column_comment(col.comment.as_deref());
            col_map.insert(
                col.column.as_str(),
                (
                    col.action,
                    col.classification,
                    comment,
                    col.transform_params.as_ref(),
                ),
            );
        }
        table_rules.insert(
            (table.schema_name.as_str(), table.table_name.as_str()),
            (table.mode, col_map),
        );
    }

    // Index best non-rejected suggestion per catalog column_id (deterministic: highest score,
    // tie-broken by lowest UUID).
    let mut best_suggestion_by_col: BTreeMap<Uuid, &ClassificationSuggestion> = BTreeMap::new();
    let mut sorted_suggestions: Vec<&ClassificationSuggestion> = input
        .suggestions
        .iter()
        .filter(|s| s.status != SuggestionStatus::Rejected)
        .collect();
    sorted_suggestions.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
    for s in sorted_suggestions {
        best_suggestion_by_col.entry(s.column_id).or_insert(s);
    }

    // Index enabled custom rules with bound transform presets in deterministic order
    // (packs sorted by lowercase name then UUID, then rule order within each pack).
    let mut enabled_packs: Vec<&ClassificationRulePackRecord> = input
        .custom_rule_packs
        .iter()
        .filter(|pack| pack.enabled)
        .collect();
    enabled_packs.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut bound_rules: BTreeMap<&str, (&str, &str)> = BTreeMap::new();
    for pack in enabled_packs {
        for rule in &pack.rules {
            let Some(preset_id) = rule.recommended_preset_id.as_deref() else {
                continue;
            };
            let rule_id = rule.id.trim();
            if !rule_id.is_empty() && !preset_id.trim().is_empty() {
                bound_rules.entry(rule_id).or_insert((rule_id, preset_id));
            }
        }
    }
    let presets_by_id: BTreeMap<Uuid, &TransformPresetRecord> = input
        .transform_presets
        .iter()
        .map(|preset| (preset.id, preset))
        .collect();

    let fk_inheritance_map = resolve_policy_fk_inheritance(input.definition, input.catalog_tables);

    let mut total_columns: u32 = 0;
    let mut at_risk_columns: u32 = 0;
    let mut protected_columns: u32 = 0;
    let mut not_sensitive_columns: u32 = 0;

    let mut table_summaries = Vec::with_capacity(input.catalog_tables.len());
    let mut column_statuses = Vec::new();
    let mut grouped_items: BTreeMap<ClassificationLabel, Vec<RecommendedColumnRule>> =
        BTreeMap::new();

    for table in input.catalog_tables {
        let table_ref = format!("{}.{}", table.schema_name, table.table_name);
        let active_table =
            table_rules.get(&(table.schema_name.as_str(), table.table_name.as_str()));
        let included = active_table.is_some();
        let emits_source_rows = active_table.is_some_and(|(mode, _)| mode.emits_source_rows());

        let mut tbl_total: u32 = 0;
        let mut tbl_at_risk: u32 = 0;
        let mut tbl_protected: u32 = 0;
        let mut tbl_not_sensitive: u32 = 0;
        let mut at_risk_column_names = Vec::new();

        for col in &table.columns {
            tbl_total = tbl_total.saturating_add(1);
            total_columns = total_columns.saturating_add(1);

            let best_sug = best_suggestion_by_col.get(&col.id).copied();
            let active_rule = active_table.and_then(|(_, cols)| cols.get(col.name.as_str()));
            let current_action = active_rule.map(|(action, _, _, _)| *action);
            let policy_comment = active_rule.and_then(|(_, _, comment, _)| comment.clone());
            let active_transform_params = active_rule.and_then(|(_, _, _, params)| *params);
            let fk_inheritance = if fk_inheritance_map.is_empty() {
                None
            } else {
                fk_inheritance_map
                    .get(&(
                        TableId::new(&table.schema_name, &table.table_name),
                        col.name.clone(),
                    ))
                    .cloned()
            };
            let effective_action = match (&fk_inheritance, current_action) {
                (Some(inh), Some(ColumnAction::Keep))
                    if inh.status == FkInheritanceStatus::Inherited =>
                {
                    Some(inh.inherited_action)
                }
                _ => current_action,
            };

            let approved_label = input.approved_labels.get(&col.id).copied().or_else(|| {
                col.classification_label
                    .as_deref()
                    .and_then(|s| s.parse::<ClassificationLabel>().ok())
            });

            let (effective_label, label_source) = if let Some(lbl) = approved_label {
                (Some(lbl), "approved")
            } else if let Some(sug) = best_sug {
                (Some(sug.suggested_label), "suggested")
            } else if let Some((_, Some(rule_lbl), _, _)) = active_rule {
                (Some(*rule_lbl), "policy")
            } else {
                (None, "none")
            };

            let Some(label) = effective_label.filter(|l| is_sensitive_label(*l)) else {
                tbl_not_sensitive = tbl_not_sensitive.saturating_add(1);
                not_sensitive_columns = not_sensitive_columns.saturating_add(1);
                column_statuses.push(ColumnPrivacyStatus {
                    schema_name: table.schema_name.clone(),
                    table_name: table.table_name.clone(),
                    table_ref: table_ref.clone(),
                    column_name: col.name.clone(),
                    logical_type: col.logical_type.clone(),
                    table_included: included,
                    status: PrivacyStatus::NotSensitive,
                    label: effective_label,
                    label_source: label_source.to_owned(),
                    current_action,
                    recommended_action: None,
                    detector: best_sug.map(|s| s.detector.clone()),
                    confidence_score: best_sug.map(|s| s.score),
                    policy_comment,
                    fk_inheritance,
                });
                continue;
            };

            if !included {
                // Deny-by-default (ADR 0006): columns in excluded tables are never emitted.
                tbl_protected = tbl_protected.saturating_add(1);
                protected_columns = protected_columns.saturating_add(1);
                column_statuses.push(ColumnPrivacyStatus {
                    schema_name: table.schema_name.clone(),
                    table_name: table.table_name.clone(),
                    table_ref: table_ref.clone(),
                    column_name: col.name.clone(),
                    logical_type: col.logical_type.clone(),
                    table_included: false,
                    status: PrivacyStatus::Protected,
                    label: Some(label),
                    label_source: label_source.to_owned(),
                    current_action: None,
                    recommended_action: None,
                    detector: best_sug.map(|s| s.detector.clone()),
                    confidence_score: best_sug.map(|s| s.score),
                    policy_comment: None,
                    fk_inheritance: None,
                });
                continue;
            }

            let is_forbidden_in_lower_env =
                matches!(input.environment, PolicyEnvironment::LowerEnv)
                    && effective_action.is_some_and(|action| {
                        is_lower_env_action_forbidden_with_params(
                            label,
                            action,
                            active_transform_params,
                        )
                    });
            let is_at_risk = emits_source_rows
                && (matches!(effective_action, None | Some(ColumnAction::Keep))
                    || is_forbidden_in_lower_env);

            if is_at_risk {
                tbl_at_risk = tbl_at_risk.saturating_add(1);
                at_risk_columns = at_risk_columns.saturating_add(1);
                at_risk_column_names.push(col.name.clone());

                let v1_action = recommended_v1_action(label);
                let preset_index = PresetBindingIndex {
                    bound_rules: &bound_rules,
                    presets_by_id: &presets_by_id,
                };
                let resolved = resolve_column_recommendation(
                    label,
                    &col.logical_type,
                    &col.name,
                    v1_action,
                    input.environment,
                    best_sug.map(|s| s.detector.as_str()),
                    &preset_index,
                );

                column_statuses.push(ColumnPrivacyStatus {
                    schema_name: table.schema_name.clone(),
                    table_name: table.table_name.clone(),
                    table_ref: table_ref.clone(),
                    column_name: col.name.clone(),
                    logical_type: col.logical_type.clone(),
                    table_included: true,
                    status: PrivacyStatus::AtRisk,
                    label: Some(label),
                    label_source: label_source.to_owned(),
                    current_action,
                    recommended_action: Some(resolved.action),
                    detector: best_sug.map(|s| s.detector.clone()),
                    confidence_score: best_sug.map(|s| s.score),
                    policy_comment,
                    fk_inheritance,
                });

                grouped_items
                    .entry(label)
                    .or_default()
                    .push(RecommendedColumnRule {
                        schema_name: table.schema_name.clone(),
                        table_name: table.table_name.clone(),
                        table_ref: table_ref.clone(),
                        column_name: col.name.clone(),
                        logical_type: col.logical_type.clone(),
                        label,
                        label_source: label_source.to_owned(),
                        current_action,
                        v1_action: v1_action.to_owned(),
                        recommended_action: resolved.action,
                        recommended_key_name: resolved.key_name,
                        recommended_transform_params: resolved.transform_params,
                        recommended_preset_id: resolved.preset_id,
                        recommended_preset_name: resolved.preset_name,
                        detector: best_sug.map(|s| s.detector.clone()),
                        confidence_score: best_sug.map(|s| s.score),
                        rationale: resolved.rationale,
                    });
            } else {
                tbl_protected = tbl_protected.saturating_add(1);
                protected_columns = protected_columns.saturating_add(1);
                column_statuses.push(ColumnPrivacyStatus {
                    schema_name: table.schema_name.clone(),
                    table_name: table.table_name.clone(),
                    table_ref: table_ref.clone(),
                    column_name: col.name.clone(),
                    logical_type: col.logical_type.clone(),
                    table_included: true,
                    status: PrivacyStatus::Protected,
                    label: Some(label),
                    label_source: label_source.to_owned(),
                    current_action,
                    recommended_action: None,
                    detector: best_sug.map(|s| s.detector.clone()),
                    confidence_score: best_sug.map(|s| s.score),
                    policy_comment,
                    fk_inheritance,
                });
            }
        }

        table_summaries.push(TablePrivacySummary {
            schema_name: table.schema_name.clone(),
            table_name: table.table_name.clone(),
            table_ref,
            included,
            total_columns: tbl_total,
            at_risk_columns: tbl_at_risk,
            protected_columns: tbl_protected,
            not_sensitive_columns: tbl_not_sensitive,
            at_risk_column_names,
        });
    }

    let mut recommendation_groups: Vec<SensitivityRecommendationGroup> = grouped_items
        .into_iter()
        .map(|(label, mut items)| {
            items.sort_by(|a, b| {
                a.table_ref
                    .cmp(&b.table_ref)
                    .then_with(|| a.column_name.cmp(&b.column_name))
            });
            let v1_action = recommended_v1_action(label).to_owned();
            let default_action = items.first().map_or_else(
                || resolve_recommended_action(label, "utf8", "", input.environment),
                |first| first.recommended_action,
            );
            let column_count = u32::try_from(items.len()).unwrap_or(u32::MAX);
            SensitivityRecommendationGroup {
                label,
                v1_action,
                recommended_action: default_action,
                column_count,
                items,
            }
        })
        .collect();

    recommendation_groups.sort_by(|a, b| {
        severity_rank(b.label)
            .cmp(&severity_rank(a.label))
            .then_with(|| a.label.as_str().cmp(b.label.as_str()))
    });

    let total_recommendations = recommendation_groups
        .iter()
        .fold(0u32, |acc, g| acc.saturating_add(g.column_count));

    column_statuses.sort_by(|a, b| {
        a.table_ref
            .cmp(&b.table_ref)
            .then_with(|| a.column_name.cmp(&b.column_name))
    });

    let similar_column_groups =
        compute_similar_column_groups(&column_statuses, DEFAULT_SIMILARITY_THRESHOLD);

    PolicyPrivacySummaryResponse {
        policy_id: input.policy_id,
        snapshot_id: input.snapshot_id,
        environment: input.environment,
        total_columns,
        at_risk_columns,
        protected_columns,
        not_sensitive_columns,
        at_risk_pct: pct(at_risk_columns, total_columns),
        protected_pct: pct(protected_columns, total_columns),
        not_sensitive_pct: pct(not_sensitive_columns, total_columns),
        tables: table_summaries,
        columns: column_statuses,
        recommendation_groups,
        total_recommendations,
        similar_column_groups,
    }
}

fn integer_key_native_max_from_logical_type(logical_type: &str) -> Option<i64> {
    match logical_type.trim().to_ascii_lowercase().as_str() {
        "int8" | "tinyint" => Some(i64::from(i8::MAX)),
        "int16" | "smallint" => Some(i64::from(i16::MAX)),
        "int32" | "int" | "integer" => Some(i64::from(i32::MAX)),
        "int64" | "bigint" => Some(i64::MAX),
        "uint8" => Some(i64::from(u8::MAX)),
        _ => None,
    }
}

fn policy_column_rule_state(
    rule: &PolicyColumnRule,
    logical_type: Option<&str>,
) -> FkColumnRuleState {
    match rule.action {
        ColumnAction::Keep => FkColumnRuleState::Keep,
        ColumnAction::Drop => FkColumnRuleState::Drop,
        ColumnAction::Tokenize => FkColumnRuleState::Propagatable(PropagatableGenerator::tokenize(
            rule.key_name.as_deref(),
            rule.transform_params
                .as_ref()
                .and_then(|p| p.format_preserving)
                .unwrap_or(false),
        )),
        ColumnAction::IntegerKey => {
            let eff_min = Some(
                rule.transform_params
                    .as_ref()
                    .and_then(|p| p.min_int)
                    .unwrap_or(1),
            );
            let eff_max = rule
                .transform_params
                .as_ref()
                .and_then(|p| p.max_int)
                .or_else(|| logical_type.and_then(integer_key_native_max_from_logical_type));
            FkColumnRuleState::Propagatable(PropagatableGenerator::integer_key(
                rule.key_name.as_deref(),
                eff_min,
                eff_max,
            ))
        }
        ColumnAction::CharacterScramble => rule
            .transform_params
            .as_ref()
            .and_then(|params| {
                PropagatableGenerator::character_scramble(
                    params.preserve_case.unwrap_or(true),
                    params.consistent == Some(true),
                    rule.key_name.as_deref(),
                    params.consistent_with.as_deref(),
                )
            })
            .map_or_else(
                || FkColumnRuleState::Other {
                    label: rule.action.as_str().to_owned(),
                },
                FkColumnRuleState::Propagatable,
            ),
        ColumnAction::CharacterSubstitution => PropagatableGenerator::character_substitution(
            rule.transform_params
                .as_ref()
                .and_then(|p| p.preserve_case)
                .unwrap_or(true),
            rule.key_name.as_deref(),
        )
        .map_or_else(
            || FkColumnRuleState::Other {
                label: rule.action.as_str().to_owned(),
            },
            FkColumnRuleState::Propagatable,
        ),
        other => FkColumnRuleState::Other {
            label: other.as_str().to_owned(),
        },
    }
}

const fn to_policy_table_mode(mode: TableMode) -> PolicyTableMode {
    match mode {
        TableMode::DeIdentify => PolicyTableMode::DeIdentify,
        TableMode::FullRefreshAppend => PolicyTableMode::FullRefreshAppend,
        TableMode::Truncate => PolicyTableMode::Truncate,
        TableMode::PreserveDestination => PolicyTableMode::PreserveDestination,
        TableMode::Incremental => PolicyTableMode::Incremental,
    }
}

fn resolve_policy_fk_inheritance(
    definition: &PolicyDefinition,
    catalog_tables: &[CatalogTableDto],
) -> BTreeMap<(TableId, String), ColumnFkInheritanceDto> {
    let catalog_col_types: HashMap<(&str, &str, &str), &str> = catalog_tables
        .iter()
        .flat_map(|table| {
            table.columns.iter().map(move |col| {
                (
                    (
                        table.schema_name.as_str(),
                        table.table_name.as_str(),
                        col.name.as_str(),
                    ),
                    col.logical_type.as_str(),
                )
            })
        })
        .collect();
    let mut source_params: BTreeMap<(&str, &str, &str), Option<&TransformParams>> = BTreeMap::new();
    let tables = definition
        .tables
        .iter()
        .map(|table| {
            if table.mode.emits_source_rows() {
                for col in &table.columns {
                    source_params.insert(
                        (
                            table.schema_name.as_str(),
                            table.table_name.as_str(),
                            col.column.as_str(),
                        ),
                        col.transform_params.as_ref(),
                    );
                }
            }
            FkPropagationTable {
                table: TableId::new(&table.schema_name, &table.table_name),
                mode: to_policy_table_mode(table.mode),
                columns: table
                    .columns
                    .iter()
                    .map(|col| {
                        let logical_type = catalog_col_types
                            .get(&(
                                table.schema_name.as_str(),
                                table.table_name.as_str(),
                                col.column.as_str(),
                            ))
                            .copied();
                        FkPropagationColumn {
                            name: col.column.clone(),
                            rule: policy_column_rule_state(col, logical_type),
                            fk_override: col.fk_override,
                        }
                    })
                    .collect(),
            }
        })
        .collect();

    let mut edges = Vec::new();
    for table in catalog_tables {
        for fk in &table.foreign_keys {
            edges.push(FkPropagationEdge {
                child_table: TableId::new(&table.schema_name, &table.table_name),
                parent_table: TableId::new(&fk.referenced_schema, &fk.referenced_table),
                constraint_name: fk.constraint_name.clone(),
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
    for vfk in definition.effective_virtual_foreign_keys() {
        edges.push(FkPropagationEdge {
            child_table: TableId::new(&vfk.child_schema, &vfk.child_table),
            parent_table: TableId::new(&vfk.parent_schema, &vfk.parent_table),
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

    let cycle_break_edges = definition
        .subsetting
        .as_ref()
        .map(|s| {
            s.cycle_break_edges
                .iter()
                .map(|e| {
                    (
                        TableId::new(&e.from_schema, &e.from_table),
                        e.constraint_name.clone(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();

    let diagnostics = propagate_fk_diagnostics(&FkPropagationInput {
        tables,
        edges,
        cycle_break_edges,
    });

    diagnostics
        .outcomes
        .into_iter()
        .map(|(key, outcome)| {
            let source_table_ref = outcome.source_table.to_string();
            let inherited_action = match &outcome.generator {
                PropagatableGenerator::Tokenize { .. } => ColumnAction::Tokenize,
                PropagatableGenerator::IntegerKey { .. } => ColumnAction::IntegerKey,
                PropagatableGenerator::CharacterScramble { .. } => ColumnAction::CharacterScramble,
                PropagatableGenerator::CharacterSubstitution { .. } => {
                    ColumnAction::CharacterSubstitution
                }
            };
            let inherited_key_name = outcome.generator.key_ref().map(str::to_owned);
            let inherited_transform_params = source_params
                .get(&(
                    outcome.source_table.schema.as_str(),
                    outcome.source_table.name.as_str(),
                    outcome.source_column.as_str(),
                ))
                .and_then(|p| (*p).cloned());
            let (status, conflict_reason) = match outcome.status {
                FkPropagationStatus::Inherited => (FkInheritanceStatus::Inherited, None),
                FkPropagationStatus::Overridden => (FkInheritanceStatus::Overridden, None),
                FkPropagationStatus::Conflict(FkPropagationConflict::Diamond {
                    first_parent_table,
                    first_parent_column,
                    second_parent_table,
                    second_parent_column,
                }) => (
                    FkInheritanceStatus::Conflict,
                    Some(format!(
                        "diamond FK conflict between `{first_parent_table}.{first_parent_column}` and `{second_parent_table}.{second_parent_column}`",
                    )),
                ),
                FkPropagationStatus::Conflict(FkPropagationConflict::ExplicitRule {
                    child_rule_label,
                    parent_rule_label,
                }) => (
                    FkInheritanceStatus::Conflict,
                    Some(format!(
                        "child rule `{child_rule_label}` conflicts with `{parent_rule_label}` from `{source_table_ref}.{}`",
                        outcome.source_column
                    )),
                ),
            };
            (
                key,
                ColumnFkInheritanceDto {
                    status,
                    source_schema: outcome.source_table.schema,
                    source_table: outcome.source_table.name,
                    source_table_ref,
                    source_column: outcome.source_column,
                    constraint_name: outcome.constraint_name,
                    is_virtual: outcome.is_virtual,
                    inherited_action,
                    inherited_key_name,
                    inherited_transform_params,
                    conflict_reason,
                },
            )
        })
        .collect()
}

/// Coarse canonical logical type family used for cross-table column compatibility scoring.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum TypeFamily {
    String,
    Integer,
    Float,
    Date,
    Timestamp,
    Boolean,
    Binary,
    Other,
}

impl TypeFamily {
    #[must_use]
    fn from_logical_type(logical_type: &str) -> Self {
        let lower = logical_type.trim().to_ascii_lowercase();
        if lower.is_empty() {
            return Self::Other;
        }
        if lower.contains("timestamp") || lower.contains("datetime") {
            Self::Timestamp
        } else if lower.starts_with("date") || lower == "date" {
            Self::Date
        } else if lower.contains("utf8")
            || lower.contains("char")
            || lower.contains("text")
            || lower.contains("string")
        {
            Self::String
        } else if lower.contains("bool") || lower == "bit" {
            Self::Boolean
        } else if lower.contains("float")
            || lower.contains("decimal")
            || lower.contains("numeric")
            || lower.contains("double")
            || lower.contains("real")
        {
            Self::Float
        } else if lower.contains("int") || lower == "bigint" || lower == "smallint" {
            Self::Integer
        } else if lower.contains("bin") || lower.contains("byte") || lower == "uuid" {
            Self::Binary
        } else {
            Self::Other
        }
    }

    #[must_use]
    const fn compatibility(self, other: Self) -> f64 {
        if matches!(self, Self::Other) || matches!(other, Self::Other) {
            return 0.0;
        }
        if self as u8 == other as u8 {
            return 1.0;
        }
        match (self, other) {
            (Self::Date, Self::Timestamp)
            | (Self::Timestamp, Self::Date)
            | (Self::Integer, Self::Float)
            | (Self::Float, Self::Integer) => 0.65,
            _ => 0.0,
        }
    }

    #[must_use]
    const fn label(self) -> &'static str {
        match self {
            Self::String => "utf8",
            Self::Integer => "int",
            Self::Float => "numeric",
            Self::Date => "date",
            Self::Timestamp => "timestamp",
            Self::Boolean => "bool",
            Self::Binary => "binary",
            Self::Other => "unknown",
        }
    }
}

/// Normalize a column identifier into lowercase alphanumeric tokens, splitting on separators
/// (`_`, `-`, `.`, whitespace) and camelCase / PascalCase boundaries.
#[must_use]
pub fn normalize_identifier_tokens(name: &str) -> Vec<String> {
    let chars: Vec<char> = name.chars().collect();
    let mut tokens = Vec::new();
    let mut current = String::new();

    for (idx, &ch) in chars.iter().enumerate() {
        if !ch.is_ascii_alphanumeric() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }

        let prev = idx.checked_sub(1).and_then(|i| chars.get(i)).copied();
        let next = chars.get(idx + 1).copied();

        let is_camel_boundary = prev.is_some_and(|p| {
            (p.is_ascii_lowercase() && ch.is_ascii_uppercase())
                || (p.is_ascii_uppercase()
                    && ch.is_ascii_uppercase()
                    && next.is_some_and(|n| n.is_ascii_lowercase()))
                || (p.is_ascii_alphabetic() && ch.is_ascii_digit())
                || (p.is_ascii_digit() && ch.is_ascii_alphabetic())
        });

        if is_camel_boundary && !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }

        current.push(ch.to_ascii_lowercase());
    }

    if !current.is_empty() {
        tokens.push(current);
    }

    tokens
}

/// Returns `true` when `token` is a generic structural or qualifier token that should not by
/// itself cause unrelated columns (such as `patient_id` and `claim_id`) to match.
#[must_use]
fn is_generic_token(token: &str) -> bool {
    matches!(
        token,
        "id" | "pk"
            | "fk"
            | "key"
            | "no"
            | "num"
            | "number"
            | "code"
            | "cd"
            | "val"
            | "value"
            | "col"
            | "fld"
            | "field"
            | "of"
            | "the"
            | "a"
            | "an"
            | "at"
            | "on"
            | "by"
            | "in"
            | "to"
            | "from"
            | "is"
            | "has"
            | "flag"
            | "ind"
            | "str"
            | "txt"
            | "text"
            | "date"
            | "dt"
            | "time"
            | "ts"
            | "primary"
            | "secondary"
            | "alt"
            | "alternate"
            | "backup"
            | "work"
            | "home"
            | "personal"
            | "contact"
            | "billing"
            | "shipping"
            | "mailing"
            | "requester"
            | "customer"
            | "client"
            | "patient"
            | "member"
            | "subscriber"
            | "claimant"
            | "provider"
            | "user"
            | "account"
            | "src"
            | "dst"
            | "orig"
    )
}

/// Resolve canonical built-in synonym stems from normalized identifier tokens.
#[must_use]
pub fn extract_synonym_stems(tokens: &[String]) -> BTreeSet<&'static str> {
    let mut stems = BTreeSet::new();
    let joined = tokens.join("_");

    // Multi-token phrases first.
    if joined.contains("date_of_birth")
        || joined.contains("birth_date")
        || joined.contains("birth_dt")
        || joined.contains("birthdate")
    {
        stems.insert("birth_date");
    }
    if joined.contains("social_security") {
        stems.insert("ssn");
    }
    if joined.contains("medical_record") || joined.contains("chart_no") {
        stems.insert("mrn");
    }
    if joined.contains("zip_code") || joined.contains("postal_code") || joined.contains("post_code")
    {
        stems.insert("postal_code");
    }
    if joined.contains("first_name") || joined.contains("given_name") {
        stems.insert("first_name");
    }
    if joined.contains("last_name") || joined.contains("family_name") {
        stems.insert("last_name");
    }
    if joined.contains("full_name")
        || joined.contains("person_name")
        || joined.contains("patient_name")
        || joined.contains("member_name")
        || joined.contains("customer_name")
    {
        stems.insert("person_name");
    }
    if joined.contains("e_mail") || joined.contains("mail_addr") || joined.contains("email_addr") {
        stems.insert("email");
    }
    if joined.contains("phone_num")
        || joined.contains("phone_no")
        || joined.contains("tel_no")
        || joined.contains("tel_num")
        || joined.contains("contact_num")
    {
        stems.insert("phone");
    }
    if joined.contains("street_addr")
        || joined.contains("mailing_addr")
        || joined.contains("home_addr")
        || joined.contains("billing_addr")
        || joined.contains("shipping_addr")
    {
        stems.insert("address");
    }
    if joined.contains("ip_addr") {
        stems.insert("ip_address");
    }
    if joined.contains("credit_card")
        || joined.contains("card_num")
        || joined.contains("card_no")
        || joined.contains("cc_num")
    {
        stems.insert("credit_card");
    }
    if joined.contains("account_num")
        || joined.contains("account_no")
        || joined.contains("acct_num")
        || joined.contains("acct_no")
        || joined.contains("routing_num")
    {
        stems.insert("account_number");
    }
    if joined.contains("api_key")
        || joined.contains("access_token")
        || joined.contains("auth_token")
        || joined.contains("private_key")
        || joined.contains("secret_key")
    {
        stems.insert("secret_credential");
    }
    if joined.contains("clinical_note") || joined.contains("free_text") {
        stems.insert("notes");
    }
    if joined.contains("created_at") || joined.contains("create_date") {
        stems.insert("created_at");
    }
    if joined.contains("updated_at")
        || joined.contains("modified_at")
        || joined.contains("last_modified")
    {
        stems.insert("updated_at");
    }

    // Single-token synonyms.
    for token in tokens {
        match token.as_str() {
            "email" | "mail" | "emails" => {
                stems.insert("email");
            }
            "dob" | "birthdate" | "bday" | "birthday" => {
                stems.insert("birth_date");
            }
            "ssn" | "sin" | "tin" => {
                stems.insert("ssn");
            }
            "mrn" => {
                stems.insert("mrn");
            }
            "npi" => {
                stems.insert("npi");
            }
            "zip" | "zipcode" | "postal" | "postalcode" | "postcode" => {
                stems.insert("postal_code");
            }
            "phone" | "telephone" | "tel" | "mobile" | "cell" | "cellphone" | "fax" => {
                stems.insert("phone");
            }
            "fname" | "firstname" | "forename" => {
                stems.insert("first_name");
            }
            "lname" | "lastname" | "surname" => {
                stems.insert("last_name");
            }
            "fullname" => {
                stems.insert("person_name");
            }
            "address" | "addr" | "street" | "addr1" | "addr2" => {
                stems.insert("address");
            }
            "city" | "town" | "municipality" => {
                stems.insert("city");
            }
            "state" | "province" | "region" => {
                stems.insert("state");
            }
            "country" | "nation" => {
                stems.insert("country");
            }
            "ip" | "ipv4" | "ipv6" => {
                stems.insert("ip_address");
            }
            "iban" => {
                stems.insert("account_number");
            }
            "password" | "passwd" | "pwd" | "passphrase" | "secret" => {
                stems.insert("secret_credential");
            }
            "gender" | "sex" => {
                stems.insert("gender");
            }
            "note" | "notes" | "comment" | "comments" | "remarks" | "narrative" => {
                stems.insert("notes");
            }
            _ => {}
        }
    }

    stems
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct ColumnFeatures {
    normalized_name: String,
    stems: BTreeSet<&'static str>,
    meaningful_tokens: BTreeSet<String>,
    type_family: TypeFamily,
    label: Option<ClassificationLabel>,
    detectors: BTreeSet<String>,
}

impl ColumnFeatures {
    fn from_status(col: &ColumnPrivacyStatus) -> Self {
        let tokens = normalize_identifier_tokens(&col.column_name);
        let normalized_name = tokens.join("_");
        let stems = extract_synonym_stems(&tokens);
        let meaningful_tokens: BTreeSet<String> = tokens
            .into_iter()
            .filter(|t| t.len() >= 2 && !is_generic_token(t))
            .collect();
        let type_family = TypeFamily::from_logical_type(&col.logical_type);
        let detectors: BTreeSet<String> = col
            .detector
            .as_deref()
            .map(|d| {
                d.split('+')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_ascii_lowercase)
                    .collect()
            })
            .unwrap_or_default();

        Self {
            normalized_name,
            stems,
            meaningful_tokens,
            type_family,
            label: col.label,
            detectors,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct PairwiseSimilarity {
    score: f64,
    exact_name: bool,
    synonym_match: bool,
    token_overlap: bool,
    type_compatible: bool,
    same_sensitive_label: bool,
    detector_match: bool,
}

fn score_column_pair(a: &ColumnFeatures, b: &ColumnFeatures) -> PairwiseSimilarity {
    const NAME_WEIGHT: f64 = 0.55;
    const TYPE_WEIGHT: f64 = 0.20;
    const LABEL_WEIGHT: f64 = 0.15;
    const DETECTOR_WEIGHT: f64 = 0.10;

    let exact_name = !a.normalized_name.is_empty() && a.normalized_name == b.normalized_name;
    let shared_stems = a.stems.intersection(&b.stems).next().is_some();

    let (name_score, synonym_match, token_overlap) = if exact_name {
        (1.0, false, false)
    } else if shared_stems {
        (0.90, true, false)
    } else if !a.meaningful_tokens.is_empty() && !b.meaningful_tokens.is_empty() {
        let intersection = a
            .meaningful_tokens
            .intersection(&b.meaningful_tokens)
            .count();
        let union = a.meaningful_tokens.union(&b.meaningful_tokens).count();
        if intersection > 0 && union > 0 {
            let jaccard = (intersection as f64) / (union as f64);
            (0.85 * jaccard, false, true)
        } else {
            (0.0, false, false)
        }
    } else {
        (0.0, false, false)
    };

    let type_compat = a.type_family.compatibility(b.type_family);
    let type_compatible = type_compat > 0.0;

    let (label_score, same_sensitive_label) = match (a.label, b.label) {
        (Some(la), Some(lb)) if la == lb && is_sensitive_label(la) => (1.0, true),
        (Some(la), Some(lb)) if is_sensitive_label(la) && is_sensitive_label(lb) => (0.35, false),
        _ => (0.0, false),
    };

    let detector_match = a.detectors.intersection(&b.detectors).next().is_some();
    let detector_score = if detector_match { 1.0 } else { 0.0 };

    let raw_score = (name_score * NAME_WEIGHT)
        + (type_compat * TYPE_WEIGHT)
        + (label_score * LABEL_WEIGHT)
        + (detector_score * DETECTOR_WEIGHT);
    let score = (raw_score.clamp(0.0, 1.0) * 1000.0).round() / 1000.0;

    PairwiseSimilarity {
        score,
        exact_name,
        synonym_match,
        token_overlap,
        type_compatible,
        same_sensitive_label,
        detector_match,
    }
}

fn insert_edge_reasons(
    reason_set: &mut BTreeSet<String>,
    sim: PairwiseSimilarity,
    a: &ColumnFeatures,
    b: &ColumnFeatures,
    include_a_type: bool,
    include_b_type: bool,
) {
    if sim.exact_name {
        reason_set.insert("exact name".to_owned());
    } else if sim.synonym_match {
        reason_set.insert("token synonym".to_owned());
    } else if sim.token_overlap {
        reason_set.insert("shared tokens".to_owned());
    }
    if sim.type_compatible {
        if include_a_type {
            reason_set.insert(format!("{} type", a.type_family.label()));
        }
        if include_b_type {
            reason_set.insert(format!("{} type", b.type_family.label()));
        }
    }
    if sim.same_sensitive_label
        && let Some(lbl) = a.label
    {
        reason_set.insert(format!("{} label", lbl.as_str()));
    }
    if sim.detector_match
        && let Some(det) = a.detectors.intersection(&b.detectors).next()
    {
        reason_set.insert(format!("{det} detector"));
    }
}

struct FeatureClass<'a> {
    features: ColumnFeatures,
    member_indices: Vec<usize>,
    /// `Some(table_ref)` when all members of this class belong to a single table;
    /// `None` when the class spans at least two distinct tables.
    single_table_ref: Option<&'a str>,
    min_index: usize,
    /// Smallest member index whose `table_ref` differs from `columns[min_index].table_ref`.
    min_index_other_table: Option<usize>,
    max_index: usize,
    /// Largest member index whose `table_ref` differs from `columns[max_index].table_ref`.
    max_index_other_table: Option<usize>,
    /// Cached intra-class similarity when the class spans multiple tables and meets `threshold`.
    self_similarity: Option<PairwiseSimilarity>,
}

impl<'a> FeatureClass<'a> {
    fn new(features: ColumnFeatures, idx: usize, table_ref: &'a str) -> Self {
        Self {
            features,
            member_indices: vec![idx],
            single_table_ref: Some(table_ref),
            min_index: idx,
            min_index_other_table: None,
            max_index: idx,
            max_index_other_table: None,
            self_similarity: None,
        }
    }

    fn push_member(&mut self, idx: usize, table_ref: &'a str, columns: &[ColumnPrivacyStatus]) {
        self.member_indices.push(idx);
        if self.single_table_ref.is_some_and(|t| t != table_ref) {
            self.single_table_ref = None;
        }
        if self.min_index_other_table.is_none() && table_ref != columns[self.min_index].table_ref {
            self.min_index_other_table = Some(idx);
        }
        if table_ref != columns[self.max_index].table_ref {
            self.max_index_other_table = Some(self.max_index);
        }
        self.max_index = idx;
    }

    #[must_use]
    const fn is_multi_table(&self) -> bool {
        self.single_table_ref.is_none()
    }

    #[must_use]
    fn shares_single_table(&self, other: &Self) -> bool {
        matches!(
            (self.single_table_ref, other.single_table_ref),
            (Some(a), Some(b)) if a == b
        )
    }

    #[must_use]
    fn has_cross_table_member_before(
        &self,
        idx: usize,
        table_ref: &str,
        columns: &[ColumnPrivacyStatus],
    ) -> bool {
        let candidate = if columns[self.min_index].table_ref != table_ref {
            Some(self.min_index)
        } else {
            self.min_index_other_table
        };
        candidate.is_some_and(|j| j < idx)
    }

    #[must_use]
    fn has_cross_table_member_after(
        &self,
        idx: usize,
        table_ref: &str,
        columns: &[ColumnPrivacyStatus],
    ) -> bool {
        let candidate = if columns[self.max_index].table_ref != table_ref {
            Some(self.max_index)
        } else {
            self.max_index_other_table
        };
        candidate.is_some_and(|j| j > idx)
    }
}

type RawColumnSignature<'a> = (
    &'a str,
    &'a str,
    Option<ClassificationLabel>,
    Option<&'a str>,
);

fn build_feature_classes(columns: &[ColumnPrivacyStatus]) -> Vec<FeatureClass<'_>> {
    let mut class_index_by_raw: HashMap<RawColumnSignature<'_>, usize> = HashMap::new();
    let mut class_index_by_features: HashMap<ColumnFeatures, usize> = HashMap::new();
    let mut classes: Vec<FeatureClass<'_>> = Vec::new();

    for (idx, col) in columns.iter().enumerate() {
        let table_ref = col.table_ref.as_str();
        let raw_key: RawColumnSignature<'_> = (
            col.column_name.as_str(),
            col.logical_type.as_str(),
            col.label,
            col.detector.as_deref(),
        );
        if let Some(&class_id) = class_index_by_raw.get(&raw_key) {
            classes[class_id].push_member(idx, table_ref, columns);
            continue;
        }

        let feat = ColumnFeatures::from_status(col);
        let class_id = if let Some(&existing_id) = class_index_by_features.get(&feat) {
            classes[existing_id].push_member(idx, table_ref, columns);
            existing_id
        } else {
            let new_id = classes.len();
            class_index_by_features.insert(feat.clone(), new_id);
            classes.push(FeatureClass::new(feat, idx, table_ref));
            new_id
        };
        class_index_by_raw.insert(raw_key, class_id);
    }

    classes
}

fn build_class_adjacency(
    classes: &[FeatureClass<'_>],
    threshold: f64,
) -> (Vec<Vec<(usize, PairwiseSimilarity)>>, usize) {
    let mut adjacency: Vec<Vec<(usize, PairwiseSimilarity)>> = vec![Vec::new(); classes.len()];
    let mut candidate_pair_count = 0usize;

    // Build candidate class pairs via inverted index when threshold > 0.35 (lossless because max
    // score without any shared name/stem/token or detector is 0.20 + 0.15 = 0.35).
    if threshold > 0.35 {
        let mut inverted: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        for (class_id, class) in classes.iter().enumerate() {
            let feat = &class.features;
            if !feat.normalized_name.is_empty() {
                inverted
                    .entry(format!("n:{}", feat.normalized_name))
                    .or_default()
                    .push(class_id);
            }
            for &stem in &feat.stems {
                inverted
                    .entry(format!("s:{stem}"))
                    .or_default()
                    .push(class_id);
            }
            for tok in &feat.meaningful_tokens {
                inverted
                    .entry(format!("t:{tok}"))
                    .or_default()
                    .push(class_id);
            }
            for det in &feat.detectors {
                inverted
                    .entry(format!("d:{det}"))
                    .or_default()
                    .push(class_id);
            }
        }

        let mut candidate_pairs: BTreeSet<(usize, usize)> = BTreeSet::new();
        for bucket in inverted.values() {
            if bucket.len() < 2 {
                continue;
            }
            for (pos, &u) in bucket.iter().enumerate() {
                for &v in &bucket[(pos + 1)..] {
                    if !classes[u].shares_single_table(&classes[v]) {
                        let pair = if u < v { (u, v) } else { (v, u) };
                        candidate_pairs.insert(pair);
                    }
                }
            }
        }

        candidate_pair_count = candidate_pairs.len();
        for (u, v) in candidate_pairs {
            let sim = score_column_pair(&classes[u].features, &classes[v].features);
            if sim.score >= threshold {
                adjacency[u].push((v, sim));
                adjacency[v].push((u, sim));
            }
        }
    } else {
        for u in 0..classes.len() {
            for v in (u + 1)..classes.len() {
                if classes[u].shares_single_table(&classes[v]) {
                    continue;
                }
                candidate_pair_count += 1;
                let sim = score_column_pair(&classes[u].features, &classes[v].features);
                if sim.score >= threshold {
                    adjacency[u].push((v, sim));
                    adjacency[v].push((u, sim));
                }
            }
        }
    }

    (adjacency, candidate_pair_count)
}

fn format_group_match_reason(edges: &[PairwiseSimilarity], features: &[&ColumnFeatures]) -> String {
    let mut parts: Vec<String> = Vec::new();

    if edges.iter().any(|e| e.synonym_match) {
        parts.push("token synonym".to_owned());
    } else if edges.iter().any(|e| e.exact_name) {
        parts.push("exact column name".to_owned());
    } else if edges.iter().any(|e| e.token_overlap) {
        parts.push("shared name tokens".to_owned());
    }

    if edges.iter().any(|e| e.type_compatible) {
        let mut families: BTreeSet<&'static str> = BTreeSet::new();
        for f in features {
            if !matches!(f.type_family, TypeFamily::Other) {
                families.insert(f.type_family.label());
            }
        }
        if families.len() == 1 {
            if let Some(fam) = families.into_iter().next() {
                parts.push(format!("{fam} type"));
            }
        } else if !families.is_empty() {
            parts.push("compatible types".to_owned());
        }
    }

    if edges.iter().any(|e| e.detector_match) {
        let mut labels: BTreeSet<&'static str> = BTreeSet::new();
        for f in features {
            if let Some(lbl) = f.label.filter(|l| is_sensitive_label(*l)) {
                labels.insert(lbl.as_str());
            }
        }
        if labels.len() == 1 {
            if let Some(lbl) = labels.into_iter().next() {
                parts.push(format!("{lbl} detector"));
            }
        } else {
            parts.push("matching detector".to_owned());
        }
    } else if edges.iter().any(|e| e.same_sensitive_label) {
        let mut labels: BTreeSet<&'static str> = BTreeSet::new();
        for f in features {
            if let Some(lbl) = f.label.filter(|l| is_sensitive_label(*l)) {
                labels.insert(lbl.as_str());
            }
        }
        if labels.len() == 1
            && let Some(lbl) = labels.into_iter().next()
        {
            parts.push(format!("{lbl} classification"));
        }
    }

    match parts.len() {
        0 => "Matched by column metadata".to_owned(),
        1 => format!("Matched by {}", parts[0]),
        2 => format!("Matched by {} and {}", parts[0], parts[1]),
        _ => {
            let last = parts.pop().unwrap_or_default();
            format!("Matched by {}, and {last}", parts.join(", "))
        }
    }
}

fn stable_similarity_group_id(members: &[SimilarColumnMember]) -> String {
    let mut hasher = Sha256::new();
    for m in members {
        hasher.update(m.table_ref.as_bytes());
        hasher.update(b".");
        hasher.update(m.column_name.as_bytes());
        hasher.update(b"\0");
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    hex.push_str("sim-");
    for byte in &digest[..6] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// Compute deterministic cross-table [`SimilarColumnGroup`]s from evaluated catalog column
/// metadata (`columns`) using normalized identifier tokens, built-in synonym stems, logical type
/// compatibility, effective classification labels, and winning detector identifiers.
///
/// Only columns from different tables (`table_ref`) are linked, and every returned group spans
/// at least two distinct tables. Never inspects raw or unmasked sample cell values.
#[must_use]
pub fn compute_similar_column_groups(
    columns: &[ColumnPrivacyStatus],
    threshold: f64,
) -> Vec<SimilarColumnGroup> {
    if columns.len() < 2 {
        return Vec::new();
    }

    let threshold = threshold.clamp(0.0, 1.0);
    let mut classes = build_feature_classes(columns);

    // Evaluate intra-class self-similarity once per multi-table class in O(1) time.
    for class in &mut classes {
        if class.is_multi_table() {
            let sim = score_column_pair(&class.features, &class.features);
            if sim.score >= threshold {
                class.self_similarity = Some(sim);
            }
        }
    }

    let (adjacency, _) = build_class_adjacency(&classes, threshold);

    // Extract connected components over the deduplicated class graph deterministically.
    let mut visited = vec![false; classes.len()];
    let mut groups = Vec::new();

    for start in 0..classes.len() {
        if visited[start]
            || (classes[start].self_similarity.is_none() && adjacency[start].is_empty())
        {
            continue;
        }
        let mut component = Vec::new();
        let mut queue = VecDeque::new();
        visited[start] = true;
        queue.push_back(start);

        while let Some(class_id) = queue.pop_front() {
            component.push(class_id);
            for &(neighbor, _) in &adjacency[class_id] {
                if !visited[neighbor] {
                    visited[neighbor] = true;
                    queue.push_back(neighbor);
                }
            }
        }

        let has_multiple_tables = component.iter().any(|&cid| classes[cid].is_multi_table()) || {
            let mut first_table: Option<&str> = None;
            component.iter().any(|&cid| {
                if let Some(table) = classes[cid].single_table_ref {
                    if let Some(first) = first_table {
                        table != first
                    } else {
                        first_table = Some(table);
                        false
                    }
                } else {
                    true
                }
            })
        };
        if !has_multiple_tables {
            continue;
        }

        let total_members: usize = component
            .iter()
            .map(|&cid| classes[cid].member_indices.len())
            .sum();
        let mut group_edges: Vec<PairwiseSimilarity> = Vec::new();
        let mut members: Vec<SimilarColumnMember> = Vec::with_capacity(total_members);

        for &class_id in &component {
            let class = &classes[class_id];
            if let Some(self_sim) = class.self_similarity {
                group_edges.push(self_sim);
            }
            for &(neighbor, sim) in &adjacency[class_id] {
                if class_id < neighbor {
                    group_edges.push(sim);
                }
            }

            let neighbors = &adjacency[class_id];
            if neighbors.is_empty() {
                let (best_score, shared_reasons) = if let Some(self_sim) = class.self_similarity {
                    let mut reason_set: BTreeSet<String> = BTreeSet::new();
                    insert_edge_reasons(
                        &mut reason_set,
                        self_sim,
                        &class.features,
                        &class.features,
                        true,
                        false,
                    );
                    (self_sim.score, reason_set.into_iter().collect::<Vec<_>>())
                } else {
                    (0.0_f64, Vec::new())
                };

                for &idx in &class.member_indices {
                    let col = &columns[idx];
                    members.push(SimilarColumnMember {
                        schema_name: col.schema_name.clone(),
                        table_name: col.table_name.clone(),
                        table_ref: col.table_ref.clone(),
                        column_name: col.column_name.clone(),
                        logical_type: col.logical_type.clone(),
                        table_included: col.table_included,
                        label: col.label,
                        current_action: col.current_action,
                        detector: col.detector.clone(),
                        similarity_score: best_score,
                        match_reasons: shared_reasons.clone(),
                    });
                }
                continue;
            }

            for &idx in &class.member_indices {
                let col = &columns[idx];
                let mut best_score = 0.0_f64;
                let mut reason_set: BTreeSet<String> = BTreeSet::new();

                if let Some(self_sim) = class.self_similarity {
                    best_score = self_sim.score;
                    insert_edge_reasons(
                        &mut reason_set,
                        self_sim,
                        &class.features,
                        &class.features,
                        true,
                        false,
                    );
                }

                for &(neighbor_id, sim) in neighbors {
                    let neighbor = &classes[neighbor_id];
                    if neighbor.single_table_ref == Some(col.table_ref.as_str()) {
                        continue;
                    }
                    if sim.score > best_score {
                        best_score = sim.score;
                    }
                    let (include_a_type, include_b_type) = if class.features.type_family
                        == neighbor.features.type_family
                    {
                        (true, false)
                    } else {
                        (
                            neighbor.has_cross_table_member_after(idx, &col.table_ref, columns),
                            neighbor.has_cross_table_member_before(idx, &col.table_ref, columns),
                        )
                    };
                    insert_edge_reasons(
                        &mut reason_set,
                        sim,
                        &class.features,
                        &neighbor.features,
                        include_a_type,
                        include_b_type,
                    );
                }

                members.push(SimilarColumnMember {
                    schema_name: col.schema_name.clone(),
                    table_name: col.table_name.clone(),
                    table_ref: col.table_ref.clone(),
                    column_name: col.column_name.clone(),
                    logical_type: col.logical_type.clone(),
                    table_included: col.table_included,
                    label: col.label,
                    current_action: col.current_action,
                    detector: col.detector.clone(),
                    similarity_score: best_score,
                    match_reasons: reason_set.into_iter().collect(),
                });
            }
        }

        members.sort_by(|a, b| {
            a.table_ref
                .cmp(&b.table_ref)
                .then_with(|| a.column_name.cmp(&b.column_name))
        });

        let comp_features: Vec<&ColumnFeatures> = component
            .iter()
            .map(|&cid| &classes[cid].features)
            .collect();
        let match_reason = format_group_match_reason(&group_edges, &comp_features);
        let group_id = stable_similarity_group_id(&members);

        groups.push(SimilarColumnGroup {
            group_id,
            match_reason,
            members,
        });
    }

    groups.sort_by(|a, b| {
        b.members
            .len()
            .cmp(&a.members.len())
            .then_with(|| {
                let a_first = a
                    .members
                    .first()
                    .map(|m| (m.table_ref.as_str(), m.column_name.as_str()));
                let b_first = b
                    .members
                    .first()
                    .map(|m| (m.table_ref.as_str(), m.column_name.as_str()));
                a_first.cmp(&b_first)
            })
            .then_with(|| a.group_id.cmp(&b.group_id))
    });

    groups
}

/// Deterministic 1-to-6 privacy protection strength evaluation for a single column transform.
///
/// Rank `1` is the strongest protection (value removed, constant, or differentially private)
/// and rank `6` is the weakest (passthrough or type cast).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivacyRankEvaluation {
    /// Protection strength rank in `1..=6` (`1` = strongest, `6` = weakest).
    pub rank: u8,
    /// Concise value-free rationale explaining why this rank was assigned.
    pub rationale: String,
}

fn is_consistent_params(params: Option<&TransformParams>) -> bool {
    params.is_some_and(|p| p.consistent == Some(true) || p.consistent_with.is_some())
}

fn is_dp_enabled(params: Option<&TransformParams>) -> bool {
    params.is_some_and(|p| p.differential_privacy == Some(true))
}

fn rank_eval(rank: u8, rationale: &str) -> PrivacyRankEvaluation {
    PrivacyRankEvaluation {
        rank,
        rationale: rationale.to_owned(),
    }
}

fn eval_consistent_or_data_free(
    consistent: bool,
    consistent_rationale: &str,
    data_free_rationale: &str,
) -> PrivacyRankEvaluation {
    if consistent {
        rank_eval(3, consistent_rationale)
    } else {
        rank_eval(2, data_free_rationale)
    }
}

fn eval_array_map(
    params: Option<&TransformParams>,
    is_sensitive: bool,
    allow_array_recursion: bool,
) -> PrivacyRankEvaluation {
    if allow_array_recursion
        && let Some(element_rule) = params.and_then(|p| p.element_rule.as_deref())
    {
        let inner = evaluate_column_privacy_rank_inner(
            element_rule.action,
            element_rule.transform_params.as_deref(),
            is_sensitive,
            false,
        );
        PrivacyRankEvaluation {
            rank: inner.rank,
            rationale: format!(
                "Element-wise array {} ({})",
                element_rule.action.as_str(),
                inner.rationale.to_ascii_lowercase()
            ),
        }
    } else {
        rank_eval(5, "Element-wise array transformation")
    }
}

fn evaluate_column_privacy_rank_inner(
    action: ColumnAction,
    params: Option<&TransformParams>,
    is_sensitive: bool,
    allow_array_recursion: bool,
) -> PrivacyRankEvaluation {
    match action {
        ColumnAction::Drop => rank_eval(1, "Column removed from output"),
        ColumnAction::Null => rank_eval(1, "All values replaced with NULL"),
        ColumnAction::Constant => rank_eval(1, "All values replaced with a fixed constant literal"),
        ColumnAction::Categorical if is_dp_enabled(params) => {
            rank_eval(1, "Differentially private categorical resampling")
        }
        ColumnAction::Continuous if is_dp_enabled(params) => {
            rank_eval(1, "Differentially private multivariate Gaussian synthesis")
        }
        ColumnAction::SequentialInteger => rank_eval(2, "Data-free sequential integer replacement"),
        ColumnAction::Fake => eval_consistent_or_data_free(
            is_consistent_params(params) || params.is_some_and(|p| p.link_group.is_some()),
            "Entity-consistent synthetic value",
            "Data-free synthetic value",
        ),
        ColumnAction::RandomNumber => eval_consistent_or_data_free(
            is_consistent_params(params),
            "Consistent synthetic bounded number",
            "Data-free uniform random number",
        ),
        ColumnAction::RandomBoolean => eval_consistent_or_data_free(
            is_consistent_params(params),
            "Consistent synthetic boolean",
            "Data-free random boolean",
        ),
        ColumnAction::RandomTimestamp => eval_consistent_or_data_free(
            is_consistent_params(params),
            "Consistent synthetic timestamp",
            "Data-free uniform random timestamp",
        ),
        ColumnAction::CustomCategorical => eval_consistent_or_data_free(
            is_consistent_params(params),
            "Consistent weighted synthetic category",
            "Data-free weighted custom categorical sampling",
        ),
        ColumnAction::CharacterScramble => eval_consistent_or_data_free(
            is_consistent_params(params),
            "Consistent character-class scrambling",
            "Non-consistent character-class scrambling",
        ),
        ColumnAction::CharacterSubstitution => rank_eval(
            4,
            "Keyed monoalphabetic substitution preserving frequency and substrings",
        ),
        ColumnAction::Tokenize => {
            if params.is_some_and(|p| p.format_preserving == Some(true)) {
                rank_eval(3, "Deterministic format-preserving tokenization")
            } else {
                rank_eval(3, "Deterministic keyed tokenization")
            }
        }
        ColumnAction::IntegerKey => {
            rank_eval(3, "Deterministic bijective format-preserving integer key")
        }
        ColumnAction::Template => {
            rank_eval(3, "Derived text template over transformed sibling columns")
        }
        ColumnAction::Algebraic => rank_eval(
            3,
            "Derived arithmetic expression over transformed sibling columns",
        ),
        ColumnAction::CrossTableSum => {
            rank_eval(3, "Derived cross-table sum over masked child values")
        }
        ColumnAction::DateShift => rank_eval(4, "Consistent date perturbation"),
        ColumnAction::Generalize => rank_eval(4, "Bucketed or truncated generalization"),
        ColumnAction::Noise => rank_eval(4, "Numeric perturbation"),
        ColumnAction::Categorical => rank_eval(4, "Frequency-preserving categorical resampling"),
        ColumnAction::Continuous => {
            rank_eval(4, "Distribution-preserving multivariate Gaussian synthesis")
        }
        ColumnAction::EventTimestamps => rank_eval(4, "Empirical temporal distribution synthesis"),
        ColumnAction::Geo => rank_eval(4, "Density-aware geographic coordinate synthesis"),
        ColumnAction::Redact => {
            let keep_last = params.and_then(|p| p.keep_last).unwrap_or(0);
            if keep_last > 0 {
                PrivacyRankEvaluation {
                    rank: 5,
                    rationale: format!(
                        "Partial-field redaction preserving trailing {keep_last} characters"
                    ),
                }
            } else {
                rank_eval(2, "Full-field redaction")
            }
        }
        ColumnAction::JsonMask => rank_eval(5, "Partial path-targeted JSON masking"),
        ColumnAction::XmlMask => rank_eval(5, "Partial path-targeted XML masking"),
        ColumnAction::HtmlMask => rank_eval(5, "Partial path-targeted HTML masking"),
        ColumnAction::CsvMask => rank_eval(5, "Partial index-targeted CSV masking"),
        ColumnAction::RegexMask => rank_eval(5, "Partial regex capture-group masking"),
        ColumnAction::FindAndReplace => rank_eval(5, "Partial substring or regex find-and-replace"),
        ColumnAction::ArrayMap => eval_array_map(params, is_sensitive, allow_array_recursion),
        ColumnAction::Keep => rank_eval(
            6,
            if is_sensitive {
                "Sensitive column passed through unchanged"
            } else {
                "Column passed through unchanged"
            },
        ),
        ColumnAction::Cast => rank_eval(
            6,
            if is_sensitive {
                "Sensitive column type-cast without masking"
            } else {
                "Type cast preserves underlying value"
            },
        ),
    }
}

/// Evaluate the deterministic 1-to-6 privacy protection strength rank for any [`ColumnAction`] and
/// its optional [`TransformParams`].
///
/// Covers all 32 [`ColumnAction`] variants exhaustively without inspecting raw cell values:
/// - **Rank 1 (strongest)**: dropped, nulled, constant, or differential-privacy transforms
/// - **Rank 2**: data-free non-consistent synthetic generators and full-field redaction
/// - **Rank 3**: consistent full-column synthetic, tokenized, or derived generators
/// - **Rank 4**: distribution-preserving or perturbation generators
/// - **Rank 5**: partial-field masking generators
/// - **Rank 6 (weakest)**: kept or type-cast columns
#[must_use]
pub fn evaluate_column_privacy_rank(
    action: ColumnAction,
    params: Option<&TransformParams>,
    is_sensitive: bool,
) -> PrivacyRankEvaluation {
    evaluate_column_privacy_rank_inner(action, params, is_sensitive, true)
}

/// Inputs for [`build_run_privacy_report`], captured at `commit_run`.
///
/// Never holds raw or unmasked cell values.
#[derive(Debug)]
pub struct RunPrivacyReportInput<'a> {
    /// Committed run ID.
    pub run_id: Uuid,
    /// Owning policy ID.
    pub policy_id: Uuid,
    /// Approved policy version ID.
    pub policy_version_id: Uuid,
    /// Monotonic policy version number (`>= 1`).
    pub policy_version: u32,
    /// Policy target environment.
    pub environment: PolicyEnvironment,
    /// Source snapshot content hash (or policy definition hash fallback).
    pub snapshot_hash: String,
    /// Committed policy definition.
    pub definition: &'a PolicyDefinition,
    /// Snapshot-time approved catalog classifications keyed by `(table_ref, column_name)`.
    pub snapshot_classifications: &'a BTreeMap<(String, String), ClassificationLabel>,
    /// Creation timestamp for the persisted report.
    pub created_at: Timestamp,
}

fn hash_str(hasher: &mut Sha256, value: &str) {
    hasher.update((value.len() as u64).to_be_bytes());
    hasher.update(value.as_bytes());
}

fn compute_run_privacy_report_hash(
    input: &RunPrivacyReportInput<'_>,
    total_columns: u32,
    at_risk_columns: u32,
    protected_columns: u32,
    not_sensitive_columns: u32,
    rank_counts: &PrivacyRankCounts,
    columns: &[RunPrivacyReportColumn],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"unbak.run_privacy_report.v1\0");
    hasher.update(input.run_id.as_bytes());
    hasher.update(input.policy_id.as_bytes());
    hasher.update(input.policy_version_id.as_bytes());
    hasher.update(input.policy_version.to_be_bytes());
    let env_str = match input.environment {
        PolicyEnvironment::LowerEnv => "lower-env",
        PolicyEnvironment::ProdAnalytics => "prod-analytics",
    };
    hash_str(&mut hasher, env_str);
    hash_str(&mut hasher, &input.snapshot_hash);
    hasher.update(total_columns.to_be_bytes());
    hasher.update(at_risk_columns.to_be_bytes());
    hasher.update(protected_columns.to_be_bytes());
    hasher.update(not_sensitive_columns.to_be_bytes());
    hasher.update(rank_counts.rank_1.to_be_bytes());
    hasher.update(rank_counts.rank_2.to_be_bytes());
    hasher.update(rank_counts.rank_3.to_be_bytes());
    hasher.update(rank_counts.rank_4.to_be_bytes());
    hasher.update(rank_counts.rank_5.to_be_bytes());
    hasher.update(rank_counts.rank_6.to_be_bytes());
    hasher.update((columns.len() as u64).to_be_bytes());
    for col in columns {
        hash_str(&mut hasher, &col.table);
        hash_str(&mut hasher, &col.column);
        hash_str(&mut hasher, &col.classification);
        hash_str(&mut hasher, col.privacy_status.as_str());
        hash_str(&mut hasher, col.action.as_str());
        hasher.update([col.privacy_rank]);
        hash_str(&mut hasher, &col.rationale);
    }
    hex::encode(hasher.finalize())
}

/// Build an immutable [`RunPrivacyReport`] snapshot for a committed run with deterministic 1-to-6
/// column protection strength rankings and a SHA-256 `report_hash`.
#[must_use]
pub fn build_run_privacy_report(input: &RunPrivacyReportInput<'_>) -> RunPrivacyReport {
    let mut columns = Vec::new();
    let mut at_risk_columns: u32 = 0;
    let mut protected_columns: u32 = 0;
    let mut not_sensitive_columns: u32 = 0;
    let mut rank_counts = PrivacyRankCounts::default();

    for table in &input.definition.tables {
        let table_ref = format!("{}.{}", table.schema_name, table.table_name);
        let emits_source_rows = table.mode.emits_source_rows();
        for col in &table.columns {
            let effective_label = col.classification.or_else(|| {
                input
                    .snapshot_classifications
                    .get(&(table_ref.clone(), col.column.clone()))
                    .copied()
            });
            let sensitive = effective_label.is_some_and(is_sensitive_label);
            let privacy_status = match effective_label {
                Some(label) if is_sensitive_label(label) => {
                    let forbidden_in_lower_env =
                        matches!(input.environment, PolicyEnvironment::LowerEnv)
                            && is_lower_env_action_forbidden_with_params(
                                label,
                                col.action,
                                col.transform_params.as_ref(),
                            );
                    if emits_source_rows
                        && (matches!(col.action, ColumnAction::Keep | ColumnAction::Cast)
                            || forbidden_in_lower_env)
                    {
                        PrivacyStatus::AtRisk
                    } else {
                        PrivacyStatus::Protected
                    }
                }
                _ => PrivacyStatus::NotSensitive,
            };

            let eval = if !emits_source_rows {
                PrivacyRankEvaluation {
                    rank: 1,
                    rationale: "Table mode emits zero source rows".to_owned(),
                }
            } else {
                evaluate_column_privacy_rank(col.action, col.transform_params.as_ref(), sensitive)
            };

            match privacy_status {
                PrivacyStatus::AtRisk => at_risk_columns = at_risk_columns.saturating_add(1),
                PrivacyStatus::Protected => {
                    protected_columns = protected_columns.saturating_add(1);
                }
                PrivacyStatus::NotSensitive => {
                    not_sensitive_columns = not_sensitive_columns.saturating_add(1);
                }
            }
            match eval.rank {
                1 => rank_counts.rank_1 = rank_counts.rank_1.saturating_add(1),
                2 => rank_counts.rank_2 = rank_counts.rank_2.saturating_add(1),
                3 => rank_counts.rank_3 = rank_counts.rank_3.saturating_add(1),
                4 => rank_counts.rank_4 = rank_counts.rank_4.saturating_add(1),
                5 => rank_counts.rank_5 = rank_counts.rank_5.saturating_add(1),
                _ => rank_counts.rank_6 = rank_counts.rank_6.saturating_add(1),
            }

            columns.push(RunPrivacyReportColumn {
                table: table_ref.clone(),
                column: col.column.clone(),
                classification: effective_label
                    .map(|l| l.as_str().to_owned())
                    .unwrap_or_else(|| "unclassified".to_owned()),
                privacy_status,
                action: col.action,
                privacy_rank: eval.rank,
                rationale: eval.rationale,
            });
        }
    }

    columns.sort_by(|a, b| a.table.cmp(&b.table).then_with(|| a.column.cmp(&b.column)));
    let total_columns = u32::try_from(columns.len()).unwrap_or(u32::MAX);
    let report_hash = compute_run_privacy_report_hash(
        input,
        total_columns,
        at_risk_columns,
        protected_columns,
        not_sensitive_columns,
        &rank_counts,
        &columns,
    );

    RunPrivacyReport {
        id: Uuid::new_v4(),
        run_id: input.run_id,
        policy_id: input.policy_id,
        policy_version_id: input.policy_version_id,
        policy_version: input.policy_version,
        environment: input.environment,
        snapshot_hash: input.snapshot_hash.clone(),
        total_columns,
        at_risk_columns,
        protected_columns,
        not_sensitive_columns,
        rank_counts,
        columns,
        report_hash,
        created_at: input.created_at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{CatalogColumnDto, PolicyColumnRule, PolicyTableRule};

    #[test]
    fn resolves_all_seven_labels_by_logical_type_and_environment() {
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::Secret,
                "utf8",
                "api_key",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Drop
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::FreeTextPossiblePhi,
                "utf8",
                "clinical_notes",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Drop
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::PhiDirect,
                "utf8",
                "ssn",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Tokenize
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::Pii,
                "utf8",
                "email",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Fake
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::Pii,
                "utf8",
                "phone",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Tokenize
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::Pii,
                "utf8",
                "email",
                PolicyEnvironment::ProdAnalytics,
            ),
            ColumnAction::Tokenize
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::PhiQuasi,
                "date32",
                "date_of_birth",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::DateShift
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::PhiQuasi,
                "timestamp_us",
                "admitted_at",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::DateShift
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::PhiQuasi,
                "utf8",
                "zip_code",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Generalize
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::Confidential,
                "utf8",
                "internal_tier",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Redact
        );
        assert_eq!(
            resolve_recommended_action(
                ClassificationLabel::Public,
                "int64",
                "id",
                PolicyEnvironment::LowerEnv,
            ),
            ColumnAction::Keep
        );
    }

    #[test]
    fn computes_at_risk_protected_and_not_sensitive_counts_consistently() {
        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();
        let col_id = Uuid::new_v4();
        let col_email = Uuid::new_v4();
        let col_dob = Uuid::new_v4();
        let col_mrn = Uuid::new_v4();
        let col_secret = Uuid::new_v4();

        let catalog_tables = vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            primary_key: vec!["id".to_owned()],
            estimated_rows: Some(100),
            estimated_bytes: Some(8192),
            columns: vec![
                CatalogColumnDto {
                    id: col_id,
                    ordinal: 0,
                    name: "id".to_owned(),
                    native_type: "bigint".to_owned(),
                    logical_type: "int64".to_owned(),
                    nullable: false,
                    is_primary_key: true,
                    unsupported_reason: None,
                    classification_label: Some("public".to_owned()),
                    description: None,
                },
                CatalogColumnDto {
                    id: col_email,
                    ordinal: 1,
                    name: "email".to_owned(),
                    native_type: "nvarchar(255)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("pii".to_owned()),
                    description: None,
                },
                CatalogColumnDto {
                    id: col_dob,
                    ordinal: 2,
                    name: "date_of_birth".to_owned(),
                    native_type: "date".to_owned(),
                    logical_type: "date32".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: None,
                    description: None,
                },
                CatalogColumnDto {
                    id: col_mrn,
                    ordinal: 3,
                    name: "mrn".to_owned(),
                    native_type: "nvarchar(64)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: false,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("phi.direct".to_owned()),
                    description: None,
                },
                CatalogColumnDto {
                    id: col_secret,
                    ordinal: 4,
                    name: "api_secret".to_owned(),
                    native_type: "nvarchar(128)".to_owned(),
                    logical_type: "utf8".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    classification_label: Some("secret".to_owned()),
                    description: None,
                },
            ],
            foreign_keys: Vec::new(),
            description: None,
        }];

        let suggestions = vec![ClassificationSuggestion {
            id: Uuid::new_v4(),
            snapshot_id,
            column_id: col_dob,
            table_ref: "dbo.patients".to_owned(),
            column_name: "date_of_birth".to_owned(),
            suggested_label: ClassificationLabel::PhiQuasi,
            recommended_action: recommended_v1_action(ClassificationLabel::PhiQuasi).to_owned(),
            detector: "hipaa-18.dob".to_owned(),
            score: 0.94,
            match_rate: Some(0.99),
            evidence_hash: "abc".to_owned(),
            masked_samples: vec!["19**-**-**".to_owned()],
            status: SuggestionStatus::Pending,
            approved_classification: None,
        }];

        // Policy includes dbo.patients with:
        // - id: keep (Not Sensitive)
        // - email: keep (At-Risk)
        // - date_of_birth: missing (At-Risk via pending suggestion)
        // - mrn: tokenize (Protected)
        // - api_secret: missing (At-Risk)
        let definition = PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "email".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Pii),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-hmac-v1".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let approved_labels = BTreeMap::new();
        let summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &approved_labels,
            suggestions: &suggestions,
            custom_rule_packs: &[],
            transform_presets: &[],
        });

        assert_eq!(summary.total_columns, 5);
        assert_eq!(summary.at_risk_columns, 3);
        assert_eq!(summary.protected_columns, 1);
        assert_eq!(summary.not_sensitive_columns, 1);
        assert_eq!(summary.total_recommendations, 3);
        assert_eq!(summary.recommendation_groups.len(), 3);
        // Severity order: secret -> pii -> phi.quasi
        assert_eq!(
            summary.recommendation_groups[0].label,
            ClassificationLabel::Secret
        );
        assert_eq!(
            summary.recommendation_groups[0].items[0].recommended_action,
            ColumnAction::Drop
        );
        assert_eq!(
            summary.recommendation_groups[1].label,
            ClassificationLabel::Pii
        );
        assert_eq!(
            summary.recommendation_groups[1].items[0].recommended_action,
            ColumnAction::Fake
        );
        assert_eq!(
            summary.recommendation_groups[2].label,
            ClassificationLabel::PhiQuasi
        );
        assert_eq!(
            summary.recommendation_groups[2].items[0].recommended_action,
            ColumnAction::DateShift
        );
        assert_eq!(
            summary.recommendation_groups[2].items[0].confidence_score,
            Some(0.94)
        );
    }

    #[test]
    fn columns_inventory_covers_all_statuses_and_sorts_deterministically() {
        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();
        let col_z_public = Uuid::new_v4();
        let col_a_at_risk = Uuid::new_v4();
        let col_m_protected = Uuid::new_v4();
        let col_excl_sensitive = Uuid::new_v4();
        let col_excl_unclassified = Uuid::new_v4();

        // Intentionally insert tables and columns out of alphabetical order to verify sorting.
        let catalog_tables = vec![
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "zeta_patients".to_owned(),
                primary_key: vec!["z_id".to_owned()],
                estimated_rows: Some(50),
                estimated_bytes: Some(4096),
                columns: vec![
                    CatalogColumnDto {
                        id: col_z_public,
                        ordinal: 0,
                        name: "z_id".to_owned(),
                        native_type: "bigint".to_owned(),
                        logical_type: "int64".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        classification_label: Some("public".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_m_protected,
                        ordinal: 1,
                        name: "mrn".to_owned(),
                        native_type: "nvarchar(64)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.direct".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_a_at_risk,
                        ordinal: 2,
                        name: "address".to_owned(),
                        native_type: "nvarchar(200)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                ],
                foreign_keys: Vec::new(),
                description: None,
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "alpha_excluded".to_owned(),
                primary_key: Vec::new(),
                estimated_rows: Some(10),
                estimated_bytes: Some(1024),
                columns: vec![
                    CatalogColumnDto {
                        id: col_excl_sensitive,
                        ordinal: 0,
                        name: "ssn".to_owned(),
                        native_type: "char(11)".to_owned(),
                        logical_type: "utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: Some("phi.direct".to_owned()),
                        description: None,
                    },
                    CatalogColumnDto {
                        id: col_excl_unclassified,
                        ordinal: 1,
                        name: "created_at".to_owned(),
                        native_type: "datetime2".to_owned(),
                        logical_type: "timestamp_us".to_owned(),
                        nullable: false,
                        is_primary_key: false,
                        unsupported_reason: None,
                        classification_label: None,
                        description: None,
                    },
                ],
                foreign_keys: Vec::new(),
                description: None,
            },
        ];

        let suggestions = vec![ClassificationSuggestion {
            id: Uuid::new_v4(),
            snapshot_id,
            column_id: col_a_at_risk,
            table_ref: "dbo.zeta_patients".to_owned(),
            column_name: "address".to_owned(),
            suggested_label: ClassificationLabel::Pii,
            recommended_action: recommended_v1_action(ClassificationLabel::Pii).to_owned(),
            detector: "pii.address".to_owned(),
            score: 0.88,
            match_rate: Some(0.92),
            evidence_hash: "hash-addr".to_owned(),
            masked_samples: vec!["*** Main St".to_owned()],
            status: SuggestionStatus::Pending,
            approved_classification: None,
        }];

        let definition = PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "zeta_patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "z_id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-hmac-v1".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let approved_labels = BTreeMap::new();
        let summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &approved_labels,
            suggestions: &suggestions,
            custom_rule_packs: &[],
            transform_presets: &[],
        });

        assert_eq!(summary.total_columns, 5);
        assert_eq!(summary.columns.len(), 5);

        let keys: Vec<(&str, &str)> = summary
            .columns
            .iter()
            .map(|c| (c.table_ref.as_str(), c.column_name.as_str()))
            .collect();
        assert_eq!(
            keys,
            vec![
                ("dbo.alpha_excluded", "created_at"),
                ("dbo.alpha_excluded", "ssn"),
                ("dbo.zeta_patients", "address"),
                ("dbo.zeta_patients", "mrn"),
                ("dbo.zeta_patients", "z_id"),
            ]
        );

        // 1. Excluded table, unclassified -> NotSensitive
        assert!(!summary.columns[0].table_included);
        assert_eq!(summary.columns[0].status, PrivacyStatus::NotSensitive);
        assert_eq!(summary.columns[0].label, None);
        assert_eq!(summary.columns[0].label_source, "none");
        assert_eq!(summary.columns[0].current_action, None);
        assert_eq!(summary.columns[0].recommended_action, None);

        // 2. Excluded table, sensitive -> Protected (deny-by-default)
        assert!(!summary.columns[1].table_included);
        assert_eq!(summary.columns[1].status, PrivacyStatus::Protected);
        assert_eq!(
            summary.columns[1].label,
            Some(ClassificationLabel::PhiDirect)
        );
        assert_eq!(summary.columns[1].label_source, "approved");
        assert_eq!(summary.columns[1].current_action, None);
        assert_eq!(summary.columns[1].recommended_action, None);

        // 3. Included table, suggested PII without rule -> AtRisk with recommendation
        assert!(summary.columns[2].table_included);
        assert_eq!(summary.columns[2].status, PrivacyStatus::AtRisk);
        assert_eq!(summary.columns[2].label, Some(ClassificationLabel::Pii));
        assert_eq!(summary.columns[2].label_source, "suggested");
        assert_eq!(summary.columns[2].current_action, None);
        assert_eq!(
            summary.columns[2].recommended_action,
            Some(ColumnAction::Fake)
        );
        assert_eq!(summary.columns[2].detector.as_deref(), Some("pii.address"));
        assert_eq!(summary.columns[2].confidence_score, Some(0.88));

        // 4. Included table, tokenized -> Protected
        assert!(summary.columns[3].table_included);
        assert_eq!(summary.columns[3].status, PrivacyStatus::Protected);
        assert_eq!(
            summary.columns[3].label,
            Some(ClassificationLabel::PhiDirect)
        );
        assert_eq!(
            summary.columns[3].current_action,
            Some(ColumnAction::Tokenize)
        );
        assert_eq!(summary.columns[3].recommended_action, None);

        // 5. Included table, public -> NotSensitive
        assert!(summary.columns[4].table_included);
        assert_eq!(summary.columns[4].status, PrivacyStatus::NotSensitive);
        assert_eq!(summary.columns[4].label, Some(ClassificationLabel::Public));
        assert_eq!(summary.columns[4].current_action, Some(ColumnAction::Keep));
        assert_eq!(summary.columns[4].recommended_action, None);
    }

    #[test]
    fn privacy_summary_projects_normalized_policy_comments() {
        let make_col =
            |ordinal: u32, name: &str, logical_type: &str, label: Option<&str>| CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal,
                name: name.to_owned(),
                native_type: "nvarchar(64)".to_owned(),
                logical_type: logical_type.to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: label.map(str::to_owned),
                description: None,
            };
        let col_mrn = make_col(0, "mrn", "utf8", Some("phi.direct"));
        let col_id = make_col(1, "patient_id", "int64", Some("public"));
        let col_excluded = make_col(0, "secret_note", "utf8", Some("phi.direct"));

        let catalog_tables = vec![
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                primary_key: Vec::new(),
                estimated_rows: Some(10),
                estimated_bytes: Some(1024),
                columns: vec![col_mrn, col_id],
                foreign_keys: Vec::new(),
                description: None,
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "Excluded".to_owned(),
                primary_key: Vec::new(),
                estimated_rows: Some(5),
                estimated_bytes: Some(512),
                columns: vec![col_excluded],
                foreign_keys: Vec::new(),
                description: None,
            },
        ];

        let definition = PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-key".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: Some("  Deterministic join key  ".to_owned()),
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: Some("   \t  ".to_owned()),
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: vec![],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id: Uuid::new_v4(),
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &[],
            custom_rule_packs: &[],
            transform_presets: &[],
        });

        let by_key: BTreeMap<(&str, &str), Option<&str>> = summary
            .columns
            .iter()
            .map(|c| {
                (
                    (c.table_ref.as_str(), c.column_name.as_str()),
                    c.policy_comment.as_deref(),
                )
            })
            .collect();

        assert_eq!(
            by_key.get(&("dbo.Patients", "mrn")).copied().flatten(),
            Some("Deterministic join key")
        );
        assert_eq!(
            by_key
                .get(&("dbo.Patients", "patient_id"))
                .copied()
                .flatten(),
            None
        );
        assert_eq!(
            by_key
                .get(&("dbo.Excluded", "secret_note"))
                .copied()
                .flatten(),
            None
        );
    }

    #[test]
    fn normalizes_snake_kebab_and_camel_case_identifier_tokens() {
        assert_eq!(
            normalize_identifier_tokens("contact_mail"),
            vec!["contact", "mail"]
        );
        assert_eq!(
            normalize_identifier_tokens("contactMail"),
            vec!["contact", "mail"]
        );
        assert_eq!(
            normalize_identifier_tokens("patientDOB"),
            vec!["patient", "dob"]
        );
        assert_eq!(
            normalize_identifier_tokens("billing-email.addr"),
            vec!["billing", "email", "addr"]
        );
    }

    #[test]
    fn groups_cross_table_email_and_dob_synonym_variants_deterministically() {
        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();
        let patients_email = Uuid::new_v4();
        let contacts_mail = Uuid::new_v4();
        let orders_email = Uuid::new_v4();
        let patients_dob = Uuid::new_v4();
        let claims_birth_date = Uuid::new_v4();
        let patients_id = Uuid::new_v4();
        let claims_id = Uuid::new_v4();

        let catalog_tables = vec![
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "public".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                estimated_rows: Some(100),
                estimated_bytes: Some(8192),
                description: None,
                columns: vec![
                    CatalogColumnDto {
                        id: patients_id,
                        ordinal: 0,
                        name: "patient_id".to_owned(),
                        native_type: "bigint".to_owned(),
                        logical_type: "Int64".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        description: None,
                        classification_label: None,
                    },
                    CatalogColumnDto {
                        id: patients_email,
                        ordinal: 1,
                        name: "email".to_owned(),
                        native_type: "varchar(256)".to_owned(),
                        logical_type: "Utf8".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        description: None,
                        classification_label: Some("pii".to_owned()),
                    },
                    CatalogColumnDto {
                        id: patients_dob,
                        ordinal: 2,
                        name: "dob".to_owned(),
                        native_type: "date".to_owned(),
                        logical_type: "Date32".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        description: None,
                        classification_label: Some("phi.quasi".to_owned()),
                    },
                ],
                foreign_keys: vec![],
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "public".to_owned(),
                table_name: "contacts".to_owned(),
                primary_key: vec![],
                estimated_rows: Some(50),
                estimated_bytes: Some(4096),
                description: None,
                columns: vec![CatalogColumnDto {
                    id: contacts_mail,
                    ordinal: 0,
                    name: "contact_mail".to_owned(),
                    native_type: "varchar(256)".to_owned(),
                    logical_type: "Utf8".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    description: None,
                    classification_label: Some("pii".to_owned()),
                }],
                foreign_keys: vec![],
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "public".to_owned(),
                table_name: "orders".to_owned(),
                primary_key: vec![],
                estimated_rows: Some(50),
                estimated_bytes: Some(4096),
                description: None,
                columns: vec![CatalogColumnDto {
                    id: orders_email,
                    ordinal: 0,
                    name: "customerEmail".to_owned(),
                    native_type: "varchar(256)".to_owned(),
                    logical_type: "Utf8".to_owned(),
                    nullable: true,
                    is_primary_key: false,
                    unsupported_reason: None,
                    description: None,
                    classification_label: Some("pii".to_owned()),
                }],
                foreign_keys: vec![],
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "public".to_owned(),
                table_name: "claims".to_owned(),
                primary_key: vec!["claim_id".to_owned()],
                estimated_rows: Some(80),
                estimated_bytes: Some(4096),
                description: None,
                columns: vec![
                    CatalogColumnDto {
                        id: claims_id,
                        ordinal: 0,
                        name: "claim_id".to_owned(),
                        native_type: "bigint".to_owned(),
                        logical_type: "Int64".to_owned(),
                        nullable: false,
                        is_primary_key: true,
                        unsupported_reason: None,
                        description: None,
                        classification_label: None,
                    },
                    CatalogColumnDto {
                        id: claims_birth_date,
                        ordinal: 1,
                        name: "birth_date".to_owned(),
                        native_type: "timestamp".to_owned(),
                        logical_type: "TimestampUs".to_owned(),
                        nullable: true,
                        is_primary_key: false,
                        unsupported_reason: None,
                        description: None,
                        classification_label: Some("phi.quasi".to_owned()),
                    },
                ],
                foreign_keys: vec![],
            },
        ];

        let definition = PolicyDefinition {
            tables: vec![
                PolicyTableRule {
                    schema_name: "public".to_owned(),
                    table_name: "patients".to_owned(),
                    mode: crate::models::TableMode::default(),
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "email".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        classification: Some(ClassificationLabel::Pii),
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: vec![],
                    where_filter: None,
                },
                PolicyTableRule {
                    schema_name: "public".to_owned(),
                    table_name: "orders".to_owned(),
                    mode: crate::models::TableMode::default(),
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "customerEmail".to_owned(),
                        output_name: None,
                        action: ColumnAction::Redact,
                        classification: Some(ClassificationLabel::Pii),
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: vec![],
                    where_filter: None,
                },
            ],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let suggestions = vec![
            ClassificationSuggestion {
                id: Uuid::new_v4(),
                snapshot_id,
                column_id: patients_email,
                table_ref: "public.patients".to_owned(),
                column_name: "email".to_owned(),
                suggested_label: ClassificationLabel::Pii,
                recommended_action: recommended_v1_action(ClassificationLabel::Pii).to_owned(),
                score: 0.95,
                match_rate: Some(0.99),
                detector: "hipaa18.email+profiler.email".to_owned(),
                evidence_hash: "h1".to_owned(),
                masked_samples: vec![],
                status: SuggestionStatus::Accepted,
                approved_classification: None,
            },
            ClassificationSuggestion {
                id: Uuid::new_v4(),
                snapshot_id,
                column_id: contacts_mail,
                table_ref: "public.contacts".to_owned(),
                column_name: "contact_mail".to_owned(),
                suggested_label: ClassificationLabel::Pii,
                recommended_action: recommended_v1_action(ClassificationLabel::Pii).to_owned(),
                score: 0.91,
                match_rate: Some(0.95),
                detector: "hipaa18.email".to_owned(),
                evidence_hash: "h2".to_owned(),
                masked_samples: vec![],
                status: SuggestionStatus::Pending,
                approved_classification: None,
            },
        ];

        let summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &suggestions,
            custom_rule_packs: &[],
            transform_presets: &[],
        });

        assert_eq!(summary.similar_column_groups.len(), 2);

        // Largest group first: 3 email variants sorted by (table_ref, column_name).
        let email_group = &summary.similar_column_groups[0];
        let email_refs: Vec<String> = email_group
            .members
            .iter()
            .map(|m| format!("{}.{}", m.table_ref, m.column_name))
            .collect();
        assert_eq!(
            email_refs,
            vec![
                "public.contacts.contact_mail",
                "public.orders.customerEmail",
                "public.patients.email",
            ]
        );
        assert!(email_group.group_id.starts_with("sim-"));
        assert!(email_group.match_reason.contains("token synonym"));
        assert!(!email_group.members[0].table_included);
        assert_eq!(
            email_group.members[1].current_action,
            Some(ColumnAction::Redact)
        );
        assert_eq!(
            email_group.members[2].current_action,
            Some(ColumnAction::Keep)
        );

        // Second group: DOB / birth_date across Date32 and TimestampUs.
        let dob_group = &summary.similar_column_groups[1];
        let dob_refs: Vec<String> = dob_group
            .members
            .iter()
            .map(|m| format!("{}.{}", m.table_ref, m.column_name))
            .collect();
        assert_eq!(
            dob_refs,
            vec!["public.claims.birth_date", "public.patients.dob"]
        );
        assert!(dob_group.match_reason.contains("token synonym"));

        // Generic unrelated IDs (`patient_id` vs `claim_id`) must NOT be grouped.
        assert!(!summary.similar_column_groups.iter().any(|g| {
            g.members
                .iter()
                .any(|m| m.column_name == "patient_id" || m.column_name == "claim_id")
        }));

        // Determinism: recomputing produces byte-identical group IDs and ordering.
        let summary_repeat = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &suggestions,
            custom_rule_packs: &[],
            transform_presets: &[],
        });
        assert_eq!(
            summary.similar_column_groups,
            summary_repeat.similar_column_groups
        );
    }

    #[test]
    fn enforces_type_compatibility_and_excludes_single_table_matches() {
        let make_col = |table: &str, name: &str, logical_type: &str| ColumnPrivacyStatus {
            schema_name: "dbo".to_owned(),
            table_name: table.to_owned(),
            table_ref: format!("dbo.{table}"),
            column_name: name.to_owned(),
            logical_type: logical_type.to_owned(),
            table_included: true,
            status: PrivacyStatus::NotSensitive,
            label: None,
            label_source: "none".to_owned(),
            current_action: None,
            recommended_action: None,
            detector: None,
            confidence_score: None,
            policy_comment: None,
            fk_inheritance: None,
        };

        // Two similar columns in the SAME table -> zero cross-table groups.
        let same_table = vec![
            make_col("patients", "email", "Utf8"),
            make_col("patients", "contact_mail", "Utf8"),
        ];
        assert!(
            compute_similar_column_groups(&same_table, DEFAULT_SIMILARITY_THRESHOLD).is_empty()
        );

        // Incompatible types with no label/detector (Date32 vs Int64) stay below default 0.60 threshold.
        let incompatible = vec![
            make_col("patients", "dob", "Date32"),
            make_col("claims", "birth_date", "Int64"),
        ];
        assert!(
            compute_similar_column_groups(&incompatible, DEFAULT_SIMILARITY_THRESHOLD).is_empty()
        );
        // Raising or lowering configurable threshold behaves predictably.
        assert_eq!(compute_similar_column_groups(&incompatible, 0.45).len(), 1);
    }

    fn reference_score_column_pair(
        a: &ColumnFeatures,
        b: &ColumnFeatures,
    ) -> (PairwiseSimilarity, Vec<String>) {
        let sim = score_column_pair(a, b);
        let mut reasons = Vec::new();
        if sim.exact_name {
            reasons.push("exact name".to_owned());
        } else if sim.synonym_match {
            reasons.push("token synonym".to_owned());
        } else if sim.token_overlap {
            reasons.push("shared tokens".to_owned());
        }
        if sim.type_compatible {
            reasons.push(format!("{} type", a.type_family.label()));
        }
        if sim.same_sensitive_label
            && let Some(lbl) = a.label
        {
            reasons.push(format!("{} label", lbl.as_str()));
        }
        if let Some(det) = a.detectors.intersection(&b.detectors).next() {
            reasons.push(format!("{det} detector"));
        }
        (sim, reasons)
    }

    /// Reference implementation of the original pairwise column-graph algorithm used to verify
    /// exact functional equivalence of the feature-class deduplicated implementation.
    fn compute_similar_column_groups_reference(
        columns: &[ColumnPrivacyStatus],
        threshold: f64,
    ) -> Vec<SimilarColumnGroup> {
        if columns.len() < 2 {
            return Vec::new();
        }
        let threshold = threshold.clamp(0.0, 1.0);
        let features: Vec<ColumnFeatures> =
            columns.iter().map(ColumnFeatures::from_status).collect();

        let mut candidate_pairs: BTreeSet<(usize, usize)> = BTreeSet::new();
        if threshold > 0.35 {
            let mut inverted: BTreeMap<String, Vec<usize>> = BTreeMap::new();
            for (idx, feat) in features.iter().enumerate() {
                if !feat.normalized_name.is_empty() {
                    inverted
                        .entry(format!("n:{}", feat.normalized_name))
                        .or_default()
                        .push(idx);
                }
                for &stem in &feat.stems {
                    inverted.entry(format!("s:{stem}")).or_default().push(idx);
                }
                for tok in &feat.meaningful_tokens {
                    inverted.entry(format!("t:{tok}")).or_default().push(idx);
                }
                for det in &feat.detectors {
                    inverted.entry(format!("d:{det}")).or_default().push(idx);
                }
            }
            for indices in inverted.values() {
                if indices.len() < 2 {
                    continue;
                }
                for a_pos in 0..indices.len() {
                    let i = indices[a_pos];
                    for &j in &indices[(a_pos + 1)..] {
                        if columns[i].table_ref != columns[j].table_ref {
                            let pair = if i < j { (i, j) } else { (j, i) };
                            candidate_pairs.insert(pair);
                        }
                    }
                }
            }
        } else {
            for i in 0..columns.len() {
                for j in (i + 1)..columns.len() {
                    if columns[i].table_ref != columns[j].table_ref {
                        candidate_pairs.insert((i, j));
                    }
                }
            }
        }

        let mut adjacency: Vec<Vec<(usize, PairwiseSimilarity, Vec<String>)>> =
            vec![Vec::new(); columns.len()];
        for (i, j) in candidate_pairs {
            let (sim, reasons) = reference_score_column_pair(&features[i], &features[j]);
            if sim.score >= threshold {
                adjacency[i].push((j, sim, reasons.clone()));
                adjacency[j].push((i, sim, reasons));
            }
        }

        let mut visited = vec![false; columns.len()];
        let mut groups = Vec::new();
        for start in 0..columns.len() {
            if visited[start] || adjacency[start].is_empty() {
                continue;
            }
            let mut component = Vec::new();
            let mut queue = VecDeque::new();
            visited[start] = true;
            queue.push_back(start);
            while let Some(node) = queue.pop_front() {
                component.push(node);
                for (neighbor, _, _) in &adjacency[node] {
                    if !visited[*neighbor] {
                        visited[*neighbor] = true;
                        queue.push_back(*neighbor);
                    }
                }
            }
            let distinct_tables: BTreeSet<&str> = component
                .iter()
                .map(|&idx| columns[idx].table_ref.as_str())
                .collect();
            if distinct_tables.len() < 2 {
                continue;
            }
            let mut group_edges: Vec<PairwiseSimilarity> = Vec::new();
            let mut members: Vec<SimilarColumnMember> = Vec::with_capacity(component.len());
            for &idx in &component {
                let col = &columns[idx];
                let mut best_score = 0.0_f64;
                let mut reason_set: BTreeSet<String> = BTreeSet::new();
                for (neighbor, sim, reasons) in &adjacency[idx] {
                    if idx < *neighbor {
                        group_edges.push(*sim);
                    }
                    if sim.score > best_score {
                        best_score = sim.score;
                    }
                    for reason in reasons {
                        reason_set.insert(reason.clone());
                    }
                }
                members.push(SimilarColumnMember {
                    schema_name: col.schema_name.clone(),
                    table_name: col.table_name.clone(),
                    table_ref: col.table_ref.clone(),
                    column_name: col.column_name.clone(),
                    logical_type: col.logical_type.clone(),
                    table_included: col.table_included,
                    label: col.label,
                    current_action: col.current_action,
                    detector: col.detector.clone(),
                    similarity_score: best_score,
                    match_reasons: reason_set.into_iter().collect(),
                });
            }
            members.sort_by(|a, b| {
                a.table_ref
                    .cmp(&b.table_ref)
                    .then_with(|| a.column_name.cmp(&b.column_name))
            });
            let comp_features: Vec<&ColumnFeatures> =
                component.iter().map(|&idx| &features[idx]).collect();
            let match_reason = format_group_match_reason(&group_edges, &comp_features);
            let group_id = stable_similarity_group_id(&members);
            groups.push(SimilarColumnGroup {
                group_id,
                match_reason,
                members,
            });
        }
        groups.sort_by(|a, b| {
            b.members
                .len()
                .cmp(&a.members.len())
                .then_with(|| {
                    let a_first = a
                        .members
                        .first()
                        .map(|m| (m.table_ref.as_str(), m.column_name.as_str()));
                    let b_first = b
                        .members
                        .first()
                        .map(|m| (m.table_ref.as_str(), m.column_name.as_str()));
                    a_first.cmp(&b_first)
                })
                .then_with(|| a.group_id.cmp(&b.group_id))
        });
        groups
    }

    fn synthetic_column(
        table: &str,
        column_name: &str,
        logical_type: &str,
        label: Option<ClassificationLabel>,
        detector: Option<&str>,
    ) -> ColumnPrivacyStatus {
        ColumnPrivacyStatus {
            schema_name: "public".to_owned(),
            table_name: table.to_owned(),
            table_ref: format!("public.{table}"),
            column_name: column_name.to_owned(),
            logical_type: logical_type.to_owned(),
            table_included: true,
            status: PrivacyStatus::NotSensitive,
            label,
            label_source: "none".to_owned(),
            current_action: None,
            recommended_action: None,
            detector: detector.map(str::to_owned),
            confidence_score: None,
            policy_comment: None,
            fk_inheritance: None,
        }
    }

    fn build_repeated_common_columns_schema(num_tables: usize) -> Vec<ColumnPrivacyStatus> {
        let common = [
            ("id", "Int64"),
            ("created_at", "TimestampUs"),
            ("updated_at", "TimestampUs"),
            ("deleted_at", "TimestampUs"),
            ("tenant_id", "Uuid"),
        ];
        let mut columns = Vec::with_capacity(num_tables * common.len());
        for t in 0..num_tables {
            let table = format!("table_{t:04}");
            for &(col_name, logical_type) in &common {
                columns.push(synthetic_column(&table, col_name, logical_type, None, None));
            }
        }
        columns
    }

    #[test]
    fn deduplicated_similarity_groups_match_reference_pairwise_implementation() {
        // 1. Targeted directional TypeFamily & same-table overlap edge cases.
        let tricky = vec![
            // Same-table lower-indexed Timestamp neighbor must NOT trigger "timestamp type"
            // for t1.dob (Date32), while higher-indexed t2.birth_date (TimestampUs) triggers
            // "date type" for t1.dob.
            synthetic_column("t1", "birth_date", "TimestampUs", None, None),
            synthetic_column("t1", "dob", "Date32", None, None),
            synthetic_column("t2", "birth_date", "TimestampUs", None, None),
            // Multi-table class linked to a single-table class overlapping on t1:
            // t1.email must NOT inherit reasons from t1.contact_mail.
            synthetic_column(
                "t1",
                "email",
                "Utf8",
                Some(ClassificationLabel::Pii),
                Some("regex"),
            ),
            synthetic_column(
                "t2",
                "email",
                "Utf8",
                Some(ClassificationLabel::Pii),
                Some("regex"),
            ),
            synthetic_column(
                "t1",
                "contact_mail",
                "Utf8",
                Some(ClassificationLabel::Pii),
                Some("llm+regex"),
            ),
            // Empty normalized name + Other type family.
            synthetic_column("t1", "___", "UnknownCustom", None, None),
            synthetic_column("t2", "___", "UnknownCustom", None, None),
        ];

        let thresholds = [0.0, 0.20, 0.35, 0.36, 0.50, 0.60, 0.80, 1.0];
        for &threshold in &thresholds {
            assert_eq!(
                compute_similar_column_groups(&tricky, threshold),
                compute_similar_column_groups_reference(&tricky, threshold),
                "mismatch on tricky schema at threshold {threshold}"
            );
        }

        // 2. Deterministic pseudo-random property test across mixed types, stems, tokens,
        // labels, detectors, single-table classes, and thresholds above & below 0.35.
        let tables = ["t0", "t1", "t2", "t3", "t4", "t5"];
        let names = [
            "email",
            "contact_mail",
            "customerEmail",
            "dob",
            "birth_date",
            "date_of_birth",
            "created_at",
            "updated_at",
            "billing_amount",
            "total_amount",
            "invoice_total",
            "patient_id",
            "claim_id",
            "___",
            "zip_code",
            "postal_code",
        ];
        let types = [
            "Utf8",
            "Int64",
            "Float64",
            "Date32",
            "TimestampUs",
            "Boolean",
            "Binary",
            "CustomOpaque",
        ];
        let labels = [
            None,
            Some(ClassificationLabel::Pii),
            Some(ClassificationLabel::PhiDirect),
            Some(ClassificationLabel::PhiQuasi),
            Some(ClassificationLabel::Public),
            Some(ClassificationLabel::Secret),
        ];
        let detectors = [
            None,
            Some("regex"),
            Some("header"),
            Some("regex+header"),
            Some("llm"),
        ];

        let mut rng: u64 = 0x5EED_CAFE_1234_5678;
        let mut next_usize = |bound: usize| -> usize {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            (rng as usize) % bound
        };

        for case in 0..48 {
            let count = 4 + next_usize(28);
            let mut cols = Vec::with_capacity(count);
            for _ in 0..count {
                cols.push(synthetic_column(
                    tables[next_usize(tables.len())],
                    names[next_usize(names.len())],
                    types[next_usize(types.len())],
                    labels[next_usize(labels.len())],
                    detectors[next_usize(detectors.len())],
                ));
            }

            for &threshold in &thresholds {
                let actual = compute_similar_column_groups(&cols, threshold);
                let expected = compute_similar_column_groups_reference(&cols, threshold);
                assert_eq!(
                    actual, expected,
                    "mismatch on randomized case {case} at threshold {threshold}"
                );
            }
        }
    }

    #[test]
    fn similar_column_groups_500_table_schema_parity_and_linear_pairs() {
        let cols_100 = build_repeated_common_columns_schema(100);
        let classes_100 = build_feature_classes(&cols_100);
        let (_, class_pairs_100) =
            build_class_adjacency(&classes_100, DEFAULT_SIMILARITY_THRESHOLD);

        let cols_500 = build_repeated_common_columns_schema(500);
        let classes_500 = build_feature_classes(&cols_500);
        let (_, class_pairs_500) =
            build_class_adjacency(&classes_500, DEFAULT_SIMILARITY_THRESHOLD);

        // Both 100-table and 500-table schemas with 5 repeated columns deduplicate to 5 unique
        // classes with 0 cross-class pairs (vs 5 * 500 * 499 / 2 = 623,750 pairs in the baseline).
        assert_eq!(classes_100.len(), 5);
        assert_eq!(class_pairs_100, 0);
        assert_eq!(classes_500.len(), 5);
        assert_eq!(class_pairs_500, 0);

        let baseline_groups =
            compute_similar_column_groups_reference(&cols_500, DEFAULT_SIMILARITY_THRESHOLD);
        let optimized_groups =
            compute_similar_column_groups(&cols_500, DEFAULT_SIMILARITY_THRESHOLD);

        assert_eq!(optimized_groups, baseline_groups);
        assert_eq!(optimized_groups.len(), 5);
        for group in &optimized_groups {
            assert_eq!(group.members.len(), 500);
        }
    }

    #[test]
    fn similar_column_groups_1000_table_deduplication_and_group_sizes() {
        let cols_1000 = build_repeated_common_columns_schema(1_000);
        let classes_1000 = build_feature_classes(&cols_1000);
        let (_, class_pairs_1000) =
            build_class_adjacency(&classes_1000, DEFAULT_SIMILARITY_THRESHOLD);
        assert_eq!(classes_1000.len(), 5);
        assert_eq!(class_pairs_1000, 0);

        let groups = compute_similar_column_groups(&cols_1000, DEFAULT_SIMILARITY_THRESHOLD);

        assert_eq!(groups.len(), 5);
        for group in &groups {
            assert_eq!(group.members.len(), 1_000);
        }
    }

    #[test]
    fn treats_truncate_and_preserve_destination_tables_as_protected_with_zero_recommendations() {
        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();

        let make_catalog_col =
            |ordinal: u32, name: &str, logical_type: &str, label: &str| CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal,
                name: name.to_owned(),
                native_type: "nvarchar(255)".to_owned(),
                logical_type: logical_type.to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some(label.to_owned()),
                description: None,
            };

        let catalog_tables = vec![
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "staging_events".to_owned(),
                primary_key: vec!["id".to_owned()],
                foreign_keys: vec![],
                estimated_rows: Some(50),
                estimated_bytes: Some(2048),
                description: None,
                columns: vec![
                    make_catalog_col(0, "id", "int64", "public"),
                    make_catalog_col(1, "email", "utf8", "pii"),
                    make_catalog_col(2, "ssn", "utf8", "phi.direct"),
                ],
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "audit_logs".to_owned(),
                primary_key: vec!["id".to_owned()],
                foreign_keys: vec![],
                estimated_rows: Some(120),
                estimated_bytes: Some(4096),
                description: None,
                columns: vec![
                    make_catalog_col(0, "id", "int64", "public"),
                    make_catalog_col(1, "actor_email", "utf8", "pii"),
                    make_catalog_col(2, "api_token", "utf8", "secret"),
                ],
            },
        ];

        let definition = PolicyDefinition {
            tables: vec![
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "staging_events".to_owned(),
                    mode: TableMode::Truncate,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "email".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        classification: Some(ClassificationLabel::Pii),
                        entity_type: None,
                        key_name: None,
                        preset_id: None,
                        transform_params: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: vec![],
                    where_filter: None,
                },
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "audit_logs".to_owned(),
                    mode: TableMode::PreserveDestination,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "actor_email".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        classification: Some(ClassificationLabel::Pii),
                        entity_type: None,
                        key_name: None,
                        preset_id: None,
                        transform_params: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: vec![],
                    where_filter: None,
                },
            ],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &[],
            custom_rule_packs: &[],
            transform_presets: &[],
        });

        assert_eq!(summary.total_columns, 6);
        assert_eq!(summary.at_risk_columns, 0);
        assert_eq!(summary.protected_columns, 4);
        assert_eq!(summary.not_sensitive_columns, 2);
        assert_eq!(summary.total_recommendations, 0);
        assert!(summary.recommendation_groups.is_empty());

        for tbl in &summary.tables {
            assert!(tbl.included);
            assert_eq!(tbl.at_risk_columns, 0);
            assert_eq!(tbl.protected_columns, 2);
            assert_eq!(tbl.not_sensitive_columns, 1);
            assert!(tbl.at_risk_column_names.is_empty());
        }

        for col in &summary.columns {
            assert!(col.table_included);
            assert_eq!(col.recommended_action, None);
            if col.column_name == "id" {
                assert_eq!(col.status, PrivacyStatus::NotSensitive);
            } else {
                assert_eq!(col.status, PrivacyStatus::Protected);
            }
        }

        // Saved column actions on truncated/preserved tables remain preserved in status output.
        let email_status = summary
            .columns
            .iter()
            .find(|c| c.table_name == "staging_events" && c.column_name == "email")
            .expect("email column status");
        assert_eq!(email_status.current_action, Some(ColumnAction::Keep));
        let actor_email_status = summary
            .columns
            .iter()
            .find(|c| c.table_name == "audit_logs" && c.column_name == "actor_email")
            .expect("actor_email column status");
        assert_eq!(actor_email_status.current_action, Some(ColumnAction::Keep));

        // Switching a table back to DeIdentify restores AtRisk detection and recommendations.
        let mut deid_definition = definition;
        deid_definition.tables[1].mode = TableMode::DeIdentify;
        let deid_summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &deid_definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &[],
            custom_rule_packs: &[],
            transform_presets: &[],
        });
        assert_eq!(deid_summary.at_risk_columns, 2);
        assert_eq!(deid_summary.protected_columns, 2);
        assert_eq!(deid_summary.total_recommendations, 2);
    }

    #[test]
    fn flags_lower_env_forbidden_categorical_columns_as_at_risk() {
        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();
        let make_col =
            |ordinal: u32, name: &str, native_type: &str, label: &str| CatalogColumnDto {
                id: Uuid::new_v4(),
                ordinal,
                name: name.to_owned(),
                native_type: native_type.to_owned(),
                logical_type: "utf8".to_owned(),
                nullable: true,
                is_primary_key: false,
                unsupported_reason: None,
                classification_label: Some(label.to_owned()),
                description: None,
            };
        let catalog_tables = vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            estimated_rows: Some(100),
            estimated_bytes: None,
            primary_key: vec![],
            columns: vec![
                make_col(0, "ssn", "varchar(11)", "phi.direct"),
                make_col(
                    1,
                    "clinical_summary",
                    "nvarchar(max)",
                    "free_text_possible_phi",
                ),
                make_col(2, "api_secret", "varchar(64)", "secret"),
                make_col(3, "department", "varchar(64)", "public"),
            ],
            foreign_keys: vec![],
            description: None,
        }];

        let definition = PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "ssn".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Categorical,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "clinical_summary".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::FreeTextPossiblePhi),
                        action: ColumnAction::Categorical,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "api_secret".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Secret),
                        action: ColumnAction::Categorical,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "department".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Categorical,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: vec![],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let lower_summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            environment: PolicyEnvironment::LowerEnv,
            snapshot_id: Some(snapshot_id),
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &[],
            custom_rule_packs: &[],
            transform_presets: &[],
        });

        assert_eq!(lower_summary.at_risk_columns, 3);
        assert_eq!(lower_summary.protected_columns, 0);
        assert_eq!(lower_summary.not_sensitive_columns, 1);

        let ssn = lower_summary
            .columns
            .iter()
            .find(|c| c.column_name == "ssn")
            .expect("ssn column status");
        assert_eq!(ssn.status, PrivacyStatus::AtRisk);
        assert_eq!(ssn.recommended_action, Some(ColumnAction::Tokenize));

        let summary_col = lower_summary
            .columns
            .iter()
            .find(|c| c.column_name == "clinical_summary")
            .expect("clinical_summary column status");
        assert_eq!(summary_col.status, PrivacyStatus::AtRisk);
        assert_eq!(summary_col.recommended_action, Some(ColumnAction::Drop));

        let secret_col = lower_summary
            .columns
            .iter()
            .find(|c| c.column_name == "api_secret")
            .expect("api_secret column status");
        assert_eq!(secret_col.status, PrivacyStatus::AtRisk);
        assert_eq!(secret_col.recommended_action, Some(ColumnAction::Drop));

        // Verify prod-analytics keeps categorical sensitive columns as Protected.
        let prod_summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            environment: PolicyEnvironment::ProdAnalytics,
            snapshot_id: Some(snapshot_id),
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &[],
            custom_rule_packs: &[],
            transform_presets: &[],
        });
        assert_eq!(prod_summary.at_risk_columns, 0);
        assert_eq!(prod_summary.protected_columns, 3);
        assert_eq!(prod_summary.not_sensitive_columns, 1);
    }

    #[test]
    fn resolves_bound_custom_rule_preset_and_handles_missing_and_lower_env_fallbacks() {
        use crate::models::{CatalogColumnDto, PolicyTableRule};
        use jiff::Timestamp;
        use unbak_classify::{ColumnRule, ColumnTypeClass, SensitivityLabel};

        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();
        let col_mrn_id = Uuid::new_v4();
        let col_missing_id = Uuid::new_v4();
        let col_forbidden_id = Uuid::new_v4();
        let col_disabled_id = Uuid::new_v4();

        let valid_preset_id = Uuid::new_v4();
        let missing_preset_id = Uuid::new_v4();
        let forbidden_preset_id = Uuid::new_v4();
        let disabled_preset_id = Uuid::new_v4();

        let transform_presets = vec![
            TransformPresetRecord {
                id: valid_preset_id,
                name: "Tokenize Clinical MRN".to_owned(),
                description: "Format-preserving MRN tokenization".to_owned(),
                action: ColumnAction::Tokenize,
                key_name: Some("patient-token-key".to_owned()),
                transform_params: Some(TransformParams {
                    format_preserving: Some(true),
                    ..TransformParams::default()
                }),
                built_in: false,
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
            TransformPresetRecord {
                id: forbidden_preset_id,
                name: "Generalize Only".to_owned(),
                description: "Forbidden for phi.direct in lower-env".to_owned(),
                action: ColumnAction::Generalize,
                key_name: None,
                transform_params: None,
                built_in: false,
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
            TransformPresetRecord {
                id: disabled_preset_id,
                name: "Disabled Pack Preset".to_owned(),
                description: "Should not apply when pack is disabled".to_owned(),
                action: ColumnAction::Null,
                key_name: None,
                transform_params: None,
                built_in: false,
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
        ];

        let custom_rule_packs = vec![
            ClassificationRulePackRecord {
                id: Uuid::new_v4(),
                name: "clinical-custom".to_owned(),
                version: "1.0.0".to_owned(),
                description: "Enabled custom rules".to_owned(),
                enabled: true,
                built_in: false,
                rules: vec![
                    ColumnRule {
                        id: "custom.member_mrn_ext".to_owned(),
                        description: "External member MRN".to_owned(),
                        label: SensitivityLabel::PhiDirect,
                        name_pattern: "member_mrn_ext".to_owned(),
                        preferred_types: vec![ColumnTypeClass::String],
                        required_types: Vec::new(),
                        base_score: 0.9,
                        type_match_bonus: 0.05,
                        recommended_preset_id: Some(valid_preset_id.to_string()),
                    },
                    ColumnRule {
                        id: "custom.deleted_preset_rule".to_owned(),
                        description: "Rule pointing to deleted preset".to_owned(),
                        label: SensitivityLabel::PhiDirect,
                        name_pattern: "deleted_preset_col".to_owned(),
                        preferred_types: Vec::new(),
                        required_types: Vec::new(),
                        base_score: 0.9,
                        type_match_bonus: 0.0,
                        recommended_preset_id: Some(missing_preset_id.to_string()),
                    },
                    ColumnRule {
                        id: "custom.forbidden_lower_env".to_owned(),
                        description: "Rule pointing to generalize preset".to_owned(),
                        label: SensitivityLabel::PhiDirect,
                        name_pattern: "forbidden_col".to_owned(),
                        preferred_types: Vec::new(),
                        required_types: Vec::new(),
                        base_score: 0.9,
                        type_match_bonus: 0.0,
                        recommended_preset_id: Some(forbidden_preset_id.to_string()),
                    },
                ],
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
            ClassificationRulePackRecord {
                id: Uuid::new_v4(),
                name: "disabled-custom".to_owned(),
                version: "1.0.0".to_owned(),
                description: "Disabled custom rules".to_owned(),
                enabled: false,
                built_in: false,
                rules: vec![ColumnRule {
                    id: "custom.disabled_rule".to_owned(),
                    description: "Disabled rule".to_owned(),
                    label: SensitivityLabel::PhiDirect,
                    name_pattern: "disabled_col".to_owned(),
                    preferred_types: Vec::new(),
                    required_types: Vec::new(),
                    base_score: 0.9,
                    type_match_bonus: 0.0,
                    recommended_preset_id: Some(disabled_preset_id.to_string()),
                }],
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
        ];

        let make_col = |id: Uuid, name: &str, ordinal: u32| CatalogColumnDto {
            id,
            name: name.to_owned(),
            ordinal,
            native_type: "nvarchar".to_owned(),
            logical_type: "Utf8".to_owned(),
            nullable: false,
            is_primary_key: false,
            classification_label: None,
            description: None,
            unsupported_reason: None,
        };

        let catalog_tables = vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            primary_key: Vec::new(),
            estimated_rows: Some(100),
            estimated_bytes: None,
            description: None,
            columns: vec![
                make_col(col_mrn_id, "member_mrn_ext", 0),
                make_col(col_missing_id, "deleted_preset_col", 1),
                make_col(col_forbidden_id, "forbidden_col", 2),
                make_col(col_disabled_id, "disabled_col", 3),
            ],
            foreign_keys: Vec::new(),
        }];

        let make_suggestion =
            |col_id: Uuid, col_name: &str, detector: &str| ClassificationSuggestion {
                id: Uuid::new_v4(),
                snapshot_id,
                column_id: col_id,
                table_ref: "dbo.Patients".to_owned(),
                column_name: col_name.to_owned(),
                suggested_label: ClassificationLabel::PhiDirect,
                recommended_action: "tokenize_or_fake".to_owned(),
                detector: detector.to_owned(),
                score: 0.95,
                match_rate: Some(1.0),
                evidence_hash: "hash".to_owned(),
                masked_samples: Vec::new(),
                status: SuggestionStatus::Pending,
                approved_classification: None,
            };

        let suggestions = vec![
            // `+`-joined detector with built-in rule + custom rule + profiler
            make_suggestion(
                col_mrn_id,
                "member_mrn_ext",
                "custom.member_mrn_ext+hipaa18.mrn+profiler.regex",
            ),
            make_suggestion(
                col_missing_id,
                "deleted_preset_col",
                "custom.deleted_preset_rule",
            ),
            make_suggestion(
                col_forbidden_id,
                "forbidden_col",
                "custom.forbidden_lower_env",
            ),
            make_suggestion(col_disabled_id, "disabled_col", "custom.disabled_rule"),
        ];

        let definition = PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: Vec::new(),
                rows: Vec::new(),
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let lower_summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &suggestions,
            custom_rule_packs: &custom_rule_packs,
            transform_presets: &transform_presets,
        });

        let items = &lower_summary.recommendation_groups[0].items;
        let by_col: BTreeMap<&str, &RecommendedColumnRule> = items
            .iter()
            .map(|item| (item.column_name.as_str(), item))
            .collect();

        // 1. Valid bound preset resolves action, key, transform_params, preset_id, preset_name.
        let mrn = by_col["member_mrn_ext"];
        assert_eq!(mrn.recommended_action, ColumnAction::Tokenize);
        assert_eq!(
            mrn.recommended_key_name.as_deref(),
            Some("patient-token-key")
        );
        assert_eq!(
            mrn.recommended_transform_params
                .as_ref()
                .and_then(|p| p.format_preserving),
            Some(true)
        );
        assert_eq!(mrn.recommended_preset_id, Some(valid_preset_id));
        assert_eq!(
            mrn.recommended_preset_name.as_deref(),
            Some("Tokenize Clinical MRN")
        );
        assert!(mrn.rationale.contains("custom.member_mrn_ext"));
        assert!(mrn.rationale.contains("Tokenize Clinical MRN"));

        // 2. Deleted/missing bound preset falls back to label default with clear rationale.
        let missing = by_col["deleted_preset_col"];
        assert_eq!(missing.recommended_action, ColumnAction::Tokenize);
        assert_eq!(missing.recommended_preset_id, None);
        assert_eq!(missing.recommended_preset_name, None);
        assert!(missing.rationale.contains("unavailable"));

        // 3. Lower-env forbidden preset action (`generalize` for `phi.direct`) falls back safely.
        let forbidden = by_col["forbidden_col"];
        assert_eq!(forbidden.recommended_action, ColumnAction::Tokenize);
        assert_eq!(forbidden.recommended_preset_id, None);
        assert!(
            forbidden
                .rationale
                .contains("forbidden for phi.direct in lower-env")
        );

        // 4. Disabled rule pack is ignored.
        let disabled = by_col["disabled_col"];
        assert_eq!(disabled.recommended_action, ColumnAction::Tokenize);
        assert_eq!(disabled.recommended_preset_id, None);
        assert!(!disabled.rationale.contains("Disabled Pack Preset"));

        // 5. In prod-analytics, the `generalize` preset IS permitted for `phi.direct`.
        let prod_summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::ProdAnalytics,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &suggestions,
            custom_rule_packs: &custom_rule_packs,
            transform_presets: &transform_presets,
        });
        let prod_forbidden = prod_summary.recommendation_groups[0]
            .items
            .iter()
            .find(|i| i.column_name == "forbidden_col")
            .expect("prod forbidden_col");
        assert_eq!(prod_forbidden.recommended_action, ColumnAction::Generalize);
        assert_eq!(
            prod_forbidden.recommended_preset_id,
            Some(forbidden_preset_id)
        );
        assert_eq!(
            prod_forbidden.recommended_preset_name.as_deref(),
            Some("Generalize Only")
        );
    }

    #[test]
    fn lower_env_bound_preset_parameterized_violations_fall_back_safely_with_rationale() {
        use crate::models::{CatalogColumnDto, ParseErrorFallback, PathRuleParam, PolicyTableRule};
        use jiff::Timestamp;
        use unbak_classify::{ColumnRule, SensitivityLabel};

        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();
        let col_redact_id = Uuid::new_v4();
        let col_json_id = Uuid::new_v4();

        let unsafe_redact_preset_id = Uuid::new_v4();
        let unsafe_json_preset_id = Uuid::new_v4();

        let transform_presets = vec![
            TransformPresetRecord {
                id: unsafe_redact_preset_id,
                name: "Wide Redact".to_owned(),
                description: "Keeps 6 trailing characters".to_owned(),
                action: ColumnAction::Redact,
                key_name: None,
                transform_params: Some(TransformParams {
                    keep_last: Some(6),
                    ..TransformParams::default()
                }),
                built_in: false,
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
            TransformPresetRecord {
                id: unsafe_json_preset_id,
                name: "Permissive JSON Mask".to_owned(),
                description: "Keeps unparseable JSON payloads".to_owned(),
                action: ColumnAction::JsonMask,
                key_name: None,
                transform_params: Some(TransformParams {
                    path_rules: Some(vec![PathRuleParam {
                        path: "$.patient.ssn".to_owned(),
                        action: ColumnAction::Redact,
                        key_name: None,
                        transform_params: None,
                    }]),
                    on_parse_error: Some(ParseErrorFallback::Keep),
                    ..TransformParams::default()
                }),
                built_in: false,
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
        ];

        let custom_rule_packs = vec![ClassificationRulePackRecord {
            id: Uuid::new_v4(),
            name: "param-guardrails".to_owned(),
            version: "1.0.0".to_owned(),
            description: "Custom rules with parameterized presets".to_owned(),
            enabled: true,
            built_in: false,
            rules: vec![
                ColumnRule {
                    id: "custom.wide_redact".to_owned(),
                    description: "Wide redact rule".to_owned(),
                    label: SensitivityLabel::PhiDirect,
                    name_pattern: "wide_redact_col".to_owned(),
                    preferred_types: Vec::new(),
                    required_types: Vec::new(),
                    base_score: 0.9,
                    type_match_bonus: 0.0,
                    recommended_preset_id: Some(unsafe_redact_preset_id.to_string()),
                },
                ColumnRule {
                    id: "custom.permissive_json".to_owned(),
                    description: "Permissive JSON rule".to_owned(),
                    label: SensitivityLabel::PhiDirect,
                    name_pattern: "payload_json".to_owned(),
                    preferred_types: Vec::new(),
                    required_types: Vec::new(),
                    base_score: 0.9,
                    type_match_bonus: 0.0,
                    recommended_preset_id: Some(unsafe_json_preset_id.to_string()),
                },
            ],
            created_by: None,
            updated_by: None,
            created_at: Timestamp::UNIX_EPOCH,
            updated_at: Timestamp::UNIX_EPOCH,
        }];

        let make_col = |id: Uuid, name: &str, ordinal: u32| CatalogColumnDto {
            id,
            name: name.to_owned(),
            ordinal,
            native_type: "nvarchar".to_owned(),
            logical_type: "Utf8".to_owned(),
            nullable: false,
            is_primary_key: false,
            classification_label: None,
            description: None,
            unsupported_reason: None,
        };

        let catalog_tables = vec![CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: "dbo".to_owned(),
            table_name: "Patients".to_owned(),
            primary_key: Vec::new(),
            estimated_rows: Some(100),
            estimated_bytes: None,
            description: None,
            columns: vec![
                make_col(col_redact_id, "wide_redact_col", 0),
                make_col(col_json_id, "payload_json", 1),
            ],
            foreign_keys: Vec::new(),
        }];

        let make_suggestion =
            |col_id: Uuid, col_name: &str, detector: &str| ClassificationSuggestion {
                id: Uuid::new_v4(),
                snapshot_id,
                column_id: col_id,
                table_ref: "dbo.Patients".to_owned(),
                column_name: col_name.to_owned(),
                suggested_label: ClassificationLabel::PhiDirect,
                recommended_action: "tokenize_or_fake".to_owned(),
                detector: detector.to_owned(),
                score: 0.95,
                match_rate: Some(1.0),
                evidence_hash: "hash".to_owned(),
                masked_samples: Vec::new(),
                status: SuggestionStatus::Pending,
                approved_classification: None,
            };

        let suggestions = vec![
            make_suggestion(col_redact_id, "wide_redact_col", "custom.wide_redact"),
            make_suggestion(col_json_id, "payload_json", "custom.permissive_json"),
        ];

        let definition = PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: Vec::new(),
                rows: Vec::new(),
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        // In lower-env, both parameterized violations must fall back to safe `tokenize` with clear rationale.
        let lower_summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &suggestions,
            custom_rule_packs: &custom_rule_packs,
            transform_presets: &transform_presets,
        });

        let by_col: BTreeMap<&str, &RecommendedColumnRule> = lower_summary.recommendation_groups[0]
            .items
            .iter()
            .map(|item| (item.column_name.as_str(), item))
            .collect();

        let redact_rec = by_col["wide_redact_col"];
        assert_eq!(redact_rec.recommended_action, ColumnAction::Tokenize);
        assert_eq!(redact_rec.recommended_preset_id, None);
        assert_eq!(redact_rec.recommended_transform_params, None);
        assert!(redact_rec.rationale.contains("Wide Redact"));
        assert!(redact_rec.rationale.contains("keep_last > 4"));
        assert!(redact_rec.rationale.contains("fell back to"));

        let json_rec = by_col["payload_json"];
        assert_eq!(json_rec.recommended_action, ColumnAction::Tokenize);
        assert_eq!(json_rec.recommended_preset_id, None);
        assert_eq!(json_rec.recommended_transform_params, None);
        assert!(json_rec.rationale.contains("Permissive JSON Mask"));
        assert!(json_rec.rationale.contains("lower-env"));
        assert!(json_rec.rationale.contains("fell back to"));

        // In prod-analytics, both bound presets remain permitted.
        let prod_summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::ProdAnalytics,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &suggestions,
            custom_rule_packs: &custom_rule_packs,
            transform_presets: &transform_presets,
        });
        let prod_by_col: BTreeMap<&str, &RecommendedColumnRule> = prod_summary
            .recommendation_groups[0]
            .items
            .iter()
            .map(|item| (item.column_name.as_str(), item))
            .collect();
        assert_eq!(
            prod_by_col["wide_redact_col"].recommended_action,
            ColumnAction::Redact
        );
        assert_eq!(
            prod_by_col["wide_redact_col"].recommended_preset_id,
            Some(unsafe_redact_preset_id)
        );
        assert_eq!(
            prod_by_col["payload_json"].recommended_action,
            ColumnAction::JsonMask
        );
        assert_eq!(
            prod_by_col["payload_json"].recommended_preset_id,
            Some(unsafe_json_preset_id)
        );
    }

    #[test]
    fn privacy_summary_reports_fk_inheritance_override_and_conflict() {
        let policy_id = Uuid::new_v4();
        let snapshot_id = Uuid::new_v4();
        let patient_pk_id = Uuid::new_v4();
        let encounter_patient_fk_id = Uuid::new_v4();
        let encounter_billing_fk_id = Uuid::new_v4();
        let make_col = |id: Uuid, name: &str, ordinal: u32, is_pk: bool| CatalogColumnDto {
            id,
            name: name.to_owned(),
            ordinal,
            native_type: "bigint".to_owned(),
            logical_type: "Int64".to_owned(),
            nullable: false,
            is_primary_key: is_pk,
            classification_label: None,
            description: None,
            unsupported_reason: None,
        };

        let catalog_tables = vec![
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                estimated_rows: Some(100),
                estimated_bytes: None,
                description: None,
                columns: vec![make_col(patient_pk_id, "patient_id", 0, true)],
                foreign_keys: Vec::new(),
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "encounters".to_owned(),
                primary_key: vec!["encounter_id".to_owned()],
                estimated_rows: Some(250),
                estimated_bytes: None,
                description: None,
                columns: vec![
                    make_col(Uuid::new_v4(), "encounter_id", 0, true),
                    make_col(encounter_patient_fk_id, "patient_id", 1, false),
                    make_col(encounter_billing_fk_id, "billing_patient_id", 2, false),
                    make_col(Uuid::new_v4(), "conflicting_patient_id", 3, false),
                ],
                foreign_keys: vec![
                    crate::models::CatalogFkDto {
                        constraint_name: "fk_encounters_patient".to_owned(),
                        columns: vec!["patient_id".to_owned()],
                        referenced_schema: "dbo".to_owned(),
                        referenced_table: "patients".to_owned(),
                        referenced_columns: vec!["patient_id".to_owned()],
                    },
                    crate::models::CatalogFkDto {
                        constraint_name: "fk_encounters_conflict".to_owned(),
                        columns: vec!["conflicting_patient_id".to_owned()],
                        referenced_schema: "dbo".to_owned(),
                        referenced_table: "patients".to_owned(),
                        referenced_columns: vec!["patient_id".to_owned()],
                    },
                ],
            },
        ];

        let mut approved_labels = BTreeMap::new();
        approved_labels.insert(patient_pk_id, ClassificationLabel::PhiDirect);
        approved_labels.insert(encounter_patient_fk_id, ClassificationLabel::PhiDirect);
        approved_labels.insert(encounter_billing_fk_id, ClassificationLabel::PhiDirect);

        let definition = PolicyDefinition {
            subsetting: None,
            virtual_foreign_keys: vec![crate::models::PolicyVirtualForeignKey {
                name: "vfk_encounters_billing_patient".to_owned(),
                child_schema: "dbo".to_owned(),
                child_table: "encounters".to_owned(),
                child_columns: vec!["billing_patient_id".to_owned()],
                parent_schema: "dbo".to_owned(),
                parent_table: "patients".to_owned(),
                parent_columns: vec!["patient_id".to_owned()],
            }],
            tables: vec![
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "patients".to_owned(),
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient_id_key".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "encounters".to_owned(),
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![
                        PolicyColumnRule {
                            column: "encounter_id".to_owned(),
                            output_name: None,
                            classification: None,
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: false,
                            locked_for_children: false,
                        },
                        PolicyColumnRule {
                            column: "patient_id".to_owned(),
                            output_name: None,
                            classification: Some(ClassificationLabel::PhiDirect),
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: false,
                            locked_for_children: false,
                        },
                        PolicyColumnRule {
                            column: "billing_patient_id".to_owned(),
                            output_name: None,
                            classification: Some(ClassificationLabel::PhiDirect),
                            action: ColumnAction::Null,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: true,
                            locked_for_children: false,
                        },
                        PolicyColumnRule {
                            column: "conflicting_patient_id".to_owned(),
                            output_name: None,
                            classification: None,
                            action: ColumnAction::Null,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: false,
                            locked_for_children: false,
                        },
                    ],
                    rows: Vec::new(),
                    where_filter: None,
                },
            ],
        };

        let summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id,
            snapshot_id: Some(snapshot_id),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &approved_labels,
            suggestions: &[],
            custom_rule_packs: &[],
            transform_presets: &[],
        });

        let by_col: BTreeMap<(&str, &str), &ColumnPrivacyStatus> = summary
            .columns
            .iter()
            .map(|c| ((c.table_ref.as_str(), c.column_name.as_str()), c))
            .collect();

        // Physical FK child with action=Keep inherits Tokenize and is counted as Protected.
        let inherited = by_col[&("dbo.encounters", "patient_id")];
        assert_eq!(inherited.status, PrivacyStatus::Protected);
        let inherited_fk = inherited
            .fk_inheritance
            .as_ref()
            .expect("expected fk_inheritance on dbo.encounters.patient_id");
        assert_eq!(
            inherited_fk.status,
            crate::models::FkInheritanceStatus::Inherited
        );
        assert_eq!(inherited_fk.source_table_ref, "dbo.patients");
        assert_eq!(inherited_fk.source_column, "patient_id");
        assert_eq!(inherited_fk.inherited_action, ColumnAction::Tokenize);
        assert_eq!(
            inherited_fk.inherited_key_name.as_deref(),
            Some("patient_id_key")
        );
        assert!(!inherited_fk.is_virtual);
        assert_eq!(inherited_fk.constraint_name, "fk_encounters_patient");

        // Policy-level virtual FK child with fk_override=true is marked Overridden.
        let overridden = by_col[&("dbo.encounters", "billing_patient_id")];
        assert_eq!(overridden.status, PrivacyStatus::Protected);
        let overridden_fk = overridden
            .fk_inheritance
            .as_ref()
            .expect("expected fk_inheritance on dbo.encounters.billing_patient_id");
        assert_eq!(
            overridden_fk.status,
            crate::models::FkInheritanceStatus::Overridden
        );
        assert!(overridden_fk.is_virtual);
        assert_eq!(
            overridden_fk.constraint_name,
            "vfk_encounters_billing_patient"
        );

        // Unflagged conflicting child rule is marked Conflict.
        let conflict = by_col[&("dbo.encounters", "conflicting_patient_id")];
        let conflict_fk = conflict
            .fk_inheritance
            .as_ref()
            .expect("expected fk_inheritance on dbo.encounters.conflicting_patient_id");
        assert_eq!(
            conflict_fk.status,
            crate::models::FkInheritanceStatus::Conflict
        );
        assert!(conflict_fk.conflict_reason.is_some());
    }

    #[test]
    fn resolve_policy_fk_inheritance_preserves_transform_params_from_incremental_parent() {
        let catalog_tables = vec![
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                primary_key: vec!["patient_id".to_owned()],
                estimated_rows: Some(100),
                estimated_bytes: None,
                description: None,
                columns: Vec::new(),
                foreign_keys: Vec::new(),
            },
            CatalogTableDto {
                id: Uuid::new_v4(),
                schema_name: "dbo".to_owned(),
                table_name: "encounters".to_owned(),
                primary_key: vec!["encounter_id".to_owned()],
                estimated_rows: Some(250),
                estimated_bytes: None,
                description: None,
                columns: Vec::new(),
                foreign_keys: vec![crate::models::CatalogFkDto {
                    constraint_name: "fk_encounters_patients".to_owned(),
                    columns: vec!["patient_id".to_owned()],
                    referenced_schema: "dbo".to_owned(),
                    referenced_table: "patients".to_owned(),
                    referenced_columns: vec!["patient_id".to_owned()],
                }],
            },
        ];

        let expected_params = TransformParams {
            format_preserving: Some(true),
            ..Default::default()
        };

        let definition = PolicyDefinition {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            tables: vec![
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "patients".to_owned(),
                    mode: TableMode::Incremental,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        action: ColumnAction::Tokenize,
                        classification: Some(ClassificationLabel::PhiDirect),
                        entity_type: None,
                        key_name: Some("patient_id_key".to_owned()),
                        transform_params: Some(expected_params.clone()),
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "encounters".to_owned(),
                    mode: TableMode::Incremental,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        classification: Some(ClassificationLabel::PhiDirect),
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
                },
            ],
        };

        let resolved = resolve_policy_fk_inheritance(&definition, &catalog_tables);
        let child_fk = resolved
            .get(&(TableId::new("dbo", "encounters"), "patient_id".to_owned()))
            .expect("expected fk inheritance for incremental tables");
        assert_eq!(
            child_fk.status,
            crate::models::FkInheritanceStatus::Inherited
        );
        assert_eq!(child_fk.inherited_transform_params, Some(expected_params));
    }

    #[test]
    fn evaluates_all_31_column_actions_deterministically() {
        for action in ColumnAction::ALL {
            let eval = evaluate_column_privacy_rank(action, None, true);
            assert!(
                (1..=6).contains(&eval.rank),
                "action {} returned out-of-range rank {}",
                action.as_str(),
                eval.rank
            );
            assert!(
                !eval.rationale.trim().is_empty(),
                "action {} returned empty rationale",
                action.as_str()
            );
        }

        // Rank 1: dropped, nulled, constant, or differential-privacy transforms
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Drop, None, true).rank,
            1
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Null, None, true).rank,
            1
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Constant, None, true).rank,
            1
        );
        let dp_params = TransformParams {
            differential_privacy: Some(true),
            ..Default::default()
        };
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Categorical, Some(&dp_params), true).rank,
            1
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Continuous, Some(&dp_params), true).rank,
            1
        );

        // Rank 2: data-free non-consistent generators & full redaction
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Fake, None, true).rank,
            2
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::RandomNumber, None, true).rank,
            2
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::RandomBoolean, None, true).rank,
            2
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::RandomTimestamp, None, true).rank,
            2
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::SequentialInteger, None, true).rank,
            2
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::CustomCategorical, None, true).rank,
            2
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::CharacterScramble, None, true).rank,
            2
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Redact, None, true).rank,
            2
        );

        // Rank 3: consistent full-column synthetic, tokenized, or derived generators
        let consistent_params = TransformParams {
            consistent: Some(true),
            ..Default::default()
        };
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Tokenize, None, true).rank,
            3
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Fake, Some(&consistent_params), true).rank,
            3
        );
        assert_eq!(
            evaluate_column_privacy_rank(
                ColumnAction::RandomNumber,
                Some(&consistent_params),
                true
            )
            .rank,
            3
        );
        assert_eq!(
            evaluate_column_privacy_rank(
                ColumnAction::CharacterScramble,
                Some(&consistent_params),
                true
            )
            .rank,
            3
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Template, None, true).rank,
            3
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Algebraic, None, true).rank,
            3
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::CrossTableSum, None, true).rank,
            3
        );

        // Rank 4: distribution-preserving or perturbation generators
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::DateShift, None, true).rank,
            4
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Generalize, None, true).rank,
            4
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Noise, None, true).rank,
            4
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Categorical, None, true).rank,
            4
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Continuous, None, true).rank,
            4
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::EventTimestamps, None, true).rank,
            4
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Geo, None, true).rank,
            4
        );

        // Rank 5: partial-field masking
        let partial_redact = TransformParams {
            keep_last: Some(4),
            ..Default::default()
        };
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Redact, Some(&partial_redact), true).rank,
            5
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::JsonMask, None, true).rank,
            5
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::XmlMask, None, true).rank,
            5
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::HtmlMask, None, true).rank,
            5
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::CsvMask, None, true).rank,
            5
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::RegexMask, None, true).rank,
            5
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::FindAndReplace, None, true).rank,
            5
        );

        // ArrayMap delegates to its inner element_rule
        let array_tokenize = TransformParams {
            element_rule: Some(Box::new(crate::models::ArrayElementRuleParam {
                action: ColumnAction::Tokenize,
                key_name: Some("k".to_owned()),
                transform_params: None,
            })),
            ..Default::default()
        };
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::ArrayMap, Some(&array_tokenize), true).rank,
            3
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::ArrayMap, None, true).rank,
            5
        );

        // Rank 6: keep / cast
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Keep, None, true).rank,
            6
        );
        assert_eq!(
            evaluate_column_privacy_rank(ColumnAction::Cast, None, true).rank,
            6
        );
    }

    #[test]
    fn build_run_privacy_report_hashes_and_aggregates_deterministically() {
        let definition = PolicyDefinition {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                mode: TableMode::DeIdentify,
                incremental: None,
                where_filter: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "ssn".to_owned(),
                        output_name: None,
                        action: ColumnAction::Drop,
                        classification: Some(ClassificationLabel::PhiDirect),
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "email".to_owned(),
                        output_name: None,
                        action: ColumnAction::Fake,
                        classification: Some(ClassificationLabel::Pii),
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "postal_code".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        classification: Some(ClassificationLabel::PhiQuasi),
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                    PolicyColumnRule {
                        column: "status_code".to_owned(),
                        output_name: None,
                        action: ColumnAction::Keep,
                        classification: Some(ClassificationLabel::Public),
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    },
                ],
                rows: Vec::new(),
            }],
        };

        let input = RunPrivacyReportInput {
            run_id: Uuid::from_u128(1),
            policy_id: Uuid::from_u128(2),
            policy_version_id: Uuid::from_u128(3),
            policy_version: 4,
            environment: PolicyEnvironment::ProdAnalytics,
            snapshot_hash: "snap-hash-1".to_owned(),
            definition: &definition,
            snapshot_classifications: &BTreeMap::new(),
            created_at: Timestamp::UNIX_EPOCH,
        };

        let r1 = build_run_privacy_report(&input);
        let r2 = build_run_privacy_report(&input);
        assert_eq!(r1.report_hash, r2.report_hash);
        assert_eq!(r1.report_hash.len(), 64);
        assert_eq!(r1.total_columns, 4);
        assert_eq!(r1.protected_columns, 2);
        assert_eq!(r1.at_risk_columns, 1);
        assert_eq!(r1.not_sensitive_columns, 1);
        assert_eq!(r1.rank_counts.rank_1, 1);
        assert_eq!(r1.rank_counts.rank_2, 1);
        assert_eq!(r1.rank_counts.rank_6, 2);
        // Sorted deterministically by column name
        let names: Vec<&str> = r1.columns.iter().map(|c| c.column.as_str()).collect();
        assert_eq!(names, vec!["email", "postal_code", "ssn", "status_code"]);
    }
}
