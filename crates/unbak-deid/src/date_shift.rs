//! Per-entity deterministic date/timestamp shifting, HIPAA Safe Harbor DOB > 89 bucketing,
//! and optional `patient ↔ member` link inheritance (plan §3.4).

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::{Date32Builder, PrimitiveBuilder};
use arrow_array::types::{ArrowTimestampType, TimestampMicrosecondType, TimestampNanosecondType};
use arrow_array::{Array, ArrayRef, Date32Array, PrimitiveArray};
use arrow_schema::{DataType, TimeUnit};
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::EntityType;

use crate::downcast;
use crate::entity::{
    DOMAIN_DATE_SHIFT, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    EntityLinkMap, FramedHmacPrefix, hmac_sha256_framed,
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

/// Cache key for per-batch date-shift offset vectors shared across columnar and semi-structured
/// date rules.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct DateOffsetCacheKey<'a> {
    pub(crate) entity_key_column: &'a str,
    pub(crate) entity_type: &'a EntityType,
    pub(crate) key_ref: &'a str,
    pub(crate) max_days: u16,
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
        let absent_digest = primary_entity.finalize_with(&[ENTITY_KEY_ABSENT_TAG]);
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

    pub(crate) fn offset_for(
        &self,
        entity_type: &EntityType,
        entity_opt: Option<&str>,
        links: Option<&EntityLinkMap>,
    ) -> i32 {
        let Some(ekey) = entity_opt else {
            return self.absent_offset;
        };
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

/// Precomputed reference-date calendar components and Safe Harbor 90+ bucket day.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DateShiftRef {
    pub(crate) ref_civil: (i32, u32, u32),
    pub(crate) top_code_days: i32,
}

impl DateShiftRef {
    #[must_use]
    pub(crate) fn from_reference_date_days(reference_date_days: i32) -> Self {
        let ref_civil = civil_from_days(reference_date_days);
        let top_code_days = days_from_civil(ref_civil.0 - 90, 1, 1);
        Self {
            ref_civil,
            top_code_days,
        }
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
    prefixes: Option<DateShiftPrefixes>,
    cached_offsets: Option<&'a mut [i32]>,
    #[cfg(test)]
    stats: Option<&'a mut DateShiftLookupStats>,
}

impl OffsetLookup<'_> {
    fn offset_for_row(&mut self, orig_row: usize) -> i32 {
        if let Some(cache) = self.cached_offsets.as_deref_mut()
            && let Some(slot) = cache.get_mut(orig_row)
        {
            if *slot != 0 {
                #[cfg(test)]
                if let Some(stats) = self.stats.as_deref_mut() {
                    stats.cache_hits += 1;
                }
                return *slot;
            }
            let prefixes = self.prefixes.get_or_insert_with(|| {
                DateShiftPrefixes::new(self.key, self.entity_type, self.max_days)
            });
            let offset =
                prefixes.offset_for(self.entity_type, self.entity_keys.get(orig_row), self.links);
            *slot = offset;
            #[cfg(test)]
            if let Some(stats) = self.stats.as_deref_mut() {
                stats.computations += 1;
            }
            return offset;
        }
        let prefixes = self.prefixes.get_or_insert_with(|| {
            DateShiftPrefixes::new(self.key, self.entity_type, self.max_days)
        });
        #[cfg(test)]
        if let Some(stats) = self.stats.as_deref_mut() {
            stats.computations += 1;
        }
        prefixes.offset_for(self.entity_type, self.entity_keys.get(orig_row), self.links)
    }
}

#[allow(clippy::too_many_arguments)]
fn shift_timestamp_value(
    column: &str,
    value: i64,
    units_per_day: i64,
    orig_row: usize,
    lookup: &mut OffsetLookup<'_>,
    generalize_over_89: bool,
    date_ref: DateShiftRef,
) -> Result<i64> {
    let day =
        i32::try_from(value.div_euclid(units_per_day)).map_err(|_| DeidError::DateOverflow {
            column: column.to_owned(),
        })?;
    if generalize_over_89 && is_age_over_89_with_ref(day, date_ref.ref_civil) {
        return i64::from(date_ref.top_code_days)
            .checked_mul(units_per_day)
            .ok_or_else(|| DeidError::DateOverflow {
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

#[allow(clippy::too_many_arguments)]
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
                generalize_over_89,
                date_ref,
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
#[allow(clippy::too_many_arguments)]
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
        #[cfg(test)]
        None,
    )
}

/// Apply per-entity date shift using a borrowed [`EntityKeyColumn`], hoisted [`DateShiftRef`],
/// optional sparse `row_indices`, and optional per-batch offset cache (`0_i32` sentinel).
#[allow(clippy::too_many_arguments)]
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
    cached_offsets: Option<&mut [i32]>,
    #[cfg(test)] stats: Option<&mut DateShiftLookupStats>,
) -> Result<ArrayRef> {
    let n = array.len();
    let actual_key_len = row_indices.map_or_else(|| entity_keys.len(), <[usize]>::len);
    if actual_key_len != n {
        return Err(DeidError::LengthMismatch {
            column: column.to_owned(),
            expected: n,
            actual: actual_key_len,
        });
    }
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

    let mut lookup = OffsetLookup {
        entity_type,
        entity_keys,
        key,
        max_days,
        links,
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
                    if generalize_over_89 && is_age_over_89_with_ref(day, date_ref.ref_civil) {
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
/// relative to a precomputed `(ref_y, ref_m, ref_d)` proleptic Gregorian reference date.
#[must_use]
pub(crate) fn is_age_over_89_with_ref(
    dob_days: i32,
    (ref_y, ref_m, ref_d): (i32, u32, u32),
) -> bool {
    let (dob_y, dob_m, dob_d) = civil_from_days(dob_days);
    let mut age = ref_y - dob_y;
    if (ref_m, ref_d) < (dob_m, dob_d) {
        age -= 1;
    }
    age > 89
}

/// Returns `true` if a date of birth `dob_days` represents an age strictly greater than 89 years
/// relative to `reference_date_days` (HIPAA Safe Harbor §164.514(b)(2)(i)(C)).
#[must_use]
pub fn is_age_over_89(dob_days: i32, reference_date_days: i32) -> bool {
    is_age_over_89_with_ref(dob_days, civil_from_days(reference_date_days))
}

/// Safe Harbor 90+ bucket sentinel date: January 1st of `(reference_year - 90)`.
#[must_use]
pub fn safe_harbor_over_89_bucket_day(reference_date_days: i32) -> i32 {
    let (ref_y, _, _) = civil_from_days(reference_date_days);
    days_from_civil(ref_y - 90, 1, 1)
}

/// Convert a proleptic Gregorian `(year, month, day)` date to signed days since `1970-01-01`
/// (Howard Hinnant's algorithm).
#[must_use]
pub fn days_from_civil(year: i32, month: u32, day: u32) -> i32 {
    let y = i64::from(year) - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    #[allow(clippy::cast_possible_truncation)]
    {
        days as i32
    }
}

/// Convert signed days since `1970-01-01` to proleptic Gregorian `(year, month, day)`
/// (Howard Hinnant's algorithm).
#[must_use]
pub fn civil_from_days(days: i32) -> (i32, u32, u32) {
    let z = i64::from(days) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + i64::from(m <= 2);
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    {
        (year as i32, m as u32, d as u32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_age_over_89_with_ref_matches_is_age_over_89_across_leap_years_and_boundaries() {
        let reference_dates = [
            days_from_civil(2026, 1, 1),
            days_from_civil(2026, 2, 28),
            days_from_civil(2026, 3, 1),
            days_from_civil(2024, 2, 29),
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
            days_from_civil(1990, 6, 15),
        ];

        for ref_days in reference_dates {
            let date_ref = DateShiftRef::from_reference_date_days(ref_days);
            assert_eq!(
                date_ref.top_code_days,
                safe_harbor_over_89_bucket_day(ref_days)
            );
            for dob in dob_dates {
                assert_eq!(
                    is_age_over_89_with_ref(dob, date_ref.ref_civil),
                    is_age_over_89(dob, ref_days),
                    "mismatch for dob={dob} ref_days={ref_days}"
                );
            }
        }
    }
}
