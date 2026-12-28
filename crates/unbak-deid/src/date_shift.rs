//! Per-entity deterministic date/timestamp shifting, HIPAA Safe Harbor DOB > 89 bucketing,
//! and optional `patient ↔ member` link inheritance (plan §3.4).

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use arrow_array::builder::{Date32Builder, PrimitiveBuilder};
use arrow_array::types::{ArrowTimestampType, TimestampMicrosecondType, TimestampNanosecondType};
use arrow_array::{Array, ArrayRef, Date32Array, PrimitiveArray};
use arrow_schema::{DataType, TimeUnit};
pub use unbak_core::calendar::{civil_from_days, days_from_civil};
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::EntityType;
use zeroize::Zeroizing;

use crate::downcast;
#[cfg(any(test, feature = "test-support"))]
use crate::entity::hmac_sha256_framed;
use crate::entity::{
    DOMAIN_DATE_SHIFT, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    EntityLinkMap, FramedHmacPrefix, ZeroizingKey,
};
use crate::error::{DeidError, Result};

/// Microseconds per 24-hour day.
pub const MICROS_PER_DAY: i64 = 86_400_000_000;

/// Nanoseconds per 24-hour day.
pub const NANOS_PER_DAY: i64 = 86_400_000_000_000;

/// Default deterministic reference date (`2026-01-01`, days since Unix epoch `1970-01-01`) used
/// when evaluating HIPAA Safe Harbor DOB > 89 age bucketing.
pub const DEFAULT_REFERENCE_DATE_DAYS: i32 = 20_454;

/// Compute the deterministic non-zero per-entity day shift offset in `[-max_days, -1] ∪ [1, +max_days]`
/// from length-prefixed, domain-separated
/// `HMAC-SHA256(key, DOMAIN_DATE_SHIFT, [effective_entity_type, 0x01, effective_entity_key])`.
///
/// When `links` contains a `member → patient` mapping for `(Member, entity_key)`, the member
/// inherits the linked patient's exact date-shift offset.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn compute_entity_day_offset(
    entity_type: &EntityType,
    entity_key: &str,
    key: &SecretBytes,
    max_days: u16,
    links: Option<&EntityLinkMap>,
) -> i32 {
    compute_entity_day_offset_opt(entity_type, Some(entity_key), key, max_days, links)
}

/// Compute the deterministic non-zero day shift offset for an optional entity key, tagging `None`
/// with [`ENTITY_KEY_ABSENT_TAG`] (`0x00`) and `Some` with [`ENTITY_KEY_PRESENT_TAG`] (`0x01`)
/// so null entities never collide with any literal string key.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn compute_entity_day_offset_opt(
    entity_type: &EntityType,
    entity_key: Option<&str>,
    key: &SecretBytes,
    max_days: u16,
    links: Option<&EntityLinkMap>,
) -> i32 {
    let digest = match entity_key {
        Some(ekey) => {
            let (eff_entity, eff_key) = match links {
                Some(map) => map.resolve_for_date_shift(entity_type, ekey),
                None => (entity_type, ekey),
            };
            hmac_sha256_framed(
                key,
                DOMAIN_DATE_SHIFT,
                &[
                    eff_entity.domain_tag().as_bytes(),
                    ENTITY_KEY_PRESENT_TAG,
                    eff_key.as_bytes(),
                ],
            )
        }
        None => hmac_sha256_framed(
            key,
            DOMAIN_DATE_SHIFT,
            &[entity_type.domain_tag().as_bytes(), ENTITY_KEY_ABSENT_TAG],
        ),
    };
    digest_to_day_offset(&digest, max_days)
}

fn digest_to_day_offset(digest: &[u8; 32], max_days: u16) -> i32 {
    let max_days_u64 = u64::from(max_days.max(1));
    let raw = u64::from_be_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ]);
    let span = max_days_u64 * 2;
    let bucket = raw % span;
    if bucket < max_days_u64 {
        let mag = i32::try_from(bucket + 1).unwrap_or(1);
        -mag
    } else {
        i32::try_from(bucket - max_days_u64 + 1).unwrap_or(1)
    }
}

/// Cache key for per-batch date-shift offset maps shared across columnar and semi-structured
/// date rules.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct DateOffsetCacheKey<'a> {
    pub(crate) entity_key_column: &'a str,
    pub(crate) entity_type: &'a EntityType,
    pub(crate) key_ref: &'a str,
    pub(crate) max_days: u16,
}

