//! Scoring combiner and table-level [`Classifier`].
//!
//! Combines name/type [`RulePack`] matches with Arrow [`RecordBatch`] value profiler hits via
//! calibrated noisy-OR scoring in `0.0..=1.0`, emitting deterministic, non-sensitive
//! [`ClassificationSuggestion`] records.

use std::collections::{BTreeMap, BTreeSet};

use arrow_array::RecordBatch;
use unbak_core::{ColumnMeta, TableMeta};

use crate::error::{ClassifyError, Result};
use crate::profilers::{BatchSchemaIndex, ProfilerConfig, ProfilerHit, profile_column_indexed};
use crate::rules::{CompiledRulePack, RuleMatch, RulePack, normalize_column_name};
use crate::types::{
    ClassificationSuggestion, EvidenceDigestInput, SensitivityLabel, compute_evidence_hash,
    severity_rank,
};

/// Default upper bound on sampled non-null rows profiled per column (`docs/plan/03-governance-deid.md`, §3.2).
pub const DEFAULT_MAX_SAMPLE_ROWS: usize = 10_000;

/// Default minimum confidence score required to emit a [`ClassificationSuggestion`].
pub const DEFAULT_MIN_SCORE_THRESHOLD: f32 = 0.35;

/// Runtime configuration for [`Classifier`].
#[derive(Debug, Clone, PartialEq)]
pub struct ClassifierConfig {
    /// Maximum number of non-null sampled values profiled per column (default `10_000`).
    pub max_sample_rows: usize,
    /// Minimum calibrated score in `0.0..=1.0` required to emit a suggestion (default `0.35`).
    pub min_score_threshold: f32,
    /// Value profiler settings.
    pub profiler: ProfilerConfig,
}

impl Default for ClassifierConfig {
    fn default() -> Self {
        Self {
            max_sample_rows: DEFAULT_MAX_SAMPLE_ROWS,
            min_score_threshold: DEFAULT_MIN_SCORE_THRESHOLD,
            profiler: ProfilerConfig::default(),
        }
    }
}

impl ClassifierConfig {
    /// Validate configuration bounds.
    ///
    /// # Errors
    /// Returns [`ClassifyError::InvalidConfig`] if `max_sample_rows == 0`, `min_score_threshold`
    /// is outside `0.0..=1.0`, or [`ProfilerConfig::validate`] fails.
    pub fn validate(&self) -> Result<()> {
        if self.max_sample_rows == 0 {
            return Err(ClassifyError::InvalidConfig {
                reason: "max_sample_rows must be greater than zero",
            });
        }
        if !self.min_score_threshold.is_finite() || !(0.0..=1.0).contains(&self.min_score_threshold)
        {
            return Err(ClassifyError::InvalidConfig {
                reason: "min_score_threshold must be finite and within 0.0..=1.0",
            });
        }
        self.profiler.validate()
    }
}

/// Sensitive-data classifier combining compiled [`RulePack`]s and Arrow `RecordBatch` value
/// profilers.
#[derive(Debug, Clone)]
pub struct Classifier {
    packs: Vec<CompiledRulePack>,
    config: ClassifierConfig,
}

impl Classifier {
    /// Construct a [`Classifier`] preloaded with the built-in **HIPAA-18** and **Secrets** rule
    /// packs and default [`ClassifierConfig`].
    ///
    /// # Errors
    /// Returns [`ClassifyError`] if built-in rule compilation fails (should never happen).
    pub fn with_builtin_packs() -> Result<Self> {
        Self::new(
            &[RulePack::hipaa_18(), RulePack::secrets()],
            ClassifierConfig::default(),
        )
    }

    /// Construct a [`Classifier`] from custom [`RulePack`]s and [`ClassifierConfig`].
    ///
    /// # Errors
    /// Returns [`ClassifyError`] if `config` validation or any rule pack compilation fails.
    pub fn new(packs: &[RulePack], config: ClassifierConfig) -> Result<Self> {
        config.validate()?;
        let mut compiled = Vec::with_capacity(packs.len());
        for pack in packs {
            compiled.push(pack.compile()?);
        }
        Ok(Self {
            packs: compiled,
            config,
        })
    }

    /// Borrow the active [`ClassifierConfig`].
    #[must_use]
    pub const fn config(&self) -> &ClassifierConfig {
        &self.config
    }

    /// Borrow all compiled [`CompiledRulePack`]s loaded in this classifier.
    #[must_use]
    pub fn rule_packs(&self) -> &[CompiledRulePack] {
        &self.packs
    }

