//! Numeric noise perturbation (`noise`) for Arrow numeric arrays and scalar leaf values.
//!
//! Supports `Int8`, `Int16`, `Int32`, `Int64`, `UInt8`, `Float32`, `Float64`, and `Decimal128`.
//!
//! - When `key` is `Some` (`consistent == true`), derives a deterministic uniform factor
//!   `u ∈ [-1.0, 1.0]` via domain-separated HMAC-SHA256 (`DOMAIN_NOISE`) over
//!   `(entity_type, column, canonical_value_bytes)`.
//! - When `key` is `None` (`consistent == false`), lazily seeds a counter-mode `HMAC-SHA256`
//!   CSPRNG stream once per `NoiseScratch` from OS entropy (`getrandom::fill`) in zeroized
//!   scratch memory.
//! - Applies either additive (`v + u * scale`) or multiplicative (`v * (1.0 + u * scale)`)
//!   perturbation, then clamps to optional `[min, max]` bounds and the target Arrow type limits.
//! - Raw cell values are never embedded in error messages.

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::{Decimal128Builder, PrimitiveBuilder};
use arrow_array::types::{
    Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type, UInt8Type,
};
use arrow_array::{Array, ArrayRef, ArrowPrimitiveType, PrimitiveArray};
use arrow_schema::DataType;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{EntityType, FiniteF64, NoiseMode};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::csprng::CsprngStream;
use crate::downcast;
use crate::entity::{
    DOMAIN_NOISE, DOMAIN_NOISE_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

/// Redacted, automatically zeroized per-batch CSPRNG stream scratch for numeric noise.
#[derive(Default, Zeroize, ZeroizeOnDrop)]
pub(crate) struct NoiseScratch {
    stream: CsprngStream,
}

impl NoiseScratch {
    fn next_u64(&mut self, column: &str) -> Result<u64> {
        self.stream.next_u64(column, "noise")
    }
}

impl fmt::Debug for NoiseScratch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("NoiseScratch(<redacted>)")
    }
}

/// Map an arbitrary `u64` uniformly onto `[-1.0, 1.0]` using the top 53 bits of IEEE 754 precision.
#[expect(clippy::cast_precision_loss)]
fn u64_to_unit_signed(bits: u64) -> f64 {
    // 53-bit mantissa in [0, 2^53 - 1] mapped to [0.0, 1.0] then scaled to [-1.0, 1.0].
    let top53 = bits >> 11;
    let unit = (top53 as f64) / (((1_u64 << 53) - 1) as f64);
    unit * 2.0 - 1.0
}

fn sample_unit_signed(
    column: &str,
    canonical_value_bytes: &[u8],
    consistent_prefix: Option<&FramedHmacPrefix>,
    scratch: &mut NoiseScratch,
) -> Result<f64> {
    let bits = if let Some(prefix) = consistent_prefix {
        let digest = Zeroizing::new(prefix.finalize_with(&[canonical_value_bytes]));
        u64::from_be_bytes([
            digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
        ])
    } else {
        scratch.next_u64(column)?
    };
    Ok(u64_to_unit_signed(bits))
}

fn apply_perturbation(
    value: f64,
    mode: NoiseMode,
    scale: f64,
    min: Option<f64>,
    max: Option<f64>,
    u: f64,
) -> f64 {
    let mut perturbed = match mode {
        NoiseMode::Additive => value + u * scale,
        NoiseMode::Multiplicative => value * (1.0 + u * scale),
    };
    if !perturbed.is_finite() {
        perturbed = value;
    }
    if let Some(lo) = min
        && perturbed < lo
    {
        perturbed = lo;
    }
    if let Some(hi) = max
        && perturbed > hi
    {
        perturbed = hi;
    }
    if perturbed == 0.0 { 0.0 } else { perturbed }
}