/// Zeroizing per-batch date-shift offset cache indexed by entity key string.
#[derive(Default)]
pub(crate) struct DateOffsetCache {
    offsets: HashMap<ZeroizingKey, Zeroizing<i32>>,
}

impl fmt::Debug for DateOffsetCache {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DateOffsetCache")
            .field("entry_count", &self.offsets.len())
            .finish_non_exhaustive()
    }
}

impl DateOffsetCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn get(&self, entity_key: &str) -> Option<i32> {
        self.offsets.get(entity_key).map(|offset| **offset)
    }

    pub(crate) fn insert(&mut self, entity_key: &str, offset: i32) {
        self.offsets
            .insert(ZeroizingKey::new(entity_key), Zeroizing::new(offset));
    }
}

pub(crate) struct DateShiftPrefixes {
    primary_present: FramedHmacPrefix,
    patient_present: Option<FramedHmacPrefix>,
    absent_offset: i32,
    max_days: u16,
}

impl fmt::Debug for DateShiftPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DateShiftPrefixes")
            .field("has_patient_present", &self.patient_present.is_some())
            .field("max_days", &self.max_days)
            .finish_non_exhaustive()
    }
}

impl DateShiftPrefixes {
    pub(crate) fn new(key: &SecretBytes, entity_type: &EntityType, max_days: u16) -> Self {
        let domain_prefix = FramedHmacPrefix::new(key, DOMAIN_DATE_SHIFT);
        let primary_entity = domain_prefix.with_part(entity_type.domain_tag().as_bytes());
        let primary_present = primary_entity.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_digest = Zeroizing::new(primary_entity.finalize_with(&[ENTITY_KEY_ABSENT_TAG]));
        let absent_offset = digest_to_day_offset(&absent_digest, max_days);
        let patient_present = if *entity_type == EntityType::Member {
            Some(
                domain_prefix
                    .with_part(EntityType::Patient.domain_tag().as_bytes())
                    .with_part(ENTITY_KEY_PRESENT_TAG),
            )
        } else {
            None
        };
        Self {
            primary_present,
            patient_present,
            absent_offset,
            max_days,
        }
    }

    pub(crate) fn absent_offset(&self) -> i32 {
        self.absent_offset
    }

    pub(crate) fn offset_for_present(
        &self,
        entity_type: &EntityType,
        ekey: &str,
        links: Option<&EntityLinkMap>,
    ) -> i32 {
        let (eff_entity, eff_key) = match links {
            Some(map) => map.resolve_for_date_shift(entity_type, ekey),
            None => (entity_type, ekey),
        };
        let prefix = if eff_entity == entity_type {
            &self.primary_present
        } else if let Some(ref patient_prefix) = self.patient_present {
            patient_prefix
        } else {
            &self.primary_present
        };
        let digest = prefix.finalize_with(&[eff_key.as_bytes()]);
        digest_to_day_offset(&digest, self.max_days)
    }
}

/// Precomputed reference-date age cutoff and Safe Harbor 90+ bucket day.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DateShiftRef {
    pub(crate) cutoff_days: i32,
    pub(crate) top_code_days: i32,
}

impl DateShiftRef {
    #[must_use]
    pub(crate) fn from_reference_date_days(reference_date_days: i32) -> Self {
        let (ref_y, ref_m, ref_d) = civil_from_days(reference_date_days);
        // `ref_y - 90` is never a leap year when `ref_y` is a leap year (`ref_y % 4 == 0 =>
        // (ref_y - 90) % 4 == 2`), so clamp Feb 29 to Feb 28 so Mar 1 stays age 89.
        let cutoff_d = if ref_m == 2 && ref_d == 29 { 28 } else { ref_d };
        let cutoff_days = days_from_civil(ref_y - 90, ref_m, cutoff_d);
        let top_code_days = days_from_civil(ref_y - 90, 1, 1);
        Self {
            cutoff_days,
            top_code_days,
        }
    }

    #[must_use]
    pub(crate) fn is_age_over_89(self, dob_days: i32) -> bool {
        dob_days <= self.cutoff_days
    }
}

/// Test-only counters verifying per-batch date-shift offset caching.
#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DateShiftLookupStats {
    pub(crate) computations: usize,
    pub(crate) cache_hits: usize,
}

