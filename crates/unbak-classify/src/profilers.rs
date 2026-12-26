//! Arrow `RecordBatch` value profilers and free-text possible-PHI heuristics.
//!
//! Every profiler inspects at most `max_sample_rows` non-null cells and emits only aggregate
//! match counts, match rates, and non-sensitive diagnostic descriptions — never raw cell values.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use arrow_array::{
    Array, Date32Array, Int64Array, LargeStringArray, RecordBatch, StringArray,
    TimestampMicrosecondArray, TimestampMillisecondArray, TimestampNanosecondArray,
    TimestampSecondArray,
};
use arrow_schema::{DataType, SchemaRef, TimeUnit};
use unbak_core::calendar::civil_from_unix_days;

use crate::error::{ClassifyError, Result};
use crate::types::SensitivityLabel;

/// Maximum UTF-8 byte prefix inspected per cell during value profiling (16 KiB).
///
/// Prevents multi-megabyte `VARCHAR(MAX)`/`NVARCHAR(MAX)` LOB cells from causing unbounded CPU
/// work while remaining far above free-text length thresholds and token formats.
pub const MAX_CELL_PROFILE_BYTES: usize = 16 * 1024;

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        s
    } else {
        let end = s.floor_char_boundary(max_bytes);
        &s[..end]
    }
}

/// Configuration knobs for value profilers.
#[derive(Debug, Clone, PartialEq)]
pub struct ProfilerConfig {
    /// Whether to recognize synthetic SSA-invalid `900-xx-xxxx` test SSNs alongside real SSA
    /// area/group/serial SSNs.
    ///
    /// Defaults to `true` so lower-environment synthetic datasets and canary fixtures are detected
    /// by the SSN value profiler. Set to `false` for strict SSA-only matching.
    pub detect_synthetic_ssns: bool,
    /// Deterministic reference year used as the upper bound (`1900..=reference_year`) for human
    /// date-of-birth plausibility checks.
    ///
    /// Defaults to `2026` to avoid wall-clock nondeterminism in classification runs and tests.
    pub reference_year: i32,
    /// Minimum character length for high-entropy secret detection (default `16`).
    pub min_secret_len: usize,
    /// Minimum Shannon entropy in bits/byte for high-entropy secret detection (default `3.8`).
    pub min_secret_entropy: f64,
    /// Minimum average string length for the free-text possible-PHI heuristic (default `40.0`).
    pub free_text_min_avg_len: f64,
    /// Minimum maximum string length for the free-text possible-PHI heuristic (default `80`).
    pub free_text_min_max_len: usize,
    /// Minimum match rate in `0.0..=1.0` required for format profilers to emit a hit
    /// (default `0.10`). High-severity detectors (`JWT`, `PEM`, `FreeTextPossiblePhi`) fire on
    /// any single match regardless of this threshold.
    pub min_profiler_match_rate: f32,
}

impl Default for ProfilerConfig {
    fn default() -> Self {
        Self {
            detect_synthetic_ssns: true,
            reference_year: 2026,
            min_secret_len: 16,
            min_secret_entropy: 3.8,
            free_text_min_avg_len: 40.0,
            free_text_min_max_len: 80,
            min_profiler_match_rate: 0.10,
        }
    }
}

impl ProfilerConfig {
    /// Validate that all thresholds and bounds are finite and within sensible ranges.
    ///
    /// # Errors
    /// Returns [`ClassifyError::InvalidConfig`] if any threshold is invalid.
    pub fn validate(&self) -> Result<()> {
        if self.reference_year < 1900 || self.reference_year > 2200 {
            return Err(ClassifyError::InvalidConfig {
                reason: "reference_year must be within 1900..=2200",
            });
        }
        if self.min_secret_len == 0 {
            return Err(ClassifyError::InvalidConfig {
                reason: "min_secret_len must be greater than zero",
            });
        }
        if !self.min_secret_entropy.is_finite()
            || self.min_secret_entropy <= 0.0
            || self.min_secret_entropy > 8.0
        {
            return Err(ClassifyError::InvalidConfig {
                reason: "min_secret_entropy must be finite and within (0.0, 8.0]",
            });
        }
        if !self.free_text_min_avg_len.is_finite() || self.free_text_min_avg_len < 0.0 {
            return Err(ClassifyError::InvalidConfig {
                reason: "free_text_min_avg_len must be finite and non-negative",
            });
        }
        if !self.min_profiler_match_rate.is_finite()
            || !(0.0..=1.0).contains(&self.min_profiler_match_rate)
        {
            return Err(ClassifyError::InvalidConfig {
                reason: "min_profiler_match_rate must be finite and within 0.0..=1.0",
            });
        }
        Ok(())
    }
}

/// Aggregate result of running a single value profiler over a sampled column.
///
/// Carries only counts, rates, and non-sensitive diagnostic text — never raw cell values.
#[derive(Debug, Clone, PartialEq)]
pub struct ProfilerHit {
    /// Stable profiler identifier (for example `"profiler.ssn"` or `"profiler.free_text_possible_phi"`).
    pub profiler_id: &'static str,
    /// Suggested sensitivity label for this detector.
    pub label: SensitivityLabel,
    /// Calibrated standalone confidence score in `0.0..=1.0`.
    pub score: f32,
    /// Number of sampled non-null values matched by this profiler.
    pub matched_count: usize,
    /// Total number of non-null sampled values inspected.
    pub sample_size: usize,
    /// Fraction `matched_count / sample_size` in `0.0..=1.0`.
    pub match_rate: f32,
    /// Non-sensitive human-readable summary fragment.
    pub summary: String,
}

/// Result of profiling one column across all sample `RecordBatch`es.
#[derive(Debug, Clone, Default)]
pub(crate) struct ColumnProfile {
    pub sample_size: usize,
    pub hits: Vec<ProfilerHit>,
}

/// Pre-indexed column-name lookup table across a slice of Arrow [`RecordBatch`]es.
///
/// Deduplicates consecutive batches that share the same [`SchemaRef`] via pointer equality,
/// reducing per-table schema lookup cost from `O(C^2 * B)` to `O(C + B)`.
pub(crate) struct BatchSchemaIndex<'a> {
    schemas: Vec<HashMap<&'a str, usize>>,
    batch_schema_ids: Vec<usize>,
}

impl<'a> BatchSchemaIndex<'a> {
    #[must_use]
    pub(crate) fn new(samples: &'a [RecordBatch]) -> Self {
        let mut schemas: Vec<HashMap<&'a str, usize>> = Vec::new();
        let mut batch_schema_ids = Vec::with_capacity(samples.len());
        let mut last_schema: Option<&'a SchemaRef> = None;

        for batch in samples {
            let schema_ref = batch.schema_ref();
            if last_schema.is_some_and(|prev| Arc::ptr_eq(prev, schema_ref)) {
                let reused_id = schemas.len().saturating_sub(1);
                batch_schema_ids.push(reused_id);
                continue;
            }

            let fields = schema_ref.fields();
            let mut map = HashMap::with_capacity(fields.len());
            for (idx, field) in fields.iter().enumerate() {
                // Preserve Arrow `Schema::index_of` first-match semantics on duplicate names.
                map.entry(field.name().as_str()).or_insert(idx);
            }
            let schema_id = schemas.len();
            schemas.push(map);
            batch_schema_ids.push(schema_id);
            last_schema = Some(schema_ref);
        }

        Self {
            schemas,
            batch_schema_ids,
        }
    }

    pub(crate) fn resolve_column(&self, column_name: &str, out: &mut Vec<Option<usize>>) {
        out.clear();
        out.extend(
            self.batch_schema_ids
                .iter()
                .map(|&schema_id| self.schemas[schema_id].get(column_name).copied()),
        );
    }
}

/// Profile a single column across a slice of Arrow [`RecordBatch`]es using pre-resolved per-batch
/// column indices, respecting NULLs and `max_sample_rows`.
#[must_use]
pub(crate) fn profile_column_indexed(
    samples: &[RecordBatch],
    col_indices: &[Option<usize>],
    max_sample_rows: usize,
    config: &ProfilerConfig,
) -> ColumnProfile {
    if max_sample_rows == 0 || samples.is_empty() {
        return ColumnProfile::default();
    }

    let first_dtype = samples
        .iter()
        .zip(col_indices)
        .find_map(|(batch, &col_idx)| {
            col_idx.map(|idx| batch.schema_ref().field(idx).data_type().clone())
        });

    let Some(dtype) = first_dtype else {
        return ColumnProfile::default();
    };

    match dtype {
        DataType::Utf8 | DataType::LargeUtf8 => {
            profile_string_column(samples, col_indices, max_sample_rows, config)
        }
        DataType::Date32 => profile_date32_column(samples, col_indices, max_sample_rows, config),
        DataType::Timestamp(unit, _) => {
            profile_timestamp_column(samples, col_indices, unit, max_sample_rows, config)
        }
        DataType::Int64 => profile_int64_column(samples, col_indices, max_sample_rows, config),
        _ => ColumnProfile::default(),
    }
}