/// Perturb a single `f64` scalar value (used for JSON/XML/regex leaf sub-rules).
///
/// # Errors
/// Returns [`DeidError::RngFailed`] if OS CSPRNG fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub(crate) fn noise_scalar_f64(
    column: &str,
    value: f64,
    mode: NoiseMode,
    scale: f64,
    min: Option<f64>,
    max: Option<f64>,
    consistent_prefix: Option<&FramedHmacPrefix>,
    scratch: &mut NoiseScratch,
) -> Result<f64> {
    if !value.is_finite() {
        return Ok(value);
    }
    let canonical = if value == 0.0 { 0.0 } else { value };
    let u = sample_unit_signed(column, &canonical.to_be_bytes(), consistent_prefix, scratch)?;
    Ok(apply_perturbation(canonical, mode, scale, min, max, u))
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_i8(v: f64) -> i8 {
    let r = v.round();
    if r >= f64::from(i8::MAX) {
        i8::MAX
    } else if r <= f64::from(i8::MIN) {
        i8::MIN
    } else {
        r as i8
    }
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_i16(v: f64) -> i16 {
    let r = v.round();
    if r >= f64::from(i16::MAX) {
        i16::MAX
    } else if r <= f64::from(i16::MIN) {
        i16::MIN
    } else {
        r as i16
    }
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_i32(v: f64) -> i32 {
    let r = v.round();
    if r >= f64::from(i32::MAX) {
        i32::MAX
    } else if r <= f64::from(i32::MIN) {
        i32::MIN
    } else {
        r as i32
    }
}

#[expect(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
fn clamp_to_i64(v: f64) -> i64 {
    let r = v.round();
    if r >= (i64::MAX as f64) {
        i64::MAX
    } else if r <= (i64::MIN as f64) {
        i64::MIN
    } else {
        r as i64
    }
}

#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn clamp_to_u8(v: f64) -> u8 {
    let r = v.round();
    if r >= f64::from(u8::MAX) {
        u8::MAX
    } else if r <= 0.0 {
        0
    } else {
        r as u8
    }
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_f32(v: f64) -> f32 {
    v.clamp(f64::from(f32::MIN), f64::from(f32::MAX)) as f32
}

fn prepare_f64(raw: f64) -> Option<(f64, [u8; 8])> {
    raw.is_finite().then(|| {
        let v = if raw == 0.0 { 0.0 } else { raw };
        (v, v.to_be_bytes())
    })
}

#[expect(clippy::cast_precision_loss)]
fn decimal128_bounds(precision: u8, scale: i8) -> (f64, i128, f64) {
    let factor = 10_f64.powi(i32::from(scale));
    let max_abs = 10_i128
        .checked_pow(u32::from(precision))
        .map_or(i128::MAX, |p| p - 1);
    let max_f = max_abs as f64;
    (factor, max_abs, max_f)
}

#[expect(clippy::cast_possible_truncation)]
fn clamp_to_decimal128(v: f64, factor: f64, max_abs: i128, max_f: f64) -> i128 {
    let scaled = (v * factor).round();
    if scaled >= max_f {
        max_abs
    } else if scaled <= -max_f {
        -max_abs
    } else {
        (scaled as i128).clamp(-max_abs, max_abs)
    }
}

/// Precompiled HMAC-SHA256 prefix state for a keyed `ColumnRule::Noise` rule.
///
/// Built once per column/conditional rule in `DeidTransform::from_plan` and reused across all
/// streaming Arrow batches. Underlying HMAC state zeroizes on drop via `hmac/zeroize`, and `Debug`
/// is redacted.
pub(crate) enum CompiledNoisePrefixes {
    SelfConsistent(FramedHmacPrefix),
    CrossColumn {
        present_prefix: FramedHmacPrefix,
        absent_u: f64,
    },
}

impl fmt::Debug for CompiledNoisePrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SelfConsistent(_) => {
                f.write_str("CompiledNoisePrefixes::SelfConsistent(<redacted>)")
            }
            Self::CrossColumn { .. } => {
                f.write_str("CompiledNoisePrefixes::CrossColumn(<redacted>)")
            }
        }
    }
}

impl CompiledNoisePrefixes {
    #[must_use]
    pub(crate) fn compile(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        cross_column: bool,
    ) -> Self {
        if cross_column {
            let ref_base = FramedHmacPrefix::new(key, DOMAIN_NOISE_REF)
                .with_part(entity_type.domain_tag().as_bytes())
                .with_part(column.as_bytes());
            let present_prefix = ref_base.with_part(ENTITY_KEY_PRESENT_TAG);
            let absent_digest = Zeroizing::new(ref_base.finalize_with(&[ENTITY_KEY_ABSENT_TAG]));
            let mut absent_raw = Zeroizing::new([0_u8; 8]);
            absent_raw.copy_from_slice(&absent_digest[..8]);
            let absent_u = u64_to_unit_signed(u64::from_be_bytes(*absent_raw));
            Self::CrossColumn {
                present_prefix,
                absent_u,
            }
        } else {
            Self::SelfConsistent(
                FramedHmacPrefix::new(key, DOMAIN_NOISE)
                    .with_part(entity_type.domain_tag().as_bytes())
                    .with_part(column.as_bytes()),
            )
        }
    }
}

enum NoiseSampler<'a> {
    Unkeyed,
    SelfConsistent(&'a FramedHmacPrefix),
    CrossColumn {
        present_prefix: &'a FramedHmacPrefix,
        absent_u: f64,
        ref_keys: &'a EntityKeyColumn<'a>,
        row_indices: Option<&'a [usize]>,
    },
}

impl NoiseSampler<'_> {
    fn sample(
        &self,
        column: &str,
        row: usize,
        canonical_value_bytes: &[u8],
        scratch: &mut NoiseScratch,
    ) -> Result<f64> {
        match self {
            Self::Unkeyed => sample_unit_signed(column, canonical_value_bytes, None, scratch),
            Self::SelfConsistent(prefix) => {
                sample_unit_signed(column, canonical_value_bytes, Some(prefix), scratch)
            }
            Self::CrossColumn {
                present_prefix,
                absent_u,
                ref_keys,
                row_indices,
            } => {
                let row_idx = row_indices.map_or(row, |idxs| idxs[row]);
                match ref_keys.get(row_idx) {
                    Some(ref_val) => {
                        let digest = present_prefix.finalize_with(&[ref_val.as_bytes()]);
                        let mut raw = Zeroizing::new([0_u8; 8]);
                        raw.copy_from_slice(&digest[..8]);
                        Ok(u64_to_unit_signed(u64::from_be_bytes(*raw)))
                    }
                    None => Ok(*absent_u),
                }
            }
        }
    }
}