struct OffsetLookup<'a> {
    entity_type: &'a EntityType,
    entity_keys: &'a EntityKeyColumn<'a>,
    key: &'a SecretBytes,
    max_days: u16,
    links: Option<&'a EntityLinkMap>,
    precompiled: Option<&'a DateShiftPrefixes>,
    prefixes: Option<DateShiftPrefixes>,
    cached_offsets: &'a mut DateOffsetCache,
    #[cfg(test)]
    stats: Option<&'a mut DateShiftLookupStats>,
}

impl OffsetLookup<'_> {
    fn prefixes(&mut self) -> &DateShiftPrefixes {
        if let Some(compiled) = self.precompiled {
            compiled
        } else {
            self.prefixes.get_or_insert_with(|| {
                DateShiftPrefixes::new(self.key, self.entity_type, self.max_days)
            })
        }
    }

    fn offset_for_row(&mut self, orig_row: usize) -> i32 {
        let Some(ekey) = self.entity_keys.get(orig_row) else {
            return self.prefixes().absent_offset();
        };
        if let Some(offset) = self.cached_offsets.get(ekey) {
            #[cfg(test)]
            if let Some(stats) = self.stats.as_deref_mut() {
                stats.cache_hits += 1;
            }
            return offset;
        }
        let entity_type = self.entity_type;
        let links = self.links;
        let offset = self.prefixes().offset_for_present(entity_type, ekey, links);
        self.cached_offsets.insert(ekey, offset);
        #[cfg(test)]
        if let Some(stats) = self.stats.as_deref_mut() {
            stats.computations += 1;
        }
        offset
    }
}

#[derive(Debug, Clone, Copy)]
struct TimestampOver89Cutoff {
    cutoff_days: i64,
    cutoff_ts: Option<i64>,
    top_code_ts: Option<i64>,
}

impl TimestampOver89Cutoff {
    fn new(date_ref: DateShiftRef, units_per_day: i64) -> Self {
        let cutoff_days = i64::from(date_ref.cutoff_days);
        let cutoff_ts = (cutoff_days + 1).checked_mul(units_per_day);
        let top_code_ts = i64::from(date_ref.top_code_days).checked_mul(units_per_day);
        Self {
            cutoff_days,
            cutoff_ts,
            top_code_ts,
        }
    }

    fn is_over_89(self, value: i64, units_per_day: i64) -> bool {
        match self.cutoff_ts {
            Some(cutoff_ts) => value < cutoff_ts,
            None => value.div_euclid(units_per_day) <= self.cutoff_days,
        }
    }
}

fn shift_timestamp_value(
    column: &str,
    value: i64,
    units_per_day: i64,
    orig_row: usize,
    lookup: &mut OffsetLookup<'_>,
    over_89_cutoff: Option<TimestampOver89Cutoff>,
) -> Result<i64> {
    if let Some(cutoff) = over_89_cutoff
        && cutoff.is_over_89(value, units_per_day)
    {
        return cutoff.top_code_ts.ok_or_else(|| DeidError::DateOverflow {
            column: column.to_owned(),
        });
    }
    let offset = lookup.offset_for_row(orig_row);
    let delta = i64::from(offset)
        .checked_mul(units_per_day)
        .ok_or_else(|| DeidError::DateOverflow {
            column: column.to_owned(),
        })?;
    value
        .checked_add(delta)
        .ok_or_else(|| DeidError::DateOverflow {
            column: column.to_owned(),
        })
}

fn shift_timestamp_array<T: ArrowTimestampType>(
    column: &str,
    array: &dyn Array,
    units_per_day: i64,
    row_indices: Option<&[usize]>,
    lookup: &mut OffsetLookup<'_>,
    generalize_over_89: bool,
    date_ref: DateShiftRef,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<PrimitiveArray<T>>(array, column, "date_shift")?;
    let over_89_cutoff =
        generalize_over_89.then(|| TimestampOver89Cutoff::new(date_ref, units_per_day));
    let mut builder = PrimitiveBuilder::<T>::with_capacity(n);
    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            let orig_row = row_indices
                .and_then(|rows| rows.get(i).copied())
                .unwrap_or(i);
            let shifted = shift_timestamp_value(
                column,
                typed.value(i),
                units_per_day,
                orig_row,
                lookup,
                over_89_cutoff,
            )?;
            builder.append_value(shifted);
        }
    }
    Ok(Arc::new(builder.finish()))
}

