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

use arrow_array::builder::PrimitiveBuilder;
use arrow_array::types::{
    Decimal128Type, Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type, UInt8Type,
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

fn map_bits_to_i128(column: &str, bits: u128, lo: i128, span: u128) -> Result<i128> {
    let offset = map_u128_to_span(bits, span);
    lo.checked_add_unsigned(offset)
        .ok_or_else(|| DeidError::IntegerOverflow {
            column: column.to_owned(),
            operation: OP_RANDOM_NUMBER,
        })
}

fn canonical_f64_bytes(value: f64) -> [u8; 8] {
    let canonical = if value == 0.0 { 0.0 } else { value };
    canonical.to_be_bytes()
}

fn invalid_bounds_err(column: &str, reason: String) -> DeidError {
    DeidError::Policy(PolicyError::InvalidRule {
        table: "<runtime>".to_owned(),
        column: column.to_owned(),
        reason,
    })
}

fn validate_finite_bounds(column: &str, min: f64, max: f64) -> Result<()> {
    if !min.is_finite() || !max.is_finite() || min >= max {
        return Err(invalid_bounds_err(
            column,
            format!("`random_number` requires finite bounds with min ({min}) < max ({max})"),
        ));
    }
    Ok(())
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
    precompiled: Option<&'a CompiledRandomNumberPrefixes>,
    owned_prefixes: &'a mut Option<CompiledRandomNumberPrefixes>,
) -> RandomSampler<'a> {
    match (key, ref_keys) {
        (None, _) => RandomSampler::Unkeyed,
        (Some(k), Some(rk)) => {
            let compiled =
                if let Some(p @ CompiledRandomNumberPrefixes::CrossColumn { .. }) = precompiled {
                    p
                } else {
                    owned_prefixes.insert(CompiledRandomNumberPrefixes::compile(
                        column,
                        entity_type,
                        k,
                        true,
                    ))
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
                    owned_prefixes.insert(CompiledRandomNumberPrefixes::compile(
                        column,
                        entity_type,
                        k,
                        false,
                    ))
                };
            match compiled {
                CompiledRandomNumberPrefixes::SelfConsistent(prefix) => {
                    RandomSampler::SelfConsistent(prefix)
                }
                CompiledRandomNumberPrefixes::CrossColumn { .. } => unreachable!(),
            }
        }
    }
}

struct IntegerBoundsSpec {
    name: &'static str,
    min_f: f64,
    max_f: f64,
    min_i: i128,
    max_i: i128,
}

const INT8_SPEC: IntegerBoundsSpec = IntegerBoundsSpec {
    name: "Int8",
    min_f: i8::MIN as f64,
    max_f: i8::MAX as f64,
    min_i: i8::MIN as i128,
    max_i: i8::MAX as i128,
};

const INT16_SPEC: IntegerBoundsSpec = IntegerBoundsSpec {
    name: "Int16",
    min_f: i16::MIN as f64,
    max_f: i16::MAX as f64,
    min_i: i16::MIN as i128,
    max_i: i16::MAX as i128,
};

const INT32_SPEC: IntegerBoundsSpec = IntegerBoundsSpec {
    name: "Int32",
    min_f: i32::MIN as f64,
    max_f: i32::MAX as f64,
    min_i: i32::MIN as i128,
    max_i: i32::MAX as i128,
};

#[expect(clippy::cast_precision_loss)]
const INT64_SPEC: IntegerBoundsSpec = IntegerBoundsSpec {
    name: "Int64",
    min_f: i64::MIN as f64,
    max_f: i64::MAX as f64,
    min_i: i64::MIN as i128,
    max_i: i64::MAX as i128,
};

const UINT8_SPEC: IntegerBoundsSpec = IntegerBoundsSpec {
    name: "UInt8",
    min_f: 0.0,
    max_f: u8::MAX as f64,
    min_i: 0,
    max_i: u8::MAX as i128,
};

struct ArraySampleCtx<'a> {
    column: &'a str,
    array: &'a dyn Array,
    min: f64,
    max: f64,
    preserve_nulls: bool,
    sampler: &'a RandomSampler<'a>,
}

