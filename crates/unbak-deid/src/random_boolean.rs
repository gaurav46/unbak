//! Data-free random boolean generation (`random_boolean`) for Arrow `BooleanArray` columns
//! and scalar leaf values.
//!
//! - Emits `true` with probability `percent_true / 100.0` and `false` otherwise.
//! - Clamps boundaries so `percent_true == 0.0` always emits `false` and `percent_true == 100.0`
//!   always emits `true` with zero floating-point drift.
//! - Does not leak source boolean values (data-free generator permitted on sensitive
//!   `lower-env` columns).
//! - When `key` is `Some` (`consistent == true`), derives deterministic 128-bit uniform samples
//!   via domain-separated HMAC-SHA256 (`DOMAIN_RANDOM_BOOLEAN` or `DOMAIN_RANDOM_BOOLEAN_REF`).
//! - When `key` is `None` (`consistent == false`), lazily seeds a counter-mode `HMAC-SHA256`
//!   CSPRNG stream from OS entropy in zeroized scratch memory.
//! - Preserves SQL `NULL` rows when `preserve_nulls == true` and fills `NULL` rows when
//!   `preserve_nulls == false`.

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::BooleanBuilder;
use arrow_array::{Array, ArrayRef, BooleanArray};
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{EntityType, FiniteF64, PolicyError};
use zeroize::Zeroizing;

use crate::csprng::CsprngStream;
use crate::downcast;
use crate::entity::{
    DOMAIN_RANDOM_BOOLEAN, DOMAIN_RANDOM_BOOLEAN_REF, ENTITY_KEY_ABSENT_TAG,
    ENTITY_KEY_PRESENT_TAG, EntityKeyColumn, FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

const OP_RANDOM_BOOLEAN: &str = "random_boolean";
const SELF_CONSISTENT_NULL_INPUT: &[u8] = ENTITY_KEY_ABSENT_TAG;
const SELF_CONSISTENT_FALSE_INPUT: &[u8] = &[0x01, 0x00];
const SELF_CONSISTENT_TRUE_INPUT: &[u8] = &[0x01, 0x01];

/// Precompiled HMAC-SHA256 prefix state for a keyed `ColumnRule::RandomBoolean` rule.
pub(crate) enum CompiledRandomBooleanPrefixes {
    SelfConsistent(FramedHmacPrefix),
    CrossColumn {
        present_prefix: FramedHmacPrefix,
        absent_bits: u128,
    },
}

impl fmt::Debug for CompiledRandomBooleanPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SelfConsistent(_) => {
                f.write_str("CompiledRandomBooleanPrefixes::SelfConsistent(<redacted>)")
            }
            Self::CrossColumn { .. } => {
                f.write_str("CompiledRandomBooleanPrefixes::CrossColumn(<redacted>)")
            }
        }
    }
}

fn digest_to_u128(digest: &[u8; 32]) -> u128 {
    let mut raw = Zeroizing::new([0_u8; 16]);
    raw.copy_from_slice(&digest[..16]);
    u128::from_be_bytes(*raw)
}

impl CompiledRandomBooleanPrefixes {
    #[must_use]
    pub(crate) fn compile(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        cross_column: bool,
    ) -> Self {
        if cross_column {
            let ref_base = FramedHmacPrefix::new(key, DOMAIN_RANDOM_BOOLEAN_REF)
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
                FramedHmacPrefix::new(key, DOMAIN_RANDOM_BOOLEAN)
                    .with_part(entity_type.domain_tag().as_bytes())
                    .with_part(column.as_bytes()),
            )
        }
    }
}

enum RandomBooleanSampler<'a> {
    Unkeyed,
    SelfConsistent(&'a FramedHmacPrefix),
    CrossColumn {
        present_prefix: &'a FramedHmacPrefix,
        absent_bits: u128,
        ref_keys: &'a EntityKeyColumn<'a>,
        row_indices: Option<&'a [usize]>,
    },
}