/// Apply per-entity date shift to a `Date32`, `TimestampMicrosecond`, or `TimestampNanosecond`
/// array.
///
/// - Preserves exact `b - a` intervals for all non-top-coded dates/timestamps of the same entity.
/// - When `generalize_over_89` is `true`, any date corresponding to age `> 89` relative to
///   `reference_date_days` is aggregated into the HIPAA Safe Harbor 90+ bucket
///   (`(reference_year - 90)-01-01`).
///
/// # Errors
/// Returns [`DeidError::LengthMismatch`] if `entity_keys.len() != array.len()`,
/// [`DeidError::UnsupportedType`], or [`DeidError::DateOverflow`].
#[expect(clippy::too_many_arguments)]
pub fn date_shift_array(
    column: &str,
    array: &dyn Array,
    entity_type: &EntityType,
    entity_keys: &[Option<Sensitive<String>>],
    key: &SecretBytes,
    max_days: u16,
    generalize_over_89: bool,
    reference_date_days: i32,
    links: Option<&EntityLinkMap>,
) -> Result<ArrayRef> {
    let keys = EntityKeyColumn::from_slice(entity_keys);
    let date_ref = DateShiftRef::from_reference_date_days(reference_date_days);
    date_shift_array_with_cache(
        column,
        array,
        entity_type,
        &keys,
        None,
        key,
        max_days,
        generalize_over_89,
        date_ref,
        links,
        None,
        None,
        #[cfg(test)]
        None,
    )
}

/// Apply per-entity date shift using a borrowed [`EntityKeyColumn`], hoisted [`DateShiftRef`],
/// optional sparse `row_indices`, optional precompiled [`DateShiftPrefixes`], and optional
/// per-batch [`DateOffsetCache`].
#[expect(clippy::too_many_arguments)]
pub(crate) fn date_shift_array_with_cache(
    column: &str,
    array: &dyn Array,
    entity_type: &EntityType,
    entity_keys: &EntityKeyColumn<'_>,
    row_indices: Option<&[usize]>,
    key: &SecretBytes,
    max_days: u16,
    generalize_over_89: bool,
    date_ref: DateShiftRef,
    links: Option<&EntityLinkMap>,
    precompiled: Option<&DateShiftPrefixes>,
    cached_offsets: Option<&mut DateOffsetCache>,
    #[cfg(test)] stats: Option<&mut DateShiftLookupStats>,
) -> Result<ArrayRef> {
    let n = array.len();
    entity_keys.validate_len(column, n, row_indices)?;
    if !matches!(
        array.data_type(),
        DataType::Date32 | DataType::Timestamp(TimeUnit::Microsecond | TimeUnit::Nanosecond, None)
    ) {
        return Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "date_shift",
            data_type: format!("{:?}", array.data_type()),
        });
    }

    let mut local_cache = DateOffsetCache::new();
    let cached_offsets = cached_offsets.unwrap_or(&mut local_cache);
    let mut lookup = OffsetLookup {
        entity_type,
        entity_keys,
        key,
        max_days,
        links,
        precompiled,
        prefixes: None,
        cached_offsets,
        #[cfg(test)]
        stats,
    };

    match array.data_type() {
        DataType::Date32 => {
            let typed = downcast::<Date32Array>(array, column, "date_shift")?;
            let mut builder = Date32Builder::with_capacity(n);
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let day = typed.value(i);
                    if generalize_over_89 && date_ref.is_age_over_89(day) {
                        builder.append_value(date_ref.top_code_days);
                    } else {
                        let orig_row = row_indices
                            .and_then(|rows| rows.get(i).copied())
                            .unwrap_or(i);
                        let offset = lookup.offset_for_row(orig_row);
                        let shifted =
                            day.checked_add(offset)
                                .ok_or_else(|| DeidError::DateOverflow {
                                    column: column.to_owned(),
                                })?;
                        builder.append_value(shifted);
                    }
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            shift_timestamp_array::<TimestampMicrosecondType>(
                column,
                array,
                MICROS_PER_DAY,
                row_indices,
                &mut lookup,
                generalize_over_89,
                date_ref,
            )
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            shift_timestamp_array::<TimestampNanosecondType>(
                column,
                array,
                NANOS_PER_DAY,
                row_indices,
                &mut lookup,
                generalize_over_89,
                date_ref,
            )
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "date_shift",
            data_type: format!("{other:?}"),
        }),
    }
}