#[expect(clippy::cast_possible_truncation)]
fn integer_bounds(
    column: &str,
    spec: &IntegerBoundsSpec,
    min: f64,
    max: f64,
) -> Result<(i128, u128)> {
    if min < spec.min_f || max > spec.max_f {
        return Err(invalid_bounds_err(
            column,
            format!(
                "`random_number` bounds [{min}, {max}) exceed `{}` range",
                spec.name
            ),
        ));
    }
    let lo = (min.ceil() as i128).clamp(spec.min_i, spec.max_i);
    let hi_excl = (max.ceil() as i128).clamp(spec.min_i, spec.max_i.saturating_add(1));
    if lo >= hi_excl {
        return Err(invalid_bounds_err(
            column,
            format!(
                "`random_number` bounds [{min}, {max}) contain no representable integer for `{}`",
                spec.name
            ),
        ));
    }
    let span = hi_excl.abs_diff(lo);
    Ok((lo, span))
}

fn sample_primitive_array<T, B, ToBytes, MapBits>(
    ctx: &ArraySampleCtx<'_>,
    rng: &mut CsprngStream,
    to_bytes: ToBytes,
    map_bits: MapBits,
) -> Result<ArrayRef>
where
    T: ArrowPrimitiveType,
    B: AsRef<[u8]>,
    ToBytes: Fn(T::Native) -> B,
    MapBits: Fn(u128) -> Result<T::Native>,
{
    let typed = downcast::<PrimitiveArray<T>>(ctx.array, ctx.column, OP_RANDOM_NUMBER)?;
    let mut builder = PrimitiveBuilder::<T>::with_capacity(typed.len())
        .with_data_type(ctx.array.data_type().clone());
    for row in 0..typed.len() {
        if typed.is_null(row) {
            if ctx.preserve_nulls {
                builder.append_null();
            } else {
                let bits = ctx
                    .sampler
                    .sample_u128(ctx.column, row, ENTITY_KEY_ABSENT_TAG, rng)?;
                builder.append_value(map_bits(bits)?);
            }
        } else {
            let bytes = to_bytes(typed.value(row));
            let bits = ctx
                .sampler
                .sample_u128(ctx.column, row, bytes.as_ref(), rng)?;
            builder.append_value(map_bits(bits)?);
        }
    }
    Ok(Arc::new(builder.finish()))
}

fn generate_integer_array<T, Conv, ToBytes>(
    ctx: &ArraySampleCtx<'_>,
    spec: &IntegerBoundsSpec,
    rng: &mut CsprngStream,
    to_bytes: ToBytes,
    convert: Conv,
) -> Result<ArrayRef>
where
    T: ArrowPrimitiveType,
    ToBytes: Fn(T::Native) -> [u8; 8],
    Conv: Fn(i128) -> T::Native,
{
    let (lo, span) = integer_bounds(ctx.column, spec, ctx.min, ctx.max)?;
    sample_primitive_array::<T, [u8; 8], _, _>(ctx, rng, to_bytes, |bits| {
        Ok(convert(map_bits_to_i128(ctx.column, bits, lo, span)?))
    })
}

