//! Canonical governance policy model with serde serialization.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use unbak_core::TableId;
use unbak_types::LogicalType;

use crate::error::{PolicyError, Result};
use crate::predicate::RowPredicate;

/// Approved sensitivity classification assigned to a column (plan §3.2).
///
/// Re-exported from [`unbak_core::ClassificationLabel`] so `unbak-classify`, `unbak-policy`, and
/// `unbak-server` share a single 7-variant taxonomy.
pub use unbak_core::ClassificationLabel;

/// Target environment tag controlling lower-environment de-identification enforcement (ADR 0006).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentTag {
    /// Production analytics target (`prod-analytics`).
    #[serde(rename = "prod-analytics")]
    ProdAnalytics,
    /// Non-production / lower environment (`lower-env`): forbids `keep` on `phi.direct`, `secret`,
    /// and `free_text_possible_phi`.
    #[serde(rename = "lower-env")]
    LowerEnv,
}

impl fmt::Display for EnvironmentTag {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ProdAnalytics => f.write_str("prod-analytics"),
            Self::LowerEnv => f.write_str("lower-env"),
        }
    }
}

/// First-class entity type for domain-separated tokenization, consistent fakes, and date shifting.
///
/// Built-in types are [`EntityType::Patient`] and [`EntityType::Member`]; additional entity types
/// can be declared via [`EntityType::Custom`].
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EntityType {
    /// Clinical patient entity (`"patient"`).
    Patient,
    /// Health-plan / payer member entity (`"member"`).
    Member,
    /// Extensible custom entity identifier.
    Custom(String),
}

impl EntityType {
    /// Construct and validate a custom [`EntityType`].
    ///
    /// # Errors
    /// Returns [`PolicyError::InvalidEntityType`] if `name` is empty or contains `|` or `\0`.
    pub fn custom(name: impl Into<String>) -> Result<Self> {
        let name = name.into();
        let entity = match name.as_str() {
            "patient" => Self::Patient,
            "member" => Self::Member,
            _ => Self::Custom(name),
        };
        entity.validate()?;
        Ok(entity)
    }

    /// Validate that custom entity names are non-empty and free of domain-separation delimiters.
    ///
    /// # Errors
    /// Returns [`PolicyError::InvalidEntityType`] on invalid names.
    pub fn validate(&self) -> Result<()> {
        if let Self::Custom(name) = self {
            if name.trim().is_empty() {
                return Err(PolicyError::InvalidEntityType {
                    reason: "custom entity type name must be non-empty",
                });
            }
            if name.contains('|') || name.contains('\0') {
                return Err(PolicyError::InvalidEntityType {
                    reason: "custom entity type name must not contain `|` or NUL",
                });
            }
        }
        Ok(())
    }

    /// Canonical domain-separation tag used in HMAC inputs (`"patient"`, `"member"`, or custom).
    #[must_use]
    pub fn domain_tag(&self) -> &str {
        match self {
            Self::Patient => "patient",
            Self::Member => "member",
            Self::Custom(name) => name.as_str(),
        }
    }
}

impl fmt::Display for EntityType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.domain_tag())
    }
}

impl Serialize for EntityType {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(self.domain_tag())
    }
}

impl<'de> Deserialize<'de> for EntityType {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Self::custom(s).map_err(serde::de::Error::custom)
    }
}

/// Lifecycle state of a policy version (plan §3.1, §3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyState {
    /// Editable draft; cannot be executed directly.
    Draft,
    /// Submitted for four-eyes review.
    InReview,
    /// Immutable approved policy version allowed for pipeline execution.
    Approved,
    /// Superseded or retired version.
    Retired,
}

impl fmt::Display for PolicyState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Draft => f.write_str("draft"),
            Self::InReview => f.write_str("in_review"),
            Self::Approved => f.write_str("approved"),
            Self::Retired => f.write_str("retired"),
        }
    }
}

/// Maximum length in bytes/characters for a [`ColumnRule::Fake`] `link_group` identifier.
pub const MAX_LINK_GROUP_LEN: usize = 64;

/// Validate and normalize a [`ColumnRule::Fake`] `link_group` name.
///
/// Link group names must contain only trimmed ASCII alphanumeric, underscore (`_`), or hyphen
/// (`-`) characters, with length between 1 and [`MAX_LINK_GROUP_LEN`] characters.
///
/// # Errors
/// Returns a static error reason string when the trimmed group name is empty, exceeds
/// [`MAX_LINK_GROUP_LEN`], or contains disallowed characters.
pub fn validate_link_group(raw: &str) -> std::result::Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("`fake` link_group must be non-empty");
    }
    if trimmed.len() > MAX_LINK_GROUP_LEN {
        return Err("`fake` link_group must be at most 64 characters");
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(
            "`fake` link_group must contain only ASCII alphanumeric, underscore, or hyphen characters",
        );
    }
    Ok(trimmed.to_owned())
}

/// Default grid cell size in kilometers for [`ColumnRule::Geo`] (4.9 x 4.9 km global grid).
pub const DEFAULT_GEO_GRID_SIZE_KM: f64 = 4.9;

/// Minimum allowed grid cell size in kilometers for [`ColumnRule::Geo`].
pub const MIN_GEO_GRID_SIZE_KM: f64 = 0.01;

/// Maximum allowed grid cell size in kilometers for [`ColumnRule::Geo`].
pub const MAX_GEO_GRID_SIZE_KM: f64 = 1_000.0;

/// Default minimum observed non-null coordinate pairs per cell for [`ColumnRule::Geo`].
pub const DEFAULT_GEO_MIN_CELL_COUNT: usize = 15;

/// Minimum required `min_cell_count` for [`ColumnRule::Geo`] on `phi.direct` and
/// `free_text_possible_phi` columns in `lower-env`.
pub const MIN_LOWER_ENV_GEO_CELL_COUNT: usize = 15;

/// Hard upper bound for `min_cell_count` on [`ColumnRule::Geo`].
pub const MAX_GEO_MIN_CELL_COUNT: usize = 100_000;

/// Coordinate axis role for a paired [`ColumnRule::Geo`] column.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GeoRole {
    /// Latitude coordinate in degrees `[-90.0, 90.0]`.
    Latitude,
    /// Longitude coordinate in degrees `[-180.0, 180.0]`.
    Longitude,
}

impl GeoRole {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Latitude => "latitude",
            Self::Longitude => "longitude",
        }
    }
}

/// Validate and normalize a [`ColumnRule::Geo`] `geo_group` identifier.
///
/// # Errors
/// Returns a static error reason if the trimmed name is empty, longer than
/// [`MAX_LINK_GROUP_LEN`], or contains disallowed characters.
pub fn validate_geo_group(raw: &str) -> std::result::Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("`geo` geo_group must be non-empty");
    }
    if trimmed.len() > MAX_LINK_GROUP_LEN {
        return Err("`geo` geo_group must be at most 64 characters");
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(
            "`geo` geo_group must contain only ASCII alphanumeric, underscore, or hyphen characters",
        );
    }
    Ok(trimmed.to_owned())
}

/// Returns `true` when a [`ColumnRule::Geo`] configuration meets `lower-env` density guardrails
/// for `phi.direct` / `free_text_possible_phi` columns (`min_cell_count >= 15`).
#[must_use]
pub const fn is_lower_env_geo_allowed(min_cell_count: usize) -> bool {
    min_cell_count >= MIN_LOWER_ENV_GEO_CELL_COUNT
}

fn default_geo_grid_size_km() -> FiniteF64 {
    FiniteF64(DEFAULT_GEO_GRID_SIZE_KM)
}

const fn default_geo_min_cell_count() -> usize {
    DEFAULT_GEO_MIN_CELL_COUNT
}

/// Default RFC 2606 domain used by [`FakeKind::Email`] and [`FakeKind::UniqueEmail`] when
/// `email_domain` is omitted.
pub const DEFAULT_FAKE_EMAIL_DOMAIN: &str = "synthetic.invalid";

/// Maximum length in bytes/characters for a [`ColumnRule::Fake`] `email_domain` hostname.
pub const MAX_EMAIL_DOMAIN_LEN: usize = 253;

/// Validate and normalize a [`ColumnRule::Fake`] `email_domain` DNS hostname.
///
/// Domain names are trimmed and lowercased to ASCII, must be between 1 and
/// [`MAX_EMAIL_DOMAIN_LEN`] characters, must contain at least two dot-separated non-empty labels
/// (each 1..=63 ASCII `[a-z0-9-]` characters without leading or trailing hyphens), and must end
/// with an alphabetic TLD label of at least 2 characters.
///
/// # Errors
/// Returns a static error reason string when the hostname is empty, exceeds
/// [`MAX_EMAIL_DOMAIN_LEN`], contains disallowed characters (such as spaces or `@`), or has
/// invalid DNS labels.
pub fn validate_email_domain(raw: &str) -> std::result::Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("`fake` email_domain must be non-empty");
    }
    if trimmed.len() > MAX_EMAIL_DOMAIN_LEN {
        return Err("`fake` email_domain must be at most 253 characters");
    }
    if !trimmed.is_ascii() {
        return Err("`fake` email_domain must be a valid ASCII DNS hostname");
    }
    let normalized = trimmed.to_ascii_lowercase();
    let mut label_count = 0_usize;
    let mut last_label = "";
    for label in normalized.split('.') {
        if label.is_empty() {
            return Err("`fake` email_domain must not contain empty labels");
        }
        if label.len() > 63 {
            return Err("`fake` email_domain labels must be at most 63 characters");
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err("`fake` email_domain labels must not start or end with a hyphen");
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(
                "`fake` email_domain must contain only ASCII letters, digits, hyphens, and dots",
            );
        }
        label_count += 1;
        last_label = label;
    }
    if label_count < 2
        || last_label.len() < 2
        || !last_label.bytes().all(|b| b.is_ascii_lowercase())
    {
        return Err(
            "`fake` email_domain must be a valid DNS hostname with a top-level domain (e.g. `qa.example.test`)",
        );
    }
    Ok(normalized)
}

/// Default number of bounded histogram bins per partition and stage during
/// [`ColumnRule::EventTimestamps`] Pass 1 profiling.
pub const DEFAULT_EVENT_TIMESTAMP_BINS: usize = 64;

/// Validate and normalize an [`ColumnRule::EventTimestamps`] `sequence_group` name.
///
/// # Errors
/// Returns a static error reason if the trimmed name is empty, longer than
/// [`MAX_LINK_GROUP_LEN`], or contains disallowed characters.
pub fn validate_sequence_group(raw: &str) -> std::result::Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("`event_timestamps` sequence_group must be non-empty");
    }
    if trimmed.len() > MAX_LINK_GROUP_LEN {
        return Err("`event_timestamps` sequence_group must be at most 64 characters");
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(
            "`event_timestamps` sequence_group must contain only ASCII alphanumeric, underscore, or hyphen characters",
        );
    }
    Ok(trimmed.to_owned())
}

/// Default maximum distinct category values tracked during [`ColumnRule::Categorical`] profiling.
pub const DEFAULT_MAX_CATEGORICAL_DISTINCT: usize = 10_000;

/// Hard upper bound for `max_categories` on [`ColumnRule::Categorical`].
pub const MAX_CATEGORICAL_DISTINCT_LIMIT: usize = 100_000;

/// Default maximum distinct partition tuples tracked during partitioned [`ColumnRule::Categorical`]
/// and [`ColumnRule::Continuous`] profiling.
pub const DEFAULT_MAX_CATEGORICAL_PARTITIONS: usize = 1_024;