/// Apply numeric noise perturbation to an Arrow numeric array.
///
/// Supports `Int8`, `Int16`, `Int32`, `Int64`, `UInt8`, `Float32`, `Float64`, and `Decimal128`.
///
/// When `ref_keys` and `key` are both `Some`, derives deterministic noise factors from the
/// reference column cell using [`DOMAIN_NOISE_REF`] and [`ENTITY_KEY_PRESENT_TAG`] /
/// [`ENTITY_KEY_ABSENT_TAG`] framing instead of hashing each target cell's own value.
///
/// # Errors
/// - [`DeidError::UnsupportedType`] if `array` is not a supported numeric Arrow type.
/// - [`DeidError::LengthMismatch`] if `ref_keys` length mismatches `array.len()`.
/// - [`DeidError::RngFailed`] if OS CSPRNG fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub fn noise_array(
    column: &str,
    array: &dyn Array,
    mode: NoiseMode,
    scale: FiniteF64,
    min: Option<FiniteF64>,
    max: Option<FiniteF64>,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&[Option<Sensitive<String>>]>,
) -> Result<ArrayRef> {
    let mut scratch = NoiseScratch::default();
    let ek_col = ref_keys.map(EntityKeyColumn::from_slice);
    noise_array_with_ref(
        column,
        array,
        mode,
        scale,
        min,
        max,
        preserve_nulls,
        entity_type,
        key,
        ek_col.as_ref(),
        None,
        None,
        &mut scratch,
    )
}

struct NoiseLoopConfig<'a> {
    column: &'a str,
    mode: NoiseMode,
    scale: f64,
    min: Option<f64>,
    max: Option<f64>,
    preserve_nulls: bool,
    sampler: NoiseSampler<'a>,
}

fn perturb_primitive_array<T, B, Prep, Clamp>(
    array: &dyn Array,
    cfg: &NoiseLoopConfig<'_>,
    scratch: &mut NoiseScratch,
    null_bytes: &[u8],
    prepare: Prep,
    clamp: Clamp,
) -> Result<ArrayRef>
where
    T: ArrowPrimitiveType,
    B: AsRef<[u8]>,
    Prep: FnMut(T::Native) -> Option<(f64, B)>,
    Clamp: FnMut(f64) -> T::Native,
{
    perturb_primitive_with_builder(
        PrimitiveBuilder::<T>::with_capacity(array.len()),
        array,
        cfg,
        scratch,
        null_bytes,
        prepare,
        clamp,
    )
}

fn perturb_primitive_with_builder<T, B, Prep, Clamp>(
    mut builder: PrimitiveBuilder<T>,
    array: &dyn Array,
    cfg: &NoiseLoopConfig<'_>,
    scratch: &mut NoiseScratch,
    null_bytes: &[u8],
    mut prepare: Prep,
    mut clamp: Clamp,
) -> Result<ArrayRef>
where
    T: ArrowPrimitiveType,
    B: AsRef<[u8]>,
    Prep: FnMut(T::Native) -> Option<(f64, B)>,
    Clamp: FnMut(f64) -> T::Native,
{
    let typed = downcast::<PrimitiveArray<T>>(array, cfg.column, "noise")?;
    for i in 0..typed.len() {
        if typed.is_null(i) {
            if cfg.preserve_nulls {
                builder.append_null();
            } else {
                let u = cfg.sampler.sample(cfg.column, i, null_bytes, scratch)?;
                let p = apply_perturbation(0.0, cfg.mode, cfg.scale, cfg.min, cfg.max, u);
                builder.append_value(clamp(p));
            }
        } else {
            let raw = typed.value(i);
            if let Some((v, canonical_bytes)) = prepare(raw) {
                let u = cfg
                    .sampler
                    .sample(cfg.column, i, canonical_bytes.as_ref(), scratch)?;
                let p = apply_perturbation(v, cfg.mode, cfg.scale, cfg.min, cfg.max, u);
                builder.append_value(clamp(p));
            } else {
                builder.append_value(raw);
            }
        }
    }
    Ok(Arc::new(builder.finish()))
}

fn perturb_decimal128(
    array: &dyn Array,
    cfg: &NoiseLoopConfig<'_>,
    scratch: &mut NoiseScratch,
    precision: u8,
    dec_scale: i8,
) -> Result<ArrayRef> {
    let (factor, max_abs, dec_max_f) = decimal128_bounds(precision, dec_scale);
    let builder = Decimal128Builder::with_capacity(array.len())
        .with_data_type(DataType::Decimal128(precision, dec_scale));
    perturb_primitive_with_builder(
        builder,
        array,
        cfg,
        scratch,
        &0_i128.to_be_bytes(),
        |raw| {
            #[expect(clippy::cast_precision_loss)]
            let v = (raw as f64) / factor;
            Some((v, raw.to_be_bytes()))
        },
        |p| clamp_to_decimal128(p, factor, max_abs, dec_max_f),
    )
}

/// Apply numeric noise perturbation to an Arrow numeric array with an optional borrowed
/// [`EntityKeyColumn`] reference array, optional conditional-override row index map, and
/// reusable zeroized CSPRNG scratch state.
///
/// # Errors
/// - [`DeidError::UnsupportedType`] if `array` is not a supported numeric Arrow type.
/// - [`DeidError::LengthMismatch`] if `ref_keys` length mismatches `array.len()`.
/// - [`DeidError::RngFailed`] if OS CSPRNG fails in unkeyed mode.
fn resolve_noise_sampler<'a>(
    column: &str,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&'a EntityKeyColumn<'a>>,
    row_indices: Option<&'a [usize]>,
    precompiled: Option<&'a CompiledNoisePrefixes>,
    owned_slot: &'a mut Option<CompiledNoisePrefixes>,
) -> NoiseSampler<'a> {
    match (key, ref_keys) {
        (Some(k), Some(keys)) => {
            let compiled = if let Some(c @ CompiledNoisePrefixes::CrossColumn { .. }) = precompiled
            {
                c
            } else {
                owned_slot.insert(CompiledNoisePrefixes::compile(column, entity_type, k, true))
            };
            match compiled {
                CompiledNoisePrefixes::CrossColumn {
                    present_prefix,
                    absent_u,
                } => NoiseSampler::CrossColumn {
                    present_prefix,
                    absent_u: *absent_u,
                    ref_keys: keys,
                    row_indices,
                },
                CompiledNoisePrefixes::SelfConsistent(_) => NoiseSampler::Unkeyed,
            }
        }
        (Some(k), None) => {
            let compiled = if let Some(c @ CompiledNoisePrefixes::SelfConsistent(_)) = precompiled {
                c
            } else {
                owned_slot.insert(CompiledNoisePrefixes::compile(
                    column,
                    entity_type,
                    k,
                    false,
                ))
            };
            match compiled {
                CompiledNoisePrefixes::SelfConsistent(prefix) => {
                    NoiseSampler::SelfConsistent(prefix)
                }
                CompiledNoisePrefixes::CrossColumn { .. } => NoiseSampler::Unkeyed,
            }
        }
        (None, _) => NoiseSampler::Unkeyed,
    }
}