impl RandomBooleanSampler<'_> {
    fn sample_u128(
        &self,
        column: &str,
        row: usize,
        canonical_value_bytes: &[u8],
        rng: &mut CsprngStream,
    ) -> Result<u128> {
        match self {
            Self::Unkeyed => {
                let hi = rng.next_u64(column, OP_RANDOM_BOOLEAN)?;
                let lo = rng.next_u64(column, OP_RANDOM_BOOLEAN)?;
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

/// Map 128 uniform bits onto a boolean using `percent_true` in `0.0..=100.0`.
///
/// Boundary values are clamped so `percent_true <= 0.0` always returns `false` and
/// `percent_true >= 100.0` always returns `true` without floating-point rounding drift.
#[expect(clippy::cast_precision_loss)]
fn sample_bool_from_u128(bits: u128, percent_true: f64) -> bool {
    if percent_true <= 0.0 {
        return false;
    }
    if percent_true >= 100.0 {
        return true;
    }
    let top53 = (bits >> 75) as u64;
    let unit = (top53 as f64) / ((1_u64 << 53) as f64); // strictly in [0.0, 1.0)
    unit < (percent_true / 100.0)
}

fn invalid_param_err(column: &str, reason: String) -> DeidError {
    DeidError::Policy(PolicyError::InvalidRule {
        table: "<runtime>".to_owned(),
        column: column.to_owned(),
        reason,
    })
}

fn validate_percent_true(column: &str, percent_true: f64) -> Result<()> {
    if !percent_true.is_finite() || !(0.0..=100.0).contains(&percent_true) {
        return Err(invalid_param_err(
            column,
            format!("`random_boolean` requires `percent_true` in 0.0..=100.0 (got {percent_true})"),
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

/// Generate a single random boolean scalar (used by semi-structured leaf masking).
pub(crate) fn random_boolean_scalar(
    column: &str,
    canonical_value_bytes: &[u8],
    percent_true: f64,
    consistent_prefix: Option<&FramedHmacPrefix>,
    rng: &mut CsprngStream,
) -> Result<bool> {
    validate_percent_true(column, percent_true)?;
    let bits = if let Some(prefix) = consistent_prefix {
        let digest = Zeroizing::new(prefix.finalize_with(&[canonical_value_bytes]));
        digest_to_u128(&digest)
    } else {
        let hi = rng.next_u64(column, OP_RANDOM_BOOLEAN)?;
        let lo = rng.next_u64(column, OP_RANDOM_BOOLEAN)?;
        (u128::from(hi) << 64) | u128::from(lo)
    };
    Ok(sample_bool_from_u128(bits, percent_true))
}

/// Generate an Arrow `BooleanArray` with `true` probability `percent_true / 100.0`.
///
/// # Errors
///
/// Returns an error if `percent_true` is outside `0.0..=100.0`, `arr` is not a `BooleanArray`,
/// or CSPRNG generation fails.
pub fn random_boolean_array(
    column: &str,
    arr: &dyn Array,
    percent_true: FiniteF64,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&[Option<Sensitive<String>>]>,
) -> Result<ArrayRef> {
    let mut rng = CsprngStream::default();
    let ek_col = ref_keys.map(EntityKeyColumn::from_slice);
    random_boolean_array_with_ref(
        column,
        arr,
        percent_true,
        preserve_nulls,
        entity_type,
        key,
        ek_col.as_ref(),
        None,
        None,
        &mut rng,
    )
}

/// Internal batch entry point supporting precompiled HMAC prefixes, conditional row indices, and a
/// shared per-batch [`CsprngStream`].
#[expect(clippy::too_many_arguments)]
pub(crate) fn random_boolean_array_with_ref(
    column: &str,
    arr: &dyn Array,
    percent_true: FiniteF64,
    preserve_nulls: bool,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    precompiled: Option<&CompiledRandomBooleanPrefixes>,
    rng: &mut CsprngStream,
) -> Result<ArrayRef> {
    let pct = percent_true.get();
    validate_percent_true(column, pct)?;
    let bool_arr = downcast::<BooleanArray>(arr, column, OP_RANDOM_BOOLEAN)?;
    validate_ref_keys_len(column, bool_arr.len(), ref_keys, row_indices)?;

    let mut owned_prefixes: Option<CompiledRandomBooleanPrefixes> = None;
    let sampler = match key {
        None => RandomBooleanSampler::Unkeyed,
        Some(k) => {
            if let Some(rk) = ref_keys {
                let prefixes = if let Some(p @ CompiledRandomBooleanPrefixes::CrossColumn { .. }) =
                    precompiled
                {
                    p
                } else {
                    owned_prefixes.insert(CompiledRandomBooleanPrefixes::compile(
                        column,
                        entity_type,
                        k,
                        true,
                    ))
                };
                match prefixes {
                    CompiledRandomBooleanPrefixes::CrossColumn {
                        present_prefix,
                        absent_bits,
                    } => RandomBooleanSampler::CrossColumn {
                        present_prefix,
                        absent_bits: *absent_bits,
                        ref_keys: rk,
                        row_indices,
                    },
                    CompiledRandomBooleanPrefixes::SelfConsistent(_) => unreachable!(),
                }
            } else {
                let prefixes = if let Some(p @ CompiledRandomBooleanPrefixes::SelfConsistent(_)) =
                    precompiled
                {
                    p
                } else {
                    owned_prefixes.insert(CompiledRandomBooleanPrefixes::compile(
                        column,
                        entity_type,
                        k,
                        false,
                    ))
                };
                match prefixes {
                    CompiledRandomBooleanPrefixes::SelfConsistent(prefix) => {
                        RandomBooleanSampler::SelfConsistent(prefix)
                    }
                    CompiledRandomBooleanPrefixes::CrossColumn { .. } => unreachable!(),
                }
            }
        }
    };

    let mut builder = BooleanBuilder::with_capacity(bool_arr.len());
    for row in 0..bool_arr.len() {
        if bool_arr.is_null(row) {
            if preserve_nulls {
                builder.append_null();
                continue;
            }
            let bits = sampler.sample_u128(column, row, SELF_CONSISTENT_NULL_INPUT, rng)?;
            builder.append_value(sample_bool_from_u128(bits, pct));
        } else {
            let canonical: &[u8] = if bool_arr.value(row) {
                SELF_CONSISTENT_TRUE_INPUT
            } else {
                SELF_CONSISTENT_FALSE_INPUT
            };
            let bits = sampler.sample_u128(column, row, canonical, rng)?;
            builder.append_value(sample_bool_from_u128(bits, pct));
        }
    }
    Ok(Arc::new(builder.finish()))
}

#[cfg(test)]
mod tests {
    use arrow_array::StringArray;

    use super::*;

    fn test_key() -> SecretBytes {
        SecretBytes::new(b"test-random-boolean-key-32-bytes!".to_vec())
    }

    #[test]
    fn random_boolean_boundary_zero_and_hundred_exact() {
        let input = BooleanArray::from(vec![Some(true), Some(false), None, Some(true)]);
        let zero = random_boolean_array(
            "is_vip",
            &input,
            FiniteF64::new(0.0).unwrap(),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        let zero_arr = zero.as_any().downcast_ref::<BooleanArray>().unwrap();
        assert_eq!(zero_arr.len(), 4);
        assert!(!zero_arr.value(0));
        assert!(!zero_arr.value(1));
        assert!(zero_arr.is_null(2));
        assert!(!zero_arr.value(3));

        let hundred = random_boolean_array(
            "is_vip",
            &input,
            FiniteF64::new(100.0).unwrap(),
            false,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        let hundred_arr = hundred.as_any().downcast_ref::<BooleanArray>().unwrap();
        for i in 0..4 {
            assert!(!hundred_arr.is_null(i));
            assert!(hundred_arr.value(i));
        }
    }

    #[test]
    fn random_boolean_statistical_distribution_matches_percent_true() {
        let input = BooleanArray::from(vec![Some(false); 2000]);
        let out = random_boolean_array(
            "flag",
            &input,
            FiniteF64::new(30.0).unwrap(),
            true,
            &EntityType::Patient,
            None,
            None,
        )
        .unwrap();
        let out_arr = out.as_any().downcast_ref::<BooleanArray>().unwrap();
        let trues = (0..out_arr.len()).filter(|&i| out_arr.value(i)).count();
        // Expected ~600 out of 2000; allow generous 5-sigma window [500, 700].
        assert!(
            (500..=700).contains(&trues),
            "expected ~30% true (600/2000), got {trues}/2000"
        );
    }

    #[test]
    fn random_boolean_consistent_is_deterministic_and_supports_ref_keys() {
        let key = test_key();
        let input = BooleanArray::from(vec![Some(true), Some(false), Some(true), None]);
        let out1 = random_boolean_array(
            "is_vip",
            &input,
            FiniteF64::new(50.0).unwrap(),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .unwrap();
        let out2 = random_boolean_array(
            "is_vip",
            &input,
            FiniteF64::new(50.0).unwrap(),
            true,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .unwrap();
        assert_eq!(out1.as_ref(), out2.as_ref());

        // Cross-column consistency via ref_keys: matching entity keys yield identical booleans
        // regardless of original column value.
        let ref_keys = vec![
            Some(Sensitive::new("p1".to_owned())),
            Some(Sensitive::new("p2".to_owned())),
            Some(Sensitive::new("p1".to_owned())),
            Some(Sensitive::new("p3".to_owned())),
        ];
        let input_diff = BooleanArray::from(vec![Some(true), Some(true), Some(false), None]);
        let out_ref = random_boolean_array(
            "is_vip",
            &input_diff,
            FiniteF64::new(50.0).unwrap(),
            true,
            &EntityType::Patient,
            Some(&key),
            Some(&ref_keys),
        )
        .unwrap();
        let ref_bools = out_ref.as_any().downcast_ref::<BooleanArray>().unwrap();
        assert_eq!(ref_bools.value(0), ref_bools.value(2));
        assert!(ref_bools.is_null(3));
    }

    #[test]
    fn random_boolean_rejects_invalid_percent_true_and_non_boolean_type() {
        let input = BooleanArray::from(vec![Some(true)]);
        for bad in [-0.1, 100.1] {
            assert!(
                random_boolean_array(
                    "flag",
                    &input,
                    FiniteF64::new(bad).unwrap(),
                    true,
                    &EntityType::Patient,
                    None,
                    None,
                )
                .is_err()
            );
        }

        let str_input = StringArray::from(vec![Some("true")]);
        assert!(
            random_boolean_array(
                "flag",
                &str_input,
                FiniteF64::new(50.0).unwrap(),
                true,
                &EntityType::Patient,
                None,
                None,
            )
            .is_err()
        );
    }

    #[test]
    fn random_boolean_scalar_keyed_and_unkeyed() {
        let key = test_key();
        let prefixes =
            CompiledRandomBooleanPrefixes::compile("is_vip", &EntityType::Patient, &key, false);
        let CompiledRandomBooleanPrefixes::SelfConsistent(prefix) = &prefixes else {
            unreachable!()
        };
        let mut rng = CsprngStream::default();
        let v1 = random_boolean_scalar("is_vip", b"true", 50.0, Some(prefix), &mut rng).unwrap();
        let v2 = random_boolean_scalar("is_vip", b"true", 50.0, Some(prefix), &mut rng).unwrap();
        assert_eq!(v1, v2);
        assert!(!random_boolean_scalar("is_vip", b"true", 0.0, None, &mut rng).unwrap());
        assert!(random_boolean_scalar("is_vip", b"false", 100.0, None, &mut rng).unwrap());
        assert!(random_boolean_scalar("is_vip", b"true", -1.0, None, &mut rng).is_err());
        assert!(random_boolean_scalar("is_vip", b"true", f64::NAN, None, &mut rng).is_err());
    }

    #[test]
    fn random_boolean_self_consistent_tags_null_false_true_distinctly() {
        assert_eq!(SELF_CONSISTENT_NULL_INPUT, &[0x00]);
        assert_eq!(SELF_CONSISTENT_FALSE_INPUT, &[0x01, 0x00]);
        assert_eq!(SELF_CONSISTENT_TRUE_INPUT, &[0x01, 0x01]);

        let key = test_key();
        let prefixes =
            CompiledRandomBooleanPrefixes::compile("is_vip", &EntityType::Patient, &key, false);
        let CompiledRandomBooleanPrefixes::SelfConsistent(prefix) = &prefixes else {
            unreachable!()
        };
        let sampler = RandomBooleanSampler::SelfConsistent(prefix);
        let mut rng = CsprngStream::default();

        let null_bits = sampler
            .sample_u128("is_vip", 0, SELF_CONSISTENT_NULL_INPUT, &mut rng)
            .unwrap();
        let false_bits = sampler
            .sample_u128("is_vip", 1, SELF_CONSISTENT_FALSE_INPUT, &mut rng)
            .unwrap();
        let true_bits = sampler
            .sample_u128("is_vip", 2, SELF_CONSISTENT_TRUE_INPUT, &mut rng)
            .unwrap();

        assert_ne!(
            null_bits, false_bits,
            "NULL and false must derive distinct HMAC inputs in SelfConsistent mode"
        );
        assert_ne!(null_bits, true_bits);
        assert_ne!(false_bits, true_bits);

        // Pick a percent_true threshold strictly between the unit values of NULL and false
        // so random_boolean_array (with preserve_nulls = false) must emit different booleans.
        #[expect(clippy::cast_precision_loss)]
        let unit = |bits: u128| ((bits >> 75) as u64 as f64) / ((1_u64 << 53) as f64);
        let u_null = unit(null_bits);
        let u_false = unit(false_bits);
        assert_ne!(u_null, u_false);
        let midpoint_pct = f64::midpoint(u_null, u_false) * 100.0;

        let input = BooleanArray::from(vec![None, Some(false), Some(true)]);
        let out = random_boolean_array(
            "is_vip",
            &input,
            FiniteF64::new(midpoint_pct).unwrap(),
            false,
            &EntityType::Patient,
            Some(&key),
            None,
        )
        .unwrap();
        let out_arr = out.as_any().downcast_ref::<BooleanArray>().unwrap();
        assert!(!out_arr.is_null(0));
        assert!(!out_arr.is_null(1));
        assert_ne!(
            out_arr.value(0),
            out_arr.value(1),
            "NULL and false must not collide in SelfConsistent mode when preserve_nulls is false"
        );
    }
}