/// Hard upper bound for `max_partitions` on [`ColumnRule::Categorical`] and
/// [`ColumnRule::Continuous`].
pub const MAX_CATEGORICAL_PARTITIONS_LIMIT: usize = 10_000;

/// Default Differential Privacy budget (`epsilon`) for [`ColumnRule::Continuous`] when DP is enabled.
pub const DEFAULT_CONTINUOUS_EPSILON: f64 = 1.0;

/// Minimum allowed Differential Privacy budget (`epsilon`) for [`ColumnRule::Continuous`].
pub const MIN_CONTINUOUS_EPSILON: f64 = 0.1;

/// Maximum allowed Differential Privacy budget (`epsilon`) for [`ColumnRule::Continuous`].
pub const MAX_CONTINUOUS_EPSILON: f64 = 10.0;

/// Maximum allowed Differential Privacy budget (`epsilon`) for [`ColumnRule::Continuous`] on
/// `phi.direct` / `free_text_possible_phi` columns in `lower-env`.
pub const MAX_LOWER_ENV_CONTINUOUS_EPSILON: f64 = 2.0;

/// Default minimum partition row count for [`ColumnRule::Continuous`] when Differential Privacy is enabled.
pub const DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE: usize = 25;

/// Minimum allowed `min_partition_size` for [`ColumnRule::Continuous`] when DP is enabled.
pub const MIN_CONTINUOUS_PARTITION_SIZE: usize = 2;

/// Maximum allowed `min_partition_size` for [`ColumnRule::Continuous`] when DP is enabled.
pub const MAX_CONTINUOUS_PARTITION_SIZE: usize = 10_000;

/// Minimum required `min_partition_size` for [`ColumnRule::Continuous`] on
/// `phi.direct` / `free_text_possible_phi` columns in `lower-env`.
pub const MIN_LOWER_ENV_CONTINUOUS_PARTITION_SIZE: usize = 25;

/// Default differential privacy budget (`epsilon`) for [`ColumnRule::Categorical`].
pub const DEFAULT_CATEGORICAL_DP_EPSILON: f64 = 1.0;

/// Minimum allowed differential privacy budget (`epsilon`) for [`ColumnRule::Categorical`].
pub const MIN_CATEGORICAL_DP_EPSILON: f64 = 0.1;

/// Maximum allowed differential privacy budget (`epsilon`) for [`ColumnRule::Categorical`].
pub const MAX_CATEGORICAL_DP_EPSILON: f64 = 10.0;

/// Maximum `dp_epsilon` permitted on `phi.direct` / `free_text_possible_phi` columns in `lower-env`.
pub const MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON: f64 = 2.0;

/// Default minimum observed category count before suppression for differentially private
/// [`ColumnRule::Categorical`].
pub const DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT: usize = 15;

/// Minimum allowed `dp_min_category_count` for [`ColumnRule::Categorical`].
pub const MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT: usize = 2;

/// Maximum allowed `dp_min_category_count` for [`ColumnRule::Categorical`].
pub const MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT: usize = 10_000;

/// Minimum `dp_min_category_count` required on `phi.direct` / `free_text_possible_phi` columns in `lower-env`.
pub const MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT: usize = 15;

/// Maximum number of custom category entries allowed in [`ColumnRule::CustomCategorical`].
pub const MAX_CUSTOM_CATEGORIES: usize = 1_024;

/// A single allowed value with an optional positive integer weight for
/// [`ColumnRule::CustomCategorical`].
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CustomCategoryValue {
    /// Synthetic category value to emit.
    pub value: String,
    /// Optional positive integer sampling weight (defaults to `1` when omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<u32>,
}

/// Validate `values` for [`ColumnRule::CustomCategorical`].
///
/// Ensures the list is non-empty, contains at most [`MAX_CUSTOM_CATEGORIES`] entries, has no zero
/// weights, and has a total weight that fits in `u64`.
///
/// # Errors
/// Returns an actionable validation error string when any constraint is violated.
pub fn validate_custom_categories(
    values: &[CustomCategoryValue],
) -> std::result::Result<u64, String> {
    if values.is_empty() {
        return Err("`custom_categorical` requires at least one category value".to_owned());
    }
    if values.len() > MAX_CUSTOM_CATEGORIES {
        return Err(format!(
            "`custom_categorical` exceeds maximum of {MAX_CUSTOM_CATEGORIES} values (got {})",
            values.len()
        ));
    }
    let mut total_weight: u64 = 0;
    for (idx, entry) in values.iter().enumerate() {
        if entry.value.is_empty() {
            return Err(format!(
                "`custom_categorical` values[{idx}] must be non-empty"
            ));
        }
        let w = match entry.weight {
            Some(0) => {
                return Err(format!(
                    "`custom_categorical` values[{idx}] weight must be >= 1 (got 0)"
                ));
            }
            Some(w) => u64::from(w),
            None => 1,
        };
        total_weight = total_weight.checked_add(w).ok_or_else(|| {
            "`custom_categorical` total weight overflows 64-bit integer".to_owned()
        })?;
    }
    Ok(total_weight)
}

/// Validate optional `max_categories` bound for [`ColumnRule::Categorical`].
///
/// # Errors
/// Returns an actionable validation error string when `max_categories` is `0` or exceeds
/// [`MAX_CATEGORICAL_DISTINCT_LIMIT`].
pub fn validate_max_categories(
    max_categories: Option<usize>,
) -> std::result::Result<usize, String> {
    let limit = max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT);
    if limit == 0 {
        return Err("`categorical` max_categories must be >= 1 (got 0)".to_owned());
    }
    if limit > MAX_CATEGORICAL_DISTINCT_LIMIT {
        return Err(format!(
            "`categorical` max_categories must be <= {MAX_CATEGORICAL_DISTINCT_LIMIT} (got {limit})"
        ));
    }
    Ok(limit)
}

/// Validate optional `max_partitions` bound for [`ColumnRule::Categorical`] or
/// [`ColumnRule::Continuous`].
///
/// # Errors
/// Returns an actionable validation error string when `max_partitions` is `0` or exceeds
/// [`MAX_CATEGORICAL_PARTITIONS_LIMIT`].
pub fn validate_max_partitions(
    max_partitions: Option<usize>,
) -> std::result::Result<usize, String> {
    let limit = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
    if limit == 0 {
        return Err("max_partitions must be >= 1 (got 0)".to_owned());
    }
    if limit > MAX_CATEGORICAL_PARTITIONS_LIMIT {
        return Err(format!(
            "max_partitions must be <= {MAX_CATEGORICAL_PARTITIONS_LIMIT} (got {limit})"
        ));
    }
    Ok(limit)
}

/// Validate optional `epsilon`, `min_partition_size`, and explicit `[min, max]` clip bounds for
/// [`ColumnRule::Continuous`].
///
/// # Errors
/// Returns an actionable validation error string when:
/// - `differential_privacy` is `false` and `epsilon` or `min_partition_size` is set,
/// - `differential_privacy` is `true` and `min` or `max` clip bounds are missing, non-finite,
///   `min >= max`, or `(max - min)^2` overflows finite `f64`,
/// - `epsilon` is non-finite or outside `[MIN_CONTINUOUS_EPSILON, MAX_CONTINUOUS_EPSILON]`, or
/// - `min_partition_size` is outside `[MIN_CONTINUOUS_PARTITION_SIZE, MAX_CONTINUOUS_PARTITION_SIZE]`.
pub fn validate_continuous_dp_params(
    differential_privacy: bool,
    epsilon: Option<f64>,
    min_partition_size: Option<usize>,
    min: Option<f64>,
    max: Option<f64>,
) -> std::result::Result<(), String> {
    if !differential_privacy {
        if epsilon.is_some() {
            return Err(
                "`continuous` `epsilon` can only be set when `differential_privacy` is `true`"
                    .to_owned(),
            );
        }
        if min_partition_size.is_some() {
            return Err(
                "`continuous` `min_partition_size` can only be set when `differential_privacy` is `true`"
                    .to_owned(),
            );
        }
        return Ok(());
    }
    let (Some(lo), Some(hi)) = (min, max) else {
        return Err(
            "`continuous` with `differential_privacy: true` requires explicit finite `min` and `max` clip bounds"
                .to_owned(),
        );
    };
    if !lo.is_finite() || !hi.is_finite() || lo >= hi {
        return Err(format!(
            "`continuous` with `differential_privacy: true` requires finite `min < max`, got min={lo} and max={hi}"
        ));
    }
    let span = hi - lo;
    if !span.is_finite() || !(span * span).is_finite() {
        return Err(
            "`continuous` clip bound span `(max - min)` overflows finite DP sensitivity".to_owned(),
        );
    }
    let eps = epsilon.unwrap_or(DEFAULT_CONTINUOUS_EPSILON);
    if !eps.is_finite() || !(MIN_CONTINUOUS_EPSILON..=MAX_CONTINUOUS_EPSILON).contains(&eps) {
        return Err(format!(
            "`continuous` `epsilon` must be finite and in [{MIN_CONTINUOUS_EPSILON}, {MAX_CONTINUOUS_EPSILON}] (got {eps})"
        ));
    }
    let min_part = min_partition_size.unwrap_or(DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE);
    if !(MIN_CONTINUOUS_PARTITION_SIZE..=MAX_CONTINUOUS_PARTITION_SIZE).contains(&min_part) {
        return Err(format!(
            "`continuous` `min_partition_size` must be in [{MIN_CONTINUOUS_PARTITION_SIZE}, {MAX_CONTINUOUS_PARTITION_SIZE}] (got {min_part})"
        ));
    }
    Ok(())
}

/// Return `true` when a [`ColumnRule::Continuous`] configuration satisfies the `lower-env`
/// Differential Privacy guardrails for `phi.direct` / `free_text_possible_phi` columns
/// (`differential_privacy == true`, `epsilon <= MAX_LOWER_ENV_CONTINUOUS_EPSILON`, and
/// `min_partition_size >= MIN_LOWER_ENV_CONTINUOUS_PARTITION_SIZE`).
#[must_use]
pub fn is_lower_env_continuous_dp_allowed(
    differential_privacy: bool,
    epsilon: Option<f64>,
    min_partition_size: Option<usize>,
) -> bool {
    if !differential_privacy {
        return false;
    }
    let eps = epsilon.unwrap_or(DEFAULT_CONTINUOUS_EPSILON);
    let min_part = min_partition_size.unwrap_or(DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE);
    eps.is_finite()
        && (MIN_CONTINUOUS_EPSILON..=MAX_LOWER_ENV_CONTINUOUS_EPSILON).contains(&eps)
        && (MIN_LOWER_ENV_CONTINUOUS_PARTITION_SIZE..=MAX_CONTINUOUS_PARTITION_SIZE)
            .contains(&min_part)
}