/// Returns `true` if a date of birth `dob_days` represents an age strictly greater than 89 years
/// relative to `reference_date_days` (HIPAA Safe Harbor §164.514(b)(2)(i)(C)).
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn is_age_over_89(dob_days: i32, reference_date_days: i32) -> bool {
    DateShiftRef::from_reference_date_days(reference_date_days).is_age_over_89(dob_days)
}

/// Safe Harbor 90+ bucket sentinel date: January 1st of `(reference_year - 90)`.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn safe_harbor_over_89_bucket_day(reference_date_days: i32) -> i32 {
    let (ref_y, _, _) = civil_from_days(reference_date_days);
    days_from_civil(ref_y - 90, 1, 1)
}

#[cfg(test)]
mod tests {
    use arrow_array::{TimestampMicrosecondArray, TimestampNanosecondArray};

    use super::*;

    fn is_age_over_89_civil(dob_days: i32, reference_date_days: i32) -> bool {
        let (ref_y, ref_m, ref_d) = civil_from_days(reference_date_days);
        let (dob_y, dob_m, dob_d) = civil_from_days(dob_days);
        let mut age = ref_y - dob_y;
        if (ref_m, ref_d) < (dob_m, dob_d) {
            age -= 1;
        }
        age > 89
    }

    fn test_shift_key() -> SecretBytes {
        SecretBytes::new((1_u8..=32).collect::<Vec<u8>>())
    }

    #[test]
    fn cutoff_days_matches_civil_age_across_leap_years_and_boundaries() {
        let reference_dates = [
            days_from_civil(2026, 1, 1),
            days_from_civil(2026, 2, 28),
            days_from_civil(2026, 3, 1),
            days_from_civil(2024, 2, 29),
            days_from_civil(2000, 2, 29),
            days_from_civil(2025, 2, 28),
            days_from_civil(2025, 3, 1),
        ];
        let dob_dates = [
            days_from_civil(1936, 1, 1),
            days_from_civil(1936, 1, 2),
            days_from_civil(1936, 2, 28),
            days_from_civil(1936, 2, 29),
            days_from_civil(1936, 3, 1),
            days_from_civil(1935, 12, 31),
            days_from_civil(1934, 2, 28),
            days_from_civil(1934, 3, 1),
            days_from_civil(1932, 2, 29),
            days_from_civil(1910, 2, 28),
            days_from_civil(1910, 3, 1),
            days_from_civil(1990, 6, 15),
        ];

        // Explicit leap-day reference date checks: 2024-02-29 clamps cutoff to 1934-02-28.
        let leap_ref = days_from_civil(2024, 2, 29);
        let leap_date_ref = DateShiftRef::from_reference_date_days(leap_ref);
        assert_eq!(leap_date_ref.cutoff_days, days_from_civil(1934, 2, 28));
        assert!(leap_date_ref.is_age_over_89(days_from_civil(1934, 2, 28)));
        assert!(!leap_date_ref.is_age_over_89(days_from_civil(1934, 3, 1)));
        assert!(is_age_over_89(days_from_civil(1934, 2, 28), leap_ref));
        assert!(!is_age_over_89(days_from_civil(1934, 3, 1), leap_ref));

        for ref_days in reference_dates {
            let date_ref = DateShiftRef::from_reference_date_days(ref_days);
            assert_eq!(
                date_ref.top_code_days,
                safe_harbor_over_89_bucket_day(ref_days)
            );
            for dob in dob_dates {
                let expected = is_age_over_89_civil(dob, ref_days);
                assert_eq!(
                    date_ref.is_age_over_89(dob),
                    expected,
                    "DateShiftRef mismatch for dob={dob} ref_days={ref_days}"
                );
                assert_eq!(
                    is_age_over_89(dob, ref_days),
                    expected,
                    "is_age_over_89 mismatch for dob={dob} ref_days={ref_days}"
                );
            }
        }
    }

