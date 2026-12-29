//! Data-free bounded uniform random timestamp generation (`random_timestamp`) for Arrow temporal
//! arrays and scalar leaf values.
//!
//! Supports `Date32`, `Time64(TimeUnit::Nanosecond)`, `Timestamp(TimeUnit::Microsecond, tz)`, and
//! `Timestamp(TimeUnit::Nanosecond, tz)`.
//!
//! - Emits values strictly inside `[start_timestamp, end_timestamp)` adapted to the column's
//!   temporal Arrow type while preserving input Arrow timezone metadata verbatim.
//! - Does not leak source temporal values (data-free generator permitted on sensitive
//!   `lower-env` columns).
//! - When `key` is `Some` (`consistent == true`), derives deterministic 128-bit uniform samples
//!   via domain-separated HMAC-SHA256 (`DOMAIN_RANDOM_TIMESTAMP` or `DOMAIN_RANDOM_TIMESTAMP_REF`).
//! - When `key` is `None` (`consistent == false`), lazily seeds a counter-mode `HMAC-SHA256`
//!   CSPRNG stream from OS entropy in zeroized scratch memory.
//! - Preserves SQL `NULL` rows when `preserve_nulls == true` and fills `NULL` rows when
//!   `preserve_nulls == false`.

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::PrimitiveBuilder;
use arrow_array::types::{
    Date32Type, Time64NanosecondType, TimestampMicrosecondType, TimestampNanosecondType,
};
use arrow_array::{Array, ArrayRef, ArrowPrimitiveType, PrimitiveArray};
use arrow_schema::{DataType, TimeUnit};
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{
    EntityType, PolicyError, TemporalBounds, parse_temporal_bounds_any,
    parse_temporal_bounds_for_type,
};
use unbak_types::LogicalType;
use zeroize::Zeroizing;

use crate::csprng::CsprngStream;
use crate::date_shift::{MICROS_PER_DAY, NANOS_PER_DAY, civil_from_days};
use crate::downcast;
use crate::entity::{
    DOMAIN_RANDOM_TIMESTAMP, DOMAIN_RANDOM_TIMESTAMP_REF, ENTITY_KEY_ABSENT_TAG,
    ENTITY_KEY_PRESENT_TAG, EntityKeyColumn, FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const OP_RANDOM_TIMESTAMP: &str = "random_timestamp";

/// Precompiled HMAC-SHA256 prefix state for a keyed `ColumnRule::RandomTimestamp` rule.
pub(crate) enum CompiledRandomTimestampPrefixes {
    SelfConsistent(FramedHmacPrefix),
    CrossColumn {
        present_prefix: FramedHmacPrefix,
        absent_bits: u128,
    },
}

impl fmt::Debug for CompiledRandomTimestampPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SelfConsistent(_) => {
                f.write_str("CompiledRandomTimestampPrefixes::SelfConsistent(<redacted>)")
            }
            Self::CrossColumn { .. } => {
                f.write_str("CompiledRandomTimestampPrefixes::CrossColumn(<redacted>)")
            }
        }
    }
}

fn digest_to_u128(digest: &[u8; 32]) -> u128 {
    let mut raw = Zeroizing::new([0_u8; 16]);
    raw.copy_from_slice(&digest[..16]);
    u128::from_be_bytes(*raw)
}

impl CompiledRandomTimestampPrefixes {
    #[must_use]
    pub(crate) fn compile(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        cross_column: bool,
    ) -> Self {
        if cross_column {
            let ref_base = FramedHmacPrefix::new(key, DOMAIN_RANDOM_TIMESTAMP_REF)
                .with_part(entity_type.domain_tag().as_bytes())
                .with_part(column.as_bytes());
            let present_prefix = ref_base.with_part(ENTITY_KEY_PRESENT_TAG);
            let absent_digest = Zeroizing::new(ref_base.finalize_with(&[ENTITY_KEY_ABSENT_TAG]));
            let absent_bits = digest_to_u128(&absent_digest);
            Self::CrossColumn {
                present_prefix,
                absent_bits,
            }
        } else {
            Self::SelfConsistent(
                FramedHmacPrefix::new(key, DOMAIN_RANDOM_TIMESTAMP)
                    .with_part(entity_type.domain_tag().as_bytes())
                    .with_part(column.as_bytes()),
            )
        }
    }
}