/// Validate differential privacy parameters for [`ColumnRule::Categorical`].
///
/// Rejects `dp_epsilon` or `dp_min_category_count` when `differential_privacy` is `false`, and
/// enforces allowed ranges (`0.1..=10.0` for `dp_epsilon`, `2..=10_000` for
/// `dp_min_category_count`) when `differential_privacy` is `true`.
///
/// # Errors
/// Returns an actionable validation error string when any constraint is violated.
pub fn validate_categorical_dp(
    differential_privacy: bool,
    dp_epsilon: Option<FiniteF64>,
    dp_min_category_count: Option<usize>,
) -> std::result::Result<(f64, usize), String> {
    if !differential_privacy {
        if dp_epsilon.is_some() {
            return Err(
                "`categorical` `dp_epsilon` requires `differential_privacy: true`".to_owned(),
            );
        }
        if dp_min_category_count.is_some() {
            return Err(
                "`categorical` `dp_min_category_count` requires `differential_privacy: true`"
                    .to_owned(),
            );
        }
        return Ok((
            DEFAULT_CATEGORICAL_DP_EPSILON,
            DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
        ));
    }
    let epsilon = dp_epsilon.map_or(DEFAULT_CATEGORICAL_DP_EPSILON, FiniteF64::get);
    if !(MIN_CATEGORICAL_DP_EPSILON..=MAX_CATEGORICAL_DP_EPSILON).contains(&epsilon) {
        return Err(format!(
            "`categorical` `dp_epsilon` must be between {MIN_CATEGORICAL_DP_EPSILON} and {MAX_CATEGORICAL_DP_EPSILON} (got {epsilon})"
        ));
    }
    let min_count = dp_min_category_count.unwrap_or(DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT);
    if !(MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT..=MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT)
        .contains(&min_count)
    {
        return Err(format!(
            "`categorical` `dp_min_category_count` must be between {MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT} and {MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT} (got {min_count})"
        ));
    }
    Ok((epsilon, min_count))
}

/// Returns `true` when a [`ColumnRule::Categorical`] rule's differential privacy settings satisfy
/// `lower-env` guardrails for `phi.direct` and `free_text_possible_phi` columns
/// (`differential_privacy: true`, `dp_min_category_count >= 15`, `dp_epsilon <= 2.0`).
#[must_use]
pub fn is_categorical_dp_lower_env_safe(
    differential_privacy: bool,
    dp_epsilon: Option<FiniteF64>,
    dp_min_category_count: Option<usize>,
) -> bool {
    if !differential_privacy {
        return false;
    }
    let epsilon = dp_epsilon.map_or(DEFAULT_CATEGORICAL_DP_EPSILON, FiniteF64::get);
    let min_count = dp_min_category_count.unwrap_or(DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT);
    (MIN_CATEGORICAL_DP_EPSILON..=MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON).contains(&epsilon)
        && (MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT..=MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT)
            .contains(&min_count)
}

/// Synthetic data category produced by [`ColumnRule::Fake`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FakeKind {
    /// Synthetic given name.
    FirstName,
    /// Synthetic family name.
    LastName,
    /// Synthetic full name (`"{first} {last}"`).
    FullName,
    /// Synthetic RFC 2606 `@synthetic.invalid` (or custom-domain) email address.
    Email,
    /// Synthetic deterministic RFC 4122 v4 UUID email address (`{uuid}@{domain}`) safe for
    /// `UNIQUE` constraints.
    UniqueEmail,
    /// Synthetic NANP 555-01xx phone number.
    Phone,
    /// Synthetic street address.
    Address,
    /// Synthetic medical record number (`SYN-MRN-...`).
    Mrn,
    /// Synthetic city name.
    City,
    /// Synthetic organization/company name.
    Company,
    /// Synthetic non-issued SSA Social Security Number (`9xx-xx-xxxx`).
    Ssn,
    /// Synthetic Luhn-valid 16-digit test credit card number (`400000...`).
    CreditCard,
    /// Synthetic RFC 5737 documentation IPv4 address.
    IpAddress,
    /// Synthetic RFC 2606 `.example` HTTPS URL.
    Url,
    /// Synthetic RFC 2606 `.example` hostname.
    Hostname,
    /// Synthetic locally administered unicast MAC-48 address (`xx:xx:xx:xx:xx:xx`).
    MacAddress,
    /// Synthetic RFC 4122 version 4 UUID string.
    Uuid,
    /// Synthetic 2-letter US state postal abbreviation.
    State,
    /// Synthetic 5-digit US ZIP code.
    Zip,
    /// Synthetic ISO 3166-1 country name.
    Country,
    /// Synthetic ISO 13616 International Bank Account Number (IBAN) with valid mod-97 check digits.
    Iban,
    /// Synthetic Luhn-valid 9-digit Canadian Social Insurance Number (`NNN-NNN-NNN`).
    Sin,
}

impl FakeKind {
    /// Returns `true` when this [`FakeKind`] accepts an optional `email_domain` override.
    #[must_use]
    pub const fn supports_email_domain(self) -> bool {
        matches!(self, Self::Email | Self::UniqueEmail)
    }
}

/// Generalization strategy for [`ColumnRule::Generalize`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GeneralizeMode {
    /// HIPAA Safe Harbor ZIP→3 digits with the 17 low-population ZIP3 prefixes mapped to `"000"`.
    Zip3SafeHarbor,
    /// Truncate date/timestamp values to January 1st of the same year (`YYYY-01-01`).
    YearOnly,
    /// Truncate date/timestamp values to the first day of the same month (`YYYY-MM-01`).
    MonthOnly,
    /// Truncate date/timestamp values to midnight of the same day (`YYYY-MM-DD`).
    DayOnly,
    /// Truncate timestamp values to the start of the same hour (`YYYY-MM-DD HH:00:00`).
    HourOnly,
    /// Truncate timestamp values to the start of the same minute (`YYYY-MM-DD HH:MM:00`).
    MinuteOnly,
    /// Truncate timestamp values to the start of the same second (`YYYY-MM-DD HH:MM:SS`).
    SecondOnly,
    /// Floor-bucket integer or floating-point values to multiples of the positive bucket width.
    Bucket(i64),
}

/// Perturbation mode for [`ColumnRule::Noise`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoiseMode {
    /// Add a uniform offset in `[-scale, +scale]` to each numeric value.
    #[default]
    Additive,
    /// Multiply each numeric value by `1.0 + u` where `u` is uniform in `[-scale, +scale]`.
    Multiplicative,
}

impl NoiseMode {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Additive => "additive",
            Self::Multiplicative => "multiplicative",
        }
    }
}

/// Finite, canonicalized IEEE 754 `f64` supporting deterministic `Eq`, `Ord`, `Hash`, and JSON
/// number serialization (`-0.0` is normalized to `+0.0`; `NaN` and infinities are rejected).
#[derive(Debug, Clone, Copy)]
pub struct FiniteF64(f64);

impl FiniteF64 {
    /// Construct a [`FiniteF64`] if `value` is finite (`-0.0` is canonicalized to `+0.0`).
    #[must_use]
    pub const fn new(value: f64) -> Option<Self> {
        if !value.is_finite() {
            return None;
        }
        Some(Self(if value == 0.0 { 0.0 } else { value }))
    }

    /// Return the underlying finite `f64` value.
    #[must_use]
    pub const fn get(self) -> f64 {
        self.0
    }
}

impl PartialEq for FiniteF64 {
    fn eq(&self, other: &Self) -> bool {
        self.0.to_bits() == other.0.to_bits()
    }
}

impl Eq for FiniteF64 {}

impl std::hash::Hash for FiniteF64 {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.0.to_bits().hash(state);
    }
}

impl PartialOrd for FiniteF64 {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for FiniteF64 {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.total_cmp(&other.0)
    }
}

impl fmt::Display for FiniteF64 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl Serialize for FiniteF64 {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_f64(self.0)
    }
}

impl<'de> Deserialize<'de> for FiniteF64 {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        let v = f64::deserialize(deserializer)?;
        Self::new(v)
            .ok_or_else(|| serde::de::Error::custom("expected finite floating-point number"))
    }
}

/// Fallback behavior when a row's JSON or XML payload fails to parse during
/// [`ColumnRule::JsonMask`] or [`ColumnRule::XmlMask`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParseErrorFallback {
    /// Emit SQL `NULL` for the malformed row (default; safe for `lower-env`).
    #[default]
    Null,
    /// Emit a fully redacted string for the malformed row (forbidden on `secret` in `lower-env`).
    Redact,
    /// Fail the pipeline run with a value-free parse error.
    FailRun,
    /// Pass the unmasked raw payload through unchanged (forbidden on `phi.direct`,
    /// `free_text_possible_phi`, and `secret` in `lower-env`).
    Keep,
}

impl ParseErrorFallback {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Redact => "redact",
            Self::FailRun => "fail_run",
            Self::Keep => "keep",
        }
    }
}

/// Fallback behavior when no regex pattern matches a non-null row during [`ColumnRule::RegexMask`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoMatchFallback {
    /// Emit SQL `NULL` for the unmatched row (default; safe for `lower-env`).
    #[default]
    Null,
    /// Emit a fully redacted string for the unmatched row (forbidden on `secret` in `lower-env`).
    Redact,
    /// Fail the pipeline run with a value-free no-match error.
    FailRun,
    /// Pass the unmasked raw value through unchanged (forbidden on `phi.direct`,
    /// `free_text_possible_phi`, and `secret` in `lower-env`).
    Keep,
}

impl NoMatchFallback {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Redact => "redact",
            Self::FailRun => "fail_run",
            Self::Keep => "keep",
        }
    }
}

/// A single ordered regex rule inside [`ColumnRule::RegexMask`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegexMaskRule {
    /// Regular expression pattern compiled with the linear-time Rust `regex` engine.
    /// Must contain at least one top-level unnamed capture group.
    pub pattern: String,
    /// Ordered leaf transformation rules — one per top-level unnamed capture group in `pattern`.
    /// Nested [`ColumnRule::RegexMask`], [`ColumnRule::JsonMask`], and [`ColumnRule::XmlMask`]
    /// rules are forbidden.
    pub group_rules: Vec<ColumnRule>,
}

const fn default_true() -> bool {
    true
}

const fn default_csv_delimiter() -> char {
    ','
}

#[expect(
    clippy::unnecessary_wraps,
    reason = "serde default function for Option<char> field"
)]
const fn default_csv_quote_char() -> Option<char> {
    Some('"')
}

/// Maximum number of ordered zero-based field index sub-rules permitted in [`ColumnRule::CsvMask`].
pub const MAX_CSV_INDEX_RULES: usize = 64;

/// Exclusive upper bound on zero-based field index targeted by [`CsvIndexMaskRule`].
pub const MAX_CSV_FIELD_INDEX: usize = 1_024;

const fn default_step_one() -> i64 {
    1
}

fn default_percent_true() -> FiniteF64 {
    FiniteF64::new(50.0).unwrap_or_else(|| unreachable!())
}

#[expect(clippy::trivially_copy_pass_by_ref)]
const fn is_false(value: &bool) -> bool {
    !*value
}

/// Behavior when a sibling column referenced by [`ColumnRule::Template`] evaluates to `NULL`
/// on a row.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NullReferenceBehavior {
    /// Substitute an empty string `""` for `NULL` sibling references (default).
    #[default]
    Empty,
    /// Propagate `NULL`: emit `NULL` for the template column when any referenced sibling is `NULL`.
    PropagateNull,
}

impl NullReferenceBehavior {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::PropagateNull => "propagate_null",
        }
    }
}

/// Behavior when a sibling column referenced by [`ColumnRule::Algebraic`] evaluates to `NULL`
/// on a row.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlgebraicNullPolicy {
    /// Propagate `NULL`: emit `NULL` when any referenced sibling column is `NULL` (default).
    #[default]
    PropagateNull,
    /// Substitute `0` for `NULL` sibling column values before evaluating the formula.
    Zero,
}