#[expect(clippy::too_many_arguments)]
pub(crate) fn noise_array_with_ref(
    column: &str,
    array: &dyn Array,
    mode: NoiseMode,
    scale: FiniteF64,
    min: Option<FiniteF64>,
    max: Option<FiniteF64>,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    precompiled: Option<&CompiledNoisePrefixes>,
    scratch: &mut NoiseScratch,
) -> Result<ArrayRef> {
    if let Some(keys) = ref_keys {
        let expected_len = row_indices.map_or(array.len(), <[usize]>::len);
        if row_indices.is_none() && keys.len() != expected_len {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: expected_len,
                actual: keys.len(),
            });
        }
    }
    let mut owned_prefixes = None;
    let sampler = resolve_noise_sampler(
        column,
        entity_type,
        key,
        ref_keys,
        row_indices,
        precompiled,
        &mut owned_prefixes,
    );
    let cfg = NoiseLoopConfig {
        column,
        mode,
        scale: scale.get(),
        min: min.map(FiniteF64::get),
        max: max.map(FiniteF64::get),
        preserve_nulls,
        sampler,
    };

    match array.data_type() {
        DataType::Int8 => perturb_primitive_array::<Int8Type, _, _, _>(
            array,
            &cfg,
            scratch,
            &[0_u8],
            |v| Some((f64::from(v), v.to_be_bytes())),
            clamp_to_i8,
        ),
        DataType::Int16 => perturb_primitive_array::<Int16Type, _, _, _>(
            array,
            &cfg,
            scratch,
            &0_i16.to_be_bytes(),
            |v| Some((f64::from(v), v.to_be_bytes())),
            clamp_to_i16,
        ),
        DataType::Int32 => perturb_primitive_array::<Int32Type, _, _, _>(
            array,
            &cfg,
            scratch,
            &0_i32.to_be_bytes(),
            |v| Some((f64::from(v), v.to_be_bytes())),
            clamp_to_i32,
        ),
        DataType::Int64 => perturb_primitive_array::<Int64Type, _, _, _>(
            array,
            &cfg,
            scratch,
            &0_i64.to_be_bytes(),
            |v| {
                #[expect(clippy::cast_precision_loss)]
                let f = v as f64;
                Some((f, v.to_be_bytes()))
            },
            clamp_to_i64,
        ),
        DataType::UInt8 => perturb_primitive_array::<UInt8Type, _, _, _>(
            array,
            &cfg,
            scratch,
            &[0_u8],
            |v| Some((f64::from(v), [v])),
            clamp_to_u8,
        ),
        DataType::Float32 => perturb_primitive_array::<Float32Type, _, _, _>(
            array,
            &cfg,
            scratch,
            &0.0_f64.to_be_bytes(),
            |raw| prepare_f64(f64::from(raw)),
            clamp_to_f32,
        ),
        DataType::Float64 => perturb_primitive_array::<Float64Type, _, _, _>(
            array,
            &cfg,
            scratch,
            &0.0_f64.to_be_bytes(),
            prepare_f64,
            |p| p,
        ),
        DataType::Decimal128(precision, dec_scale) => {
            perturb_decimal128(array, &cfg, scratch, *precision, *dec_scale)
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "noise",
            data_type: format!("{other:?}"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{
        Decimal128Array, Float32Array, Float64Array, Int8Array, Int16Array, Int32Array, Int64Array,
        UInt8Array,
    };

    #[test]
    #[expect(clippy::too_many_lines)]
    fn noise_array_supports_all_numeric_types_bounds_keyed_determinism_and_nulls() {
        let key = SecretBytes::new(vec![0xAB; 32]);
        let scale = FiniteF64::new(0.05).unwrap();
        let min = Some(FiniteF64::new(0.0).unwrap());
        let max = Some(FiniteF64::new(50_000.0).unwrap());

        // Decimal128(10, 2) with multiplicative ±5%, keyed deterministic, preserve_nulls = true.
        let dec_in: ArrayRef = Arc::new(
            Decimal128Array::from(vec![Some(124_050), None, Some(8_900)])
                .with_data_type(DataType::Decimal128(10, 2)),
        );
        let out1 = noise_array(
            "billing_amount",
            dec_in.as_ref(),
            NoiseMode::Multiplicative,
            scale,
            min,
            max,
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("decimal noise succeeds");
        let out2 = noise_array(
            "billing_amount",
            dec_in.as_ref(),
            NoiseMode::Multiplicative,
            scale,
            min,
            max,
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("second decimal noise succeeds");
        let dec1 = out1.as_any().downcast_ref::<Decimal128Array>().unwrap();
        let dec2 = out2.as_any().downcast_ref::<Decimal128Array>().unwrap();
        assert_eq!(dec1.len(), 3);
        assert!(dec1.is_null(1));
        assert_eq!(dec1.value(0), dec2.value(0));
        assert_eq!(dec1.value(2), dec2.value(2));
        // Within ±5% of 1240.50 (1178.48..=1302.53).
        assert!((117_847..=130_253).contains(&dec1.value(0)));

        // preserve_nulls = false overwrites NULLs with bounded noisy value around 0.
        let out_overwrite = noise_array(
            "billing_amount",
            dec_in.as_ref(),
            NoiseMode::Additive,
            FiniteF64::new(10.0).unwrap(),
            min,
            max,
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .expect("overwrite nulls succeeds");
        let dec_ow = out_overwrite
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        assert!(!dec_ow.is_null(1));
        assert!(dec_ow.value(1) >= 0);

        // Verify all integer and float Arrow types + clamping to type limits.
        let i8_arr: ArrayRef = Arc::new(Int8Array::from(vec![Some(127), Some(-128)]));
        let i8_out = noise_array(
            "c_i8",
            i8_arr.as_ref(),
            NoiseMode::Additive,
            FiniteF64::new(50.0).unwrap(),
            None,
            None,
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("i8 noise succeeds");
        assert_eq!(i8_out.len(), 2);

        let u8_arr: ArrayRef = Arc::new(UInt8Array::from(vec![Some(0), Some(255)]));
        assert!(
            noise_array(
                "c_u8",
                u8_arr.as_ref(),
                NoiseMode::Additive,
                FiniteF64::new(10.0).unwrap(),
                None,
                None,
                true,
                &EntityType::Patient,
                None,
                None,
            )
            .is_ok()
        );

        for arr in [
            Arc::new(Int16Array::from(vec![Some(100)])) as ArrayRef,
            Arc::new(Int32Array::from(vec![Some(1000)])) as ArrayRef,
            Arc::new(Int64Array::from(vec![Some(10_000)])) as ArrayRef,
            Arc::new(Float32Array::from(vec![Some(12.5_f32)])) as ArrayRef,
            Arc::new(Float64Array::from(vec![Some(99.95_f64)])) as ArrayRef,
        ] {
            let res = noise_array(
                "num",
                arr.as_ref(),
                NoiseMode::Additive,
                FiniteF64::new(5.0).unwrap(),
                Some(FiniteF64::new(0.0).unwrap()),
                Some(FiniteF64::new(20_000.0).unwrap()),
                true,
                &EntityType::Patient,
                Some(&key),
                None,
            )
            .expect("numeric noise succeeds");
            assert_eq!(res.len(), 1);
        }
    }

    fn random_test_key() -> SecretBytes {
        let mut raw = Zeroizing::new([0_u8; 32]);
        getrandom::fill(&mut raw[..]).expect("test OS RNG");
        SecretBytes::new(raw.to_vec())
    }

    fn legacy_unit_signed(
        key: &SecretBytes,
        entity_type: &EntityType,
        column: &str,
        value_bytes: &[u8],
    ) -> f64 {
        let prefix =
            FramedHmacPrefix::new(key, DOMAIN_NOISE).with_part(entity_type.domain_tag().as_bytes());
        let digest = prefix.finalize_with(&[column.as_bytes(), value_bytes]);
        let bits = u64::from_be_bytes([
            digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
        ]);
        u64_to_unit_signed(bits)
    }

    #[test]
    fn keyed_noise_is_bit_for_bit_identical_to_two_part_column_framing() {
        let key = random_test_key();
        let entity = EntityType::Patient;
        let column = "patient_billing_amount_usd";
        let scale = FiniteF64::new(0.15).expect("finite");

        // Float64 parity
        let values = [0.0_f64, -0.0_f64, 42.5_f64, -1_234.75_f64];
        let f64_in: ArrayRef = Arc::new(Float64Array::from_iter_values(values));
        let f64_out = noise_array(
            column,
            f64_in.as_ref(),
            NoiseMode::Multiplicative,
            scale,
            None,
            None,
            true,
            &entity,
            Some(&key),
            None,
        )
        .expect("f64 keyed noise");
        let f64_arr = f64_out.as_any().downcast_ref::<Float64Array>().unwrap();
        for (i, &raw) in values.iter().enumerate() {
            let canonical = if raw == 0.0 { 0.0 } else { raw };
            let u = legacy_unit_signed(&key, &entity, column, &canonical.to_be_bytes());
            let expected = apply_perturbation(
                canonical,
                NoiseMode::Multiplicative,
                scale.get(),
                None,
                None,
                u,
            );
            assert_eq!(f64_arr.value(i).to_bits(), expected.to_bits());
        }

        // Int64 parity
        let i64_in: ArrayRef = Arc::new(Int64Array::from(vec![Some(10_000), None]));
        let i64_out = noise_array(
            column,
            i64_in.as_ref(),
            NoiseMode::Additive,
            FiniteF64::new(25.0).expect("finite"),
            None,
            None,
            false,
            &entity,
            Some(&key),
            None,
        )
        .expect("i64 keyed noise");
        let i64_arr = i64_out.as_any().downcast_ref::<Int64Array>().unwrap();
        let u0 = legacy_unit_signed(&key, &entity, column, &10_000_i64.to_be_bytes());
        assert_eq!(
            i64_arr.value(0),
            clamp_to_i64(apply_perturbation(
                10_000.0,
                NoiseMode::Additive,
                25.0,
                None,
                None,
                u0
            ))
        );
        let u1 = legacy_unit_signed(&key, &entity, column, &0_i64.to_be_bytes());
        assert_eq!(
            i64_arr.value(1),
            clamp_to_i64(apply_perturbation(
                0.0,
                NoiseMode::Additive,
                25.0,
                None,
                None,
                u1
            ))
        );

        // Scalar helper parity with column-bound prefix
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_NOISE)
            .with_part(entity.domain_tag().as_bytes())
            .with_part(column.as_bytes());
        let mut scratch = NoiseScratch::default();
        let scalar = noise_scalar_f64(
            column,
            42.5,
            NoiseMode::Multiplicative,
            scale.get(),
            None,
            None,
            Some(&prefix),
            &mut scratch,
        )
        .expect("scalar keyed noise");
        assert_eq!(scalar.to_bits(), f64_arr.value(2).to_bits());
        assert!(!scratch.stream.is_seeded());
    }

    #[test]
    fn unkeyed_noise_respects_bounds_across_all_eight_arrow_types() {
        let scale = FiniteF64::new(5.0).expect("finite");
        let min = Some(FiniteF64::new(10.0).expect("finite"));
        let max = Some(FiniteF64::new(30.0).expect("finite"));
        let n = 16;

        let arrays: Vec<ArrayRef> = vec![
            Arc::new(Int8Array::from_iter_values(vec![20_i8; n])),
            Arc::new(Int16Array::from_iter_values(vec![20_i16; n])),
            Arc::new(Int32Array::from_iter_values(vec![20_i32; n])),
            Arc::new(Int64Array::from_iter_values(vec![20_i64; n])),
            Arc::new(UInt8Array::from_iter_values(vec![20_u8; n])),
            Arc::new(Float32Array::from_iter_values(vec![20.0_f32; n])),
            Arc::new(Float64Array::from_iter_values(vec![20.0_f64; n])),
            Arc::new(
                Decimal128Array::from_iter_values(vec![2_000_i128; n])
                    .with_data_type(DataType::Decimal128(10, 2)),
            ),
        ];

        for arr in &arrays {
            let mut scratch = NoiseScratch::default();
            let out = noise_array_with_ref(
                "val",
                arr.as_ref(),
                NoiseMode::Additive,
                scale,
                min,
                max,
                true,
                &EntityType::Patient,
                None,
                None,
                None,
                None,
                &mut scratch,
            )
            .expect("unkeyed noise succeeds");
            assert_eq!(out.len(), n);
            assert!(scratch.stream.is_seeded());
            assert_eq!(scratch.stream.counter(), 4);

            match out.data_type() {
                DataType::Int8 => {
                    let a = out.as_any().downcast_ref::<Int8Array>().unwrap();
                    assert!((0..n).all(|i| (15..=25).contains(&a.value(i))));
                }
                DataType::Int16 => {
                    let a = out.as_any().downcast_ref::<Int16Array>().unwrap();
                    assert!((0..n).all(|i| (15..=25).contains(&a.value(i))));
                }
                DataType::Int32 => {
                    let a = out.as_any().downcast_ref::<Int32Array>().unwrap();
                    assert!((0..n).all(|i| (15..=25).contains(&a.value(i))));
                }
                DataType::Int64 => {
                    let a = out.as_any().downcast_ref::<Int64Array>().unwrap();
                    assert!((0..n).all(|i| (15..=25).contains(&a.value(i))));
                }
                DataType::UInt8 => {
                    let a = out.as_any().downcast_ref::<UInt8Array>().unwrap();
                    assert!((0..n).all(|i| (15..=25).contains(&a.value(i))));
                }
                DataType::Float32 => {
                    let a = out.as_any().downcast_ref::<Float32Array>().unwrap();
                    assert!((0..n).all(|i| (15.0..=25.0).contains(&a.value(i))));
                }
                DataType::Float64 => {
                    let a = out.as_any().downcast_ref::<Float64Array>().unwrap();
                    assert!((0..n).all(|i| (15.0..=25.0).contains(&a.value(i))));
                }
                DataType::Decimal128(10, 2) => {
                    let a = out.as_any().downcast_ref::<Decimal128Array>().unwrap();
                    assert!((0..n).all(|i| (1_500..=2_500).contains(&a.value(i))));
                }
                other => panic!("unexpected data type: {other:?}"),
            }
        }
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "test covers empty, null, keyed, and non-finite lazy-seeding paths"
    )]
    fn noise_scratch_is_lazily_seeded_on_empty_null_keyed_and_non_finite_inputs() {
        let key = random_test_key();
        let scale = FiniteF64::new(1.0).expect("finite");
        let mut scratch = NoiseScratch::default();
        assert!(!scratch.stream.is_seeded());

        // Empty batch
        let empty: ArrayRef = Arc::new(Float64Array::from(Vec::<Option<f64>>::new()));
        let _ = noise_array_with_ref(
            "c",
            empty.as_ref(),
            NoiseMode::Additive,
            scale,
            None,
            None,
            true,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut scratch,
        )
        .expect("empty batch");
        assert!(!scratch.stream.is_seeded());

        // All-null batch with preserve_nulls = true
        let all_nulls: ArrayRef = Arc::new(Int64Array::from(vec![None, None, None]));
        let _ = noise_array_with_ref(
            "c",
            all_nulls.as_ref(),
            NoiseMode::Additive,
            scale,
            None,
            None,
            true,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut scratch,
        )
        .expect("all-null batch");
        assert!(!scratch.stream.is_seeded());

        // Non-finite floats (Float32 and Float64)
        let nf64: ArrayRef = Arc::new(Float64Array::from(vec![
            Some(f64::NAN),
            Some(f64::INFINITY),
            Some(f64::NEG_INFINITY),
        ]));
        let _ = noise_array_with_ref(
            "c",
            nf64.as_ref(),
            NoiseMode::Additive,
            scale,
            None,
            None,
            true,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut scratch,
        )
        .expect("non-finite f64");
        assert!(!scratch.stream.is_seeded());

        let nf32: ArrayRef = Arc::new(Float32Array::from(vec![
            Some(f32::NAN),
            Some(f32::INFINITY),
            Some(f32::NEG_INFINITY),
        ]));
        let _ = noise_array_with_ref(
            "c",
            nf32.as_ref(),
            NoiseMode::Additive,
            scale,
            None,
            None,
            true,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut scratch,
        )
        .expect("non-finite f32");
        assert!(!scratch.stream.is_seeded());

        // Keyed batch
        let keyed_in: ArrayRef = Arc::new(Float64Array::from(vec![Some(10.0), Some(20.0)]));
        let _ = noise_array_with_ref(
            "c",
            keyed_in.as_ref(),
            NoiseMode::Additive,
            scale,
            None,
            None,
            true,
            &EntityType::Patient,
            Some(&key),
            None,
            None,
            None,
            &mut scratch,
        )
        .expect("keyed batch");
        assert!(!scratch.stream.is_seeded());

        // Non-finite scalar
        let out_nan = noise_scalar_f64(
            "c",
            f64::NAN,
            NoiseMode::Additive,
            1.0,
            None,
            None,
            None,
            &mut scratch,
        )
        .expect("non-finite scalar");
        assert!(out_nan.is_nan());
        assert!(!scratch.stream.is_seeded());
    }

    #[test]
    fn noise_scratch_debug_is_redacted_and_zeroize_resets_stream() {
        let mut scratch = NoiseScratch::default();
        assert_eq!(format!("{scratch:?}"), "NoiseScratch(<redacted>)");
        let _ = scratch.next_u64("col").expect("seed stream");
        assert!(scratch.stream.is_seeded());
        assert_eq!(scratch.stream.counter(), 1);
        assert_eq!(format!("{scratch:?}"), "NoiseScratch(<redacted>)");

        scratch.zeroize();
        assert!(!scratch.stream.is_seeded());
        assert_eq!(scratch.stream.counter(), 0);
        let _ = scratch.next_u64("col").expect("reseed after zeroize");
        assert!(scratch.stream.is_seeded());
        assert_eq!(scratch.stream.counter(), 1);
    }

    #[test]
    fn decimal128_clamping_handles_extreme_precision_and_negative_scale() {
        // Precision 39 overflows 10_i128.pow(39) and must fall back to i128::MAX.
        let (factor_39, max_abs_39, max_f_39) = decimal128_bounds(39, 0);
        assert_eq!(max_abs_39, i128::MAX);
        assert_eq!(
            clamp_to_decimal128(1e40, factor_39, max_abs_39, max_f_39),
            i128::MAX
        );
        assert_eq!(
            clamp_to_decimal128(-1e40, factor_39, max_abs_39, max_f_39),
            -i128::MAX
        );

        // Precision 38 is the maximum exact decimal128 precision: 10^38 - 1.
        let (factor_38, max_abs_38, max_f_38) = decimal128_bounds(38, 2);
        assert_eq!(max_abs_38, 10_i128.pow(38) - 1);
        assert_eq!(
            clamp_to_decimal128(1e38, factor_38, max_abs_38, max_f_38),
            max_abs_38
        );
        assert_eq!(
            clamp_to_decimal128(-1e38, factor_38, max_abs_38, max_f_38),
            -max_abs_38
        );

        // Negative scale (-2 means units of 100): 12_345.0 * 10^-2 = 123.45 -> 123.
        let (factor_neg, max_abs_neg, max_f_neg) = decimal128_bounds(5, -2);
        assert_eq!(
            clamp_to_decimal128(12_345.0, factor_neg, max_abs_neg, max_f_neg),
            123
        );
        assert_eq!(
            clamp_to_decimal128(-12_360.0, factor_neg, max_abs_neg, max_f_neg),
            -124
        );
        assert_eq!(
            clamp_to_decimal128(1e12, factor_neg, max_abs_neg, max_f_neg),
            99_999
        );

        // End-to-end noise_array with negative scale Decimal128(6, -2).
        let dec_in: ArrayRef = Arc::new(
            Decimal128Array::from(vec![Some(1_000), Some(-1_000)])
                .with_data_type(DataType::Decimal128(6, -2)),
        );
        let out = noise_array(
            "rounded_hundreds",
            dec_in.as_ref(),
            NoiseMode::Additive,
            FiniteF64::new(500.0).expect("finite"),
            None,
            None,
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .expect("negative scale decimal128 noise");
        let dec = out.as_any().downcast_ref::<Decimal128Array>().unwrap();
        assert!((995..=1_005).contains(&dec.value(0)));
        assert!((-1_005..=-995).contains(&dec.value(1)));
    }

    fn assert_keyed_additive_pair<T: ArrowPrimitiveType>(
        array: &dyn Array,
        key: &SecretBytes,
        val_f64: f64,
        val_bytes: &[u8],
        null_bytes: &[u8],
        clamp: fn(f64) -> T::Native,
    ) where
        T::Native: fmt::Debug + PartialEq,
    {
        let entity = EntityType::Patient;
        let column = "age_bucket";
        let scale = 10.0;
        let out = noise_array(
            column,
            array,
            NoiseMode::Additive,
            FiniteF64::new(scale).expect("finite"),
            None,
            None,
            false,
            &entity,
            Some(key),
            None,
        )
        .expect("keyed noise");
        let typed = out.as_any().downcast_ref::<PrimitiveArray<T>>().unwrap();
        let u0 = legacy_unit_signed(key, &entity, column, val_bytes);
        assert_eq!(
            typed.value(0),
            clamp(apply_perturbation(
                val_f64,
                NoiseMode::Additive,
                scale,
                None,
                None,
                u0
            ))
        );
        assert!(!typed.is_null(1));
        let u1 = legacy_unit_signed(key, &entity, column, null_bytes);
        assert_eq!(
            typed.value(1),
            clamp(apply_perturbation(
                0.0,
                NoiseMode::Additive,
                scale,
                None,
                None,
                u1
            ))
        );
    }

    #[test]
    fn keyed_integer_types_match_canonical_framing_and_overwrite_nulls() {
        let key = random_test_key();

        assert_keyed_additive_pair::<Int8Type>(
            &Int8Array::from(vec![Some(-42_i8), None]),
            &key,
            -42.0,
            &(-42_i8).to_be_bytes(),
            &[0_u8],
            clamp_to_i8,
        );
        assert_keyed_additive_pair::<Int16Type>(
            &Int16Array::from(vec![Some(1_234_i16), None]),
            &key,
            1_234.0,
            &1_234_i16.to_be_bytes(),
            &0_i16.to_be_bytes(),
            clamp_to_i16,
        );
        assert_keyed_additive_pair::<Int32Type>(
            &Int32Array::from(vec![Some(-98_765_i32), None]),
            &key,
            -98_765.0,
            &(-98_765_i32).to_be_bytes(),
            &0_i32.to_be_bytes(),
            clamp_to_i32,
        );
        assert_keyed_additive_pair::<UInt8Type>(
            &UInt8Array::from(vec![Some(200_u8), None]),
            &key,
            200.0,
            &[200_u8],
            &[0_u8],
            clamp_to_u8,
        );
    }

    #[test]
    fn keyed_float32_and_decimal128_match_canonical_framing_and_edge_cases() {
        let key = random_test_key();
        let entity = EntityType::Patient;
        let column = "lab_measurement";

        // Float32: -0.0 normalization, 8-byte f64 HMAC framing, non-finite pass-through,
        // and preserve_nulls = false.
        let f32_in = Float32Array::from(vec![
            Some(0.0_f32),
            Some(-0.0_f32),
            Some(12.5_f32),
            Some(f32::NAN),
            Some(f32::INFINITY),
            None,
        ]);
        let f32_out = noise_array(
            column,
            &f32_in,
            NoiseMode::Additive,
            FiniteF64::new(0.1).expect("finite"),
            None,
            None,
            false,
            &entity,
            Some(&key),
            None,
        )
        .expect("f32 keyed noise");
        let f32_arr = f32_out.as_any().downcast_ref::<Float32Array>().unwrap();

        let u_zero = legacy_unit_signed(&key, &entity, column, &0.0_f64.to_be_bytes());
        let expected_zero = clamp_to_f32(apply_perturbation(
            0.0,
            NoiseMode::Additive,
            0.1,
            None,
            None,
            u_zero,
        ));
        assert_eq!(f32_arr.value(0).to_bits(), expected_zero.to_bits());
        assert_eq!(f32_arr.value(1).to_bits(), expected_zero.to_bits());
        assert!(!f32_arr.is_null(5));
        assert_eq!(f32_arr.value(5).to_bits(), expected_zero.to_bits());

        let u_val = legacy_unit_signed(&key, &entity, column, &f64::from(12.5_f32).to_be_bytes());
        let expected_val = clamp_to_f32(apply_perturbation(
            12.5,
            NoiseMode::Additive,
            0.1,
            None,
            None,
            u_val,
        ));
        assert_eq!(f32_arr.value(2).to_bits(), expected_val.to_bits());
        assert!(f32_arr.value(3).is_nan());
        assert_eq!(f32_arr.value(4), f32::INFINITY);

        // Decimal128(10, 2): 16-byte i128 HMAC framing, precision/scale preservation,
        // and preserve_nulls = false.
        let dec_in = Decimal128Array::from(vec![Some(124_050_i128), None])
            .with_data_type(DataType::Decimal128(10, 2));
        let dec_out = noise_array(
            column,
            &dec_in,
            NoiseMode::Additive,
            FiniteF64::new(5.0).expect("finite"),
            None,
            None,
            false,
            &entity,
            Some(&key),
            None,
        )
        .expect("decimal128 keyed noise");
        assert_eq!(dec_out.data_type(), &DataType::Decimal128(10, 2));
        let dec_arr = dec_out.as_any().downcast_ref::<Decimal128Array>().unwrap();
        let (factor, max_abs, max_f) = decimal128_bounds(10, 2);
        let u_dec = legacy_unit_signed(&key, &entity, column, &124_050_i128.to_be_bytes());
        assert_eq!(
            dec_arr.value(0),
            clamp_to_decimal128(
                apply_perturbation(1240.50, NoiseMode::Additive, 5.0, None, None, u_dec),
                factor,
                max_abs,
                max_f,
            )
        );
        let u_dec_null = legacy_unit_signed(&key, &entity, column, &0_i128.to_be_bytes());
        assert!(!dec_arr.is_null(1));
        assert_eq!(
            dec_arr.value(1),
            clamp_to_decimal128(
                apply_perturbation(0.0, NoiseMode::Additive, 5.0, None, None, u_dec_null),
                factor,
                max_abs,
                max_f,
            )
        );
    }
}
