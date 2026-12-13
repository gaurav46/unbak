//! Sensitive-data classifier for unbak (`docs/plan/03-governance-deid.md`, §3.2).
//!
//! `unbak-classify` combines configurable column-name/type rule packs (built-in **HIPAA-18** and
//! **Secrets** packs) with bounded Arrow [`arrow_array::RecordBatch`] value profilers and
//! free-text possible-PHI heuristics to emit calibrated, deterministic
//! [`ClassificationSuggestion`] records for human steward review.
//!
//! # Data Safety (ADR 0009)
//!
//! - [`ClassificationSuggestion::rationale`], [`ClassificationSuggestion::evidence_hash`],
//!   `Display`, `Debug`, and serialized JSON **never** contain raw cell values.
//! - [`SampleMasker`] formats steward previews (`***-**-1234`, `j***@***.invalid`,
//!   `<redacted:N chars>`) without exposing raw sample data.

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod classifier;
pub mod error;
pub mod masker;
pub mod profilers;
pub mod rules;
pub mod types;

pub use classifier::{
    Classifier, ClassifierConfig, DEFAULT_MAX_SAMPLE_ROWS, DEFAULT_MIN_SCORE_THRESHOLD,
};
pub use error::{ClassifyError, Result};
pub use masker::SampleMasker;
pub use profilers::{
    MAX_CELL_PROFILE_BYTES, ProfilerConfig, ProfilerHit, contains_free_text_phi_token, date32_year,
    is_high_entropy_secret, is_jwt, is_pem_material, is_synthetic_ssn, is_valid_email,
    is_valid_luhn_card, is_valid_npi, is_valid_ssn, is_valid_us_phone, is_valid_us_zip, luhn_check,
    shannon_entropy, timestamp_year_and_is_midnight,
};
pub use rules::{
    ColumnRule, ColumnTypeClass, CompiledRulePack, MAX_RULE_DFA_SIZE_BYTES,
    MAX_RULE_REGEX_SIZE_BYTES, RuleMatch, RulePack, normalize_column_name,
};
pub use types::{
    ClassificationSuggestion, SensitivityLabel, SensitivityLabelExt, recommended_v1_action,
};