impl AlgebraicNullPolicy {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PropagateNull => "propagate_null",
            Self::Zero => "zero",
        }
    }
}

/// Behavior when a [`ColumnRule::Algebraic`] division encounters a zero divisor on a row.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DivisionByZeroBehavior {
    /// Emit `NULL` for rows where a division by zero occurs (default).
    #[default]
    Null,
    /// Fail the batch with a structured error (never embedding raw cell values).
    Error,
}

impl DivisionByZeroBehavior {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Error => "error",
        }
    }
}

/// Fallback value emitted by [`ColumnRule::CrossTableSum`] when a parent key has zero matching
/// non-null child rows.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EmptyGroupFallback {
    /// Emit `0` (or `0.00` at the target decimal scale) when a parent has no matching child rows (default).
    #[default]
    Zero,
    /// Emit `NULL` when a parent has no matching child rows.
    Null,
}

impl EmptyGroupFallback {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Zero => "zero",
            Self::Null => "null",
        }
    }
}

/// A single path-targeted sub-rule inside [`ColumnRule::JsonMask`], [`ColumnRule::XmlMask`], or
/// [`ColumnRule::HtmlMask`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathMaskRule {
    /// `JSONPath` (for `json_mask`, e.g. `$.patient.mrn`) or `XPath` (for `xml_mask`/`html_mask`,
    /// e.g. `//patient/mrn`, `//span[@class='patient-name']`, or `//a/@href`) expression targeting
    /// leaf values.
    pub path: String,
    /// Leaf scalar transformation rule applied to every matched value.
    /// Nested [`ColumnRule::JsonMask`], [`ColumnRule::XmlMask`], [`ColumnRule::HtmlMask`],
    /// [`ColumnRule::CsvMask`], and [`ColumnRule::RegexMask`] rules are forbidden.
    pub rule: Box<ColumnRule>,
}

/// A single zero-based field index sub-rule inside [`ColumnRule::CsvMask`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CsvIndexMaskRule {
    /// Zero-based delimited field index (must be `< MAX_CSV_FIELD_INDEX`).
    pub index: usize,
    /// Leaf scalar transformation rule applied to the targeted field.
    /// Nested composite rules (`json_mask`, `xml_mask`, `html_mask`, `csv_mask`, `regex_mask`),
    /// two-pass `categorical`, and cross-column `template` are forbidden.
    pub rule: Box<ColumnRule>,
}