enum RandomTimestampSampler<'a> {
    Unkeyed,
    SelfConsistent(&'a FramedHmacPrefix),
    CrossColumn {
        present_prefix: &'a FramedHmacPrefix,
        absent_bits: u128,
        ref_keys: &'a EntityKeyColumn<'a>,
        row_indices: Option<&'a [usize]>,
    },
}

impl RandomTimestampSampler<'_> {
    fn sample_u128(
        &self,
        column: &str,
        row: usize,
        canonical_value_bytes: &[u8],
        rng: &mut CsprngStream,
    ) -> Result<u128> {
        match self {
            Self::Unkeyed => {
                let hi = rng.next_u64(column, OP_RANDOM_TIMESTAMP)?;
                let lo = rng.next_u64(column, OP_RANDOM_TIMESTAMP)?;
                Ok((u128::from(hi) << 64) | u128::from(lo))
            }
            Self::SelfConsistent(prefix) => {
                let digest = Zeroizing::new(prefix.finalize_with(&[canonical_value_bytes]));
                Ok(digest_to_u128(&digest))
            }
            Self::CrossColumn {
                present_prefix,
                absent_bits,
                ref_keys,
                row_indices,
            } => {
                let row_idx = row_indices.map_or(row, |idxs| idxs[row]);
                match ref_keys.get(row_idx) {
                    Some(ref_val) => {
                        let digest =
                            Zeroizing::new(present_prefix.finalize_with(&[ref_val.as_bytes()]));
                        Ok(digest_to_u128(&digest))
                    }
                    None => Ok(*absent_bits),
                }
            }
        }
    }
}

/// Map 128 uniform bits onto an offset strictly in `[0, span)`.
fn map_u128_to_span(bits: u128, span: u128) -> u128 {
    debug_assert!(span > 0);
    if span == 1 {
        return 0;
    }
    if span <= u128::from(u64::MAX) {
        // Lemire's fixed-point multiply-shift using top 64 bits.
        let top64 = bits >> 64;
        (top64 * span) >> 64
    } else {
        bits % span
    }
}

/// Map 128 uniform bits onto an `i64` strictly inside `[start, end)` without signed overflow,
/// even for wide pre-1970 to post-2000 ranges spanning `i64::MIN..i64::MAX`.
fn map_bits_to_i64(column: &str, bits: u128, start: i64, end: i64) -> Result<i64> {
    let span = u128::from(end.abs_diff(start));
    let offset = map_u128_to_span(bits, span);
    let value_i128 = i128::from(start)
        .checked_add_unsigned(offset)
        .ok_or_else(|| DeidError::IntegerOverflow {
            column: column.to_owned(),
            operation: OP_RANDOM_TIMESTAMP,
        })?;
    i64::try_from(value_i128).map_err(|_| DeidError::IntegerOverflow {
        column: column.to_owned(),
        operation: OP_RANDOM_TIMESTAMP,
    })
}

/// Map 128 uniform bits onto an `i32` strictly inside `[start, end)` without signed overflow.
fn map_bits_to_i32(column: &str, bits: u128, start: i32, end: i32) -> Result<i32> {
    let span = u128::from(end.abs_diff(start));
    let offset = map_u128_to_span(bits, span);
    let value_i64 = i64::from(start)
        .checked_add_unsigned(u64::try_from(offset).unwrap_or(0))
        .ok_or_else(|| DeidError::IntegerOverflow {
            column: column.to_owned(),
            operation: OP_RANDOM_TIMESTAMP,
        })?;
    i32::try_from(value_i64).map_err(|_| DeidError::IntegerOverflow {
        column: column.to_owned(),
        operation: OP_RANDOM_TIMESTAMP,
    })
}