    #[test]
    fn negative_pre_1970_timestamps_respect_exact_cutoff_boundary() {
        let key = test_shift_key();
        let ref_days = days_from_civil(2026, 1, 1);
        let date_ref = DateShiftRef::from_reference_date_days(ref_days);
        assert!(date_ref.cutoff_days < 0, "1936-01-01 must be pre-1970");

        let keys = vec![
            Some(Sensitive::new("pat-1".to_owned())),
            Some(Sensitive::new("pat-1".to_owned())),
            Some(Sensitive::new("pat-1".to_owned())),
            None,
        ];
        let offset = compute_entity_day_offset(&EntityType::Patient, "pat-1", &key, 120, None);

        // Microseconds: cutoff is 1936-01-02T00:00:00Z (negative).
        let cutoff_micros = (i64::from(date_ref.cutoff_days) + 1) * MICROS_PER_DAY;
        assert!(cutoff_micros < 0);
        let micros_arr = TimestampMicrosecondArray::from(vec![
            Some(cutoff_micros - 1), // 1936-01-01T23:59:59.999999Z -> over 89
            Some(cutoff_micros),     // 1936-01-02T00:00:00.000000Z -> age 89 (not top-coded)
            Some(cutoff_micros + 1), // 1936-01-02T00:00:00.000001Z -> age 89 (not top-coded)
            None,
        ]);
        let shifted_micros = date_shift_array(
            "dob_us",
            &micros_arr,
            &EntityType::Patient,
            &keys,
            &key,
            120,
            true,
            ref_days,
            None,
        )
        .expect("microsecond shift");
        let shifted_micros = shifted_micros
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .expect("TimestampMicrosecondArray");
        assert_eq!(
            shifted_micros.value(0),
            i64::from(date_ref.top_code_days) * MICROS_PER_DAY
        );
        assert_eq!(
            shifted_micros.value(1),
            cutoff_micros + i64::from(offset) * MICROS_PER_DAY
        );
        assert_eq!(
            shifted_micros.value(2),
            cutoff_micros + 1 + i64::from(offset) * MICROS_PER_DAY
        );
        assert_eq!(shifted_micros.value(2) - shifted_micros.value(1), 1);
        assert!(shifted_micros.is_null(3));

        // Nanoseconds: cutoff is 1936-01-02T00:00:00Z (negative).
        let cutoff_nanos = (i64::from(date_ref.cutoff_days) + 1) * NANOS_PER_DAY;
        assert!(cutoff_nanos < 0);
        let nanos_arr = TimestampNanosecondArray::from(vec![
            Some(cutoff_nanos - 1),
            Some(cutoff_nanos),
            Some(cutoff_nanos + 1),
            None,
        ]);
        let shifted_nanos = date_shift_array(
            "dob_ns",
            &nanos_arr,
            &EntityType::Patient,
            &keys,
            &key,
            120,
            true,
            ref_days,
            None,
        )
        .expect("nanosecond shift");
        let shifted_nanos = shifted_nanos
            .as_any()
            .downcast_ref::<TimestampNanosecondArray>()
            .expect("TimestampNanosecondArray");
        assert_eq!(
            shifted_nanos.value(0),
            i64::from(date_ref.top_code_days) * NANOS_PER_DAY
        );
        assert_eq!(
            shifted_nanos.value(1),
            cutoff_nanos + i64::from(offset) * NANOS_PER_DAY
        );
        assert_eq!(
            shifted_nanos.value(2),
            cutoff_nanos + 1 + i64::from(offset) * NANOS_PER_DAY
        );
        assert_eq!(shifted_nanos.value(2) - shifted_nanos.value(1), 1);
        assert!(shifted_nanos.is_null(3));
    }