/// Transformation rule applied to an allow-listed column (plan §3.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColumnRule {
    /// Pass column values through unchanged (forbidden on `phi.direct`, `secret`, and
    /// `free_text_possible_phi` in `lower-env`).
    Keep,
    /// Exclude the column from output (never emitted).
    Drop,
    /// Emit `NULL` for every row while preserving the column's schema type.
    Null,
    /// Partially mask string characters with `mask_char`, optionally keeping trailing characters.
    Redact {
        /// Masking character (for example `'*'`).
        mask_char: char,
        /// Number of trailing characters left unmasked when the string is strictly longer.
        keep_last: usize,
    },
    /// Replace letters with letters and digits with digits in place while preserving punctuation,
    /// whitespace, and symbols. Uses unkeyed CSPRNG by default, or keyed deterministic HMAC
    /// derivation when `consistent` is `true`.
    CharacterScramble {
        /// Preserve uppercase/lowercase letter casing when `true` (default: `true`).
        #[serde(default = "default_true")]
        preserve_case: bool,
        /// Produce deterministic repeatable output using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Optional reference column in the same table used to seed deterministic output when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
    },
    /// Keyed monoalphabetic character substitution within each character class and Unicode block
    /// (ASCII uppercase, ASCII lowercase, ASCII digits, and Unicode letter/digit blocks) while
    /// preserving punctuation, whitespace, symbols, and uniqueness on primary keys and unique
    /// text columns.
    CharacterSubstitution {
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`].
        key_ref: String,
        /// Preserve uppercase/lowercase letter casing when `true` (default: `true`).
        #[serde(default = "default_true")]
        preserve_case: bool,
    },
    /// Deterministic HMAC-SHA256 tokenization (optionally format-preserving).
    Tokenize {
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`].
        key_ref: String,
        /// Preserve punctuation/length using digit/letter Feistel FPE when `true`.
        #[serde(default)]
        format_preserving: bool,
    },
    /// Deterministic, bijective cycle-walking Feistel format-preserving encryption (FPE) over a
    /// configurable inclusive integer domain `[min, max]`.
    IntegerKey {
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`].
        key_ref: String,
        /// Optional inclusive lower bound (defaults to `1` when omitted).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<i64>,
        /// Optional inclusive upper bound (defaults to the column's native integer maximum when
        /// omitted).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<i64>,
    },
    /// Deterministic, entity-consistent synthetic fake value generation.
    Fake {
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`].
        key_ref: String,
        /// Synthetic generator kind.
        kind: FakeKind,
        /// Optional intra-table column link group name so correlated columns share an entity seed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link_group: Option<String>,
        /// Optional reference column in the same table overriding the entity key column for
        /// deterministic seeding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
        /// Optional custom DNS domain for [`FakeKind::Email`] and [`FakeKind::UniqueEmail`]
        /// (defaults to `synthetic.invalid` when omitted).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        email_domain: Option<String>,
    },
    /// Per-entity deterministic date/timestamp shift preserving exact intervals (`b - a`).
    DateShift {
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`].
        key_ref: String,
        /// Maximum absolute shift in days (must be `>= 1`; typical default `180`).
        max_days: u16,
        /// Optional entity type override (defaults to the table's primary entity binding).
        #[serde(default)]
        entity_type: Option<EntityType>,
        /// Apply HIPAA Safe Harbor age > 89 top-coding when `true`.
        #[serde(default)]
        generalize_over_89: bool,
        /// Optional reference column in the same table overriding the entity key column for
        /// deterministic shift derivation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
    },
    /// Generalize values (Safe Harbor ZIP3, year-only date, or numeric bucket).
    Generalize {
        /// Generalization mode.
        mode: GeneralizeMode,
    },
    /// Cast values to another canonical [`LogicalType`].
    Cast(#[serde(with = "logical_type_serde")] LogicalType),
    /// Path-targeted masking of JSON payloads using ordered `JSONPath` sub-rules.
    JsonMask {
        /// Ordered `JSONPath` leaf transformation rules (at least one required).
        path_rules: Vec<PathMaskRule>,
        /// Fallback applied when a row's JSON payload fails to parse.
        #[serde(default)]
        on_parse_error: ParseErrorFallback,
    },
    /// Path-targeted masking of XML payloads using ordered `XPath` sub-rules.
    XmlMask {
        /// Ordered `XPath` leaf transformation rules (at least one required).
        path_rules: Vec<PathMaskRule>,
        /// Fallback applied when a row's XML payload fails to parse.
        #[serde(default)]
        on_parse_error: ParseErrorFallback,
    },
    /// Path-targeted masking of HTML5 fragments and documents using ordered `XPath` sub-rules.
    HtmlMask {
        /// Ordered `XPath` leaf transformation rules (at least one required).
        path_rules: Vec<PathMaskRule>,
        /// Fallback applied when a row's HTML5 payload fails to parse.
        #[serde(default)]
        on_parse_error: ParseErrorFallback,
    },
    /// Delimited-text (RFC 4180 CSV) field masking by zero-based field index.
    CsvMask {
        /// Single-character field delimiter (default: `','`).
        #[serde(default = "default_csv_delimiter")]
        delimiter: char,
        /// Optional quote character (default: `Some('"')`; `None` disables quoting).
        #[serde(default = "default_csv_quote_char")]
        quote_char: Option<char>,
        /// Preserve original field quoting when `true` (default: `true`); when `false`, quote only
        /// fields that require quoting per RFC 4180.
        #[serde(default = "default_true")]
        preserve_quotes: bool,
        /// Ordered zero-based field index leaf transformation rules.
        index_rules: Vec<CsvIndexMaskRule>,
        /// Optional default leaf transformation rule applied to unmapped field indices.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        default_rule: Option<Box<ColumnRule>>,
        /// Fallback applied when a row's CSV cell fails to parse.
        #[serde(default)]
        on_parse_error: ParseErrorFallback,
    },
    /// Ordered regex capture-group masking using linear-time regular expressions and per-group
    /// leaf sub-generators.
    RegexMask {
        /// Ordered regex rules evaluated in sequence; the first matching pattern is applied.
        regex_rules: Vec<RegexMaskRule>,
        /// Replace every non-overlapping match of the winning pattern when `true`, or only the
        /// first match when `false` (default: `true`).
        #[serde(default = "default_true")]
        replace_all: bool,
        /// Fallback applied when no regex pattern matches a non-null cell.
        #[serde(default)]
        on_no_match: NoMatchFallback,
    },
    /// Replace all non-overlapping occurrences of a literal substring or linear-time regular
    /// expression while leaving unmatched rows and `NULL` cells intact.
    ///
    /// Forbidden on `phi.direct`, `free_text_possible_phi`, and `secret` columns in `lower-env`
    /// because unmatched cells pass through unchanged.
    FindAndReplace {
        /// Non-empty literal substring or regular expression pattern to search for.
        find: String,
        /// Replacement string (may be empty to delete matched substrings; treated literally even
        /// when `use_regex` is `true`).
        #[serde(default)]
        replace: String,
        /// Interpret `find` as a linear-time Rust `regex` pattern when `true`, or a literal
        /// substring when `false` (default: `false`).
        #[serde(default)]
        use_regex: bool,
    },
    /// Numeric perturbation (`additive` or `multiplicative`) preserving realistic distributions
    /// on integer, floating-point, and `Decimal` columns.
    Noise {
        /// Perturbation strategy (`additive` or `multiplicative`).
        #[serde(default)]
        mode: NoiseMode,
        /// Strictly positive perturbation magnitude (`> 0.0`).
        scale: FiniteF64,
        /// Optional lower clamp bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<FiniteF64>,
        /// Optional upper clamp bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<FiniteF64>,
        /// Derive deterministic offsets via HMAC-SHA256 using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Preserve existing `NULL` values when `true` (default: `true`); perturb `0` when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
        /// Optional reference column in the same table used to seed deterministic noise when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
    },
    /// Replace column values with a fixed typed constant literal.
    Constant {
        /// Typed literal parsed and validated against the column's [`LogicalType`].
        value: String,
        /// Preserve existing `NULL` values when `true` (default: `true`); overwrite all rows when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
    },
    /// Two-pass frequency-preserving categorical resampling that keeps observed category
    /// frequencies and exact `NULL` rates while reassigning values across rows.
    ///
    /// Forbidden on `secret` columns in `lower-env`, and forbidden on `phi.direct` /
    /// `free_text_possible_phi` columns in `lower-env` unless `differential_privacy` is `true`
    /// with `dp_min_category_count >= 15` and `dp_epsilon <= 2.0`.
    Categorical {
        /// Produce deterministic per-entity output using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Optional maximum number of distinct category values tracked during profiling
        /// (defaults to [`DEFAULT_MAX_CATEGORICAL_DISTINCT`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_categories: Option<usize>,
        /// Optional reference column in the same table used to seed deterministic resampling when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
        /// Optional list of sibling column names used to partition category frequency profiling.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        partition_by: Vec<String>,
        /// Optional maximum number of distinct partition tuples tracked during profiling
        /// (defaults to [`DEFAULT_MAX_CATEGORICAL_PARTITIONS`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_partitions: Option<usize>,
        /// Enable differential privacy (Laplace count noise and rare-category suppression)
        /// during profiling (default: `false`).
        #[serde(default)]
        differential_privacy: bool,
        /// Optional differential privacy budget `epsilon` (`0.1..=10.0`, default: `1.0`);
        /// only valid when `differential_privacy` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dp_epsilon: Option<FiniteF64>,
        /// Optional minimum observed count per category before suppression (`2..=10_000`,
        /// default: `15`); only valid when `differential_privacy` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dp_min_category_count: Option<usize>,
    },
    /// Single-pass weighted sampling from an approved ordered list of custom category values.
    CustomCategorical {
        /// Ordered list of synthetic category values with optional positive integer weights.
        values: Vec<CustomCategoryValue>,
        /// Produce deterministic per-entity output using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Optional reference column in the same table used to seed deterministic sampling when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
    },
    /// Emit monotonically increasing integers starting from `start` with increment `step` within a
    /// single `DeidTransform` (per-partition) instance.
    ///
    /// **Partition scope (ADR 0010):** Counters are scoped per partition (`DeidTransform`
    /// instance) and restart at `start` on each partition or partition retry; values are therefore
    /// per-partition monotonic and **not** globally unique across multi-partition runs until
    /// coordinator-backed sequence range leasing is implemented.
    ///
    /// **Lower-env posture:** Permitted on `phi.direct`, `free_text_possible_phi`, and `secret`
    /// columns in `lower-env` because source cell values are discarded. Note that monotonic output
    /// preserves source row order (and `preserve_nulls: true` preserves the nullness pattern).
    SequentialInteger {
        /// Starting integer value (default: `0`).
        #[serde(default)]
        start: i64,
        /// Strictly positive increment between consecutive emitted values (default: `1`, must be `>= 1`).
        #[serde(default = "default_step_one")]
        step: i64,
        /// Preserve existing `NULL` values when `true` (default: `true`); assign sequential values
        /// to `NULL` rows when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
    },
    /// Data-free bounded uniform random number generator emitting values in `[min, max)` that
    /// auto-adapts to the column's numeric Arrow type (`Int8`, `Int16`, `Int32`, `Int64`, `UInt8`,
    /// `Float32`, `Float64`, and `Decimal128`).
    ///
    /// Permitted on `phi.direct`, `free_text_possible_phi`, and `secret` columns in `lower-env`.
    RandomNumber {
        /// Inclusive lower bound (must be finite and strictly less than `max`).
        min: FiniteF64,
        /// Exclusive upper bound (must be finite and strictly greater than `min`).
        max: FiniteF64,
        /// Derive deterministic values via HMAC-SHA256 using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Preserve existing `NULL` values when `true` (default: `true`); generate bounded values
        /// for `NULL` rows when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
        /// Optional reference column in the same table used to seed deterministic output when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
    },
    /// Data-free random boolean generator emitting `true` with probability `percent_true / 100.0`
    /// and `false` otherwise for `LogicalType::Boolean` columns and semi-structured scalar leaves.
    ///
    /// Permitted on `phi.direct`, `free_text_possible_phi`, and `secret` columns in `lower-env`.
    RandomBoolean {
        /// Percentage probability (`0.0..=100.0`, default: `50.0`) of emitting `true`.
        #[serde(default = "default_percent_true")]
        percent_true: FiniteF64,
        /// Derive deterministic values via HMAC-SHA256 using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Preserve existing `NULL` values when `true` (default: `true`); generate boolean values
        /// for `NULL` rows when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
        /// Optional reference column in the same table used to seed deterministic output when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
    },
    /// Data-free bounded uniform random timestamp generator emitting values in
    /// `[start_timestamp, end_timestamp)` that auto-adapts to the column's temporal Arrow type
    /// (`Date32`, `Time64Nanosecond`, `TimestampMicrosecond`, and `TimestampNanosecond`).
    ///
    /// Permitted on `phi.direct`, `free_text_possible_phi`, and `secret` columns in `lower-env`.
    RandomTimestamp {
        /// Inclusive lower bound formatted as an ISO 8601 date, time, or timestamp literal
        /// matching the column's temporal type (must be strictly less than `end_timestamp`).
        start_timestamp: String,
        /// Exclusive upper bound formatted as an ISO 8601 date, time, or timestamp literal
        /// matching the column's temporal type (must be strictly greater than `start_timestamp`).
        end_timestamp: String,
        /// Derive deterministic values via HMAC-SHA256 using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Preserve existing `NULL` values when `true` (default: `true`); generate bounded values
        /// for `NULL` rows when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
        /// Optional reference column in the same table used to seed deterministic output when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
    },
    /// Two-pass partitioned multivariate Gaussian distribution fitting and synthesis for numeric
    /// columns (`Int8`, `Int16`, `Int32`, `Int64`, `UInt8`, `Float32`, `Float64`, and `Decimal128`),
    /// with optional cross-column `link_group` covariance preservation and Differential Privacy.
    ///
    /// Non-DP `continuous` is forbidden on `phi.direct`, `free_text_possible_phi`, and `secret`
    /// columns in `lower-env`. Enabling `differential_privacy: true` (with `epsilon <= 2.0`,
    /// `min_partition_size >= 25`, and explicit finite `min < max` bounds) permits `continuous`
    /// on `phi.direct` and `free_text_possible_phi`; `secret` columns remain unconditionally
    /// forbidden in `lower-env`. Always permitted on `phi.quasi`, `pii`, `confidential`, and
    /// `public` columns.
    Continuous {
        /// Optional intra-table link group name so correlated numeric columns jointly fit and
        /// sample a multivariate distribution.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link_group: Option<String>,
        /// Optional list of sibling column names used to partition distribution fitting.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        partition_by: Vec<String>,
        /// Optional maximum number of distinct partition tuples tracked during profiling
        /// (defaults to [`DEFAULT_MAX_CATEGORICAL_PARTITIONS`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_partitions: Option<usize>,
        /// Optional inclusive lower clamp / DP clipping bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<FiniteF64>,
        /// Optional inclusive upper clamp / DP clipping bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<FiniteF64>,
        /// Enable Differential Privacy perturbation of sufficient statistics and small-partition
        /// suppression when `true` (default: `false`).
        #[serde(default)]
        differential_privacy: bool,
        /// Strictly positive finite Differential Privacy budget (`epsilon > 0.0`, defaults to
        /// [`DEFAULT_CONTINUOUS_EPSILON`] when `differential_privacy` is `true`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        epsilon: Option<FiniteF64>,
        /// Minimum number of rows required in a partition before emitting synthetic values when
        /// `differential_privacy` is `true` (defaults to [`DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min_partition_size: Option<usize>,
        /// Produce deterministic per-entity output via HMAC-SHA256 using `key_ref` when `true`
        /// (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Optional reference column in the same table used to seed deterministic sampling when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
        /// Preserve existing `NULL` values when `true` (default: `true`); synthesize values for
        /// `NULL` rows when `false` (except in DP-suppressed small partitions).
        #[serde(default = "default_true")]
        preserve_nulls: bool,
    },
    /// Compose a string value from transformed sibling columns in the same row using a compiled
    /// Liquid-subset template expression.
    Template {
        /// Liquid-subset template string (e.g.
        /// `"{{ first_name | downcase }}.{{ last_name | downcase }}@staging.example"`).
        template: String,
        /// Preserve existing `NULL` values in the target column when `true` (default: `true`);
        /// evaluate the template even when the target cell is `NULL` when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
        /// Behavior when a referenced sibling column's transformed value is `NULL` on a row
        /// (`empty` or `propagate_null`, default: `empty`).
        #[serde(default)]
        on_null_reference: NullReferenceBehavior,
    },
    /// Compute a numeric column from transformed sibling numeric columns in the same row using
    /// a safe arithmetic expression (`+`, `-`, `*`, `/`, unary `-`, parentheses).
    Algebraic {
        /// Arithmetic expression referencing sibling numeric columns (e.g. `"subtotal + tax - discount"`).
        expression: String,
        /// Preserve existing `NULL` values in the target column when `true` (default: `true`);
        /// evaluate the expression even when the target cell is `NULL` when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
        /// Behavior when a referenced sibling column's transformed value is `NULL` on a row
        /// (`propagate_null` or `zero`, default: `propagate_null`).
        #[serde(default)]
        on_null_reference: AlgebraicNullPolicy,
        /// Behavior when division by zero occurs on a row (`null` or `error`, default: `null`).
        #[serde(default)]
        on_divide_by_zero: DivisionByZeroBehavior,
    },
    /// Recompute a parent numeric rollup column as the exact sum of masked child numeric rows
    /// joined by foreign key and primary key across execution waves.
    CrossTableSum {
        /// Child table whose masked numeric column is accumulated.
        #[serde(with = "table_id_serde")]
        child_table: TableId,
        /// Numeric column on `child_table` whose masked values are summed.
        child_column: String,
        /// Ordered foreign-key columns on `child_table`.
        child_key_columns: Vec<String>,
        /// Ordered key columns on this parent table matching `child_key_columns`.
        parent_key_columns: Vec<String>,
        /// Optional named physical or virtual foreign-key constraint.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        foreign_key_name: Option<String>,
        /// Fallback when a parent key has zero matching non-null child rows (`zero` or `null`, default: `zero`).
        #[serde(default)]
        on_empty_group: EmptyGroupFallback,
        /// Preserve existing `NULL` values in the target column when `true` (default: `false`).
        #[serde(default)]
        preserve_nulls: bool,
    },
    /// Two-pass empirical event timestamp synthesizer supporting multi-column ordered sequences
    /// and sibling-column partitioning.
    ///
    /// Pass 1 profiles bounded empirical root-timestamp distributions and adjacent-stage duration
    /// histograms per partition tuple (`O(partitions * bins)` memory). Pass 2 synthesizes ordered
    /// timestamps (`stage[i] <= stage[i+1]`) while resampling inter-stage durations independently
    /// from the profiled distribution rather than copying source `b - a` intervals.
    EventTimestamps {
        /// Optional sequence group name linking multiple temporal columns in the same table into
        /// a chronologically ordered chain.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sequence_group: Option<String>,
        /// 1-based stage order within `sequence_group` (required when `sequence_group` is set,
        /// forbidden otherwise; must be unique within each `sequence_group`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sequence_order: Option<u16>,
        /// Optional list of sibling column names (`keep` or `categorical`) used to partition
        /// Pass 1 temporal distribution profiling.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        partition_by: Vec<String>,
        /// Optional maximum number of distinct partition tuples tracked during Pass 1 profiling
        /// (defaults to [`DEFAULT_MAX_CATEGORICAL_PARTITIONS`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_partitions: Option<usize>,
        /// Produce deterministic per-entity output using `key_ref` when `true` (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Optional reference column in the same table used to seed deterministic synthesis when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
        /// Preserve existing `NULL` values when `true` (default: `true`); synthesize timestamps
        /// for `NULL` rows when `false`.
        #[serde(default = "default_true")]
        preserve_nulls: bool,
    },
    /// Two-pass density-aware geographic coordinate generator linking a paired `latitude` and
    /// `longitude` column via `geo_group`.
    ///
    /// Pass 1 counts non-null `(lat, lon)` pairs per `grid_size_km` x `grid_size_km` global grid
    /// cell under a bounded [`unbak_core::ByteBudget`]. Pass 2 resamples each coordinate pair
    /// uniformly within its own cell when `count >= min_cell_count`, or from the nearest
    /// qualifying cell when sparse.
    ///
    /// Forbidden on `secret` columns in `lower-env`, and requires `min_cell_count >= 15` on
    /// `phi.direct` and `free_text_possible_phi` columns in `lower-env`.
    Geo {
        /// Coordinate axis role (`latitude` or `longitude`).
        role: GeoRole,
        /// Shared group identifier linking exactly one `latitude` and one `longitude` column in
        /// the same table.
        geo_group: String,
        /// Grid cell width and height in kilometers (default: `4.9`).
        #[serde(default = "default_geo_grid_size_km")]
        grid_size_km: FiniteF64,
        /// Minimum observed non-null coordinate pairs required for a cell to qualify
        /// (default: `15`).
        #[serde(default = "default_geo_min_cell_count")]
        min_cell_count: usize,
        /// Derive deterministic resampled coordinates via HMAC-SHA256 using `key_ref` when `true`
        /// (default: `false`).
        #[serde(default)]
        consistent: bool,
        /// Logical key identifier resolved via [`unbak_core::KeyProvider`]; required when
        /// `consistent` is `true`, omitted when `consistent` is `false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key_ref: Option<String>,
        /// Optional reference column in the same table used to seed deterministic resampling when
        /// `consistent` is `true`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consistent_with: Option<String>,
        /// Preserve `NULL` on both paired columns when either input coordinate is `NULL`
        /// (default: `true`).
        #[serde(default = "default_true")]
        preserve_nulls: bool,
    },
    /// Element-wise transformation over a 1D array/list column (`LogicalType::List`).
    ///
    /// Applies a single-pass element-wise `element_rule` across the flattened non-null elements
    /// of each Arrow `ListArray` while preserving list offsets, row nulls, empty arrays, and
    /// optionally null elements.
    ///
    /// Nested `array_map` rules and cross-element/two-pass generators (`geo`, `event_timestamps`,
    /// `cross_table_sum`, `categorical`, `continuous`, `template`, `algebraic`, `drop`,
    /// `sequential_integer`) are forbidden as `element_rule`.
    ArrayMap {
        /// Inner column rule applied to each element of the array.
        element_rule: Box<ColumnRule>,
        /// Preserve `NULL` elements inside arrays as `NULL` (default: `true`).
        #[serde(default = "default_true")]
        preserve_null_elements: bool,
        /// Fallback behavior when an element fails parsing or transformation (default: `null`).
        #[serde(default)]
        on_element_error: ParseErrorFallback,
    },
}