fn invalid_bounds_err(column: &str, reason: String) -> DeidError {
    DeidError::Policy(PolicyError::InvalidRule {
        table: "<runtime>".to_owned(),
        column: column.to_owned(),
        reason,
    })
}

fn validate_ref_keys_len(
    column: &str,
    array_len: usize,
    ref_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
) -> Result<()> {
    if let Some(rk) = ref_keys {
        if let Some(idxs) = row_indices {
            if idxs.len() != array_len {
                return Err(DeidError::LengthMismatch {
                    column: column.to_owned(),
                    expected: array_len,
                    actual: idxs.len(),
                });
            }
        } else if rk.len() != array_len {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: array_len,
                actual: rk.len(),
            });
        }
    }
    Ok(())
}

fn resolve_sampler<'a>(
    column: &str,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&'a EntityKeyColumn<'a>>,
    row_indices: Option<&'a [usize]>,
    precompiled: Option<&'a CompiledRandomTimestampPrefixes>,
    owned_prefixes: &'a mut Option<CompiledRandomTimestampPrefixes>,
) -> RandomTimestampSampler<'a> {
    let Some(secret_key) = key else {
        return RandomTimestampSampler::Unkeyed;
    };
    let prefixes = match (precompiled, ref_keys.is_some()) {
        (Some(p @ CompiledRandomTimestampPrefixes::CrossColumn { .. }), true)
        | (Some(p @ CompiledRandomTimestampPrefixes::SelfConsistent(_)), false) => p,
        _ => owned_prefixes.insert(CompiledRandomTimestampPrefixes::compile(
            column,
            entity_type,
            secret_key,
            ref_keys.is_some(),
        )),
    };
    match (prefixes, ref_keys) {
        (
            CompiledRandomTimestampPrefixes::CrossColumn {
                present_prefix,
                absent_bits,
            },
            Some(rk),
        ) => RandomTimestampSampler::CrossColumn {
            present_prefix,
            absent_bits: *absent_bits,
            ref_keys: rk,
            row_indices,
        },
        (CompiledRandomTimestampPrefixes::SelfConsistent(prefix), None) => {
            RandomTimestampSampler::SelfConsistent(prefix)
        }
        _ => RandomTimestampSampler::Unkeyed,
    }
}

struct ArraySampleCtx<'a> {
    column: &'a str,
    array: &'a dyn Array,
    preserve_nulls: bool,
    sampler: &'a RandomTimestampSampler<'a>,
}

fn sample_primitive_array<T, B, FBytes, FMap>(
    ctx: &ArraySampleCtx<'_>,
    rng: &mut CsprngStream,
    to_canonical_bytes: FBytes,
    map_bits: FMap,
) -> Result<PrimitiveArray<T>>
where
    T: ArrowPrimitiveType,
    B: AsRef<[u8]>,
    FBytes: Fn(T::Native) -> B,
    FMap: Fn(u128) -> Result<T::Native>,
{
    let arr = downcast::<PrimitiveArray<T>>(ctx.array, ctx.column, OP_RANDOM_TIMESTAMP)?;
    let mut builder = PrimitiveBuilder::<T>::with_capacity(arr.len());
    for i in 0..arr.len() {
        if arr.is_null(i) {
            if ctx.preserve_nulls {
                builder.append_null();
                continue;
            }
            let bits = ctx
                .sampler
                .sample_u128(ctx.column, i, ENTITY_KEY_ABSENT_TAG, rng)?;
            builder.append_value(map_bits(bits)?);
            continue;
        }
        let canonical = to_canonical_bytes(arr.value(i));
        let bits = ctx
            .sampler
            .sample_u128(ctx.column, i, canonical.as_ref(), rng)?;
        builder.append_value(map_bits(bits)?);
    }
    Ok(builder.finish())
}

