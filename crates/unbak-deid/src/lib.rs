//! Arrow-native deterministic de-identification engine for unbak (plan §3.4).
//!
//! Implements [`unbak_core::Transform`] via [`DeidTransform`] with all ten de-identification
//! techniques:
//! - Deterministic HMAC-SHA256 tokenization and Feistel format-preserving encryption ([`tokenize`]).
//! - Deterministic entity-consistent synthetic fakes with optional `link_group` personas ([`fake`]).
//! - Per-entity date/timestamp shifting with Safe Harbor DOB > 89 bucketing and `patient ↔ member`
//!   link inheritance ([`date_shift`]).
//! - Null, partial redaction, Safe Harbor ZIP3 generalization, year-only dates, numeric bucketing,
//!   and casting ([`redact`]).
//! - Semi-structured `JSONPath` and `XPath` leaf masking ([`semi_structured`]).
//! - In-place character-class scrambling ([`character_scramble`]).
//! - Ordered capture-group regex masking ([`regex_mask`]).
//! - Additive and multiplicative numeric noise perturbation ([`noise`]).
//! - Typed constant literal replacement ([`constant`]).
//! - Frequency-preserving categorical resampling and weighted custom categorical sampling
//!   ([`categorical`]).

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

use arrow_array::Array;
use unbak_core::{BudgetPermit, ByteBudget};

pub mod algebraic;
pub mod array_map;
pub mod categorical;
pub mod character_scramble;
pub mod character_substitution;
mod composite_string;
pub mod constant;
pub mod continuous;
mod csprng;
pub mod date_shift;
pub mod entity;
pub mod error;
pub mod event_timestamps;
pub mod fake;
pub mod find_and_replace;
pub mod geo;
pub mod noise;
mod numeric_clamp;
mod path_automaton;
pub mod random_boolean;
pub mod random_number;
mod random_sampler;
pub mod random_timestamp;
pub mod redact;
pub mod regex_mask;
pub mod semi_structured;
pub mod sequential;
pub mod template;
pub mod tokenize;
pub mod transform;

pub use algebraic::evaluate_algebraic_array;
pub use categorical::{
    CategoricalDpConfig, CategoricalDpStats, CategoricalPartitionStats, CategoricalProfile,
    CategoricalProfiler, WeightedCategoryTable, categorical_array, categorical_array_partitioned,
    custom_categorical_array,
};
pub use character_scramble::character_scramble_array;
#[cfg(any(test, feature = "test-support"))]
pub use character_scramble::character_scramble_str;
pub use character_substitution::{character_substitution_array, character_substitution_str};
pub use constant::constant_array;
pub use continuous::{
    ContinuousCorrelationStat, ContinuousProfile, ContinuousProfileStats, ContinuousProfiler,
    ContinuousProfilerConfig, continuous_arrays_partitioned,
};
pub use date_shift::{
    DEFAULT_REFERENCE_DATE_DAYS, MICROS_PER_DAY, NANOS_PER_DAY, civil_from_days, date_shift_array,
    days_from_civil,
};
#[cfg(any(test, feature = "test-support"))]
pub use date_shift::{
    compute_entity_day_offset, compute_entity_day_offset_opt, is_age_over_89,
    safe_harbor_over_89_bucket_day,
};
#[cfg(any(test, feature = "test-support"))]
pub use entity::extract_entity_keys;
pub use entity::{
    DOMAIN_CATEGORICAL, DOMAIN_CATEGORICAL_DP, DOMAIN_CHAR_SCRAMBLE, DOMAIN_CHAR_SUBSTITUTION,
    DOMAIN_CONTINUOUS, DOMAIN_CONTINUOUS_LINKED, DOMAIN_CONTINUOUS_LINKED_REF,
    DOMAIN_CONTINUOUS_REF, DOMAIN_CUSTOM_CATEGORICAL, DOMAIN_DATE_SHIFT, DOMAIN_EVENT_TIMESTAMPS,
    DOMAIN_EVENT_TIMESTAMPS_REF, DOMAIN_FAKE, DOMAIN_FAKE_LINKED, DOMAIN_FPE, DOMAIN_GEO,
    DOMAIN_GEO_REF, DOMAIN_INTEGER_KEY, DOMAIN_NOISE, DOMAIN_RANDOM_BOOLEAN,
    DOMAIN_RANDOM_BOOLEAN_REF, DOMAIN_RANDOM_NUMBER, DOMAIN_RANDOM_NUMBER_REF,
    DOMAIN_RANDOM_TIMESTAMP, DOMAIN_RANDOM_TIMESTAMP_REF, DOMAIN_TOKENIZE, ENTITY_KEY_ABSENT_TAG,
    ENTITY_KEY_PRESENT_TAG, EntityLinkMap, hmac_sha256_framed,
};
pub use error::{DeidError, Result};
pub use event_timestamps::{
    BoundedHistogram, DEFAULT_EVENT_TIMESTAMP_PROFILER_BUDGET_BYTES,
    DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS, EventTimestampsPartitionStats, EventTimestampsProfile,
    EventTimestampsProfiler, event_timestamps_sequence_arrays,
};
pub use fake::{fake_array_with_link_group, fake_array_with_options};
#[cfg(any(test, feature = "test-support"))]
pub use fake::{generate_fake, generate_fake_opt};
pub use find_and_replace::{
    CompiledFindAndReplacePlan, find_and_replace_array, find_and_replace_array_compiled,
};
pub use geo::{
    DEFAULT_GEO_PROFILER_BUDGET_BYTES, GeoCellBounds, GeoCellKey, GeoCellResolution, GeoProfile,
    GeoProfiler, cell_bounds, cell_key_for_point, clamp_latitude, geo_pair_arrays, haversine_km,
    wrap_longitude,
};
pub use noise::noise_array;
pub use random_boolean::random_boolean_array;
pub use random_number::random_number_array;
pub use random_timestamp::random_timestamp_array;
#[cfg(any(test, feature = "test-support"))]
pub use redact::generalize_zip3_safe_harbor;
pub use redact::{
    HIPAA_LOW_POP_ZIP3, cast_array, generalize_array, null_array, redact_array, redact_str,
};
pub use regex_mask::regex_mask_array;
pub use semi_structured::{
    MAX_CSV_FIELDS_PER_CELL, MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat, mask_csv_array,
    mask_semi_structured_array,
};
pub use sequential::{
    SequentialCounter, sequential_integer_array, sequential_integer_array_with_counter,
};
#[cfg(any(test, feature = "test-support"))]
pub use template::evaluate_template_array;
pub use template::{MAX_RENDERED_TEMPLATE_BYTES, MAX_SPLIT_PARTS, evaluate_template_row};
#[cfg(any(test, feature = "test-support"))]
pub use tokenize::tokenize_str;
pub use tokenize::{integer_key_array, tokenize_array};
pub use transform::DeidTransform;
pub use unbak_policy::AGGREGATE_INJECTED_METADATA_KEY;