#[expect(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
fn generate_decimal128_array(
    ctx: &ArraySampleCtx<'_>,
    precision: u8,
    scale: i8,
    rng: &mut CsprngStream,
) -> Result<ArrayRef> {
    let factor = 10_f64.powi(i32::from(scale));
    let max_abs = 10_i128
        .checked_pow(u32::from(precision))
        .map_or(i128::MAX, |p| p - 1);
    let max_f = max_abs as f64;
    let max_val_dec = max_f / factor;
    if ctx.min < -max_val_dec || ctx.max > max_val_dec {
        return Err(invalid_bounds_err(
            ctx.column,
            format!(
                "`random_number` bounds [{}, {}) exceed `Decimal128({precision}, {scale})` range",
                ctx.min, ctx.max
            ),
        ));
    }
    let lo = ((ctx.min * factor).ceil() as i128).clamp(-max_abs, max_abs);
    let hi_excl = ((ctx.max * factor).ceil() as i128).clamp(-max_abs, max_abs.saturating_add(1));
    if lo >= hi_excl {
        return Err(invalid_bounds_err(
            ctx.column,
            format!(
                "`random_number` bounds [{}, {}) contain no representable value for `Decimal128({precision}, {scale})`",
                ctx.min, ctx.max
            ),
        ));
    }
    let span = hi_excl.abs_diff(lo);
    sample_primitive_array::<Decimal128Type, [u8; 16], _, _>(ctx, rng, i128::to_be_bytes, |bits| {
        map_bits_to_i128(ctx.column, bits, lo, span)
    })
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
    validate_finite_bounds(column, min, max)?;
    let sampler = consistent_prefix.map_or(RandomSampler::Unkeyed, RandomSampler::SelfConsistent);
    let bits = sampler.sample_u128(column, 0, canonical_value_bytes, rng)?;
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

#[expect(clippy::too_many_arguments, clippy::cast_possible_truncation)]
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
    validate_finite_bounds(column, min_val, max_val)?;
    validate_ref_keys_len(column, array.len(), ref_keys, row_indices)?;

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
        min: min_val,
        max: max_val,
        preserve_nulls,
        sampler: &sampler,
    };

    match array.data_type() {
        DataType::Int8 => generate_integer_array::<Int8Type, _, _>(
            &ctx,
            &INT8_SPEC,
            rng,
            |v| i64::from(v).to_be_bytes(),
            |v| v as i8,
        ),
        DataType::Int16 => generate_integer_array::<Int16Type, _, _>(
            &ctx,
            &INT16_SPEC,
            rng,
            |v| i64::from(v).to_be_bytes(),
            |v| v as i16,
        ),
        DataType::Int32 => generate_integer_array::<Int32Type, _, _>(
            &ctx,
            &INT32_SPEC,
            rng,
            |v| i64::from(v).to_be_bytes(),
            |v| v as i32,
        ),
        DataType::Int64 => generate_integer_array::<Int64Type, _, _>(
            &ctx,
            &INT64_SPEC,
            rng,
            i64::to_be_bytes,
            |v| v as i64,
        ),
        DataType::UInt8 => generate_integer_array::<UInt8Type, _, _>(
            &ctx,
            &UINT8_SPEC,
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
            sample_primitive_array::<Float32Type, [u8; 8], _, _>(
                &ctx,
                rng,
                |v| canonical_f64_bytes(f64::from(v)),
                |bits| Ok(map_u128_to_f32(bits, min_val, max_val)),
            )
        }
        DataType::Float64 => sample_primitive_array::<Float64Type, [u8; 8], _, _>(
            &ctx,
            rng,
            canonical_f64_bytes,
            |bits| Ok(map_u128_to_f64(bits, min_val, max_val)),
        ),
        DataType::Decimal128(precision, scale) => {
            generate_decimal128_array(&ctx, *precision, *scale, rng)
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

    #[test]
    fn random_number_float_canonicalizes_negative_zero() {
        let key = SecretBytes::new((1_u8..=32).collect::<Vec<_>>());

        let f32_arr = Float32Array::from(vec![Some(-0.0_f32), Some(0.0_f32)]);
        let out_f32 = random_number_array(
            "metric_f32",
            &f32_arr,
            ff(-50.0),
            ff(50.0),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("f32 negative zero");
        let vals_f32 = out_f32
            .as_any()
            .downcast_ref::<Float32Array>()
            .expect("f32");
        assert_eq!(vals_f32.value(0).to_bits(), vals_f32.value(1).to_bits());

        let f64_arr = Float64Array::from(vec![Some(-0.0_f64), Some(0.0_f64)]);
        let out_f64 = random_number_array(
            "metric_f64",
            &f64_arr,
            ff(-50.0),
            ff(50.0),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("f64 negative zero");
        let vals_f64 = out_f64
            .as_any()
            .downcast_ref::<Float64Array>()
            .expect("f64");
        assert_eq!(vals_f64.value(0).to_bits(), vals_f64.value(1).to_bits());
    }

    #[test]
    fn random_number_scalar_f64_keyed_and_unkeyed_parity() {
        let key = SecretBytes::new((10_u8..42).collect::<Vec<_>>());
        let compiled =
            CompiledRandomNumberPrefixes::compile("score", &EntityType::Patient, &key, false);
        let prefix = match &compiled {
            CompiledRandomNumberPrefixes::SelfConsistent(p) => p,
            CompiledRandomNumberPrefixes::CrossColumn { .. } => unreachable!(),
        };

        let mut rng = CsprngStream::default();
        let canonical = canonical_f64_bytes(42.25);
        let scalar_a =
            random_number_scalar_f64("score", &canonical, 0.0, 100.0, Some(prefix), &mut rng)
                .expect("keyed scalar first");
        let scalar_b =
            random_number_scalar_f64("score", &canonical, 0.0, 100.0, Some(prefix), &mut rng)
                .expect("keyed scalar second");
        assert_eq!(scalar_a.to_bits(), scalar_b.to_bits());

        let arr = Float64Array::from(vec![Some(42.25)]);
        let out_arr = random_number_array(
            "score",
            &arr,
            ff(0.0),
            ff(100.0),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("keyed array");
        let arr_val = out_arr
            .as_any()
            .downcast_ref::<Float64Array>()
            .expect("f64")
            .value(0);
        assert_eq!(scalar_a.to_bits(), arr_val.to_bits());

        let unkeyed = random_number_scalar_f64("score", &canonical, -25.0, 25.0, None, &mut rng)
            .expect("unkeyed scalar");
        assert!((-25.0..25.0).contains(&unkeyed));

        assert!(
            random_number_scalar_f64("score", &canonical, f64::NAN, 10.0, None, &mut rng).is_err()
        );
        assert!(
            random_number_scalar_f64("score", &canonical, 0.0, f64::INFINITY, None, &mut rng)
                .is_err()
        );
        assert!(random_number_scalar_f64("score", &canonical, 10.0, 10.0, None, &mut rng).is_err());
    }

    #[test]
    fn random_number_null_fill_behavior_across_numeric_types() {
        let key = SecretBytes::new((20_u8..52).collect::<Vec<_>>());

        let int_arr = Int32Array::from(vec![None, Some(7), None]);
        let int_filled = random_number_array(
            "col_int",
            &int_arr,
            ff(-100.0),
            ff(100.0),
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("int null fill");
        let int_out = int_filled
            .as_any()
            .downcast_ref::<Int32Array>()
            .expect("i32");
        assert!(!int_out.is_null(0) && !int_out.is_null(2));
        assert_eq!(int_out.value(0), int_out.value(2));
        assert!((-100..100).contains(&int_out.value(0)));

        let f32_arr = Float32Array::from(vec![None, Some(3.5), None]);
        let f32_filled = random_number_array(
            "col_f32",
            &f32_arr,
            ff(0.0),
            ff(10.0),
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("f32 null fill");
        let f32_out = f32_filled
            .as_any()
            .downcast_ref::<Float32Array>()
            .expect("f32");
        assert!(!f32_out.is_null(0) && !f32_out.is_null(2));
        assert_eq!(f32_out.value(0).to_bits(), f32_out.value(2).to_bits());
        assert!((0.0..10.0).contains(&f32_out.value(0)));

        let f64_arr = Float64Array::from(vec![None, Some(3.5), None]);
        let f64_filled = random_number_array(
            "col_f64",
            &f64_arr,
            ff(0.0),
            ff(10.0),
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("f64 null fill");
        let f64_out = f64_filled
            .as_any()
            .downcast_ref::<Float64Array>()
            .expect("f64");
        assert!(!f64_out.is_null(0) && !f64_out.is_null(2));
        assert_eq!(f64_out.value(0).to_bits(), f64_out.value(2).to_bits());
        assert!((0.0..10.0).contains(&f64_out.value(0)));

        let dec_arr = Decimal128Array::from(vec![None, Some(500), None])
            .with_precision_and_scale(10, 2)
            .expect("Decimal128(10, 2)");
        let dec_filled = random_number_array(
            "col_dec",
            &dec_arr,
            ff(0.0),
            ff(1000.0),
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("dec null fill");
        assert_eq!(dec_filled.data_type(), &DataType::Decimal128(10, 2));
        let dec_out = dec_filled
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .expect("dec");
        assert!(!dec_out.is_null(0) && !dec_out.is_null(2));
        assert_eq!(dec_out.value(0), dec_out.value(2));
        assert!((0..100_000).contains(&dec_out.value(0)));
    }
}