fn format_date32_iso(days: i32) -> String {
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

fn format_time64_nanos_iso(nanos: i64) -> String {
    let total_secs = nanos / 1_000_000_000;
    let subsec = nanos % 1_000_000_000;
    let hour = total_secs / 3600;
    let minute = (total_secs % 3600) / 60;
    let second = total_secs % 60;
    if subsec == 0 {
        format!("{hour:02}:{minute:02}:{second:02}")
    } else {
        format!("{hour:02}:{minute:02}:{second:02}.{subsec:09}")
    }
}

fn format_timestamp_micros_iso(micros: i64) -> String {
    let days_i64 = micros.div_euclid(MICROS_PER_DAY);
    let rem_micros = micros.rem_euclid(MICROS_PER_DAY);
    let days = i32::try_from(days_i64).unwrap_or(0);
    let (year, month, day) = civil_from_days(days);
    let total_secs = rem_micros / 1_000_000;
    let subsec = rem_micros % 1_000_000;
    let hour = total_secs / 3600;
    let minute = (total_secs % 3600) / 60;
    let second = total_secs % 60;
    if subsec == 0 {
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
    } else {
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{subsec:06}Z")
    }
}

fn format_timestamp_nanos_iso(nanos: i64) -> String {
    let days_i64 = nanos.div_euclid(NANOS_PER_DAY);
    let rem_nanos = nanos.rem_euclid(NANOS_PER_DAY);
    let days = i32::try_from(days_i64).unwrap_or(0);
    let (year, month, day) = civil_from_days(days);
    let total_secs = rem_nanos / 1_000_000_000;
    let subsec = rem_nanos % 1_000_000_000;
    let hour = total_secs / 3600;
    let minute = (total_secs % 3600) / 60;
    let second = total_secs % 60;
    if subsec == 0 {
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
    } else {
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{subsec:09}Z")
    }
}

/// Generate a single bounded ISO 8601 temporal string in `[start_timestamp, end_timestamp)`
/// (used for JSON/XML/HTML/CSV/regex leaf sub-rules).
///
/// # Errors
/// Returns [`DeidError::Policy`] if bounds fail to parse or `start >= end`, or
/// [`DeidError::RngFailed`] if OS CSPRNG fails in unkeyed mode.
pub(crate) fn random_timestamp_scalar_str(
    column: &str,
    canonical_value_bytes: &[u8],
    bounds: TemporalBounds,
    consistent_prefix: Option<&FramedHmacPrefix>,
    rng: &mut CsprngStream,
) -> Result<String> {
    let sampler = consistent_prefix.map_or(
        RandomTimestampSampler::Unkeyed,
        RandomTimestampSampler::SelfConsistent,
    );
    let bits = sampler.sample_u128(column, 0, canonical_value_bytes, rng)?;
    match bounds {
        TemporalBounds::Date32 { start, end } => {
            let v = map_bits_to_i32(column, bits, start, end)?;
            Ok(format_date32_iso(v))
        }
        TemporalBounds::Time64Nanosecond { start, end } => {
            let v = map_bits_to_i64(column, bits, start, end)?;
            Ok(format_time64_nanos_iso(v))
        }
        TemporalBounds::TimestampMicrosecond { start, end } => {
            let v = map_bits_to_i64(column, bits, start, end)?;
            Ok(format_timestamp_micros_iso(v))
        }
        TemporalBounds::TimestampNanosecond { start, end } => {
            let v = map_bits_to_i64(column, bits, start, end)?;
            Ok(format_timestamp_nanos_iso(v))
        }
    }
}

/// Parse semi-structured leaf bounds when no Arrow column type is known.
pub(crate) fn parse_leaf_temporal_bounds(
    column: &str,
    start_timestamp: &str,
    end_timestamp: &str,
) -> Result<TemporalBounds> {
    parse_temporal_bounds_any(start_timestamp, end_timestamp)
        .map_err(|reason| invalid_bounds_err(column, format!("`random_timestamp`: {reason}")))
}

/// Generate data-free bounded random temporal values in `[start_timestamp, end_timestamp)` for an
/// Arrow temporal array.
///
/// Supports `Date32`, `Time64(Nanosecond)`, `Timestamp(Microsecond, tz)`, and
/// `Timestamp(Nanosecond, tz)` while preserving input Arrow timezone metadata.
///
/// # Errors
/// - [`DeidError::UnsupportedType`] if `array` is not a supported temporal Arrow type.
/// - [`DeidError::Policy`] if `start_timestamp` or `end_timestamp` is invalid for the column type
///   or `start_timestamp >= end_timestamp`.
/// - [`DeidError::LengthMismatch`] if `ref_keys` length mismatches `array.len()`.
/// - [`DeidError::RngFailed`] if OS CSPRNG fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub fn random_timestamp_array(
    column: &str,
    array: &dyn Array,
    start_timestamp: &str,
    end_timestamp: &str,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&[Option<Sensitive<String>>]>,
) -> Result<ArrayRef> {
    let mut rng = CsprngStream::default();
    let ek_col = ref_keys.map(EntityKeyColumn::from_slice);
    random_timestamp_array_with_ref(
        column,
        array,
        start_timestamp,
        end_timestamp,
        preserve_nulls,
        entity_type,
        key,
        ek_col.as_ref(),
        None,
        None,
        &mut rng,
    )
}