    #[test]
    fn nanosecond_cutoff_overflow_falls_back_to_div_euclid_and_errors_only_on_top_code() {
        let key = test_shift_key();
        let keys = vec![Some(Sensitive::new("pat-1".to_owned()))];
        let offset = compute_entity_day_offset(&EntityType::Patient, "pat-1", &key, 30, None);

        // Extreme negative reference date: cutoff_ts and top_code_ts both overflow i64 for nanos,
        // but a 1970-01-01 row is NOT over 89 relative to year 1000 so it shifts without error.
        let past_ref = days_from_civil(1000, 6, 15);
        let past_cutoff = TimestampOver89Cutoff::new(
            DateShiftRef::from_reference_date_days(past_ref),
            NANOS_PER_DAY,
        );
        assert!(past_cutoff.cutoff_ts.is_none());
        assert!(past_cutoff.top_code_ts.is_none());

        let epoch_ns = TimestampNanosecondArray::from(vec![Some(0_i64)]);
        let shifted = date_shift_array(
            "event_ns",
            &epoch_ns,
            &EntityType::Patient,
            &keys,
            &key,
            30,
            true,
            past_ref,
            None,
        )
        .expect("non-top-coded row must succeed despite cutoff_ts overflow");
        let shifted = shifted
            .as_any()
            .downcast_ref::<TimestampNanosecondArray>()
            .expect("TimestampNanosecondArray");
        assert_eq!(shifted.value(0), i64::from(offset) * NANOS_PER_DAY);

        // Extreme positive reference date: cutoff_ts and top_code_ts both overflow i64 for nanos.
        // An all-null array does not top-code and succeeds; a 1970-01-01 row DOES top-code and
        // reports DateOverflow.
        let future_ref = days_from_civil(2500, 6, 15);
        let future_cutoff = TimestampOver89Cutoff::new(
            DateShiftRef::from_reference_date_days(future_ref),
            NANOS_PER_DAY,
        );
        assert!(future_cutoff.cutoff_ts.is_none());
        assert!(future_cutoff.top_code_ts.is_none());

        let all_null_ns = TimestampNanosecondArray::from(vec![None]);
        let null_out = date_shift_array(
            "event_ns",
            &all_null_ns,
            &EntityType::Patient,
            &keys,
            &key,
            30,
            true,
            future_ref,
            None,
        )
        .expect("all-null array must not eagerly fail on top_code_ts overflow");
        assert!(null_out.is_null(0));

        let err = date_shift_array(
            "event_ns",
            &epoch_ns,
            &EntityType::Patient,
            &keys,
            &key,
            30,
            true,
            future_ref,
            None,
        )
        .expect_err("top-coded row must fail with DateOverflow when top_code_ts overflows");
        assert!(matches!(
            err,
            DeidError::DateOverflow { ref column } if column == "event_ns"
        ));
    }

    #[test]
    fn generalize_over_89_toggle_date32_preserves_intervals_when_off_and_top_codes_when_on() {
        let key = test_shift_key();
        let ref_days = DEFAULT_REFERENCE_DATE_DAYS;
        let date_ref = DateShiftRef::from_reference_date_days(ref_days);
        let keys = vec![
            Some(Sensitive::new("pat-a".to_owned())),
            Some(Sensitive::new("pat-a".to_owned())),
            None,
        ];
        let offset = compute_entity_day_offset(&EntityType::Patient, "pat-a", &key, 90, None);

        let old_day = days_from_civil(1930, 5, 10);
        let young_day = days_from_civil(1985, 5, 10);
        let d32 = Date32Array::from(vec![Some(old_day), Some(young_day), None]);

        let d32_off = date_shift_array(
            "dob",
            &d32,
            &EntityType::Patient,
            &keys,
            &key,
            90,
            false,
            ref_days,
            None,
        )
        .expect("Date32 generalize_over_89=false");
        let d32_off = d32_off
            .as_any()
            .downcast_ref::<Date32Array>()
            .expect("Date32Array");
        assert_eq!(d32_off.value(0), old_day + offset);
        assert_eq!(d32_off.value(1), young_day + offset);
        assert_eq!(d32_off.value(1) - d32_off.value(0), young_day - old_day);
        assert!(d32_off.is_null(2));

        let d32_on = date_shift_array(
            "dob",
            &d32,
            &EntityType::Patient,
            &keys,
            &key,
            90,
            true,
            ref_days,
            None,
        )
        .expect("Date32 generalize_over_89=true");
        let d32_on = d32_on
            .as_any()
            .downcast_ref::<Date32Array>()
            .expect("Date32Array");
        assert_eq!(d32_on.value(0), date_ref.top_code_days);
        assert_eq!(d32_on.value(1), young_day + offset);
        assert!(d32_on.is_null(2));
    }