/// Row-level filtering or conditional column override rule (plan §3.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[expect(clippy::large_enum_variant)]
pub enum RowRule {
    /// Drop any row for which the predicate evaluates to `true`.
    ExcludeWhen(RowPredicate),
    /// Override `column` with `rule` on rows where `when` evaluates to `true`.
    ConditionalColumn {
        /// Row match predicate.
        when: RowPredicate,
        /// Target column name.
        column: String,
        /// Replacement rule for matching rows.
        rule: ColumnRule,
    },
}

/// Entity binding declaring which primary entity a table belongs to and its entity key column.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntityBinding {
    /// Table this binding applies to.
    #[serde(with = "table_id_serde")]
    pub table: TableId,
    /// Primary entity type (`patient`, `member`, or custom).
    pub primary_entity: EntityType,
    /// Column holding the primary entity key (projected automatically if hidden).
    pub key_column: String,
    /// Optional linked entity type (for example `Some(EntityType::Patient)` for a `member` table
    /// inheriting offsets through a `patient ↔ member` link map).
    #[serde(default)]
    pub link_entity: Option<EntityType>,
}

/// Maximum length (in bytes) allowed for an optional output column alias (`output_name`).
pub const MAX_OUTPUT_COLUMN_NAME_LEN: usize = 128;

/// Reserved prefix for unbak-managed destination metadata columns (for example `_unbak_run_id`
/// and `_unbak_extracted_at`).
pub const RESERVED_OUTPUT_COLUMN_PREFIX: &str = "_unbak_";

/// Returns `true` if `name` is a valid destination column identifier (`1..=128` ASCII bytes,
/// starting with an ASCII letter or `_` and containing only ASCII alphanumerics or `_`).
#[must_use]
pub fn is_valid_output_column_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_OUTPUT_COLUMN_NAME_LEN {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Returns `true` if `name` uses the reserved unbak destination metadata column prefix
/// (`_unbak_`, matched ASCII case-insensitively).
#[must_use]
pub fn is_reserved_output_column_name(name: &str) -> bool {
    let prefix = RESERVED_OUTPUT_COLUMN_PREFIX.as_bytes();
    name.len() >= prefix.len() && name.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix)
}

/// Policy entry for a single allow-listed column.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColumnPolicy {
    /// Source column name.
    pub name: String,
    /// Optional destination column name alias emitted in output schemas and column lineage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_name: Option<String>,
    /// Rule applied to this column.
    pub rule: ColumnRule,
    /// Optional entity type override when a table carries multiple entity keys (e.g. both
    /// `patient_id` and `member_id`).
    #[serde(default)]
    pub entity_override: Option<EntityType>,
    /// Optional steward or reviewer comment documenting the masking rationale for this column.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    /// Explicit operator opt-out from automatic parent primary-key generator propagation across
    /// referencing foreign keys.
    #[serde(default, skip_serializing_if = "is_false")]
    pub fk_override: bool,
}

impl ColumnPolicy {
    /// Construct a [`ColumnPolicy`] with the default table entity binding.
    #[must_use]
    pub fn new(name: impl Into<String>, rule: ColumnRule) -> Self {
        Self {
            name: name.into(),
            output_name: None,
            rule,
            entity_override: None,
            comment: None,
            fk_override: false,
        }
    }

    /// Attach an optional destination column alias.
    ///
    /// Leading and trailing whitespace is trimmed; blank strings or values identical to the
    /// source column [`Self::name`] normalize to `None`.
    #[must_use]
    pub fn with_output_name(mut self, output_name: impl Into<String>) -> Self {
        let raw = output_name.into();
        let trimmed = raw.trim();
        self.output_name =
            (!trimmed.is_empty() && trimmed != self.name).then(|| trimmed.to_owned());
        self
    }

    /// Attach an explicit entity type override for this column.
    #[must_use]
    pub fn with_entity(mut self, entity: EntityType) -> Self {
        self.entity_override = Some(entity);
        self
    }

    /// Attach an optional column comment documenting masking rationale.
    #[must_use]
    pub fn with_comment(mut self, comment: impl Into<String>) -> Self {
        let trimmed = comment.into();
        let trimmed = trimmed.trim();
        self.comment = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        self
    }

    /// Mark whether this column explicitly overrides inherited parent primary-key propagation.
    #[must_use]
    pub const fn with_fk_override(mut self, fk_override: bool) -> Self {
        self.fk_override = fk_override;
        self
    }
}

/// Execution mode for an allow-listed table in a [`PolicySpec`].
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum TableMode {
    /// Read, filter, and de-identify rows according to column and row rules (default).
    #[default]
    DeIdentify,
    /// Read the full source table on every run and append de-identified snapshot rows
    /// with run metadata columns without overwriting prior snapshots.
    FullRefreshAppend,
    /// Process only source rows newer than the last committed control-plane watermark.
    Incremental,
    /// Skip source row scanning and emit an empty output table with the compiled Arrow schema.
    Truncate,
    /// Skip source row scanning and sink writes, leaving existing destination rows untouched.
    PreserveDestination,
}

impl TableMode {
    /// Returns `true` when this table mode reads and emits source rows
    /// ([`Self::DeIdentify`], [`Self::FullRefreshAppend`], or [`Self::Incremental`]).
    #[must_use]
    pub const fn emits_source_rows(self) -> bool {
        match self {
            Self::DeIdentify | Self::FullRefreshAppend | Self::Incremental => true,
            Self::Truncate | Self::PreserveDestination => false,
        }
    }
}

impl fmt::Display for TableMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DeIdentify => f.write_str("de_identify"),
            Self::FullRefreshAppend => f.write_str("full_refresh_append"),
            Self::Incremental => f.write_str("incremental"),
            Self::Truncate => f.write_str("truncate"),
            Self::PreserveDestination => f.write_str("preserve_destination"),
        }
    }
}

/// Sink write strategy for [`TableMode::Incremental`] tables.
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum IncrementalWriteStrategy {
    /// Merge delta rows into the destination by primary key (`ReplacingMergeTree(_version)` /
    /// key-aware incremental snapshots). Requires catalog primary-key columns.
    #[default]
    Upsert,
    /// Append delta rows directly without primary-key deduplication.
    AppendOnly,
}

impl fmt::Display for IncrementalWriteStrategy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Upsert => f.write_str("upsert"),
            Self::AppendOnly => f.write_str("append_only"),
        }
    }
}

/// Replication mechanism used for [`TableMode::Incremental`] tables.
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum IncrementalReplicationMethod {
    /// Track incremental deltas via a monotonic source `watermark_column` (default).
    #[default]
    Watermark,
    /// Stream changes via PostgreSQL logical replication WAL (`pgoutput`) with LSN checkpoints.
    WalCdc,
}

impl fmt::Display for IncrementalReplicationMethod {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Watermark => f.write_str("watermark"),
            Self::WalCdc => f.write_str("wal_cdc"),
        }
    }
}

/// Delete propagation strategy for WAL CDC (`pgoutput`) incremental tables.
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum WalDeleteMode {
    /// Emit deleted rows as soft-delete tombstones (`_is_deleted = true` with LSN `_version`).
    #[default]
    Tombstone,
    /// Propagate hard deletes by primary key (requires primary key or `REPLICA IDENTITY FULL`).
    HardDelete,
}

impl fmt::Display for WalDeleteMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Tombstone => f.write_str("tombstone"),
            Self::HardDelete => f.write_str("hard_delete"),
        }
    }
}

/// Incremental synchronization configuration for a [`TablePolicy`] in
/// [`TableMode::Incremental`] mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IncrementalTableConfig {
    /// Replication method (`watermark` or `wal_cdc`).
    #[serde(default)]
    pub replication_method: IncrementalReplicationMethod,
    /// Source catalog column of an orderable type (timestamp, date, or integer) tracked as the
    /// high-watermark in the control plane. Required when `replication_method == Watermark`;
    /// optional/unused when `replication_method == WalCdc`.
    #[serde(default)]
    pub watermark_column: String,
    /// How delta rows are written into the destination sink (`upsert` or `append_only`).
    #[serde(default)]
    pub write_strategy: IncrementalWriteStrategy,
    /// Optional overlap window (in seconds) subtracted from the last committed watermark on
    /// recurring runs to tolerate late-arriving transactions.
    #[serde(default)]
    pub lookback_seconds: u64,
    /// How source `DELETE` events are propagated when `replication_method == WalCdc`.
    #[serde(default)]
    pub delete_mode: WalDeleteMode,
}

/// Strategy for upstream lookup tables referenced by subsetted tables.
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum LookupTableMode {
    /// Retain all rows in upstream lookup tables (default reference mode).
    #[default]
    Full,
    /// Retain only rows whose referenced key is matched by kept child rows.
    ReferencedOnly,
}

impl fmt::Display for LookupTableMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Full => f.write_str("full"),
            Self::ReferencedOnly => f.write_str("referenced_only"),
        }
    }
}