/// Profile a single column across a slice of Arrow [`RecordBatch`]es, respecting NULLs and
/// `max_sample_rows`.
#[cfg(test)]
#[must_use]
pub(crate) fn profile_column(
    column_name: &str,
    samples: &[RecordBatch],
    max_sample_rows: usize,
    config: &ProfilerConfig,
) -> ColumnProfile {
    let schema_index = BatchSchemaIndex::new(samples);
    let mut col_indices = Vec::with_capacity(samples.len());
    schema_index.resolve_column(column_name, &mut col_indices);
    profile_column_indexed(samples, &col_indices, max_sample_rows, config)
}

#[derive(Default)]
struct StringStats {
    sample_size: usize,
    total_chars: usize,
    max_chars: usize,
    ssn_matches: usize,
    luhn_card_matches: usize,
    npi_matches: usize,
    email_matches: usize,
    phone_matches: usize,
    zip_matches: usize,
    zip_plus4_matches: usize,
    jwt_matches: usize,
    pem_matches: usize,
    high_entropy_matches: usize,
    free_text_phi_matches: usize,
}

impl StringStats {
    fn observe(&mut self, value: &str, config: &ProfilerConfig) {
        self.sample_size += 1;
        let bounded = truncate_utf8_prefix(value, MAX_CELL_PROFILE_BYTES);
        let char_len = if bounded.is_ascii() {
            bounded.len()
        } else {
            bounded.chars().count()
        };
        self.total_chars = self.total_chars.saturating_add(char_len);
        if char_len > self.max_chars {
            self.max_chars = char_len;
        }

        let trimmed = bounded.trim();
        let tlen = trimmed.len();
        if tlen == 0 {
            return;
        }

        let (matched_structured, excluded_from_secret) = self.observe_structured(trimmed, config);

        if !matched_structured && bounded.len() >= 19 && is_pem_material(bounded) {
            self.pem_matches += 1;
        }

        if !excluded_from_secret
            && tlen >= config.min_secret_len
            && (config.detect_synthetic_ssns
                || !matches!(tlen, 9 | 11)
                || !is_synthetic_ssn(trimmed))
            && is_high_entropy_secret_body(trimmed, config.min_secret_entropy)
        {
            self.high_entropy_matches += 1;
        }
    }

    /// Dispatch mutually exclusive structured format validators gated by exact byte-length and
    /// character-class bounds. Returns `(matched_structured, excluded_from_secret)`.
    fn observe_structured(&mut self, trimmed: &str, config: &ProfilerConfig) -> (bool, bool) {
        let bytes = trimmed.as_bytes();
        let tlen = bytes.len();
        let first = bytes[0];

        if first.is_ascii_digit() {
            match tlen {
                5 if is_valid_us_zip(trimmed) => {
                    self.zip_matches += 1;
                    return (true, false);
                }
                9 if is_valid_ssn(trimmed, config.detect_synthetic_ssns) => {
                    self.ssn_matches += 1;
                    return (true, true);
                }
                10 => {
                    if bytes[5] == b'-' {
                        if is_valid_us_zip(trimmed) {
                            self.zip_matches += 1;
                            self.zip_plus4_matches += 1;
                            return (true, false);
                        }
                    } else if matches!(first, b'1' | b'2') && is_valid_npi(trimmed) {
                        self.npi_matches += 1;
                        return (true, false);
                    }
                }
                11 => {
                    if bytes[3] == b'-'
                        && bytes[6] == b'-'
                        && is_valid_ssn(trimmed, config.detect_synthetic_ssns)
                    {
                        self.ssn_matches += 1;
                        return (true, true);
                    }
                    if is_valid_us_phone(trimmed) {
                        self.phone_matches += 1;
                        return (true, true);
                    }
                }
                12..=25 => {
                    if tlen >= 13 && is_valid_luhn_card(trimmed) {
                        self.luhn_card_matches += 1;
                        return (true, true);
                    }
                    if tlen <= 20 && is_valid_us_phone(trimmed) {
                        self.phone_matches += 1;
                        return (true, true);
                    }
                }
                _ => {}
            }
        } else if (11..=20).contains(&tlen)
            && matches!(first, b'+' | b'(' | b'-' | b'.')
            && is_valid_us_phone(trimmed)
        {
            self.phone_matches += 1;
            return (true, true);
        }

        if (5..=318).contains(&tlen) && trimmed.contains('@') && is_valid_email(trimmed) {
            self.email_matches += 1;
            return (true, true);
        }
        if tlen >= 28 && trimmed.starts_with("eyJ") && is_jwt(trimmed) {
            self.jwt_matches += 1;
            return (true, false);
        }

        (false, false)
    }
}

#[cfg(test)]
std::thread_local! {
    static TEST_FREE_TEXT_PASS2_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn profile_string_column(
    samples: &[RecordBatch],
    col_indices: &[Option<usize>],
    max_sample_rows: usize,
    config: &ProfilerConfig,
) -> ColumnProfile {
    let mut stats = collect_string_stats(samples, col_indices, max_sample_rows, config);
    if stats.sample_size == 0 {
        return ColumnProfile::default();
    }

    let avg_len = ratio_f64(stats.total_chars, stats.sample_size);
    let is_long_text =
        avg_len > config.free_text_min_avg_len || stats.max_chars > config.free_text_min_max_len;
    if is_long_text {
        stats.free_text_phi_matches = collect_free_text_phi_matches(
            samples,
            col_indices,
            max_sample_rows,
            config.detect_synthetic_ssns,
        );
    }

    ColumnProfile {
        sample_size: stats.sample_size,
        hits: build_string_hits(&stats, config),
    }
}

fn collect_string_stats(
    samples: &[RecordBatch],
    col_indices: &[Option<usize>],
    max_sample_rows: usize,
    config: &ProfilerConfig,
) -> StringStats {
    let mut stats = StringStats::default();
    let mut visited_rows = 0_usize;

    'batches: for (batch, &col_idx) in samples.iter().zip(col_indices) {
        let Some(col_idx) = col_idx else {
            continue;
        };
        let col = batch.column(col_idx).as_ref();
        if let Some(arr) = col.as_any().downcast_ref::<StringArray>() {
            for row_idx in 0..arr.len() {
                if visited_rows >= max_sample_rows {
                    break 'batches;
                }
                visited_rows += 1;
                if !arr.is_null(row_idx) {
                    stats.observe(arr.value(row_idx), config);
                }
            }
        } else if let Some(arr) = col.as_any().downcast_ref::<LargeStringArray>() {
            for row_idx in 0..arr.len() {
                if visited_rows >= max_sample_rows {
                    break 'batches;
                }
                visited_rows += 1;
                if !arr.is_null(row_idx) {
                    stats.observe(arr.value(row_idx), config);
                }
            }
        }
    }

    stats
}

fn collect_free_text_phi_matches(
    samples: &[RecordBatch],
    col_indices: &[Option<usize>],
    max_sample_rows: usize,
    allow_synthetic_ssns: bool,
) -> usize {
    #[cfg(test)]
    TEST_FREE_TEXT_PASS2_CALLS.with(|c| c.set(c.get().saturating_add(1)));

    let mut matches = 0_usize;
    let mut visited_rows = 0_usize;

    'batches: for (batch, &col_idx) in samples.iter().zip(col_indices) {
        let Some(col_idx) = col_idx else {
            continue;
        };
        let col = batch.column(col_idx).as_ref();
        if let Some(arr) = col.as_any().downcast_ref::<StringArray>() {
            for row_idx in 0..arr.len() {
                if visited_rows >= max_sample_rows {
                    break 'batches;
                }
                visited_rows += 1;
                if !arr.is_null(row_idx)
                    && contains_free_text_phi_token(arr.value(row_idx), allow_synthetic_ssns)
                {
                    matches += 1;
                }
            }
        } else if let Some(arr) = col.as_any().downcast_ref::<LargeStringArray>() {
            for row_idx in 0..arr.len() {
                if visited_rows >= max_sample_rows {
                    break 'batches;
                }
                visited_rows += 1;
                if !arr.is_null(row_idx)
                    && contains_free_text_phi_token(arr.value(row_idx), allow_synthetic_ssns)
                {
                    matches += 1;
                }
            }
        }
    }

    matches
}

