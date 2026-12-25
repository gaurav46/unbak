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

use std::collections::BTreeMap;
use std::sync::Arc;

use unbak_classify::recommended_v1_action;
use uuid::Uuid;

use crate::models::{
    CatalogTableDto, ClassificationLabel, ClassificationSuggestion, ColumnAction,
    ColumnPrivacyStatus, PolicyDefinition, PolicyEnvironment, PolicyPrivacySummaryResponse,
    PrivacyStatus, RecommendedColumnRule, SensitivityRecommendationGroup, SuggestionStatus,
    TablePrivacySummary,
};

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
        }
    }
}

/// Compute policy-wide Privacy Hub coverage counts, per-table risk summaries, and grouped
/// column rule recommendations.
///
/// A catalog column is defined as **At-Risk** if and only if:
/// 1. Its effective sensitivity label (approved -> highest-confidence non-rejected suggestion ->
///    policy rule classification) is sensitive (`secret`, `phi.direct`, `free_text_possible_phi`,
///    `pii`, `phi.quasi`, or `confidential`), AND
/// 2. Its table is included in `input.definition.tables` and its column rule is either missing
///    or set to [`ColumnAction::Keep`].
#[must_use]
pub fn compute_policy_privacy_summary(
    input: &PolicyPrivacySummaryInput<'_>,
) -> PolicyPrivacySummaryResponse {
    // Index included table rules by (schema_name, table_name).
    type ColumnRuleMap<'a> =
        BTreeMap<&'a str, (ColumnAction, Option<ClassificationLabel>, Option<String>)>;
    let mut table_rules: BTreeMap<(&str, &str), ColumnRuleMap<'_>> = BTreeMap::new();
    for table in &input.definition.tables {
        let mut col_map = BTreeMap::new();
        for col in &table.columns {
            let comment = crate::store::normalize_policy_column_comment(col.comment.as_deref());
            col_map.insert(
                col.column.as_str(),
                (col.action, col.classification, comment),
            );
        }
        table_rules.insert(
            (table.schema_name.as_str(), table.table_name.as_str()),
            col_map,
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

        let mut tbl_total: u32 = 0;
        let mut tbl_at_risk: u32 = 0;
        let mut tbl_protected: u32 = 0;
        let mut tbl_not_sensitive: u32 = 0;
        let mut at_risk_column_names = Vec::new();

        for col in &table.columns {
            tbl_total = tbl_total.saturating_add(1);
            total_columns = total_columns.saturating_add(1);

            let best_sug = best_suggestion_by_col.get(&col.id).copied();
            let active_rule = active_table.and_then(|cols| cols.get(col.name.as_str()));
            let current_action = active_rule.map(|(action, _, _)| *action);
            let policy_comment = active_rule.and_then(|(_, _, comment)| comment.clone());

            let approved_label = input.approved_labels.get(&col.id).copied().or_else(|| {
                col.classification_label
                    .as_deref()
                    .and_then(|s| s.parse::<ClassificationLabel>().ok())
            });

            let (effective_label, label_source) = if let Some(lbl) = approved_label {
                (Some(lbl), "approved")
            } else if let Some(sug) = best_sug {
                (Some(sug.suggested_label), "suggested")
            } else if let Some((_, Some(rule_lbl), _)) = active_rule {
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
                });
                continue;
            }

            let is_at_risk = matches!(current_action, None | Some(ColumnAction::Keep));

            if is_at_risk {
                tbl_at_risk = tbl_at_risk.saturating_add(1);
                at_risk_columns = at_risk_columns.saturating_add(1);
                at_risk_column_names.push(col.name.clone());

                let v1_action = recommended_v1_action(label);
                let recommended_action = resolve_recommended_action(
                    label,
                    &col.logical_type,
                    &col.name,
                    input.environment,
                );
                let rationale = build_recommendation_rationale(
                    label,
                    &col.logical_type,
                    v1_action,
                    recommended_action,
                    input.environment,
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
                    recommended_action: Some(recommended_action),
                    detector: best_sug.map(|s| s.detector.clone()),
                    confidence_score: best_sug.map(|s| s.score),
                    policy_comment,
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
                        recommended_action,
                        detector: best_sug.map(|s| s.detector.clone()),
                        confidence_score: best_sug.map(|s| s.score),
                        rationale,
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
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "id".to_owned(),
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                    },
                    PolicyColumnRule {
                        column: "email".to_owned(),
                        classification: Some(ClassificationLabel::Pii),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                    },
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-hmac-v1".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                    },
                ],
                rows: Vec::new(),
            }],
            subsetting: None,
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
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "z_id".to_owned(),
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                    },
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-hmac-v1".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                    },
                ],
                rows: Vec::new(),
            }],
            subsetting: None,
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
                entity_type: None,
                entity_key_column: None,
                columns: vec![
                    PolicyColumnRule {
                        column: "mrn".to_owned(),
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: Some("patient-key".to_owned()),
                        transform_params: None,
                        preset_id: None,
                        comment: Some("  Deterministic join key  ".to_owned()),
                    },
                    PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: Some("   \t  ".to_owned()),
                    },
                ],
                rows: vec![],
            }],
            subsetting: None,
        };

        let summary = compute_policy_privacy_summary(&PolicyPrivacySummaryInput {
            policy_id: Uuid::new_v4(),
            snapshot_id: Some(Uuid::new_v4()),
            environment: PolicyEnvironment::LowerEnv,
            definition: &definition,
            catalog_tables: &catalog_tables,
            approved_labels: &BTreeMap::new(),
            suggestions: &[],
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
}