/// Strategy for active `DeIdentify` tables outside the subsetting graph (neither targets,
/// downstream dependents, nor upstream lookup tables).
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum OutOfSubsetTableMode {
    /// Copy all rows from unconnected active tables (default, preserving legacy behavior).
    #[default]
    Full,
    /// Emit zero rows while preserving destination table schemas for unconnected active tables.
    Truncate,
}

impl fmt::Display for OutOfSubsetTableMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Full => f.write_str("full"),
            Self::Truncate => f.write_str("truncate"),
        }
    }
}

/// Steward-confirmed foreign-key edge ignored during cycle detection and subsetting cascade.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct CycleBreakEdge {
    /// Referencing (child) table owning the foreign-key constraint.
    #[serde(with = "table_id_serde")]
    pub from_table: TableId,
    /// Foreign-key constraint name on `from_table` matching `ForeignKeyMeta.name`.
    pub constraint_name: String,
}

/// Policy-scoped virtual foreign-key relationship declared when source schemas omit physical
/// foreign-key constraints (for example SQL Server `.bak` catalogs or constraint-free databases).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct VirtualForeignKey {
    /// Unique edge name identifying this virtual foreign key within the policy.
    pub name: String,
    /// Referencing (child) table owning `child_columns`.
    #[serde(with = "table_id_serde")]
    pub child_table: TableId,
    /// Ordered referencing column names on `child_table`.
    pub child_columns: Vec<String>,
    /// Referenced (parent) table owning `parent_columns`.
    #[serde(with = "table_id_serde")]
    pub parent_table: TableId,
    /// Ordered referenced column names on `parent_table`.
    pub parent_columns: Vec<String>,
}

/// A single target root table in a multi-target [`SubsettingConfig`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubsetTarget {
    /// Target root table from which deterministic percentage sampling begins.
    #[serde(with = "table_id_serde")]
    pub target_table: TableId,
    /// Deterministic sample percentage in `0.01..=100.0`.
    pub sample_percent: f64,
    /// Optional filter predicate applied to the target root table before percentage sampling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_predicate: Option<RowPredicate>,
}

/// Policy-level foreign-key graph percentage subsetting configuration.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SubsettingConfig {
    /// Ordered list of target root tables (must be non-empty).
    pub targets: Vec<SubsetTarget>,
    /// Deterministic seed reference controlling row-hash membership across retries and workers.
    pub seed_ref: String,
    /// Strategy for upstream lookup tables referenced by subsetted tables.
    #[serde(default)]
    pub lookup_mode: LookupTableMode,
    /// Strategy for active `DeIdentify` tables outside the subset graph.
    #[serde(default)]
    pub out_of_subset_mode: OutOfSubsetTableMode,
    /// Steward-confirmed foreign-key edges excluded to break cyclic foreign-key references.
    #[serde(default)]
    pub cycle_break_edges: Vec<CycleBreakEdge>,
    /// Policy-scoped virtual foreign-key relationships merged with physical catalog constraints.
    #[serde(default)]
    pub virtual_foreign_keys: Vec<VirtualForeignKey>,
}

impl<'de> Deserialize<'de> for SubsettingConfig {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct TableIdWrapper(#[serde(with = "table_id_serde")] TableId);

        #[derive(Deserialize)]
        struct SubsettingConfigWire {
            #[serde(default)]
            targets: Option<Vec<SubsetTarget>>,
            #[serde(default)]
            target_table: Option<TableIdWrapper>,
            #[serde(default)]
            sample_percent: Option<f64>,
            #[serde(default)]
            root_predicate: Option<RowPredicate>,
            seed_ref: String,
            #[serde(default)]
            lookup_mode: LookupTableMode,
            #[serde(default)]
            out_of_subset_mode: OutOfSubsetTableMode,
            #[serde(default)]
            cycle_break_edges: Vec<CycleBreakEdge>,
            #[serde(default)]
            virtual_foreign_keys: Vec<VirtualForeignKey>,
        }

        let wire = SubsettingConfigWire::deserialize(deserializer)?;
        let targets = if let Some(targets) = wire.targets {
            if wire.target_table.is_some()
                || wire.sample_percent.is_some()
                || wire.root_predicate.is_some()
            {
                return Err(serde::de::Error::custom(
                    "subsetting config cannot specify both `targets` and legacy scalar `target_table`/`sample_percent`/`root_predicate` fields",
                ));
            }
            targets
        } else {
            let target_table = wire
                .target_table
                .ok_or_else(|| serde::de::Error::missing_field("targets"))?
                .0;
            let sample_percent = wire
                .sample_percent
                .ok_or_else(|| serde::de::Error::missing_field("sample_percent"))?;
            vec![SubsetTarget {
                target_table,
                sample_percent,
                root_predicate: wire.root_predicate,
            }]
        };

        Ok(Self {
            targets,
            seed_ref: wire.seed_ref,
            lookup_mode: wire.lookup_mode,
            out_of_subset_mode: wire.out_of_subset_mode,
            cycle_break_edges: wire.cycle_break_edges,
            virtual_foreign_keys: wire.virtual_foreign_keys,
        })
    }
}

/// Allow-listed table policy specification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TablePolicy {
    /// Schema-qualified table identifier.
    #[serde(with = "table_id_serde")]
    pub table: TableId,
    /// Table execution mode (`de_identify` by default, or `truncate` for schema-only zero rows).
    #[serde(default)]
    pub mode: TableMode,
    /// Explicitly allow-listed columns and their rules (everything else is excluded).
    pub columns: Vec<ColumnPolicy>,
    /// Row exclusion and conditional column rules.
    #[serde(default)]
    pub row_rules: Vec<RowRule>,
    /// Optional primary entity binding for entity-consistent transforms.
    #[serde(default)]
    pub entity_binding: Option<EntityBinding>,
    /// Additional entity-type-to-key-column bindings when a table carries multiple entities
    /// (for example a claim table with both `patient_id` and `member_id`).
    #[serde(default)]
    pub extra_entity_keys: BTreeMap<EntityType, String>,
    /// Optional watermark-based incremental configuration (required iff `mode == Incremental`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incremental: Option<IncrementalTableConfig>,
    /// Optional per-table SQL `WHERE` inclusion filter (`RowPredicate` syntax).
    /// Allowed only on row-emitting table modes (`de_identify` and `incremental`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub where_filter: Option<String>,
}

/// Versioned governance policy specification.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PolicySpec {
    /// Stable policy identifier.
    pub id: String,
    /// Monotonically increasing policy version number.
    pub version: u32,
    /// Lifecycle approval state.
    pub state: PolicyState,
    /// Target environment tag (`prod-analytics` or `lower-env`).
    pub environment: EnvironmentTag,
    /// Allow-listed tables (unlisted tables are excluded by default).
    pub tables: Vec<TablePolicy>,
    /// Optional policy-level FK-graph percentage subsetting configuration.
    #[serde(default)]
    pub subsetting: Option<SubsettingConfig>,
    /// Policy-level virtual foreign-key relationships used for primary-key generator propagation
    /// and FK-graph subsetting even when `subsetting` is not configured.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub virtual_foreign_keys: Vec<VirtualForeignKey>,
}

impl PolicySpec {
    /// Return all effective virtual foreign keys declared at the policy level plus any legacy
    /// entries nested under `subsetting.virtual_foreign_keys`.
    #[must_use]
    pub fn effective_virtual_foreign_keys(&self) -> Vec<&VirtualForeignKey> {
        let mut combined: Vec<&VirtualForeignKey> = self.virtual_foreign_keys.iter().collect();
        if let Some(sub) = self.subsetting.as_ref() {
            combined.extend(sub.virtual_foreign_keys.iter());
        }
        combined
    }
}

/// Serde adapter for [`unbak_core::TableId`] (`"schema.table"` or `{ schema, name }`).
pub mod table_id_serde {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use unbak_core::TableId;

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum TableIdRepr {
        Dotted(String),
        Struct { schema: String, name: String },
    }

    /// Serialize `TableId` as `"schema.name"`.
    ///
    /// # Errors
    /// Propagates serializer errors.
    pub fn serialize<S: Serializer>(
        table: &TableId,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        format!("{}.{}", table.schema, table.name).serialize(serializer)
    }

    /// Deserialize `TableId` from `"schema.name"` or `{ schema, name }`.
    ///
    /// # Errors
    /// Returns a serde error if a dotted string does not contain `.` or either component is empty.
    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<TableId, D::Error> {
        match TableIdRepr::deserialize(deserializer)? {
            TableIdRepr::Dotted(s) => {
                let (schema, name) = s.split_once('.').ok_or_else(|| {
                    serde::de::Error::custom("table identifier must be formatted as `schema.table`")
                })?;
                if schema.is_empty() || name.is_empty() {
                    return Err(serde::de::Error::custom(
                        "table schema and name must both be non-empty",
                    ));
                }
                Ok(TableId::new(schema, name))
            }
            TableIdRepr::Struct { schema, name } => {
                if schema.is_empty() || name.is_empty() {
                    return Err(serde::de::Error::custom(
                        "table schema and name must both be non-empty",
                    ));
                }
                Ok(TableId::new(schema, name))
            }
        }
    }
}

/// Serde adapter for [`unbak_types::LogicalType`].
pub mod logical_type_serde {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use unbak_types::LogicalType;

    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum ScalarLogicalTypeDto {
        Boolean,
        Int8,
        Int16,
        Int32,
        Int64,
        UInt8,
        Float32,
        Float64,
        Decimal { precision: u8, scale: i8 },
        Utf8,
        LargeUtf8,
        Binary,
        LargeBinary,
        FixedSizeBinary(i32),
        Date32,
        Time64Nanosecond,
        TimestampMicrosecond,
        TimestampNanosecond,
        Uuid,
    }

    impl ScalarLogicalTypeDto {
        fn try_from_logical(ty: &LogicalType) -> std::result::Result<Self, unbak_types::TypeError> {
            match ty {
                LogicalType::Boolean => Ok(Self::Boolean),
                LogicalType::Int8 => Ok(Self::Int8),
                LogicalType::Int16 => Ok(Self::Int16),
                LogicalType::Int32 => Ok(Self::Int32),
                LogicalType::Int64 => Ok(Self::Int64),
                LogicalType::UInt8 => Ok(Self::UInt8),
                LogicalType::Float32 => Ok(Self::Float32),
                LogicalType::Float64 => Ok(Self::Float64),
                LogicalType::Decimal { precision, scale } => Ok(Self::Decimal {
                    precision: *precision,
                    scale: *scale,
                }),
                LogicalType::Utf8 => Ok(Self::Utf8),
                LogicalType::LargeUtf8 => Ok(Self::LargeUtf8),
                LogicalType::Binary => Ok(Self::Binary),
                LogicalType::LargeBinary => Ok(Self::LargeBinary),
                LogicalType::FixedSizeBinary(len) => Ok(Self::FixedSizeBinary(*len)),
                LogicalType::Date32 => Ok(Self::Date32),
                LogicalType::Time64Nanosecond => Ok(Self::Time64Nanosecond),
                LogicalType::TimestampMicrosecond => Ok(Self::TimestampMicrosecond),
                LogicalType::TimestampNanosecond => Ok(Self::TimestampNanosecond),
                LogicalType::Uuid => Ok(Self::Uuid),
                LogicalType::List(_) => Err(unbak_types::TypeError::NestedListUnsupported),
            }
        }