pub(crate) fn downcast<'a, T: 'static>(
    arr: &'a dyn Array,
    column: &str,
    operation: &'static str,
) -> Result<&'a T> {
    arr.as_any()
        .downcast_ref::<T>()
        .ok_or_else(|| DeidError::UnsupportedType {
            column: column.to_owned(),
            operation,
            data_type: format!("{:?}", arr.data_type()),
        })
}

pub(crate) fn reserve_budget_bytes(
    budget: &ByteBudget,
    permit: &mut Option<BudgetPermit>,
    bytes: usize,
) -> Result<()> {
    if bytes == 0 {
        return Ok(());
    }
    let Some(new_permit) = budget.try_acquire(bytes)? else {
        return Err(DeidError::Core(unbak_core::Error::BudgetExceeded {
            requested: bytes,
            capacity: budget.capacity(),
        }));
    };
    if let Some(existing) = permit.as_mut() {
        existing.merge(new_permit)?;
    } else {
        *permit = Some(new_permit);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserve_budget_bytes_zero_is_noop() {
        let budget = ByteBudget::new(16).expect("budget");
        let mut permit = None;

        reserve_budget_bytes(&budget, &mut permit, 0).expect("zero bytes succeeds");
        assert!(permit.is_none());
        assert_eq!(budget.stats().in_use, 0);

        // Zero bytes remains a no-op even when the budget is completely full.
        reserve_budget_bytes(&budget, &mut permit, 16).expect("full reservation succeeds");
        reserve_budget_bytes(&budget, &mut permit, 0).expect("zero bytes succeeds on full budget");
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(16));
        assert_eq!(budget.stats().in_use, 16);
    }

    #[test]
    fn reserve_budget_bytes_merges_permits_across_calls() {
        let budget = ByteBudget::new(64).expect("budget");
        let mut permit = None;

        reserve_budget_bytes(&budget, &mut permit, 16).expect("first reservation");
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(16));
        assert_eq!(budget.stats().in_use, 16);

        reserve_budget_bytes(&budget, &mut permit, 24).expect("second reservation");
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(40));
        assert_eq!(budget.stats().in_use, 40);

        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn reserve_budget_bytes_returns_budget_exceeded() {
        let budget = ByteBudget::new(32).expect("budget");
        let mut permit = None;

        reserve_budget_bytes(&budget, &mut permit, 20).expect("initial reservation");

        let err = reserve_budget_bytes(&budget, &mut permit, 16)
            .expect_err("exceeding remaining capacity must fail");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded {
                requested: 16,
                capacity: 32,
            })
        ));
        // Existing permit and in-use accounting stay intact on failure.
        assert_eq!(permit.as_ref().map(BudgetPermit::bytes), Some(20));
        assert_eq!(budget.stats().in_use, 20);
    }
}