    /// Classify every column in `table` using metadata rules and bounded value profiling over
    /// `samples`.
    ///
    /// Returns at most one highest-confidence [`ClassificationSuggestion`] per column whose
    /// calibrated score meets [`ClassifierConfig::min_score_threshold`], in deterministic order
    /// sorted by `(table, column)`.
    #[must_use]
    pub fn classify_table(
        &self,
        table: &TableMeta,
        samples: &[RecordBatch],
    ) -> Vec<ClassificationSuggestion> {
        self.classify_table_cancellable(table, samples, || false)
            .unwrap_or_default()
    }

    /// Classify every column in `table` using metadata rules and bounded value profiling over
    /// `samples`, invoking `is_cancelled` before each column.
    ///
    /// Returns `None` if `is_cancelled()` returns `true` before classification completes, or
    /// `Some(suggestions)` with at most one highest-confidence [`ClassificationSuggestion`] per
    /// column whose calibrated score meets [`ClassifierConfig::min_score_threshold`], in
    /// deterministic order sorted by `(table, column)`.
    #[must_use]
    pub fn classify_table_cancellable<F>(
        &self,
        table: &TableMeta,
        samples: &[RecordBatch],
        mut is_cancelled: F,
    ) -> Option<Vec<ClassificationSuggestion>>
    where
        F: FnMut() -> bool,
    {
        if is_cancelled() {
            return None;
        }

        let table_name = table.id.to_string();
        let schema_index = BatchSchemaIndex::new(samples);
        let mut col_indices = Vec::with_capacity(samples.len());
        let mut suggestions = Vec::new();

        for column in &table.columns {
            if is_cancelled() {
                return None;
            }
            schema_index.resolve_column(&column.name, &mut col_indices);
            let candidates =
                self.evaluate_column_candidates(&table_name, column, samples, &col_indices);
            if let Some(best) = select_winning_candidate(candidates) {
                suggestions.push(best);
            }
        }

        sort_suggestions(&mut suggestions);
        Some(suggestions)
    }

    /// Classify every column in `table` and return **all** candidate label suggestions above
    /// [`ClassifierConfig::min_score_threshold`] (useful when inspecting secondary signals).
    ///
    /// Results are sorted deterministically by `(table, column, suggested_label, detector)`.
    #[must_use]
    pub fn classify_table_all_signals(
        &self,
        table: &TableMeta,
        samples: &[RecordBatch],
    ) -> Vec<ClassificationSuggestion> {
        let table_name = table.id.to_string();
        let schema_index = BatchSchemaIndex::new(samples);
        let mut col_indices = Vec::with_capacity(samples.len());
        let mut suggestions = Vec::new();

        for column in &table.columns {
            schema_index.resolve_column(&column.name, &mut col_indices);
            suggestions.extend(self.evaluate_column_candidates(
                &table_name,
                column,
                samples,
                &col_indices,
            ));
        }

        sort_suggestions(&mut suggestions);
        suggestions
    }

    fn evaluate_column_candidates(
        &self,
        table_name: &str,
        column: &ColumnMeta,
        samples: &[RecordBatch],
        col_indices: &[Option<usize>],
    ) -> Vec<ClassificationSuggestion> {
        let mut by_label: BTreeMap<SensitivityLabel, LabelEvidence> = BTreeMap::new();

        if !self.packs.is_empty() {
            let normalized_name = normalize_column_name(&column.name);
            for pack in &self.packs {
                for rule_hit in
                    pack.evaluate_normalized_column(&normalized_name, &column.logical_type)
                {
                    by_label
                        .entry(rule_hit.label)
                        .or_default()
                        .add_rule(rule_hit);
                }
            }
        }

        let profile = profile_column_indexed(
            samples,
            col_indices,
            self.config.max_sample_rows,
            &self.config.profiler,
        );
        for hit in profile.hits {
            by_label.entry(hit.label).or_default().add_profiler(hit);
        }

        let mut candidates = Vec::new();
        for (label, evidence) in by_label {
            let suggestion =
                evidence.into_suggestion(table_name, &column.name, label, profile.sample_size);
            if suggestion.score >= self.config.min_score_threshold {
                candidates.push(suggestion);
            }
        }
        candidates
    }
}

fn sort_suggestions(suggestions: &mut [ClassificationSuggestion]) {
    suggestions.sort_by(|a, b| {
        a.table
            .cmp(&b.table)
            .then_with(|| a.column.cmp(&b.column))
            .then_with(|| a.suggested_label.cmp(&b.suggested_label))
            .then_with(|| a.detector.cmp(&b.detector))
    });
}

#[derive(Default)]
struct LabelEvidence {
    rule_ids: BTreeSet<String>,
    rule_notes: Vec<(String, String)>,
    max_rule_score: f32,
    profiler_ids: BTreeSet<String>,
    profiler_notes: Vec<(String, String)>,
    profiler_complement: Option<f64>,
    max_match_rate: f32,
    max_matched_count: usize,
    sample_size: usize,
}