fn build_string_hits(stats: &StringStats, config: &ProfilerConfig) -> Vec<ProfilerHit> {
    let n = stats.sample_size;
    let mut hits = Vec::new();
    let zip_weight = if stats.zip_plus4_matches > 0 {
        0.78
    } else {
        0.62
    };
    let strict_rate = config.min_profiler_match_rate.min(0.05);

    let threshold_specs = [
        (
            "profiler.ssn",
            SensitivityLabel::PhiDirect,
            stats.ssn_matches,
            strict_rate,
            0.94,
            "matched SSN validator",
        ),
        (
            "profiler.luhn_card",
            SensitivityLabel::Pii,
            stats.luhn_card_matches,
            strict_rate,
            0.90,
            "matched Luhn 13-19 digit payment card validator",
        ),
        (
            "profiler.npi",
            SensitivityLabel::PhiDirect,
            stats.npi_matches,
            config.min_profiler_match_rate,
            0.86,
            "matched CMS NPI check-digit validator (80840 prefix)",
        ),
        (
            "profiler.email",
            SensitivityLabel::PhiDirect,
            stats.email_matches,
            config.min_profiler_match_rate,
            0.92,
            "matched email address format profiler",
        ),
        (
            "profiler.us_phone",
            SensitivityLabel::PhiDirect,
            stats.phone_matches,
            config.min_profiler_match_rate,
            0.88,
            "matched US NANP telephone format profiler",
        ),
        (
            "profiler.us_zip",
            SensitivityLabel::PhiQuasi,
            stats.zip_matches,
            config.min_profiler_match_rate,
            zip_weight,
            "matched US ZIP/ZIP+4 format profiler",
        ),
        (
            "profiler.high_entropy_secret",
            SensitivityLabel::Secret,
            stats.high_entropy_matches,
            config.min_profiler_match_rate,
            0.84,
            "matched high-entropy secret profiler",
        ),
    ];

    for (id, label, matches, min_rate, weight, desc) in threshold_specs {
        if let Some(hit) = build_threshold_hit(id, label, matches, n, min_rate, weight, desc) {
            hits.push(hit);
        }
    }

    append_high_severity_string_hits(stats, config, &mut hits);
    hits
}

fn append_high_severity_string_hits(
    stats: &StringStats,
    config: &ProfilerConfig,
    hits: &mut Vec<ProfilerHit>,
) {
    let n = stats.sample_size;

    // High-severity secret detectors fire on any match (> 0).
    if stats.pem_matches > 0 {
        let rate = ratio_f32(stats.pem_matches, n);
        hits.push(ProfilerHit {
            profiler_id: "profiler.pem",
            label: SensitivityLabel::Secret,
            score: (0.90 + 0.08 * rate).clamp(0.0, 0.98),
            matched_count: stats.pem_matches,
            sample_size: n,
            match_rate: rate,
            summary: format!(
                "PEM key/certificate marker matched {}/{n} sampled values ({:.1}%)",
                stats.pem_matches,
                f64::from(rate) * 100.0
            ),
        });
    }

    if stats.jwt_matches > 0 {
        let rate = ratio_f32(stats.jwt_matches, n);
        hits.push(ProfilerHit {
            profiler_id: "profiler.jwt",
            label: SensitivityLabel::Secret,
            score: (0.88 + 0.09 * rate).clamp(0.0, 0.97),
            matched_count: stats.jwt_matches,
            sample_size: n,
            match_rate: rate,
            summary: format!(
                "JWT token structure matched {}/{n} sampled values ({:.1}%)",
                stats.jwt_matches,
                f64::from(rate) * 100.0
            ),
        });
    }

    // Free-text possible-PHI heuristic: long string columns containing name/SSN/phone/email tokens.
    let avg_len = ratio_f64(stats.total_chars, n);
    let is_long_text =
        avg_len > config.free_text_min_avg_len || stats.max_chars > config.free_text_min_max_len;
    if is_long_text && stats.free_text_phi_matches > 0 {
        let rate = ratio_f32(stats.free_text_phi_matches, n);
        hits.push(ProfilerHit {
            profiler_id: "profiler.free_text_possible_phi",
            label: SensitivityLabel::FreeTextPossiblePhi,
            score: (0.72 + 0.22 * rate).clamp(0.0, 0.94),
            matched_count: stats.free_text_phi_matches,
            sample_size: n,
            match_rate: rate,
            summary: format!(
                "long free-text column (avg_len={avg_len:.1}, max_len={}) had PHI-like tokens in {}/{n} sampled values ({:.1}%); v1 default recommendation: drop",
                stats.max_chars,
                stats.free_text_phi_matches,
                f64::from(rate) * 100.0
            ),
        });
    }
}

fn profile_date32_column(
    samples: &[RecordBatch],
    col_indices: &[Option<usize>],
    max_sample_rows: usize,
    config: &ProfilerConfig,
) -> ColumnProfile {
    let mut visited_rows = 0_usize;
    let mut sample_size = 0_usize;
    let mut plausible_matches = 0_usize;
    let mut distinct_years = BTreeSet::new();

    'batches: for (batch, &col_idx) in samples.iter().zip(col_indices) {
        let Some(col_idx) = col_idx else {
            continue;
        };
        let Some(arr) = batch.column(col_idx).as_any().downcast_ref::<Date32Array>() else {
            continue;
        };
        for row_idx in 0..arr.len() {
            if visited_rows >= max_sample_rows {
                break 'batches;
            }
            visited_rows += 1;
            if !arr.is_null(row_idx) {
                sample_size += 1;
                let year = date32_year(arr.value(row_idx));
                if (1900..=config.reference_year).contains(&year) {
                    plausible_matches += 1;
                    distinct_years.insert(year);
                }
            }
        }
    }

    if sample_size == 0 {
        return ColumnProfile::default();
    }

    let rate = ratio_f32(plausible_matches, sample_size);
    let mut hits = Vec::new();
    if rate >= config.min_profiler_match_rate {
        let weight = if distinct_years.len() >= 5 {
            0.70
        } else {
            0.60
        };
        hits.push(ProfilerHit {
            profiler_id: "profiler.dob",
            label: SensitivityLabel::PhiQuasi,
            score: (weight * rate).clamp(0.0, 0.75),
            matched_count: plausible_matches,
            sample_size,
            match_rate: rate,
            summary: format!(
                "Date32 values plausible for human DOB (1900..={}) matched {}/{} sampled values ({:.1}%)",
                config.reference_year,
                plausible_matches,
                sample_size,
                f64::from(rate) * 100.0
            ),
        });
    }

    ColumnProfile { sample_size, hits }
}

#[derive(Default)]
struct TimestampStats {
    sample_size: usize,
    plausible_matches: usize,
    midnight_matches: usize,
    distinct_years: BTreeSet<i32>,
}

impl TimestampStats {
    fn observe(&mut self, raw: i64, unit: TimeUnit, reference_year: i32) {
        self.sample_size += 1;
        let (year, is_midnight) = timestamp_year_and_is_midnight(raw, unit);
        if (1900..=reference_year).contains(&year) {
            self.plausible_matches += 1;
            self.distinct_years.insert(year);
            if is_midnight {
                self.midnight_matches += 1;
            }
        }
    }
}

fn profile_timestamp_column(
    samples: &[RecordBatch],
    col_indices: &[Option<usize>],
    unit: TimeUnit,
    max_sample_rows: usize,
    config: &ProfilerConfig,
) -> ColumnProfile {
    let mut stats = TimestampStats::default();
    let mut visited_rows = 0_usize;

    'batches: for (batch, &col_idx) in samples.iter().zip(col_indices) {
        let Some(col_idx) = col_idx else {
            continue;
        };
        let col = batch.column(col_idx).as_ref();

        match unit {
            TimeUnit::Second => {
                if let Some(arr) = col.as_any().downcast_ref::<TimestampSecondArray>() {
                    for row_idx in 0..arr.len() {
                        if visited_rows >= max_sample_rows {
                            break 'batches;
                        }
                        visited_rows += 1;
                        if !arr.is_null(row_idx) {
                            stats.observe(arr.value(row_idx), unit, config.reference_year);
                        }
                    }
                }
            }
            TimeUnit::Millisecond => {
                if let Some(arr) = col.as_any().downcast_ref::<TimestampMillisecondArray>() {
                    for row_idx in 0..arr.len() {
                        if visited_rows >= max_sample_rows {
                            break 'batches;
                        }
                        visited_rows += 1;
                        if !arr.is_null(row_idx) {
                            stats.observe(arr.value(row_idx), unit, config.reference_year);
                        }
                    }
                }
            }
            TimeUnit::Microsecond => {
                if let Some(arr) = col.as_any().downcast_ref::<TimestampMicrosecondArray>() {
                    for row_idx in 0..arr.len() {
                        if visited_rows >= max_sample_rows {
                            break 'batches;
                        }
                        visited_rows += 1;
                        if !arr.is_null(row_idx) {
                            stats.observe(arr.value(row_idx), unit, config.reference_year);
                        }
                    }
                }
            }
            TimeUnit::Nanosecond => {
                if let Some(arr) = col.as_any().downcast_ref::<TimestampNanosecondArray>() {
                    for row_idx in 0..arr.len() {
                        if visited_rows >= max_sample_rows {
                            break 'batches;
                        }
                        visited_rows += 1;
                        if !arr.is_null(row_idx) {
                            stats.observe(arr.value(row_idx), unit, config.reference_year);
                        }
                    }
                }
            }
        }
    }

    if stats.sample_size == 0 {
        return ColumnProfile::default();
    }

    let rate = ratio_f32(stats.plausible_matches, stats.sample_size);
    let midnight_rate = ratio_f32(stats.midnight_matches, stats.sample_size);
    let has_broad_birth_span = stats.distinct_years.len() >= 10
        && stats
            .distinct_years
            .iter()
            .next()
            .is_some_and(|&min_year| min_year < config.reference_year - 1);

    let mut hits = Vec::new();
    // Avoid flagging system audit timestamps (e.g. `created_at` all in current year with
    // non-midnight time components) as human DOBs.
    if rate >= config.min_profiler_match_rate && (midnight_rate >= 0.50 || has_broad_birth_span) {
        let weight = if midnight_rate >= 0.50 { 0.62 } else { 0.52 };
        hits.push(ProfilerHit {
            profiler_id: "profiler.dob",
            label: SensitivityLabel::PhiQuasi,
            score: (weight * rate).clamp(0.0, 0.70),
            matched_count: stats.plausible_matches,
            sample_size: stats.sample_size,
            match_rate: rate,
            summary: format!(
                "Timestamp values plausible for human DOB (1900..={}) matched {}/{} sampled values ({:.1}%)",
                config.reference_year,
                stats.plausible_matches,
                stats.sample_size,
                f64::from(rate) * 100.0
            ),
        });
    }

    ColumnProfile {
        sample_size: stats.sample_size,
        hits,
    }
}

