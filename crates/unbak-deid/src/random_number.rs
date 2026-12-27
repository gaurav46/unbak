//! Data-free bounded uniform random number generation (`random_number`) for Arrow numeric arrays
//! and scalar leaf values.
//!
//! Supports `Int8`, `Int16`, `Int32`, `Int64`, `UInt8`, `Float32`, `Float64`, and `Decimal128`.
//!
//! - Emits values strictly inside `[min, max)` adapted to the column's Arrow type and precision.
//! - Does not leak source numeric magnitudes (data-free generator permitted on sensitive
//!   `lower-env` columns).
//! - When `key` is `Some` (`consistent == true`), derives deterministic 128-bit uniform samples
//!   via domain-separated HMAC-SHA256 (`DOMAIN_RANDOM_NUMBER` or `DOMAIN_RANDOM_NUMBER_REF`).
//! - When `key` is `None` (`consistent == false`), lazily seeds a counter-mode `HMAC-SHA256`
//!   CSPRNG stream from OS entropy in zeroized scratch memory.
//! - Preserves SQL `NULL` rows when `preserve_nulls == true` and fills `NULL` rows when
//!   `preserve_nulls == false`.

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::{Decimal128Builder, PrimitiveBuilder};
use arrow_array::types::{
    Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type, UInt8Type,
};
use arrow_array::{Array, ArrayRef, ArrowPrimitiveType, PrimitiveArray};
use arrow_schema::DataType;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{EntityType, FiniteF64, PolicyError};
use zeroize::Zeroizing;

use crate::csprng::CsprngStream;
use crate::downcast;
use crate::entity::{
    DOMAIN_RANDOM_NUMBER, DOMAIN_RANDOM_NUMBER_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG,
    EntityKeyColumn, FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const OP_RANDOM_NUMBER: &str = "random_number";

/// Precompiled HMAC-SHA256 prefix state for a keyed `ColumnRule::RandomNumber` rule.
pub(crate) enum CompiledRandomNumberPrefixes {
    SelfConsistent(FramedHmacPrefix),
    CrossColumn {
        present_prefix: FramedHmacPrefix,
        absent_bits: u128,
    },
}

impl fmt::Debug for CompiledRandomNumberPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SelfConsistent(_) => {
                f.write_str("CompiledRandomNumberPrefixes::SelfConsistent(<redacted>)")
            }
            Self::CrossColumn { .. } => {
                f.write_str("CompiledRandomNumberPrefixes::CrossColumn(<redacted>)")
            }
        }
    }
}

fn digest_to_u128(digest: &[u8; 32]) -> u128 {
    let mut raw = Zeroizing::new([0_u8; 16]);
    raw.copy_from_slice(&digest[..16]);
    u128::from_be_bytes(*raw)
}

impl CompiledRandomNumberPrefixes {
    #[must_use]
    pub(crate) fn compile(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        cross_column: bool,
    ) -> Self {
        if cross_column {
            let ref_base = FramedHmacPrefix::new(key, DOMAIN_RANDOM_NUMBER_REF)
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
                FramedHmacPrefix::new(key, DOMAIN_RANDOM_NUMBER)
                    .with_part(entity_type.domain_tag().as_bytes())
                    .with_part(column.as_bytes()),
            )
        }
    }
}

enum RandomSampler<'a> {
    Unkeyed,
    SelfConsistent(&'a FramedHmacPrefix),
    CrossColumn {
        present_prefix: &'a FramedHmacPrefix,
        absent_bits: u128,
        ref_keys: &'a EntityKeyColumn<'a>,
        row_indices: Option<&'a [usize]>,
    },
}