fn parse_bounds_for_arrow_type(
    column: &str,
    data_type: &DataType,
    start_timestamp: &str,
    end_timestamp: &str,
) -> Result<TemporalBounds> {
    let logical_type = match data_type {
        DataType::Date32 => LogicalType::Date32,
        DataType::Time64(TimeUnit::Nanosecond) => LogicalType::Time64Nanosecond,
        DataType::Timestamp(TimeUnit::Microsecond, _) => LogicalType::TimestampMicrosecond,
        DataType::Timestamp(TimeUnit::Nanosecond, _) => LogicalType::TimestampNanosecond,
        other => {
            return Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: OP_RANDOM_TIMESTAMP,
                data_type: format!("{other:?}"),
            });
        }
    };
    parse_temporal_bounds_for_type(&logical_type, start_timestamp, end_timestamp)
        .map_err(|reason| invalid_bounds_err(column, format!("`random_timestamp`: {reason}")))
}

#[expect(clippy::too_many_arguments)]
pub(crate) fn random_timestamp_array_with_ref(
    column: &str,
    array: &dyn Array,
    start_timestamp: &str,
    end_timestamp: &str,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    precompiled: Option<&CompiledRandomTimestampPrefixes>,
    rng: &mut CsprngStream,
) -> Result<ArrayRef> {
    validate_ref_keys_len(column, array.len(), ref_keys, row_indices)?;
    let bounds =
        parse_bounds_for_arrow_type(column, array.data_type(), start_timestamp, end_timestamp)?;

    let mut owned_prefixes = None;
    let sampler = resolve_sampler(
        column,
        entity_type,
        key,
        ref_keys,
        row_indices,
        precompiled,
        &mut owned_prefixes,
    );
    let ctx = ArraySampleCtx {
        column,
        array,
        preserve_nulls,
        sampler: &sampler,
    };

    match (array.data_type(), bounds) {
        (DataType::Date32, TemporalBounds::Date32 { start, end }) => {
            let out = sample_primitive_array::<Date32Type, [u8; 4], _, _>(
                &ctx,
                rng,
                i32::to_be_bytes,
                |bits| map_bits_to_i32(column, bits, start, end),
            )?;
            Ok(Arc::new(out))
        }
        (
            DataType::Time64(TimeUnit::Nanosecond),
            TemporalBounds::Time64Nanosecond { start, end },
        ) => {
            let out = sample_primitive_array::<Time64NanosecondType, [u8; 8], _, _>(
                &ctx,
                rng,
                i64::to_be_bytes,
                |bits| map_bits_to_i64(column, bits, start, end),
            )?;
            Ok(Arc::new(out))
        }
        (
            DataType::Timestamp(TimeUnit::Microsecond, tz),
            TemporalBounds::TimestampMicrosecond { start, end },
        ) => {
            let out = sample_primitive_array::<TimestampMicrosecondType, [u8; 8], _, _>(
                &ctx,
                rng,
                i64::to_be_bytes,
                |bits| map_bits_to_i64(column, bits, start, end),
            )?
            .with_timezone_opt(tz.clone());
            Ok(Arc::new(out))
        }
        (
            DataType::Timestamp(TimeUnit::Nanosecond, tz),
            TemporalBounds::TimestampNanosecond { start, end },
        ) => {
            let out = sample_primitive_array::<TimestampNanosecondType, [u8; 8], _, _>(
                &ctx,
                rng,
                i64::to_be_bytes,
                |bits| map_bits_to_i64(column, bits, start, end),
            )?
            .with_timezone_opt(tz.clone());
            Ok(Arc::new(out))
        }
        _ => unreachable!("parse_bounds_for_arrow_type validates exact data_type/bounds pairing"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{
        Date32Array, StringArray, Time64NanosecondArray, TimestampMicrosecondArray,
        TimestampNanosecondArray,
    };

    fn test_key() -> SecretBytes {
        SecretBytes::new((0_u8..32).collect::<Vec<u8>>())
    }

    #[test]
    fn date32_bounds_and_null_handling() {
        let input = Date32Array::from(vec![Some(19_000), None, Some(19_500), Some(20_000)]);
        let TemporalBounds::Date32 { start, end } =
            parse_temporal_bounds_for_type(&LogicalType::Date32, "2024-01-01", "2026-01-01")
                .unwrap()
        else {
            unreachable!();
        };

        let preserved = random_timestamp_array(
            "admitted_date",
            &input,
            "2024-01-01",
            "2026-01-01",
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        let out = preserved.as_any().downcast_ref::<Date32Array>().unwrap();
        assert!(out.is_null(1));
        for idx in [0, 2, 3] {
            let v = out.value(idx);
            assert!(
                v >= start && v < end,
                "Date32 value {v} outside [{start}, {end})"
            );
        }

        let filled = random_timestamp_array(
            "admitted_date",
            &input,
            "2024-01-01",
            "2026-01-01",
            false,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        let out_filled = filled.as_any().downcast_ref::<Date32Array>().unwrap();
        assert!(!out_filled.is_null(1));
        let v = out_filled.value(1);
        assert!(v >= start && v < end);
    }

    #[test]
    fn time64_nanosecond_bounds() {
        let input = Time64NanosecondArray::from(vec![Some(0), Some(43_200_000_000_000), None]);
        let TemporalBounds::Time64Nanosecond { start, end } = parse_temporal_bounds_for_type(
            &LogicalType::Time64Nanosecond,
            "08:00:00",
            "17:30:00.500",
        )
        .unwrap() else {
            unreachable!();
        };

        let out_arr = random_timestamp_array(
            "checkin_time",
            &input,
            "08:00:00",
            "17:30:00.500",
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        let out = out_arr
            .as_any()
            .downcast_ref::<Time64NanosecondArray>()
            .unwrap();
        assert!(out.is_null(2));
        for idx in [0, 1] {
            let v = out.value(idx);
            assert!(v >= start && v < end);
        }
    }

    #[test]
    fn timestamp_micros_and_nanos_preserve_timezone_and_wide_pre1970_range() {
        let tz: Arc<str> = Arc::from("America/New_York");
        let micros_in = TimestampMicrosecondArray::from(vec![Some(0), Some(1_700_000_000_000_000)])
            .with_timezone(Arc::clone(&tz));
        let TemporalBounds::TimestampMicrosecond {
            start: us_start,
            end: us_end,
        } = parse_temporal_bounds_for_type(
            &LogicalType::TimestampMicrosecond,
            "1920-01-01T00:00:00Z",
            "2050-01-01T00:00:00Z",
        )
        .unwrap()
        else {
            unreachable!();
        };
        let micros_out = random_timestamp_array(
            "admitted_at",
            &micros_in,
            "1920-01-01T00:00:00Z",
            "2050-01-01T00:00:00Z",
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            micros_out.data_type(),
            &DataType::Timestamp(TimeUnit::Microsecond, Some(Arc::clone(&tz)))
        );
        let micros_arr = micros_out
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        for idx in 0..micros_arr.len() {
            let v = micros_arr.value(idx);
            assert!(v >= us_start && v < us_end);
        }

        // Wide TimestampNanosecond range from pre-1970 to post-2000 (tests i128/abs_diff overflow safety).
        let utc: Arc<str> = Arc::from("UTC");
        let nanos_in =
            TimestampNanosecondArray::from(vec![Some(0), Some(1_700_000_000_000_000_000)])
                .with_timezone(Arc::clone(&utc));
        let TemporalBounds::TimestampNanosecond {
            start: ns_start,
            end: ns_end,
        } = parse_temporal_bounds_for_type(
            &LogicalType::TimestampNanosecond,
            "1700-01-01T00:00:00Z",
            "2250-01-01T00:00:00Z",
        )
        .unwrap()
        else {
            unreachable!();
        };
        let nanos_out = random_timestamp_array(
            "created_ns",
            &nanos_in,
            "1700-01-01T00:00:00Z",
            "2250-01-01T00:00:00Z",
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            nanos_out.data_type(),
            &DataType::Timestamp(TimeUnit::Nanosecond, Some(utc))
        );
        let nanos_arr = nanos_out
            .as_any()
            .downcast_ref::<TimestampNanosecondArray>()
            .unwrap();
        for idx in 0..nanos_arr.len() {
            let v = nanos_arr.value(idx);
            assert!(v >= ns_start && v < ns_end);
        }
    }

    #[test]
    fn keyed_self_consistent_and_cross_column_determinism() {
        let key = test_key();
        let input = TimestampMicrosecondArray::from(vec![
            Some(1_700_000_000_000_000),
            Some(1_700_000_000_000_000),
            Some(1_710_000_000_000_000),
        ]);

        let run1 = random_timestamp_array(
            "admitted_at",
            &input,
            "2024-01-01T00:00:00Z",
            "2026-01-01T00:00:00Z",
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .unwrap();
        let run2 = random_timestamp_array(
            "admitted_at",
            &input,
            "2024-01-01T00:00:00Z",
            "2026-01-01T00:00:00Z",
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .unwrap();
        let a1 = run1
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        let a2 = run2
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        assert_eq!(a1.value(0), a2.value(0));
        assert_eq!(a1.value(0), a1.value(1));
        assert_ne!(a1.value(0), a1.value(2));

        // Cross-column consistent_with: matching ref keys produce identical timestamps even when
        // source timestamps differ.
        let ref_keys = vec![
            Some(Sensitive::new("pat-1".to_owned())),
            Some(Sensitive::new("pat-2".to_owned())),
            Some(Sensitive::new("pat-1".to_owned())),
        ];
        let diff_input = TimestampMicrosecondArray::from(vec![
            Some(1_700_000_000_000_000),
            Some(1_700_000_000_000_000),
            Some(1_720_000_000_000_000),
        ]);
        let cross = random_timestamp_array(
            "admitted_at",
            &diff_input,
            "2024-01-01T00:00:00Z",
            "2026-01-01T00:00:00Z",
            true,
            &EntityType::Patient,
            Some(&key),
            Some(&ref_keys),
        )
        .unwrap();
        let ca = cross
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        assert_eq!(ca.value(0), ca.value(2));
        assert_ne!(ca.value(0), ca.value(1));
    }

    #[test]
    fn rejects_invalid_bounds_and_unsupported_types() {
        let input = Date32Array::from(vec![Some(19_000)]);
        assert!(
            random_timestamp_array(
                "d",
                &input,
                "2025-01-01",
                "2025-01-01",
                true,
                &EntityType::Patient,
                None,
                None,
            )
            .is_err()
        );
        assert!(
            random_timestamp_array(
                "d",
                &input,
                "2026-01-01",
                "2025-01-01",
                true,
                &EntityType::Patient,
                None,
                None,
            )
            .is_err()
        );
        let str_arr = StringArray::from(vec![Some("2025-01-01")]);
        assert!(matches!(
            random_timestamp_array(
                "s",
                &str_arr,
                "2024-01-01",
                "2026-01-01",
                true,
                &EntityType::Patient,
                None,
                None,
            ),
            Err(DeidError::UnsupportedType { .. })
        ));
    }
}