impl LabelEvidence {
    fn add_rule(&mut self, rule: RuleMatch) {
        if rule.score > self.max_rule_score {
            self.max_rule_score = rule.score;
        }
        if self.rule_ids.insert(rule.rule_id.clone()) {
            self.rule_notes.push((rule.rule_id, rule.description));
        }
    }

    fn add_profiler(&mut self, hit: ProfilerHit) {
        let score = f64::from(hit.score.clamp(0.0, 1.0));
        let comp = self.profiler_complement.unwrap_or(1.0) * (1.0 - score);
        self.profiler_complement = Some(comp);

        if hit.match_rate > self.max_match_rate {
            self.max_match_rate = hit.match_rate;
        }
        if hit.matched_count > self.max_matched_count {
            self.max_matched_count = hit.matched_count;
        }
        if hit.sample_size > self.sample_size {
            self.sample_size = hit.sample_size;
        }
        if self.profiler_ids.insert(hit.profiler_id.to_owned()) {
            self.profiler_notes
                .push((hit.profiler_id.to_owned(), hit.summary));
        }
    }

    #[expect(clippy::cast_possible_truncation)]
    fn into_suggestion(
        mut self,
        table: &str,
        column: &str,
        label: SensitivityLabel,
        observed_sample_size: usize,
    ) -> ClassificationSuggestion {
        let rule_score = f64::from(self.max_rule_score.clamp(0.0, 1.0));
        let profiler_score = self
            .profiler_complement
            .map_or(0.0, |c| (1.0 - c).clamp(0.0, 1.0));

        // Calibrated noisy-OR combination in [0.0, 1.0].
        let combined = (1.0 - (1.0 - rule_score) * (1.0 - profiler_score)).clamp(0.0, 1.0) as f32;

        let mut detectors: Vec<String> =
            self.rule_ids.into_iter().chain(self.profiler_ids).collect();
        detectors.sort();
        let detector = detectors.join("+");

        self.rule_notes.sort_by(|a, b| a.0.cmp(&b.0));
        self.profiler_notes.sort_by(|a, b| a.0.cmp(&b.0));

        let mut rationale_parts =
            Vec::with_capacity(self.rule_notes.len() + self.profiler_notes.len());
        for (id, desc) in self.rule_notes {
            rationale_parts.push(format!("rule {id}: {desc}"));
        }
        for (id, summary) in self.profiler_notes {
            rationale_parts.push(format!("profiler {id}: {summary}"));
        }
        let rationale = rationale_parts.join("; ");

        let sample_size = self.sample_size.max(observed_sample_size);
        let match_rate = self.max_match_rate.clamp(0.0, 1.0);
        let evidence_hash = compute_evidence_hash(&EvidenceDigestInput {
            table,
            column,
            label,
            detector: &detector,
            sample_size,
            matched_count: self.max_matched_count,
            score: combined,
            match_rate,
        });

        ClassificationSuggestion {
            table: table.to_owned(),
            column: column.to_owned(),
            suggested_label: label,
            detector,
            score: combined,
            match_rate,
            sample_size,
            evidence_hash,
            rationale,
        }
    }
}

fn select_winning_candidate(
    mut candidates: Vec<ClassificationSuggestion>,
) -> Option<ClassificationSuggestion> {
    if candidates.is_empty() {
        return None;
    }
    candidates.sort_by(|a, b| {
        score_sort_key(b.score)
            .cmp(&score_sort_key(a.score))
            .then_with(|| severity_rank(b.suggested_label).cmp(&severity_rank(a.suggested_label)))
            .then_with(|| a.detector.cmp(&b.detector))
    });
    candidates.into_iter().next()
}