impl RandomSampler<'_> {
    fn sample_u128(
        &self,
        column: &str,
        row: usize,
        canonical_value_bytes: &[u8],
        rng: &mut CsprngStream,
    ) -> Result<u128> {
        match self {
            Self::Unkeyed => {
                let hi = rng.next_u64(column, OP_RANDOM_NUMBER)?;
                let lo = rng.next_u64(column, OP_RANDOM_NUMBER)?;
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

/// Map 128 uniform bits onto a finite `f64` strictly inside `[min, max)`.
#[expect(clippy::cast_precision_loss)]
fn map_u128_to_f64(bits: u128, min: f64, max: f64) -> f64 {
    let top53 = (bits >> 75) as u64;
    let unit = (top53 as f64) / ((1_u64 << 53) as f64); // strictly in [0.0, 1.0)
    let diff = max - min;
    let mut val = if diff.is_finite() {
        min + unit * diff
    } else {
        min + (unit * max - unit * min)
    };
    if val >= max {
        val = max.next_down();
    }
    if val < min {
        val = min;
    }
    if val == 0.0 { 0.0 } else { val }
}

/// Map 128 uniform bits onto a finite `f32` strictly inside `[min, max)`.
#[expect(clippy::cast_possible_truncation)]
fn map_u128_to_f32(bits: u128, min: f64, max: f64) -> f32 {
    let val_f64 = map_u128_to_f64(bits, min, max);
    let mut val = val_f64.clamp(f64::from(f32::MIN), f64::from(f32::MAX)) as f32;
    if f64::from(val) >= max {
        let down = val.next_down();
        if down.is_finite() && f64::from(down) >= min {
            val = down;
        }
    }
    if f64::from(val) < min {
        let up = val.next_up();
        if up.is_finite() && f64::from(up) < max {
            val = up;
        }
    }
    if val == 0.0 { 0.0 } else { val }
}

fn invalid_bounds_err(column: &str, reason: String) -> DeidError {
    DeidError::Policy(PolicyError::InvalidRule {
        table: "<runtime>".to_owned(),
        column: column.to_owned(),
        reason,
    })
}

#[expect(clippy::cast_possible_truncation, clippy::too_many_arguments)]
fn integer_bounds(
    column: &str,
    type_name: &str,
    min: f64,
    max: f64,
    type_min_f: f64,
    type_max_f: f64,
    type_min_i: i128,
    type_max_i: i128,
) -> Result<(i128, u128)> {
    if min < type_min_f || max > type_max_f {
        return Err(invalid_bounds_err(
            column,
            format!("`random_number` bounds [{min}, {max}) exceed `{type_name}` range"),
        ));
    }
    let lo = (min.ceil() as i128).clamp(type_min_i, type_max_i);
    let hi_excl = (max.ceil() as i128).clamp(type_min_i, type_max_i.saturating_add(1));
    if lo >= hi_excl {
        return Err(invalid_bounds_err(
            column,
            format!(
                "`random_number` bounds [{min}, {max}) contain no representable integer for `{type_name}`"
            ),
        ));
    }
    let span = hi_excl.abs_diff(lo);
    Ok((lo, span))
}

#[expect(clippy::too_many_arguments)]
fn generate_integer_array<T, Conv, ToBytes>(
    column: &str,
    array: &dyn Array,
    type_name: &str,
    min: f64,
    max: f64,
    type_min_f: f64,
    type_max_f: f64,
    type_min_i: i128,
    type_max_i: i128,
    preserve_nulls: bool,
    sampler: &RandomSampler<'_>,
    rng: &mut CsprngStream,
    to_bytes: ToBytes,
    convert: Conv,
) -> Result<ArrayRef>
where
    T: ArrowPrimitiveType,
    ToBytes: Fn(T::Native) -> [u8; 8],
    Conv: Fn(i128) -> T::Native,
{
    let (lo, span) = integer_bounds(
        column, type_name, min, max, type_min_f, type_max_f, type_min_i, type_max_i,
    )?;
    let typed = downcast::<PrimitiveArray<T>>(array, column, OP_RANDOM_NUMBER)?;
    let mut builder = PrimitiveBuilder::<T>::with_capacity(typed.len());
    for row in 0..typed.len() {
        if typed.is_null(row) {
            if preserve_nulls {
                builder.append_null();
            } else {
                let bits = sampler.sample_u128(column, row, ENTITY_KEY_ABSENT_TAG, rng)?;
                let offset = map_u128_to_span(bits, span);
                let val =
                    lo.checked_add_unsigned(offset)
                        .ok_or_else(|| DeidError::IntegerOverflow {
                            column: column.to_owned(),
                            operation: OP_RANDOM_NUMBER,
                        })?;
                builder.append_value(convert(val));
            }
        } else {
            let bytes = to_bytes(typed.value(row));
            let bits = sampler.sample_u128(column, row, &bytes, rng)?;
            let offset = map_u128_to_span(bits, span);
            let val =
                lo.checked_add_unsigned(offset)
                    .ok_or_else(|| DeidError::IntegerOverflow {
                        column: column.to_owned(),
                        operation: OP_RANDOM_NUMBER,
                    })?;
            builder.append_value(convert(val));
        }
    }
    Ok(Arc::new(builder.finish()))
}

/// Generate a single bounded `f64` scalar in `[min, max)` (used for JSON/XML/regex leaf sub-rules).
///
/// # Errors
/// Returns [`DeidError::Policy`] if `min >= max` or bounds are non-finite, or [`DeidError::RngFailed`]
/// if OS CSPRNG fails in unkeyed mode.
pub(crate) fn random_number_scalar_f64(
    column: &str,
    canonical_value_bytes: &[u8],
    min: f64,
    max: f64,
    consistent_prefix: Option<&FramedHmacPrefix>,
    rng: &mut CsprngStream,
) -> Result<f64> {
    if !min.is_finite() || !max.is_finite() || min >= max {
        return Err(invalid_bounds_err(
            column,
            format!("`random_number` requires finite bounds with min ({min}) < max ({max})"),
        ));
    }
    let bits = if let Some(prefix) = consistent_prefix {
        let digest = Zeroizing::new(prefix.finalize_with(&[canonical_value_bytes]));
        digest_to_u128(&digest)
    } else {
        let hi = rng.next_u64(column, OP_RANDOM_NUMBER)?;
        let lo = rng.next_u64(column, OP_RANDOM_NUMBER)?;
        (u128::from(hi) << 64) | u128::from(lo)
    };
    Ok(map_u128_to_f64(bits, min, max))
}

/// Generate data-free bounded random numbers in `[min, max)` for an Arrow numeric array.
///
/// Supports `Int8`, `Int16`, `Int32`, `Int64`, `UInt8`, `Float32`, `Float64`, and `Decimal128`.
///
/// # Errors
/// - [`DeidError::UnsupportedType`] if `array` is not a supported numeric Arrow type.
/// - [`DeidError::Policy`] if `min >= max` or bounds exceed the target type range.
/// - [`DeidError::LengthMismatch`] if `ref_keys` length mismatches `array.len()`.
/// - [`DeidError::RngFailed`] if OS CSPRNG fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub fn random_number_array(
    column: &str,
    array: &dyn Array,
    min: FiniteF64,
    max: FiniteF64,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&[Option<Sensitive<String>>]>,
) -> Result<ArrayRef> {
    let mut rng = CsprngStream::default();
    let ek_col = ref_keys.map(EntityKeyColumn::from_slice);
    random_number_array_with_ref(
        column,
        array,
        min,
        max,
        preserve_nulls,
        entity_type,
        key,
        ek_col.as_ref(),
        None,
        None,
        &mut rng,
    )
}

#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss
)]
pub(crate) fn random_number_array_with_ref(
    column: &str,
    array: &dyn Array,
    min: FiniteF64,
    max: FiniteF64,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    precompiled: Option<&CompiledRandomNumberPrefixes>,
    rng: &mut CsprngStream,
) -> Result<ArrayRef> {
    let min_val = min.get();
    let max_val = max.get();
    if !min_val.is_finite() || !max_val.is_finite() || min_val >= max_val {
        return Err(invalid_bounds_err(
            column,
            format!(
                "`random_number` requires finite bounds with min ({min_val}) < max ({max_val})"
            ),
        ));
    }

    if let Some(rk) = ref_keys {
        if let Some(idxs) = row_indices {
            if idxs.len() != array.len() {
                return Err(DeidError::LengthMismatch {
                    column: column.to_owned(),
                    expected: array.len(),
                    actual: idxs.len(),
                });
            }
        } else if rk.len() != array.len() {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: array.len(),
                actual: rk.len(),
            });
        }
    }

    let owned_prefixes;
    let sampler = match (key, ref_keys) {
        (None, _) => RandomSampler::Unkeyed,
        (Some(k), Some(rk)) => {
            let compiled =
                if let Some(p @ CompiledRandomNumberPrefixes::CrossColumn { .. }) = precompiled {
                    p
                } else {
                    owned_prefixes =
                        CompiledRandomNumberPrefixes::compile(column, entity_type, k, true);
                    &owned_prefixes
                };
            match compiled {
                CompiledRandomNumberPrefixes::CrossColumn {
                    present_prefix,
                    absent_bits,
                } => RandomSampler::CrossColumn {
                    present_prefix,
                    absent_bits: *absent_bits,
                    ref_keys: rk,
                    row_indices,
                },
                CompiledRandomNumberPrefixes::SelfConsistent(_) => unreachable!(),
            }
        }
        (Some(k), None) => {
            let compiled =
                if let Some(p @ CompiledRandomNumberPrefixes::SelfConsistent(_)) = precompiled {
                    p
                } else {
                    owned_prefixes =
                        CompiledRandomNumberPrefixes::compile(column, entity_type, k, false);
                    &owned_prefixes
                };
            match compiled {
                CompiledRandomNumberPrefixes::SelfConsistent(prefix) => {
                    RandomSampler::SelfConsistent(prefix)
                }
                CompiledRandomNumberPrefixes::CrossColumn { .. } => unreachable!(),
            }
        }
    };

    match array.data_type() {
        DataType::Int8 => generate_integer_array::<Int8Type, _, _>(
            column,
            array,
            "Int8",
            min_val,
            max_val,
            f64::from(i8::MIN),
            f64::from(i8::MAX),
            i128::from(i8::MIN),
            i128::from(i8::MAX),
            preserve_nulls,
            &sampler,
            rng,
            |v| i64::from(v).to_be_bytes(),
            |v| v as i8,
        ),
        DataType::Int16 => generate_integer_array::<Int16Type, _, _>(
            column,
            array,
            "Int16",
            min_val,
            max_val,
            f64::from(i16::MIN),
            f64::from(i16::MAX),
            i128::from(i16::MIN),
            i128::from(i16::MAX),
            preserve_nulls,
            &sampler,
            rng,
            |v| i64::from(v).to_be_bytes(),
            |v| v as i16,
        ),
        DataType::Int32 => generate_integer_array::<Int32Type, _, _>(
            column,
            array,
            "Int32",
            min_val,
            max_val,
            f64::from(i32::MIN),
            f64::from(i32::MAX),
            i128::from(i32::MIN),
            i128::from(i32::MAX),
            preserve_nulls,
            &sampler,
            rng,
            |v| i64::from(v).to_be_bytes(),
            |v| v as i32,
        ),
        DataType::Int64 => generate_integer_array::<Int64Type, _, _>(
            column,
            array,
            "Int64",
            min_val,
            max_val,
            i64::MIN as f64,
            i64::MAX as f64,
            i128::from(i64::MIN),
            i128::from(i64::MAX),
            preserve_nulls,
            &sampler,
            rng,
            i64::to_be_bytes,
            |v| v as i64,
        ),
        DataType::UInt8 => generate_integer_array::<UInt8Type, _, _>(
            column,
            array,
            "UInt8",
            min_val,
            max_val,
            0.0,
            f64::from(u8::MAX),
            0,
            i128::from(u8::MAX),
            preserve_nulls,
            &sampler,
            rng,
            |v| u64::from(v).to_be_bytes(),
            |v| u8::try_from(v).unwrap_or(0),
        ),
        DataType::Float32 => {
            if min_val < f64::from(f32::MIN) || max_val > f64::from(f32::MAX) {
                return Err(invalid_bounds_err(
                    column,
                    format!("`random_number` bounds [{min_val}, {max_val}) exceed `Float32` range"),
                ));
            }
            let typed = downcast::<PrimitiveArray<Float32Type>>(array, column, OP_RANDOM_NUMBER)?;
            let mut builder = PrimitiveBuilder::<Float32Type>::with_capacity(typed.len());
            for row in 0..typed.len() {
                if typed.is_null(row) {
                    if preserve_nulls {
                        builder.append_null();
                    } else {
                        let bits = sampler.sample_u128(column, row, ENTITY_KEY_ABSENT_TAG, rng)?;
                        builder.append_value(map_u128_to_f32(bits, min_val, max_val));
                    }
                } else {
                    let raw = f64::from(typed.value(row));
                    let canonical = if raw == 0.0 { 0.0 } else { raw };
                    let bytes = canonical.to_be_bytes();
                    let bits = sampler.sample_u128(column, row, &bytes, rng)?;
                    builder.append_value(map_u128_to_f32(bits, min_val, max_val));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Float64 => {
            let typed = downcast::<PrimitiveArray<Float64Type>>(array, column, OP_RANDOM_NUMBER)?;
            let mut builder = PrimitiveBuilder::<Float64Type>::with_capacity(typed.len());
            for row in 0..typed.len() {
                if typed.is_null(row) {
                    if preserve_nulls {
                        builder.append_null();
                    } else {
                        let bits = sampler.sample_u128(column, row, ENTITY_KEY_ABSENT_TAG, rng)?;
                        builder.append_value(map_u128_to_f64(bits, min_val, max_val));
                    }
                } else {
                    let raw = typed.value(row);
                    let canonical = if raw == 0.0 { 0.0 } else { raw };
                    let bytes = canonical.to_be_bytes();
                    let bits = sampler.sample_u128(column, row, &bytes, rng)?;
                    builder.append_value(map_u128_to_f64(bits, min_val, max_val));
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Decimal128(precision, scale) => {
            let factor = 10_f64.powi(i32::from(*scale));
            let max_abs = 10_i128
                .checked_pow(u32::from(*precision))
                .map_or(i128::MAX, |p| p - 1);
            let max_f = max_abs as f64;
            let max_val_dec = max_f / factor;
            if min_val < -max_val_dec || max_val > max_val_dec {
                return Err(invalid_bounds_err(
                    column,
                    format!(
                        "`random_number` bounds [{min_val}, {max_val}) exceed `Decimal128({precision}, {scale})` range"
                    ),
                ));
            }
            let lo = ((min_val * factor).ceil() as i128).clamp(-max_abs, max_abs);
            let hi_excl =
                ((max_val * factor).ceil() as i128).clamp(-max_abs, max_abs.saturating_add(1));
            if lo >= hi_excl {
                return Err(invalid_bounds_err(
                    column,
                    format!(
                        "`random_number` bounds [{min_val}, {max_val}) contain no representable value for `Decimal128({precision}, {scale})`"
                    ),
                ));
            }
            let span = hi_excl.abs_diff(lo);
            let typed = downcast::<arrow_array::Decimal128Array>(array, column, OP_RANDOM_NUMBER)?;
            let mut builder = Decimal128Builder::with_capacity(typed.len())
                .with_data_type(DataType::Decimal128(*precision, *scale));
            for row in 0..typed.len() {
                if typed.is_null(row) {
                    if preserve_nulls {
                        builder.append_null();
                    } else {
                        let bits = sampler.sample_u128(column, row, ENTITY_KEY_ABSENT_TAG, rng)?;
                        let offset = map_u128_to_span(bits, span);
                        let unscaled = lo.checked_add_unsigned(offset).ok_or_else(|| {
                            DeidError::IntegerOverflow {
                                column: column.to_owned(),
                                operation: OP_RANDOM_NUMBER,
                            }
                        })?;
                        builder.append_value(unscaled);
                    }
                } else {
                    let bytes = typed.value(row).to_be_bytes();
                    let bits = sampler.sample_u128(column, row, &bytes, rng)?;
                    let offset = map_u128_to_span(bits, span);
                    let unscaled = lo.checked_add_unsigned(offset).ok_or_else(|| {
                        DeidError::IntegerOverflow {
                            column: column.to_owned(),
                            operation: OP_RANDOM_NUMBER,
                        }
                    })?;
                    builder.append_value(unscaled);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: OP_RANDOM_NUMBER,
            data_type: format!("{other:?}"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use arrow_array::{
        Decimal128Array, Float32Array, Float64Array, Int8Array, Int16Array, Int32Array, Int64Array,
        StringArray, UInt8Array,
    };

    use super::*;

    fn ff(v: f64) -> FiniteF64 {
        FiniteF64::new(v).expect("finite")
    }

    #[test]
    #[expect(clippy::too_many_lines, clippy::similar_names)]
    fn random_number_adapts_to_all_supported_numeric_types() {
        let key = SecretBytes::new(vec![0x42_u8; 32]);

        let i8_arr = Int8Array::from(vec![Some(-50), None, Some(50)]);
        let out_i8 = random_number_array(
            "c_i8",
            &i8_arr,
            ff(-10.0),
            ff(10.0),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("i8");
        let a_i8 = out_i8.as_any().downcast_ref::<Int8Array>().expect("i8");
        assert!(a_i8.is_null(1));
        assert!((-10..10).contains(&a_i8.value(0)));
        assert!((-10..10).contains(&a_i8.value(2)));

        let i16_arr = Int16Array::from(vec![Some(1), Some(2)]);
        let out_i16 = random_number_array(
            "c_i16",
            &i16_arr,
            ff(100.0),
            ff(200.0),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("i16");
        for v in out_i16
            .as_any()
            .downcast_ref::<Int16Array>()
            .expect("i16")
            .values()
        {
            assert!((100..200).contains(v));
        }

        let i32_arr = Int32Array::from(vec![Some(1), Some(2)]);
        let out_i32 = random_number_array(
            "c_i32",
            &i32_arr,
            ff(0.0),
            ff(100.0),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("i32");
        for v in out_i32
            .as_any()
            .downcast_ref::<Int32Array>()
            .expect("i32")
            .values()
        {
            assert!((0..100).contains(v));
        }

        let i64_arr = Int64Array::from(vec![Some(1), Some(2)]);
        let out_i64 = random_number_array(
            "c_i64",
            &i64_arr,
            ff(1000.0),
            ff(2000.0),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("i64");
        for v in out_i64
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("i64")
            .values()
        {
            assert!((1000..2000).contains(v));
        }

        let u8_arr = UInt8Array::from(vec![Some(1), Some(2)]);
        let out_u8 = random_number_array(
            "c_u8",
            &u8_arr,
            ff(0.0),
            ff(255.0),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("u8");
        for v in out_u8
            .as_any()
            .downcast_ref::<UInt8Array>()
            .expect("u8")
            .values()
        {
            assert!((0..255).contains(v));
        }

        let f32_arr = Float32Array::from(vec![Some(1.5), Some(2.5)]);
        let out_f32 = random_number_array(
            "c_f32",
            &f32_arr,
            ff(0.0),
            ff(10.0),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("f32");
        for &v in out_f32
            .as_any()
            .downcast_ref::<Float32Array>()
            .expect("f32")
            .values()
        {
            assert!((0.0..10.0).contains(&v));
        }

        let f64_arr = Float64Array::from(vec![Some(87.42), Some(12.05), None]);
        let out_f64 = random_number_array(
            "risk_score",
            &f64_arr,
            ff(0.0),
            ff(100.0),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("f64");
        let a_f64 = out_f64
            .as_any()
            .downcast_ref::<Float64Array>()
            .expect("f64");
        assert!((0.0..100.0).contains(&a_f64.value(0)));
        assert!((0.0..100.0).contains(&a_f64.value(1)));
        assert!(a_f64.is_null(2));

        let dec_arr = Decimal128Array::from(vec![Some(12345), None, Some(67890)])
            .with_precision_and_scale(10, 2)
            .expect("dec");
        let out_dec = random_number_array(
            "billing_amount",
            &dec_arr,
            ff(0.0),
            ff(50000.0),
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("dec");
        let a_dec = out_dec
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .expect("dec");
        for row in 0..3 {
            assert!(!a_dec.is_null(row));
            let v = a_dec.value(row);
            assert!((0..5_000_000).contains(&v));
        }
    }

    #[test]
    fn random_number_consistent_is_deterministic_and_supports_ref_keys() {
        let key = SecretBytes::new(vec![0xAB_u8; 32]);
        let arr = Float64Array::from(vec![Some(10.0), Some(20.0), Some(10.0)]);
        let out1 = random_number_array(
            "risk_score",
            &arr,
            ff(0.0),
            ff(100.0),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("run 1");
        let out2 = random_number_array(
            "risk_score",
            &arr,
            ff(0.0),
            ff(100.0),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("run 2");
        let a1 = out1.as_any().downcast_ref::<Float64Array>().expect("f64");
        let a2 = out2.as_any().downcast_ref::<Float64Array>().expect("f64");
        assert_eq!(a1.values(), a2.values());
        assert!((a1.value(0) - a1.value(2)).abs() < f64::EPSILON);

        let refs = vec![
            Some(Sensitive::new("mrn-1".to_owned())),
            Some(Sensitive::new("mrn-2".to_owned())),
            Some(Sensitive::new("mrn-1".to_owned())),
        ];
        let diff_arr = Float64Array::from(vec![Some(1.0), Some(2.0), Some(99.0)]);
        let out_ref = random_number_array(
            "risk_score",
            &diff_arr,
            ff(0.0),
            ff(100.0),
            true,
            &EntityType::Patient,
            Some(&key),
            Some(&refs),
        )
        .expect("ref run");
        let a_ref = out_ref
            .as_any()
            .downcast_ref::<Float64Array>()
            .expect("f64");
        assert!((a_ref.value(0) - a_ref.value(2)).abs() < f64::EPSILON);
    }

    #[test]
    fn random_number_rejects_invalid_bounds_and_non_numeric_types() {
        let arr = Int8Array::from(vec![Some(1)]);
        assert!(
            random_number_array(
                "c",
                &arr,
                ff(10.0),
                ff(10.0),
                true,
                &EntityType::Patient,
                None,
                None
            )
            .is_err()
        );
        assert!(
            random_number_array(
                "c",
                &arr,
                ff(0.0),
                ff(200.0),
                true,
                &EntityType::Patient,
                None,
                None
            )
            .is_err()
        );

        let str_arr = StringArray::from(vec![Some("abc")]);
        let err = random_number_array(
            "s",
            &str_arr,
            ff(0.0),
            ff(10.0),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect_err("utf8 must fail");
        assert!(matches!(err, DeidError::UnsupportedType { .. }));
    }

    #[test]
    fn random_number_decimal128_max_precision_wide_bounds_no_overflow() {
        let key = SecretBytes::new(vec![0x7E_u8; 32]);
        let max_abs = 10_i128.pow(38) - 1;
        // 32 distinct inputs plus NULLs to exercise offsets spanning above i128::MAX.
        let values: Vec<Option<i128>> = (0_i128..32)
            .map(|i| {
                if i % 7 == 0 {
                    None
                } else {
                    Some(i * 123_456_789)
                }
            })
            .collect();
        let dec_arr = Decimal128Array::from(values)
            .with_precision_and_scale(38, 0)
            .expect("Decimal128(38, 0)");

        // Span is ~2e38 (> i128::MAX ≈ 1.701e38); must not panic on `hi_excl - lo` or wrap negative.
        let out_keyed = random_number_array(
            "wide_dec",
            &dec_arr,
            ff(-1e38),
            ff(1e38),
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("Decimal128(38, 0) wide bounds keyed");
        let a_keyed = out_keyed
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .expect("dec");
        let mut saw_positive = false;
        let mut saw_negative = false;
        for row in 0..a_keyed.len() {
            assert!(!a_keyed.is_null(row));
            let v = a_keyed.value(row);
            assert!(
                (-max_abs..=max_abs).contains(&v),
                "emitted value {v} outside Decimal128(38, 0) bounds"
            );
            if v > 0 {
                saw_positive = true;
            } else if v < 0 {
                saw_negative = true;
            }
        }
        assert!(saw_positive && saw_negative);

        // Also verify unkeyed mode with preserve_nulls = true on Decimal128(38, 2).
        let scaled_arr = Decimal128Array::from(vec![Some(0), None, Some(42)])
            .with_precision_and_scale(38, 2)
            .expect("Decimal128(38, 2)");
        let out_scaled = random_number_array(
            "wide_dec_scaled",
            &scaled_arr,
            ff(-1e36),
            ff(1e36),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("Decimal128(38, 2) wide bounds unkeyed");
        let a_scaled = out_scaled
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .expect("dec");
        assert!(a_scaled.is_null(1));
        assert!((-max_abs..=max_abs).contains(&a_scaled.value(0)));
        assert!((-max_abs..=max_abs).contains(&a_scaled.value(2)));

        // Direct check that an offset > i128::MAX adds cleanly without signed cast wrap.
        let lo = -max_abs;
        let hi_excl = max_abs.saturating_add(1);
        let span = hi_excl.abs_diff(lo);
        let large_offset = span - 1;
        assert!(large_offset > i128::MAX as u128);
        assert_eq!(lo.checked_add_unsigned(large_offset), Some(max_abs));
    }
}