fn profile_int64_column(
    samples: &[RecordBatch],
    col_indices: &[Option<usize>],
    max_sample_rows: usize,
    config: &ProfilerConfig,
) -> ColumnProfile {
    let mut visited_rows = 0_usize;
    let mut sample_size = 0_usize;
    let mut npi_matches = 0_usize;

    'batches: for (batch, &col_idx) in samples.iter().zip(col_indices) {
        let Some(col_idx) = col_idx else {
            continue;
        };
        let Some(arr) = batch.column(col_idx).as_any().downcast_ref::<Int64Array>() else {
            continue;
        };
        for row_idx in 0..arr.len() {
            if visited_rows >= max_sample_rows {
                break 'batches;
            }
            visited_rows += 1;
            if !arr.is_null(row_idx) {
                sample_size += 1;
                if is_valid_npi_i64(arr.value(row_idx)) {
                    npi_matches += 1;
                }
            }
        }
    }

    if sample_size == 0 {
        return ColumnProfile::default();
    }

    let mut hits = Vec::new();
    if let Some(hit) = build_threshold_hit(
        "profiler.npi",
        SensitivityLabel::PhiDirect,
        npi_matches,
        sample_size,
        config.min_profiler_match_rate.max(0.50),
        0.78,
        "matched CMS NPI check-digit validator (80840 prefix) on Int64 values",
    ) {
        hits.push(hit);
    }

    ColumnProfile { sample_size, hits }
}

fn build_threshold_hit(
    profiler_id: &'static str,
    label: SensitivityLabel,
    matched_count: usize,
    sample_size: usize,
    min_rate: f32,
    weight: f32,
    description: &str,
) -> Option<ProfilerHit> {
    if matched_count == 0 || sample_size == 0 {
        return None;
    }
    let rate = ratio_f32(matched_count, sample_size);
    if rate < min_rate {
        return None;
    }
    let score = (weight * rate).clamp(0.0, 0.96);
    Some(ProfilerHit {
        profiler_id,
        label,
        score,
        matched_count,
        sample_size,
        match_rate: rate,
        summary: format!(
            "{description} on {matched_count}/{sample_size} sampled values ({:.1}%)",
            f64::from(rate) * 100.0
        ),
    })
}

/// Validate a US Social Security Number (`DDD-DD-DDDD` or 9 digits) against SSA area/group/serial
/// rules, with optional recognition of synthetic `900-xx-xxxx` test SSNs.
#[must_use]
pub fn is_valid_ssn(raw: &str, allow_synthetic: bool) -> bool {
    let Some((area, group, serial)) = parse_ssn_parts(raw) else {
        return false;
    };
    if serial == 0 {
        return false;
    }
    if area != 0 && area != 666 && area < 900 && group != 0 {
        return true;
    }
    allow_synthetic && area == 900
}

/// Returns `true` if `raw` matches the synthetic SSA-invalid `900-xx-xxxx` (or `900xxxxxx`) test
/// SSN pattern with non-zero serial.
#[must_use]
pub fn is_synthetic_ssn(raw: &str) -> bool {
    parse_ssn_parts(raw).is_some_and(|(area, _group, serial)| area == 900 && serial != 0)
}

fn parse_ssn_parts(raw: &str) -> Option<(u16, u8, u16)> {
    let bytes = raw.trim().as_bytes();
    let digits: [u8; 9] = match bytes.len() {
        11 if bytes[3] == b'-' && bytes[6] == b'-' => [
            bytes[0], bytes[1], bytes[2], bytes[4], bytes[5], bytes[7], bytes[8], bytes[9],
            bytes[10],
        ],
        9 => [
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8],
        ],
        _ => return None,
    };

    if !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }

    let d = |idx: usize| u16::from(digits[idx] - b'0');
    let area = d(0) * 100 + d(1) * 10 + d(2);
    let group = (digits[3] - b'0') * 10 + (digits[4] - b'0');
    let serial = d(5) * 1000 + d(6) * 100 + d(7) * 10 + d(8);
    Some((area, group, serial))
}

/// Evaluate the ISO/IEC 7812 Luhn checksum over a slice of ASCII digit bytes (`b'0'..=b'9'`).
///
/// Returns `false` if the slice is empty or contains any non-ASCII-digit byte.
#[must_use]
pub fn luhn_check(ascii_digits: &[u8]) -> bool {
    if ascii_digits.is_empty() {
        return false;
    }
    let mut sum: u32 = 0;
    let mut double = false;
    for &b in ascii_digits.iter().rev() {
        if !b.is_ascii_digit() {
            return false;
        }
        let mut digit = u32::from(b - b'0');
        if double {
            digit *= 2;
            if digit > 9 {
                digit -= 9;
            }
        }
        sum = (sum + digit) % 10;
        double = !double;
    }
    sum == 0
}

/// Validate a 13–19 digit payment card number using the Luhn checksum.
///
/// Permits single ASCII space or hyphen group separators and rejects trivial all-equal sequences.
#[must_use]
pub fn is_valid_luhn_card(raw: &str) -> bool {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 13 || bytes.len() > 25 {
        return false;
    }

    let mut digits = [0_u8; 19];
    let mut digit_len = 0_usize;
    let mut prev_sep = true;
    for &b in bytes {
        if b.is_ascii_digit() {
            if digit_len >= digits.len() {
                return false;
            }
            digits[digit_len] = b;
            digit_len += 1;
            prev_sep = false;
        } else if (b == b' ' || b == b'-') && !prev_sep {
            prev_sep = true;
        } else {
            return false;
        }
    }

    if prev_sep || !(13..=19).contains(&digit_len) {
        return false;
    }

    let digits = &digits[..digit_len];
    // Reject degenerate all-identical sequences such as "0000000000000000".
    let first = digits[0];
    if digits.iter().all(|&d| d == first) {
        return false;
    }

    luhn_check(digits)
}

/// Validate a 10-digit CMS National Provider Identifier (NPI) using the Luhn algorithm with the
/// `80840` US healthcare prefix per CMS NPI specification.
#[must_use]
pub fn is_valid_npi(raw: &str) -> bool {
    let bytes = raw.trim().as_bytes();
    if bytes.len() != 10 {
        return false;
    }
    if !matches!(bytes[0], b'1' | b'2') {
        return false;
    }
    if !bytes.iter().all(u8::is_ascii_digit) {
        return false;
    }
    let mut prefixed = [0_u8; 15];
    prefixed[..5].copy_from_slice(b"80840");
    prefixed[5..].copy_from_slice(bytes);
    luhn_check(&prefixed)
}

fn is_valid_npi_i64(value: i64) -> bool {
    if !(1_000_000_000..=2_999_999_999).contains(&value) {
        return false;
    }
    let mut prefixed = [0_u8; 15];
    prefixed[..5].copy_from_slice(b"80840");
    let mut remaining = value;
    for slot in prefixed[5..].iter_mut().rev() {
        let digit = u8::try_from(remaining % 10).unwrap_or(0);
        *slot = b'0' + digit;
        remaining /= 10;
    }
    luhn_check(&prefixed)
}

/// Validate an email address format (including RFC 2606 `.invalid` synthetic addresses).
#[must_use]
pub fn is_valid_email(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Some((local, domain)) = trimmed.split_once('@') else {
        return false;
    };
    if domain.contains('@') {
        return false;
    }
    if local.is_empty() || local.len() > 64 || domain.len() < 3 || domain.len() > 253 {
        return false;
    }
    if local.starts_with('.') || local.ends_with('.') || local.contains("..") {
        return false;
    }
    if !local.bytes().all(is_email_local_byte) {
        return false;
    }

    let mut label_count = 0_usize;
    let mut last_label: &str = "";
    for label in domain.split('.') {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        if label.starts_with('-') || label.ends_with('-') {
            return false;
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return false;
        }
        label_count += 1;
        last_label = label;
    }

    label_count >= 2 && last_label.len() >= 2 && last_label.bytes().all(|b| b.is_ascii_alphabetic())
}

const fn is_email_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'.' | b'!'
                | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'/'
                | b'='
                | b'?'
                | b'^'
                | b'_'
                | b'`'
                | b'{'
                | b'|'
                | b'}'
                | b'~'
        )
}