#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn score_sort_key(score: f32) -> u32 {
    if !score.is_finite() {
        return 0;
    }
    (score.clamp(0.0, 1.0) * 100_000.0).round() as u32
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_array::StringArray;
    use arrow_schema::{DataType, Field, Schema};
    use unbak_core::TableId;
    use unbak_types::{LogicalType, NativeType};

    use super::*;

    fn make_table(cols: &[(&str, LogicalType)]) -> TableMeta {
        let columns = cols
            .iter()
            .enumerate()
            .map(|(i, (name, lt))| ColumnMeta {
                name: (*name).to_owned(),
                ordinal: u32::try_from(i).unwrap_or(u32::MAX),
                native_type: NativeType::new("nvarchar"),
                logical_type: lt.clone(),
                nullable: true,
                is_primary_key: false,
            })
            .collect();
        TableMeta {
            id: TableId::new("dbo", "test_tbl"),
            columns,
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        }
    }

    #[test]
    fn classifier_combines_name_rules_and_value_profilers_deterministically() {
        let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
        let table = make_table(&[
            ("col_opaque_email", LogicalType::Utf8),
            ("ssn", LogicalType::Utf8),
            ("clinical_notes", LogicalType::Utf8),
            ("status_code", LogicalType::Utf8),
        ]);

        let schema = Arc::new(Schema::new(vec![
            Field::new("col_opaque_email", DataType::Utf8, true),
            Field::new("ssn", DataType::Utf8, true),
            Field::new("clinical_notes", DataType::Utf8, true),
            Field::new("status_code", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![
                    Some("alpha@synthetic.invalid"),
                    Some("bravo@synthetic.invalid"),
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some("900-11-0001"),
                    Some("900-11-0002"),
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some("Patient Alice Smith reported headache and confirmed phone 212-555-0199 during triage."),
                    Some("Routine checkup completed with no complications noted for this synthetic encounter."),
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some("ACTIVE"),
                    Some("CLOSED"),
                    Some("PENDING"),
                ])),
            ],
        )
        .expect("record batch");

        let run1 = classifier.classify_table(&table, std::slice::from_ref(&batch));
        let run2 = classifier.classify_table(&table, std::slice::from_ref(&batch));
        assert_eq!(run1, run2);

        let by_col: BTreeMap<&str, &ClassificationSuggestion> =
            run1.iter().map(|s| (s.column.as_str(), s)).collect();

        assert_eq!(
            by_col["col_opaque_email"].suggested_label,
            SensitivityLabel::PhiDirect
        );
        assert_eq!(by_col["ssn"].suggested_label, SensitivityLabel::PhiDirect);
        assert!(by_col["ssn"].score > 0.98);
        assert_eq!(
            by_col["clinical_notes"].suggested_label,
            SensitivityLabel::FreeTextPossiblePhi
        );
        assert!(by_col["clinical_notes"].rationale.contains("drop"));
        assert!(!by_col.contains_key("status_code"));
    }

    #[test]
    fn classifier_config_rejects_invalid_values() {
        let cfg = ClassifierConfig {
            max_sample_rows: 0,
            ..ClassifierConfig::default()
        };
        assert!(matches!(
            Classifier::new(&[], cfg),
            Err(ClassifyError::InvalidConfig { .. })
        ));
    }

    #[test]
    fn classify_table_cancellable_matches_classify_table_and_honors_cancellation() {
        let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
        let table = make_table(&[
            ("col_opaque_email", LogicalType::Utf8),
            ("ssn", LogicalType::Utf8),
            ("clinical_notes", LogicalType::Utf8),
            ("status_code", LogicalType::Utf8),
        ]);

        // Two batches with different column orders to exercise BatchSchemaIndex across schemas.
        let schema1 = Arc::new(Schema::new(vec![
            Field::new("col_opaque_email", DataType::Utf8, true),
            Field::new("ssn", DataType::Utf8, true),
            Field::new("clinical_notes", DataType::Utf8, true),
            Field::new("status_code", DataType::Utf8, true),
        ]));
        let batch1 = RecordBatch::try_new(
            schema1,
            vec![
                Arc::new(StringArray::from(vec![Some("alpha@synthetic.invalid")])),
                Arc::new(StringArray::from(vec![Some("900-11-0001")])),
                Arc::new(StringArray::from(vec![Some(
                    "Patient Alice Smith reported headache and confirmed phone 212-555-0199 during triage.",
                )])),
                Arc::new(StringArray::from(vec![Some("ACTIVE")])),
            ],
        )
        .expect("batch1");

        let schema2 = Arc::new(Schema::new(vec![
            Field::new("status_code", DataType::Utf8, true),
            Field::new("clinical_notes", DataType::Utf8, true),
            Field::new("ssn", DataType::Utf8, true),
            Field::new("col_opaque_email", DataType::Utf8, true),
        ]));
        let batch2 = RecordBatch::try_new(
            schema2,
            vec![
                Arc::new(StringArray::from(vec![Some("CLOSED")])),
                Arc::new(StringArray::from(vec![Some(
                    "Routine checkup completed with no complications noted for this synthetic encounter.",
                )])),
                Arc::new(StringArray::from(vec![Some("900-11-0002")])),
                Arc::new(StringArray::from(vec![Some("bravo@synthetic.invalid")])),
            ],
        )
        .expect("batch2");

        let batches = [batch1, batch2];
        let direct = classifier.classify_table(&table, &batches);
        let cancellable = classifier
            .classify_table_cancellable(&table, &batches, || false)
            .expect("not cancelled");
        assert_eq!(cancellable, direct);

        // Cancel immediately before starting.
        assert_eq!(
            classifier.classify_table_cancellable(&table, &batches, || true),
            None
        );

        // Cancel mid-table after checking the initial guard + 2 columns.
        let mut checks = 0_usize;
        let cancelled = classifier.classify_table_cancellable(&table, &batches, || {
            checks += 1;
            checks > 3
        });
        assert_eq!(cancelled, None);
        assert_eq!(checks, 4);
    }
}