        fn into_logical(self) -> std::result::Result<LogicalType, unbak_types::TypeError> {
            match self {
                Self::Boolean => Ok(LogicalType::Boolean),
                Self::Int8 => Ok(LogicalType::Int8),
                Self::Int16 => Ok(LogicalType::Int16),
                Self::Int32 => Ok(LogicalType::Int32),
                Self::Int64 => Ok(LogicalType::Int64),
                Self::UInt8 => Ok(LogicalType::UInt8),
                Self::Float32 => Ok(LogicalType::Float32),
                Self::Float64 => Ok(LogicalType::Float64),
                Self::Decimal { precision, scale } => LogicalType::decimal(precision, scale),
                Self::Utf8 => Ok(LogicalType::Utf8),
                Self::LargeUtf8 => Ok(LogicalType::LargeUtf8),
                Self::Binary => Ok(LogicalType::Binary),
                Self::LargeBinary => Ok(LogicalType::LargeBinary),
                Self::FixedSizeBinary(len) => LogicalType::fixed_size_binary(len),
                Self::Date32 => Ok(LogicalType::Date32),
                Self::Time64Nanosecond => Ok(LogicalType::Time64Nanosecond),
                Self::TimestampMicrosecond => Ok(LogicalType::TimestampMicrosecond),
                Self::TimestampNanosecond => Ok(LogicalType::TimestampNanosecond),
                Self::Uuid => Ok(LogicalType::Uuid),
            }
        }
    }

    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum LogicalTypeDto {
        Boolean,
        Int8,
        Int16,
        Int32,
        Int64,
        UInt8,
        Float32,
        Float64,
        Decimal { precision: u8, scale: i8 },
        Utf8,
        LargeUtf8,
        Binary,
        LargeBinary,
        FixedSizeBinary(i32),
        Date32,
        Time64Nanosecond,
        TimestampMicrosecond,
        TimestampNanosecond,
        Uuid,
        List(Box<ScalarLogicalTypeDto>),
    }

    impl LogicalTypeDto {
        fn try_from_logical(ty: &LogicalType) -> std::result::Result<Self, unbak_types::TypeError> {
            match ty {
                LogicalType::Boolean => Ok(Self::Boolean),
                LogicalType::Int8 => Ok(Self::Int8),
                LogicalType::Int16 => Ok(Self::Int16),
                LogicalType::Int32 => Ok(Self::Int32),
                LogicalType::Int64 => Ok(Self::Int64),
                LogicalType::UInt8 => Ok(Self::UInt8),
                LogicalType::Float32 => Ok(Self::Float32),
                LogicalType::Float64 => Ok(Self::Float64),
                LogicalType::Decimal { precision, scale } => Ok(Self::Decimal {
                    precision: *precision,
                    scale: *scale,
                }),
                LogicalType::Utf8 => Ok(Self::Utf8),
                LogicalType::LargeUtf8 => Ok(Self::LargeUtf8),
                LogicalType::Binary => Ok(Self::Binary),
                LogicalType::LargeBinary => Ok(Self::LargeBinary),
                LogicalType::FixedSizeBinary(len) => Ok(Self::FixedSizeBinary(*len)),
                LogicalType::Date32 => Ok(Self::Date32),
                LogicalType::Time64Nanosecond => Ok(Self::Time64Nanosecond),
                LogicalType::TimestampMicrosecond => Ok(Self::TimestampMicrosecond),
                LogicalType::TimestampNanosecond => Ok(Self::TimestampNanosecond),
                LogicalType::Uuid => Ok(Self::Uuid),
                LogicalType::List(elem) => Ok(Self::List(Box::new(
                    ScalarLogicalTypeDto::try_from_logical(elem)?,
                ))),
            }
        }

        fn into_logical(self) -> std::result::Result<LogicalType, unbak_types::TypeError> {
            match self {
                Self::Boolean => Ok(LogicalType::Boolean),
                Self::Int8 => Ok(LogicalType::Int8),
                Self::Int16 => Ok(LogicalType::Int16),
                Self::Int32 => Ok(LogicalType::Int32),
                Self::Int64 => Ok(LogicalType::Int64),
                Self::UInt8 => Ok(LogicalType::UInt8),
                Self::Float32 => Ok(LogicalType::Float32),
                Self::Float64 => Ok(LogicalType::Float64),
                Self::Decimal { precision, scale } => LogicalType::decimal(precision, scale),
                Self::Utf8 => Ok(LogicalType::Utf8),
                Self::LargeUtf8 => Ok(LogicalType::LargeUtf8),
                Self::Binary => Ok(LogicalType::Binary),
                Self::LargeBinary => Ok(LogicalType::LargeBinary),
                Self::FixedSizeBinary(len) => LogicalType::fixed_size_binary(len),
                Self::Date32 => Ok(LogicalType::Date32),
                Self::Time64Nanosecond => Ok(LogicalType::Time64Nanosecond),
                Self::TimestampMicrosecond => Ok(LogicalType::TimestampMicrosecond),
                Self::TimestampNanosecond => Ok(LogicalType::TimestampNanosecond),
                Self::Uuid => Ok(LogicalType::Uuid),
                Self::List(elem) => LogicalType::list(elem.into_logical()?),
            }
        }
    }

    /// Serialize [`LogicalType`].
    ///
    /// # Errors
    /// Propagates serializer errors or rejects nested lists beyond 1D.
    pub fn serialize<S: Serializer>(
        ty: &LogicalType,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        LogicalTypeDto::try_from_logical(ty)
            .map_err(serde::ser::Error::custom)?
            .serialize(serializer)
    }

    /// Deserialize and validate [`LogicalType`].
    ///
    /// # Errors
    /// Returns a serde error if decimal, fixed-size binary, or list parameters fail validation.
    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<LogicalType, D::Error> {
        let dto = LogicalTypeDto::deserialize(deserializer)?;
        dto.into_logical().map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn column_policy_comment_serde_roundtrip_and_backcompat() {
        let with_comment = ColumnPolicy::new("mrn", ColumnRule::Keep)
            .with_comment("  Shared patient key for cohort joins  ");
        assert_eq!(
            with_comment.comment.as_deref(),
            Some("Shared patient key for cohort joins")
        );

        let json = serde_json::to_string(&with_comment).expect("serialize");
        assert!(json.contains("\"comment\":\"Shared patient key for cohort joins\""));
        let decoded: ColumnPolicy = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, with_comment);

        let without_comment = ColumnPolicy::new("id", ColumnRule::Keep).with_comment("   \t\n  ");
        assert_eq!(without_comment.comment, None);
        let json_none = serde_json::to_string(&without_comment).expect("serialize");
        assert!(!json_none.contains("comment"));

        let legacy_json = r#"{"name":"ssn","rule":{"redact":{"mask_char":"*","keep_last":4}}}"#;
        let legacy: ColumnPolicy = serde_json::from_str(legacy_json).expect("deserialize legacy");
        assert_eq!(legacy.name, "ssn");
        assert_eq!(legacy.comment, None);
    }

    #[test]
    fn continuous_dp_param_bounds_and_lower_env_guardrails() {
        // DP disabled rejects dangling epsilon / min_partition_size, and does not require min/max.
        assert!(validate_continuous_dp_params(false, None, None, None, None).is_ok());
        assert!(validate_continuous_dp_params(false, Some(1.0), None, None, None).is_err());
        assert!(validate_continuous_dp_params(false, None, Some(25), None, None).is_err());

        // DP enabled requires explicit finite min < max with finite (max - min)^2.
        assert!(validate_continuous_dp_params(true, None, None, None, None).is_err());
        assert!(validate_continuous_dp_params(true, None, None, Some(0.0), None).is_err());
        assert!(validate_continuous_dp_params(true, None, None, None, Some(100.0)).is_err());
        assert!(validate_continuous_dp_params(true, None, None, Some(10.0), Some(10.0)).is_err());
        assert!(validate_continuous_dp_params(true, None, None, Some(20.0), Some(10.0)).is_err());
        assert!(
            validate_continuous_dp_params(true, None, None, Some(-1e200), Some(1e200)).is_err()
        );

        // DP enabled enforces strict [0.1, 10.0] epsilon and [2, 10_000] min_partition_size.
        assert!(validate_continuous_dp_params(true, None, None, Some(0.0), Some(100.0)).is_ok());
        assert!(
            validate_continuous_dp_params(true, Some(0.1), Some(2), Some(0.0), Some(100.0)).is_ok()
        );
        assert!(
            validate_continuous_dp_params(true, Some(10.0), Some(10_000), Some(0.0), Some(100.0))
                .is_ok()
        );
        assert!(
            validate_continuous_dp_params(true, Some(0.0), Some(25), Some(0.0), Some(100.0))
                .is_err()
        );
        assert!(
            validate_continuous_dp_params(true, Some(0.05), Some(25), Some(0.0), Some(100.0))
                .is_err()
        );
        assert!(
            validate_continuous_dp_params(true, Some(1e100), Some(25), Some(0.0), Some(100.0))
                .is_err()
        );
        assert!(
            validate_continuous_dp_params(true, Some(f64::NAN), Some(25), Some(0.0), Some(100.0))
                .is_err()
        );
        assert!(
            validate_continuous_dp_params(
                true,
                Some(f64::INFINITY),
                Some(25),
                Some(0.0),
                Some(100.0)
            )
            .is_err()
        );
        assert!(
            validate_continuous_dp_params(true, Some(1.0), Some(0), Some(0.0), Some(100.0))
                .is_err()
        );
        assert!(
            validate_continuous_dp_params(true, Some(1.0), Some(1), Some(0.0), Some(100.0))
                .is_err()
        );
        assert!(
            validate_continuous_dp_params(true, Some(1.0), Some(10_001), Some(0.0), Some(100.0))
                .is_err()
        );

        // Lower-env DP guardrails require differential_privacy == true, epsilon <= 2.0,
        // and min_partition_size >= 25.
        assert!(!is_lower_env_continuous_dp_allowed(false, None, None));
        assert!(!is_lower_env_continuous_dp_allowed(
            true,
            Some(1e100),
            Some(1)
        ));
        assert!(!is_lower_env_continuous_dp_allowed(
            true,
            Some(2.5),
            Some(25)
        ));
        assert!(!is_lower_env_continuous_dp_allowed(
            true,
            Some(1.0),
            Some(24)
        ));
        assert!(is_lower_env_continuous_dp_allowed(true, None, None));
        assert!(is_lower_env_continuous_dp_allowed(
            true,
            Some(2.0),
            Some(25)
        ));
    }

    #[test]
    fn logical_type_serde_enforces_1d_list_depth() {
        let valid = ColumnRule::Cast(LogicalType::list(LogicalType::Utf8).expect("1D list"));
        let json = serde_json::to_string(&valid).expect("serialize 1D list");
        let decoded: ColumnRule = serde_json::from_str(&json).expect("deserialize 1D list");
        assert_eq!(decoded, valid);

        // Nested 2D list JSON must be rejected at deserialization without recursion.
        let nested_json = r#"{"cast":{"list":{"list":"utf8"}}}"#;
        assert!(serde_json::from_str::<ColumnRule>(nested_json).is_err());

        // Manually constructed nested list must fail serialization.
        let manual_nested = ColumnRule::Cast(LogicalType::List(Box::new(LogicalType::List(
            Box::new(LogicalType::Utf8),
        ))));
        assert!(serde_json::to_string(&manual_nested).is_err());
    }
}