/// Validate a formatted US NANP telephone number (for example `(212) 555-0199`, `212-555-0199`,
/// `212.555.0199`, or `+1-212-555-0199`).
#[must_use]
pub fn is_valid_us_phone(raw: &str) -> bool {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 11 || bytes.len() > 20 {
        return false;
    }

    let mut digits = [0_u8; 11];
    let mut digit_count = 0_usize;
    let mut has_formatting = false;
    let mut paren_depth: i32 = 0;

    for (idx, &b) in bytes.iter().enumerate() {
        match b {
            b'0'..=b'9' => {
                if digit_count >= 11 {
                    return false;
                }
                digits[digit_count] = b;
                digit_count += 1;
            }
            b'+' => {
                if idx != 0 {
                    return false;
                }
                has_formatting = true;
            }
            b'(' => {
                if paren_depth != 0 {
                    return false;
                }
                paren_depth += 1;
                has_formatting = true;
            }
            b')' => {
                if paren_depth != 1 {
                    return false;
                }
                paren_depth -= 1;
                has_formatting = true;
            }
            b'-' | b'.' | b' ' => {
                has_formatting = true;
            }
            _ => return false,
        }
    }

    if !has_formatting || paren_depth != 0 {
        return false;
    }

    let national = match digit_count {
        10 => &digits[..10],
        11 if digits[0] == b'1' => &digits[1..11],
        _ => return false,
    };

    // NANP rules: area code (NXX) and central office exchange (NXX) start with 2..=9.
    (b'2'..=b'9').contains(&national[0]) && (b'2'..=b'9').contains(&national[3])
}

/// Validate a US 5-digit ZIP (`DDDDD`) or ZIP+4 (`DDDDD-DDDD`) postal code.
#[must_use]
pub fn is_valid_us_zip(raw: &str) -> bool {
    let bytes = raw.trim().as_bytes();
    match bytes.len() {
        5 => bytes.iter().all(u8::is_ascii_digit),
        10 => {
            bytes[5] == b'-'
                && bytes[..5].iter().all(u8::is_ascii_digit)
                && bytes[6..].iter().all(u8::is_ascii_digit)
        }
        _ => false,
    }
}

/// Compute Shannon entropy in bits per byte over `s` (`0.0` for empty or single-symbol strings).
#[must_use]
pub fn shannon_entropy(s: &str) -> f64 {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return 0.0;
    }
    let mut counts = [0_u32; 256];
    for &b in bytes {
        counts[usize::from(b)] = counts[usize::from(b)].saturating_add(1);
    }
    #[expect(clippy::cast_precision_loss)]
    let total = bytes.len() as f64;
    let mut entropy = 0.0_f64;
    for &count in &counts {
        if count > 0 {
            let p = f64::from(count) / total;
            entropy -= p * p.log2();
        }
    }
    entropy
}

/// Returns `true` if `raw` looks like a high-entropy secret (non-whitespace, `len >= min_len`,
/// exceeding `min_entropy`, and not already a structured email/phone/SSN/payment-card value).
#[must_use]
pub fn is_high_entropy_secret(raw: &str, min_len: usize, min_entropy: f64) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < min_len || trimmed.is_empty() {
        return false;
    }
    if is_valid_email(trimmed)
        || is_valid_us_phone(trimmed)
        || is_valid_ssn(trimmed, true)
        || is_valid_luhn_card(trimmed)
    {
        return false;
    }

    is_high_entropy_secret_body(trimmed, min_entropy)
}

fn is_high_entropy_secret_body(trimmed: &str, min_entropy: f64) -> bool {
    let bytes = trimmed.as_bytes();
    if bytes.is_empty() {
        return false;
    }

    let mut counts = [0_u32; 256];
    let mut all_hex = true;
    let mut has_upper = false;
    let mut has_lower = false;
    let mut has_digit = false;
    let mut has_symbol = false;

    for &b in bytes {
        if b.is_ascii_whitespace() {
            return false;
        }
        counts[usize::from(b)] = counts[usize::from(b)].saturating_add(1);
        all_hex &= b.is_ascii_hexdigit();
        has_upper |= b.is_ascii_uppercase();
        has_lower |= b.is_ascii_lowercase();
        has_digit |= b.is_ascii_digit();
        has_symbol |= b.is_ascii_punctuation();
    }

    #[expect(clippy::cast_precision_loss)]
    let total = bytes.len() as f64;
    let mut entropy = 0.0_f64;
    for &count in &counts {
        if count > 0 {
            let p = f64::from(count) / total;
            entropy -= p * p.log2();
        }
    }

    if bytes.len() >= 32 && all_hex && entropy >= 3.5 {
        return true;
    }

    if entropy <= min_entropy {
        return false;
    }

    let class_count =
        u8::from(has_upper) + u8::from(has_lower) + u8::from(has_digit) + u8::from(has_symbol);

    class_count >= 3 || entropy >= 4.2
}

/// Detect JSON Web Token (`eyJ<header>.<payload>.<signature>`) values.
#[must_use]
pub fn is_jwt(raw: &str) -> bool {
    let trimmed = raw.trim();
    if !trimmed.starts_with("eyJ") || trimmed.bytes().any(|b| b.is_ascii_whitespace()) {
        return false;
    }
    let mut parts = trimmed.split('.');
    let (Some(header), Some(payload), Some(sig), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };

    header.len() >= 10
        && payload.len() >= 8
        && sig.len() >= 8
        && is_base64url_segment(header)
        && is_base64url_segment(payload)
        && is_base64url_segment(sig)
}