    fn assert_timestamp_generalize_toggle<T: ArrowTimestampType>(
        column: &str,
        units_per_day: i64,
        subday_old: i64,
        subday_young: i64,
    ) {
        let key = test_shift_key();
        let ref_days = DEFAULT_REFERENCE_DATE_DAYS;
        let date_ref = DateShiftRef::from_reference_date_days(ref_days);
        let keys = vec![
            Some(Sensitive::new("pat-a".to_owned())),
            Some(Sensitive::new("pat-a".to_owned())),
            None,
        ];
        let offset = compute_entity_day_offset(&EntityType::Patient, "pat-a", &key, 90, None);

        let old_ts = i64::from(days_from_civil(1930, 5, 10)) * units_per_day + subday_old;
        let young_ts = i64::from(days_from_civil(1985, 5, 10)) * units_per_day + subday_young;
        let arr = PrimitiveArray::<T>::from_iter([Some(old_ts), Some(young_ts), None]);

        let off = date_shift_array(
            column,
            &arr,
            &EntityType::Patient,
            &keys,
            &key,
            90,
            false,
            ref_days,
            None,
        )
        .expect("timestamp generalize_over_89=false");
        let off = off
            .as_any()
            .downcast_ref::<PrimitiveArray<T>>()
            .expect("PrimitiveArray");
        assert_eq!(off.value(0), old_ts + i64::from(offset) * units_per_day);
        assert_eq!(off.value(1), young_ts + i64::from(offset) * units_per_day);
        assert_eq!(off.value(1) - off.value(0), young_ts - old_ts);
        assert!(off.is_null(2));

        let on = date_shift_array(
            column,
            &arr,
            &EntityType::Patient,
            &keys,
            &key,
            90,
            true,
            ref_days,
            None,
        )
        .expect("timestamp generalize_over_89=true");
        let on = on
            .as_any()
            .downcast_ref::<PrimitiveArray<T>>()
            .expect("PrimitiveArray");
        assert_eq!(
            on.value(0),
            i64::from(date_ref.top_code_days) * units_per_day
        );
        assert_eq!(on.value(1), young_ts + i64::from(offset) * units_per_day);
        assert!(on.is_null(2));
    }

    #[test]
    fn generalize_over_89_toggle_timestamps_preserve_intervals_when_off_and_top_code_when_on() {
        assert_timestamp_generalize_toggle::<TimestampMicrosecondType>(
            "dob_us",
            MICROS_PER_DAY,
            123_456,
            654_321,
        );
        assert_timestamp_generalize_toggle::<TimestampNanosecondType>(
            "dob_ns",
            NANOS_PER_DAY,
            789,
            987,
        );
    }

    #[test]
    fn standalone_date_shift_array_with_cache_reuses_offsets_across_repeated_keys() {
        let key = SecretBytes::new((1_u8..=32).collect::<Vec<_>>());
        let entity_keys: Vec<Option<Sensitive<String>>> = vec![
            Some(Sensitive::new("PAT-A".to_owned())),
            Some(Sensitive::new("PAT-B".to_owned())),
            Some(Sensitive::new("PAT-A".to_owned())),
            Some(Sensitive::new(String::new())),
            None,
            Some(Sensitive::new("PAT-B".to_owned())),
            Some(Sensitive::new(String::new())),
            None,
            Some(Sensitive::new("PAT-A".to_owned())),
            Some(Sensitive::new("PAT-B".to_owned())),
        ];
        let base_days: Vec<i32> = (0..entity_keys.len())
            .map(|i| 19_000 + i32::try_from(i).expect("i32"))
            .collect();
        let arr = Date32Array::from(base_days.clone());
        let key_col = EntityKeyColumn::from_slice(&entity_keys);
        let date_ref = DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS);
        let mut stats = DateShiftLookupStats::default();

        let out = date_shift_array_with_cache(
            "visit_date",
            &arr,
            &EntityType::Patient,
            &key_col,
            None,
            &key,
            180,
            false,
            date_ref,
            None,
            None,
            None,
            Some(&mut stats),
        )
        .expect("date shift");
        let out = out
            .as_any()
            .downcast_ref::<Date32Array>()
            .expect("Date32Array");

        // 3 distinct present keys ("PAT-A", "PAT-B", ""); 8 present rows => 3 computations + 5 hits.
        // The 2 None rows bypass the map and return absent_offset directly.
        assert_eq!(stats.computations, 3);
        assert_eq!(stats.cache_hits, 5);

        for (i, ekey) in entity_keys.iter().enumerate() {
            let expected_offset = compute_entity_day_offset_opt(
                &EntityType::Patient,
                ekey.as_ref().map(|s| s.expose_secret().as_str()),
                &key,
                180,
                None,
            );
            assert_eq!(out.value(i), base_days[i] + expected_offset);
        }
        // Empty string key and NULL key must not collide.
        assert_ne!(out.value(3) - base_days[3], out.value(4) - base_days[4]);
    }
}