fn is_base64url_segment(seg: &str) -> bool {
    let trimmed = seg.trim_end_matches('=');
    !trimmed.is_empty()
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Detect PEM-encoded cryptographic keys or certificates (`-----BEGIN ... KEY-----` or
/// `-----BEGIN ... CERTIFICATE-----`).
#[must_use]
pub fn is_pem_material(raw: &str) -> bool {
    const PREFIX: &str = "-----BEGIN ";
    let Some(start) = raw.find(PREFIX) else {
        return false;
    };
    let rest = &raw[start + PREFIX.len()..];
    let Some(end) = rest.find("-----") else {
        return false;
    };
    if end == 0 || end > 64 {
        return false;
    }
    let label = &rest[..end];
    label.contains("KEY")
        || label.contains("CERTIFICATE")
        || label.contains("PKCS")
        || label.contains("PGP")
}

/// Scan free-text content for embedded SSN, email, US phone, or person-name-like tokens.
///
/// Operates in a single streaming pass over at most [`MAX_CELL_PROFILE_BYTES`] bytes with zero
/// heap allocations.
#[must_use]
pub fn contains_free_text_phi_token(text: &str, allow_synthetic_ssns: bool) -> bool {
    let bounded = truncate_utf8_prefix(text, MAX_CELL_PROFILE_BYTES);
    if bounded.is_empty() {
        return false;
    }

    let mut prev_raw: Option<&str> = None;
    let mut prev_tok: Option<&str> = None;

    for raw_tok in bounded.split_whitespace() {
        let tok = trim_token_punctuation(raw_tok);

        if !tok.is_empty() {
            // Check two-token patterns against the immediately preceding token.
            if let Some(prev) = prev_tok {
                if is_two_token_us_phone(prev, tok) {
                    return true;
                }
                if is_title_case_name_word(prev) && is_title_case_name_word(tok) {
                    return true;
                }
            }

            if prev_raw.is_some_and(is_phi_label_prefix)
                && (is_title_case_name_word(tok) || tok.len() >= 4)
            {
                return true;
            }

            // Embedded SSN (`DDD-DD-DDDD`)
            if tok.len() == 11 && is_valid_ssn(tok, allow_synthetic_ssns) {
                return true;
            }
            // Embedded email
            if tok.contains('@') && is_valid_email(tok) {
                return true;
            }
            // Single-token hyphenated/dotted US phone (`212-555-0199`, `+1-212-555-0199`)
            if is_valid_us_phone(tok) {
                return true;
            }
        }

        prev_raw = Some(raw_tok);
        prev_tok = (!tok.is_empty()).then_some(tok);
    }

    false
}

fn is_phi_label_prefix(raw_tok: &str) -> bool {
    raw_tok.eq_ignore_ascii_case("dr.")
        || raw_tok.eq_ignore_ascii_case("mr.")
        || raw_tok.eq_ignore_ascii_case("mrs.")
        || raw_tok.eq_ignore_ascii_case("ms.")
        || raw_tok.eq_ignore_ascii_case("patient:")
        || raw_tok.eq_ignore_ascii_case("name:")
        || raw_tok.eq_ignore_ascii_case("member:")
        || raw_tok.eq_ignore_ascii_case("ssn:")
        || raw_tok.eq_ignore_ascii_case("mrn:")
}

fn is_two_token_us_phone(area_tok: &str, local_tok: &str) -> bool {
    let a = area_tok.as_bytes();
    let b = local_tok.as_bytes();
    if a.len() != 5 || b.len() != 8 {
        return false;
    }
    if a[0] != b'(' || a[4] != b')' {
        return false;
    }
    let mut buf = [0_u8; 14];
    buf[..5].copy_from_slice(a);
    buf[5] = b' ';
    buf[6..14].copy_from_slice(b);
    std::str::from_utf8(&buf).is_ok_and(is_valid_us_phone)
}

fn trim_token_punctuation(tok: &str) -> &str {
    tok.trim_matches(|c: char| {
        matches!(
            c,
            ',' | ';' | ':' | '!' | '?' | '.' | '"' | '\'' | '[' | ']'
        )
    })
}

fn is_title_case_name_word(word: &str) -> bool {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_uppercase() {
        return false;
    }
    let mut tail_count = 0_usize;
    for ch in chars {
        if !(ch.is_lowercase() || ch == '-' || ch == '\'') {
            return false;
        }
        tail_count += 1;
    }
    tail_count >= 1
}

/// Convert Arrow `Date32` (days since 1970-01-01) to proleptic Gregorian calendar year using
/// Howard Hinnant's overflow-safe civil-from-days algorithm.
#[must_use]
pub fn date32_year(days_since_epoch: i32) -> i32 {
    let (year, _, _) = civil_from_unix_days(i64::from(days_since_epoch));
    i32::try_from(year).unwrap_or(i32::MIN)
}

/// Convert an Arrow `Timestamp` scalar and [`TimeUnit`] into `(calendar_year, is_midnight)`.
#[must_use]
pub fn timestamp_year_and_is_midnight(value: i64, unit: TimeUnit) -> (i32, bool) {
    let units_per_day: i64 = match unit {
        TimeUnit::Second => 86_400,
        TimeUnit::Millisecond => 86_400_000,
        TimeUnit::Microsecond => 86_400_000_000,
        TimeUnit::Nanosecond => 86_400_000_000_000,
    };
    let days = value.div_euclid(units_per_day);
    let rem = value.rem_euclid(units_per_day);
    let (year, _, _) = civil_from_unix_days(days);
    (i32::try_from(year).unwrap_or(i32::MIN), rem == 0)
}

#[expect(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
fn ratio_f32(num: usize, den: usize) -> f32 {
    if den == 0 {
        return 0.0;
    }
    ((num as f64) / (den as f64)).clamp(0.0, 1.0) as f32
}

#[expect(clippy::cast_precision_loss)]
fn ratio_f64(num: usize, den: usize) -> f64 {
    if den == 0 {
        return 0.0;
    }
    (num as f64) / (den as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssn_validator_enforces_ssa_rules_and_synthetic_option() {
        // Real SSA-valid structural patterns (fictional values)
        assert!(is_valid_ssn("123-45-6789", false));
        assert!(is_valid_ssn("123456789", false));
        assert!(is_valid_ssn("899-99-9999", false));

        // SSA-invalid patterns
        assert!(!is_valid_ssn("000-12-3456", false));
        assert!(!is_valid_ssn("666-12-3456", false));
        assert!(!is_valid_ssn("123-00-3456", false));
        assert!(!is_valid_ssn("123-45-0000", false));
        assert!(!is_valid_ssn("900-16-0006", false));
        assert!(!is_valid_ssn("900-00-0001", false));

        // Synthetic test pattern option enabled
        assert!(is_valid_ssn("900-16-0006", true));
        assert!(is_valid_ssn("900-00-0001", true));
        assert!(is_synthetic_ssn("900-00-0001"));
        assert!(!is_valid_ssn("900-00-0000", true));
        assert!(!is_valid_ssn("901-12-3456", true));
        assert!(!is_valid_ssn("666-12-3456", true));
        assert!(!is_valid_ssn("abc-de-fghi", true));
    }

    #[test]
    fn luhn_card_validator_checks_checksum_length_and_separators() {
        // Standard synthetic test card numbers (Luhn valid)
        assert!(is_valid_luhn_card("4111111111111111"));
        assert!(is_valid_luhn_card("4111-1111-1111-1111"));
        assert!(is_valid_luhn_card("4111 1111 1111 1111"));
        assert!(is_valid_luhn_card("378282246310005")); // 15-digit Amex test number
        assert!(is_valid_luhn_card("4000000000000002"));

        // Invalid checksum / length / degenerate
        assert!(!is_valid_luhn_card("4111111111111112"));
        assert!(!is_valid_luhn_card("0000000000000000"));
        assert!(!is_valid_luhn_card("123456789012")); // 12 digits (too short)
        assert!(!is_valid_luhn_card("4111--1111-1111-1111"));
        assert!(!is_valid_luhn_card("not-a-card-number"));
    }

    #[test]
    fn npi_validator_checks_cms_80840_prefix_luhn() {
        assert!(is_valid_npi("1234567893"));
        assert!(is_valid_npi("1245319599"));
        assert!(is_valid_npi("2000000002"));

        assert!(!is_valid_npi("1234567890"));
        assert!(!is_valid_npi("123456789")); // 9 digits
        assert!(!is_valid_npi("3234567891")); // does not start with 1 or 2
        assert!(!is_valid_npi("123-456-7893"));
    }

    #[test]
    fn email_phone_and_zip_profilers_validate_expected_formats() {
        assert!(is_valid_email("patient06@synthetic.invalid"));
        assert!(is_valid_email("first.last+tag@example-org.co"));
        assert!(!is_valid_email("not-an-email"));
        assert!(!is_valid_email(".leadingdot@example.com"));
        assert!(!is_valid_email("user@localhost"));

        assert!(is_valid_us_phone("(212) 555-0199"));
        assert!(is_valid_us_phone("212-555-0199"));
        assert!(is_valid_us_phone("+1-212-555-0199"));
        assert!(is_valid_us_phone("212.555.0199"));
        assert!(!is_valid_us_phone("2125550199")); // unformatted 10-digit number
        assert!(!is_valid_us_phone("111-555-0199")); // invalid NANP area code
        assert!(!is_valid_us_phone("212-055-0199")); // invalid NANP exchange

        assert!(is_valid_us_zip("00106"));
        assert!(is_valid_us_zip("00108-0001"));
        assert!(!is_valid_us_zip("1234"));
        assert!(!is_valid_us_zip("12345-678"));
        assert!(!is_valid_us_zip("ABCDE"));
    }

    #[test]
    fn shannon_entropy_jwt_and_pem_detectors_work() {
        assert_eq!(shannon_entropy(""), 0.0);
        assert_eq!(shannon_entropy("aaaaaaaa"), 0.0);
        assert!((shannon_entropy("0123456789abcdef") - 4.0).abs() < 1e-9);

        assert!(is_high_entropy_secret("k9XmP2vL8qR4wN7zB3cF6hJ1", 16, 3.8));
        assert!(is_high_entropy_secret(
            "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
            16,
            3.8
        ));
        assert!(!is_high_entropy_secret("CANARY-MRN-00001", 16, 3.8));
        assert!(!is_high_entropy_secret(
            "patient06@synthetic.invalid",
            16,
            3.8
        ));
        assert!(!is_high_entropy_secret("short123!", 16, 3.8));

        let synth_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert!(is_jwt(synth_jwt));
        assert!(!is_jwt("not.a.jwt"));
        assert!(!is_jwt("eyJshort.a.b"));

        let synth_pem =
            "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END PRIVATE KEY-----";
        assert!(is_pem_material(synth_pem));
        assert!(is_pem_material("-----BEGIN CERTIFICATE-----\nMIIB..."));
        assert!(!is_pem_material("-----BEGIN NOT A SECRET-----"));
    }

    #[test]
    fn free_text_phi_heuristic_detects_embedded_phi_tokens_without_false_positives() {
        assert!(contains_free_text_phi_token(
            "Patient Alice Smith called regarding follow-up visit and billing question",
            true
        ));
        assert!(contains_free_text_phi_token(
            "Contact at 212-555-0199 or patient01@synthetic.invalid for lab results",
            true
        ));
        assert!(contains_free_text_phi_token(
            "Verified identity with SSN 900-16-0006 during intake",
            true
        ));
        assert!(contains_free_text_phi_token(
            "Referred by Dr. Jones for routine imaging next Tuesday",
            true
        ));
        assert!(!contains_free_text_phi_token(
            "Synthetic patient record #6 (non-production test data)",
            true
        ));
        assert!(!contains_free_text_phi_token(
            "Planted canary 1 for leak-scanner verification",
            true
        ));
    }

    #[test]
    fn date32_and_timestamp_year_conversion_is_exact() {
        assert_eq!(date32_year(0), 1970);
        assert_eq!(date32_year(-25_567), 1900);
        assert_eq!(date32_year(20_454), 2026);

        // 1970-01-01T00:00:00Z -> midnight
        assert_eq!(
            timestamp_year_and_is_midnight(0, TimeUnit::Microsecond),
            (1970, true)
        );
        // 1970-01-01T00:00:01Z -> not midnight
        assert_eq!(
            timestamp_year_and_is_midnight(1_000_000, TimeUnit::Microsecond),
            (1970, false)
        );
    }

    #[test]
    fn cell_prefix_truncation_and_null_row_cap_bound_work() {
        use std::sync::Arc;

        use arrow_schema::{Field, Schema};

        // Multi-byte UTF-8 boundary check: 'é' is 2 bytes; truncating inside it lands cleanly.
        let accented = "é".repeat(MAX_CELL_PROFILE_BYTES);
        let truncated = truncate_utf8_prefix(&accented, MAX_CELL_PROFILE_BYTES - 1);
        assert_eq!(truncated.len(), MAX_CELL_PROFILE_BYTES - 2);
        assert!(truncated.is_char_boundary(truncated.len()));

        // Oversized cell with PHI token past MAX_CELL_PROFILE_BYTES is bounded cleanly.
        let mut oversized = "a ".repeat(MAX_CELL_PROFILE_BYTES);
        oversized.push_str("900-16-0006");
        assert!(!contains_free_text_phi_token(&oversized, true));

        // Two-token phone still detected with zero heap allocations.
        assert!(contains_free_text_phi_token(
            "Please call (212) 555-0199 regarding billing.",
            true
        ));

        // Oversized all-NULL prefix followed by SSNs stops at max_sample_rows visited rows.
        let schema = Arc::new(Schema::new(vec![Field::new("col", DataType::Utf8, true)]));
        let mut rows: Vec<Option<&str>> = vec![None; 50];
        rows.extend(std::iter::repeat_n(Some("900-16-0006"), 10));
        let batch =
            RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(rows))]).expect("batch");
        let profile = profile_column("col", &[batch], 25, &ProfilerConfig::default());
        assert_eq!(profile.sample_size, 0);
        assert_eq!(profile.hits, Vec::new());
    }

    #[test]
    fn string_stats_counts_ascii_and_multibyte_utf8_chars_accurately() {
        let config = ProfilerConfig::default();
        let mut stats = StringStats::default();
        stats.observe("hello world", &config);
        stats.observe("café résumé", &config);
        stats.observe("患者記録123", &config);
        stats.observe("", &config);

        assert_eq!(stats.sample_size, 4);
        // "hello world" (11) + "café résumé" (11 chars, 14 bytes) + "患者記録123" (7 chars, 15 bytes) + "" (0)
        assert_eq!(stats.total_chars, 29);
        assert_eq!(stats.max_chars, 11);

        // Verify multi-byte UTF-8 char length (not byte length) drives free-text thresholds.
        let mut utf8_stats = StringStats::default();
        let utf8_note = "患者 Alice Smith éééééééééé"; // 25 chars, 39 bytes
        utf8_stats.observe(utf8_note, &config);
        assert_eq!(utf8_stats.max_chars, utf8_note.chars().count());
        assert!(utf8_note.len() > 30);
        assert!(utf8_stats.max_chars < 30);
        let tight_config = ProfilerConfig {
            free_text_min_avg_len: 30.0,
            free_text_min_max_len: 30,
            ..ProfilerConfig::default()
        };
        let hits = build_string_hits(&utf8_stats, &tight_config);
        assert!(
            hits.iter()
                .all(|h| h.profiler_id != "profiler.free_text_possible_phi"),
            "byte length must not falsely trigger free_text_possible_phi when char count is below threshold"
        );
    }

    #[test]
    fn luhn_card_validator_handles_boundary_lengths_and_separators() {
        // 13-digit minimum and 19-digit maximum (Luhn-valid synthetic test values)
        assert!(is_valid_luhn_card("4000000000006"));
        assert!(is_valid_luhn_card("4000000000000000006"));
        // 19 digits + 6 hyphens = 25 bytes (maximum raw length)
        assert!(is_valid_luhn_card("400-000-000-000-000-000-6"));
        // 13 digits + 12 hyphens = 25 bytes
        assert!(is_valid_luhn_card("4-0-0-0-0-0-0-0-0-0-0-0-6"));
        // Leading/trailing whitespace is trimmed
        assert!(is_valid_luhn_card("  4000000000006  "));

        // Boundary rejections
        assert!(!is_valid_luhn_card("400000000002")); // 12 digits
        assert!(!is_valid_luhn_card("40000000000000000002")); // 20 digits
        assert!(!is_valid_luhn_card("4-0-0-0-0-0-0-0-0-0-0-0-00")); // 26 bytes
        assert!(!is_valid_luhn_card("-4000000000006")); // leading separator
        assert!(!is_valid_luhn_card("4000000000006-")); // trailing separator
        assert!(!is_valid_luhn_card("4000--000000006")); // consecutive separators
        assert!(!is_valid_luhn_card("1111111111111")); // all identical (13 digits)
    }

    #[test]
    fn profile_int64_column_npi_bounds_and_parity() {
        use std::sync::Arc;

        use arrow_schema::{Field, Schema};

        let boundary_values = [
            -1_234_567_893_i64,
            0_i64,
            999_999_999_i64,
            1_000_000_000_i64,
            1_234_567_893_i64, // valid NPI
            1_245_319_599_i64, // valid NPI
            2_000_000_002_i64, // valid NPI
            2_999_999_999_i64,
            3_000_000_000_i64,
            i64::MAX,
            i64::MIN,
        ];
        for v in boundary_values {
            let expected =
                (1_000_000_000..=2_999_999_999).contains(&v) && is_valid_npi(&v.to_string());
            assert_eq!(is_valid_npi_i64(v), expected, "mismatch for i64 NPI {v}");
        }

        let schema = Arc::new(Schema::new(vec![Field::new("npi", DataType::Int64, true)]));
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(Int64Array::from(vec![
                Some(1_234_567_893),
                Some(1_245_319_599),
                Some(2_000_000_002),
                Some(999_999_999),
                Some(3_000_000_000),
                None,
            ]))],
        )
        .expect("batch");

        let profile = profile_column("npi", &[batch], 100, &ProfilerConfig::default());
        assert_eq!(profile.sample_size, 5);
        assert_eq!(profile.hits.len(), 1);
        assert_eq!(profile.hits[0].profiler_id, "profiler.npi");
        assert_eq!(profile.hits[0].matched_count, 3);
    }

    #[test]
    fn observe_preserves_synthetic_ssn_exclusion_and_whitespace_trimming_for_secrets() {
        let config = ProfilerConfig {
            detect_synthetic_ssns: false,
            min_secret_len: 8,
            min_secret_entropy: 2.0,
            ..ProfilerConfig::default()
        };

        let samples = [
            "900-12-3456",
            "  900-12-3456  ",
            "900123456",
            "  900123456  ",
            "  k9XmP2vL8qR4wN7zB3cF6hJ1  ",
            "  9f86d081884c7d659a2feaa0c55ad015a3bf4f1b  ",
            "  patient06@synthetic.invalid  ",
            "  (212) 555-0199  ",
            "  4111-1111-1111-1111  ",
            "  123-45-6789  ",
            "   ",
            "token with internal space k9XmP2vL8qR4wN7zB3cF6hJ1",
        ];

        for value in samples {
            let mut stats = StringStats::default();
            stats.observe(value, &config);
            let expected_secret = usize::from(is_high_entropy_secret(
                value,
                config.min_secret_len,
                config.min_secret_entropy,
            ));
            assert_eq!(
                stats.high_entropy_matches, expected_secret,
                "secret parity mismatch for {value:?}"
            );
        }

        // Synthetic SSNs are excluded from both profiler.ssn (detect_synthetic_ssns = false)
        // and profiler.high_entropy_secret.
        let mut ssn_stats = StringStats::default();
        ssn_stats.observe("900-16-0006", &config);
        ssn_stats.observe(" 900160006 ", &config);
        assert_eq!(ssn_stats.ssn_matches, 0);
        assert_eq!(ssn_stats.high_entropy_matches, 0);
    }

    fn reference_observe(stats: &mut StringStats, value: &str, config: &ProfilerConfig) {
        stats.sample_size += 1;
        let bounded = truncate_utf8_prefix(value, MAX_CELL_PROFILE_BYTES);
        let char_len = if bounded.is_ascii() {
            bounded.len()
        } else {
            bounded.chars().count()
        };
        stats.total_chars = stats.total_chars.saturating_add(char_len);
        if char_len > stats.max_chars {
            stats.max_chars = char_len;
        }

        let is_ssn = is_valid_ssn(bounded, config.detect_synthetic_ssns);
        if is_ssn {
            stats.ssn_matches += 1;
        }
        let is_luhn_card = is_valid_luhn_card(bounded);
        if is_luhn_card {
            stats.luhn_card_matches += 1;
        }
        if is_valid_npi(bounded) {
            stats.npi_matches += 1;
        }
        let is_email = is_valid_email(bounded);
        if is_email {
            stats.email_matches += 1;
        }
        let is_phone = is_valid_us_phone(bounded);
        if is_phone {
            stats.phone_matches += 1;
        }
        if is_valid_us_zip(bounded) {
            stats.zip_matches += 1;
            if bounded.trim().len() == 10 {
                stats.zip_plus4_matches += 1;
            }
        }
        if is_jwt(bounded) {
            stats.jwt_matches += 1;
        }
        if is_pem_material(bounded) {
            stats.pem_matches += 1;
        }
        if !(is_email || is_phone || is_ssn || is_luhn_card) {
            let trimmed = bounded.trim();
            if trimmed.len() >= config.min_secret_len
                && !trimmed.is_empty()
                && (config.detect_synthetic_ssns
                    || !matches!(trimmed.len(), 9 | 11)
                    || !is_synthetic_ssn(trimmed))
                && is_high_entropy_secret_body(trimmed, config.min_secret_entropy)
            {
                stats.high_entropy_matches += 1;
            }
        }
        if contains_free_text_phi_token(bounded, config.detect_synthetic_ssns) {
            stats.free_text_phi_matches += 1;
        }
    }

    fn reference_profile_string_column(
        column_name: &str,
        samples: &[RecordBatch],
        max_sample_rows: usize,
        config: &ProfilerConfig,
    ) -> ColumnProfile {
        let mut stats = StringStats::default();
        let mut visited_rows = 0_usize;

        'batches: for batch in samples {
            let Ok(col_idx) = batch.schema().index_of(column_name) else {
                continue;
            };
            let col = batch.column(col_idx).as_ref();
            if let Some(arr) = col.as_any().downcast_ref::<StringArray>() {
                for row_idx in 0..arr.len() {
                    if visited_rows >= max_sample_rows {
                        break 'batches;
                    }
                    visited_rows += 1;
                    if !arr.is_null(row_idx) {
                        reference_observe(&mut stats, arr.value(row_idx), config);
                    }
                }
            } else if let Some(arr) = col.as_any().downcast_ref::<LargeStringArray>() {
                for row_idx in 0..arr.len() {
                    if visited_rows >= max_sample_rows {
                        break 'batches;
                    }
                    visited_rows += 1;
                    if !arr.is_null(row_idx) {
                        reference_observe(&mut stats, arr.value(row_idx), config);
                    }
                }
            }
        }

        if stats.sample_size == 0 {
            return ColumnProfile::default();
        }
        ColumnProfile {
            sample_size: stats.sample_size,
            hits: build_string_hits(&stats, config),
        }
    }

    #[test]
    fn short_columns_skip_deferred_free_text_phi_pass_while_long_columns_run_it() {
        use arrow_schema::{Field, Schema};

        let config = ProfilerConfig::default();
        let schema = Arc::new(Schema::new(vec![
            Field::new("short_col", DataType::Utf8, true),
            Field::new("long_col", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                // Short values that contain PHI-like tokens, below free_text thresholds.
                Arc::new(StringArray::from(vec![
                    Some("Alice Smith"),
                    Some("Dr. Jones"),
                    Some("212-555-0199"),
                    None,
                ])),
                // Long values that exceed free_text thresholds.
                Arc::new(StringArray::from(vec![
                    Some("Patient Alice Smith reported headache and confirmed callback 212-555-0199 during synthetic intake."),
                    Some("Routine synthetic encounter note recorded with standard vitals and no complications observed."),
                    None,
                    Some("Follow-up note for synthetic test record with no direct identifiers included here."),
                ])),
            ],
        )
        .expect("batch");

        TEST_FREE_TEXT_PASS2_CALLS.with(|c| c.set(0));
        let short_opt = profile_column("short_col", std::slice::from_ref(&batch), 100, &config);
        let short_pass2_calls = TEST_FREE_TEXT_PASS2_CALLS.with(std::cell::Cell::get);
        assert_eq!(
            short_pass2_calls, 0,
            "short column must skip deferred free-text PHI pass"
        );
        let short_ref = reference_profile_string_column(
            "short_col",
            std::slice::from_ref(&batch),
            100,
            &config,
        );
        assert_eq!(short_opt.sample_size, short_ref.sample_size);
        assert_eq!(short_opt.hits, short_ref.hits);

        TEST_FREE_TEXT_PASS2_CALLS.with(|c| c.set(0));
        let long_opt = profile_column("long_col", std::slice::from_ref(&batch), 100, &config);
        let long_pass2_calls = TEST_FREE_TEXT_PASS2_CALLS.with(std::cell::Cell::get);
        assert_eq!(
            long_pass2_calls, 1,
            "long column must run deferred free-text PHI pass exactly once"
        );
        let long_ref =
            reference_profile_string_column("long_col", std::slice::from_ref(&batch), 100, &config);
        assert_eq!(long_opt.sample_size, long_ref.sample_size);
        assert_eq!(long_opt.hits, long_ref.hits);
        assert!(
            long_opt
                .hits
                .iter()
                .any(|h| h.profiler_id == "profiler.free_text_possible_phi")
        );
    }

    proptest::proptest! {
        #[test]
        fn prop_prefiltered_string_stats_and_deferred_pass2_match_reference(
            cells in proptest::collection::vec(
                proptest::option::of(proptest::prop_oneof![
                    proptest::strategy::Just("123-45-6789".to_owned()),
                    proptest::strategy::Just("  900-16-0006  ".to_owned()),
                    proptest::strategy::Just("900160006".to_owned()),
                    proptest::strategy::Just("00106".to_owned()),
                    proptest::strategy::Just("00108-0001".to_owned()),
                    proptest::strategy::Just("1234567893".to_owned()),
                    proptest::strategy::Just("4111-1111-1111-1111".to_owned()),
                    proptest::strategy::Just("(212) 555-0199".to_owned()),
                    proptest::strategy::Just("+1-212-555-0199".to_owned()),
                    proptest::strategy::Just("-212-555-0199".to_owned()),
                    proptest::strategy::Just("12345@synthetic.invalid".to_owned()),
                    proptest::strategy::Just("+tag@example.co".to_owned()),
                    proptest::strategy::Just("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".to_owned()),
                    proptest::strategy::Just("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B".to_owned()),
                    proptest::strategy::Just("-----BEGIN KEY-----".to_owned()),
                    proptest::strategy::Just("k9XmP2vL8qR4wN7zB3cF6hJ1".to_owned()),
                    proptest::strategy::Just("Patient Alice Smith called regarding follow-up visit and confirmed 212-555-0199.".to_owned()),
                    proptest::strategy::Just("患者記録 café résumé 12345".to_owned()),
                    proptest::strategy::Just("   ".to_owned()),
                    "[ -~]{0,120}",
                    ".{0,100}",
                ]),
                0..24
            ),
            detect_synthetic_ssns in proptest::bool::ANY,
            min_secret_len in 1_usize..24,
            free_text_min_avg_len in 0.0_f64..60.0,
            free_text_min_max_len in 0_usize..100,
            max_sample_rows in 1_usize..30,
        ) {
            use arrow_schema::{Field, Schema};

            let config = ProfilerConfig {
                detect_synthetic_ssns,
                min_secret_len,
                free_text_min_avg_len,
                free_text_min_max_len,
                ..ProfilerConfig::default()
            };

            // Verify per-cell StringStats counts (excluding deferred free_text_phi_matches).
            let mut opt_stats = StringStats::default();
            let mut ref_stats = StringStats::default();
            for cell in cells.iter().flatten() {
                opt_stats.observe(cell, &config);
                reference_observe(&mut ref_stats, cell, &config);
            }
            proptest::prop_assert_eq!(opt_stats.sample_size, ref_stats.sample_size);
            proptest::prop_assert_eq!(opt_stats.total_chars, ref_stats.total_chars);
            proptest::prop_assert_eq!(opt_stats.max_chars, ref_stats.max_chars);
            proptest::prop_assert_eq!(opt_stats.ssn_matches, ref_stats.ssn_matches);
            proptest::prop_assert_eq!(opt_stats.luhn_card_matches, ref_stats.luhn_card_matches);
            proptest::prop_assert_eq!(opt_stats.npi_matches, ref_stats.npi_matches);
            proptest::prop_assert_eq!(opt_stats.email_matches, ref_stats.email_matches);
            proptest::prop_assert_eq!(opt_stats.phone_matches, ref_stats.phone_matches);
            proptest::prop_assert_eq!(opt_stats.zip_matches, ref_stats.zip_matches);
            proptest::prop_assert_eq!(opt_stats.zip_plus4_matches, ref_stats.zip_plus4_matches);
            proptest::prop_assert_eq!(opt_stats.jwt_matches, ref_stats.jwt_matches);
            proptest::prop_assert_eq!(opt_stats.pem_matches, ref_stats.pem_matches);
            proptest::prop_assert_eq!(opt_stats.high_entropy_matches, ref_stats.high_entropy_matches);

            // Verify end-to-end ColumnProfile parity across split RecordBatches (including Pass 2).
            let schema = Arc::new(Schema::new(vec![Field::new("c", DataType::Utf8, true)]));
            let split = cells.len() / 2;
            let b1 = RecordBatch::try_new(
                Arc::clone(&schema),
                vec![Arc::new(StringArray::from(cells[..split].to_vec()))],
            ).expect("batch1");
            let b2 = RecordBatch::try_new(
                schema,
                vec![Arc::new(StringArray::from(cells[split..].to_vec()))],
            ).expect("batch2");
            let batches = [b1, b2];

            let opt_profile = profile_column("c", &batches, max_sample_rows, &config);
            let ref_profile = reference_profile_string_column("c", &batches, max_sample_rows, &config);
            proptest::prop_assert_eq!(opt_profile.sample_size, ref_profile.sample_size);
            proptest::prop_assert_eq!(opt_profile.hits, ref_profile.hits);
        }
    }
}
