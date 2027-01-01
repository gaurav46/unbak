//! Data-free random boolean generation (`random_boolean`) for Arrow `BooleanArray` columns
//! and scalar leaf values.
//!
//! - Emits `true` with probability `percent_true / 100.0` and `false` otherwise.
//! - Clamps boundaries so `percent_true == 0.0` always emits `false` and `percent_true == 100.0`
//!   always emits `true` with zero floating-point drift.
//! - Does not leak source boolean values (data-free generator permitted on sensitive
//!   `lower-env` columns).
//! - When `key` is `Some` (`consistent == true`), derives deterministic 53-bit uniform samples
//!   from 64-bit truncated domain-separated HMAC-SHA256 digests (`DOMAIN_RANDOM_BOOLEAN` or
//!   `DOMAIN_RANDOM_BOOLEAN_REF`).
//! - When `key` is `None` (`consistent == false`), lazily seeds a counter-mode `HMAC-SHA256`
//!   CSPRNG stream from OS entropy in zeroized scratch memory.
//! - Preserves SQL `NULL` rows when `preserve_nulls == true` and fills `NULL` rows when
//!   `preserve_nulls == false`.

use std::fmt;
use std::sync::Arc;

use arrow_array::builder::BooleanBuilder;
use arrow_array::{Array, ArrayRef, BooleanArray};
use arrow_buffer::BooleanBuffer;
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
/// Canonical byte representation for non-null `false` (presence byte `0x01` prevents collision
/// with `ENTITY_KEY_ABSENT_TAG` = `&[0x00]`).
const CANONICAL_FALSE: &[u8] = &[0x01, 0x00];
/// Canonical byte representation for non-null `true`.
const CANONICAL_TRUE: &[u8] = &[0x01, 0x01];

/// Precompiled HMAC-SHA256 state for a keyed `ColumnRule::RandomBoolean` rule.
pub(crate) enum CompiledRandomBooleanPrefixes {
    SelfConsistent {
        absent_bits: u64,
        false_bits: u64,
        true_bits: u64,
    },
    CrossColumn {
        present_prefix: FramedHmacPrefix,
        absent_bits: u64,
    },
}

impl fmt::Debug for CompiledRandomBooleanPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SelfConsistent { .. } => {
                f.write_str("CompiledRandomBooleanPrefixes::SelfConsistent(<redacted>)")
            }
            Self::CrossColumn { .. } => {
                f.write_str("CompiledRandomBooleanPrefixes::CrossColumn(<redacted>)")
            }
        }
    }
}

fn digest_to_u64(digest: &[u8; 32]) -> u64 {
    let mut raw = Zeroizing::new([0_u8; 8]);
    raw.copy_from_slice(&digest[..8]);
    u64::from_be_bytes(*raw)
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
            let absent_bits = digest_to_u64(&absent_digest);
            Self::CrossColumn {
                present_prefix,
                absent_bits,
            }
        } else {
            let base = FramedHmacPrefix::new(key, DOMAIN_RANDOM_BOOLEAN)
                .with_part(entity_type.domain_tag().as_bytes())
                .with_part(column.as_bytes());
            let absent_digest = Zeroizing::new(base.finalize_with(&[ENTITY_KEY_ABSENT_TAG]));
            let false_digest = Zeroizing::new(base.finalize_with(&[CANONICAL_FALSE]));
            let true_digest = Zeroizing::new(base.finalize_with(&[CANONICAL_TRUE]));
            Self::SelfConsistent {
                absent_bits: digest_to_u64(&absent_digest),
                false_bits: digest_to_u64(&false_digest),
                true_bits: digest_to_u64(&true_digest),
            }
        }
    }
}

/// Map 64 uniform bits onto a boolean using `percent_true` in `0.0..=100.0`.
///
/// Boundary values are clamped so `percent_true <= 0.0` always returns `false` and
/// `percent_true >= 100.0` always returns `true` without floating-point rounding drift.
#[expect(clippy::cast_precision_loss)]
fn sample_bool_from_u64(bits: u64, percent_true: f64) -> bool {
    if percent_true <= 0.0 {
        return false;
    }
    if percent_true >= 100.0 {
        return true;
    }
    let top53 = bits >> 11;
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
    if percent_true <= 0.0 || percent_true >= 100.0 {
        return Ok(percent_true >= 100.0);
    }
    let bits = if let Some(prefix) = consistent_prefix {
        let digest = Zeroizing::new(prefix.finalize_with(&[canonical_value_bytes]));
        digest_to_u64(&digest)
    } else {
        rng.next_u64(column, OP_RANDOM_BOOLEAN)?
    };
    Ok(sample_bool_from_u64(bits, percent_true))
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

fn fill_constant_boolean(bool_arr: &BooleanArray, value: bool, preserve_nulls: bool) -> ArrayRef {
    let values = if value {
        BooleanBuffer::new_set(bool_arr.len())
    } else {
        BooleanBuffer::new_unset(bool_arr.len())
    };
    let nulls = if preserve_nulls && bool_arr.null_count() > 0 {
        bool_arr.nulls().cloned()
    } else {
        None
    };
    Arc::new(BooleanArray::new(values, nulls))
}

fn fill_self_consistent_boolean(
    bool_arr: &BooleanArray,
    absent_bits: u64,
    false_bits: u64,
    true_bits: u64,
    pct: f64,
    preserve_nulls: bool,
) -> ArrayRef {
    let absent_val = sample_bool_from_u64(absent_bits, pct);
    let false_val = sample_bool_from_u64(false_bits, pct);
    let true_val = sample_bool_from_u64(true_bits, pct);
    let mut builder = BooleanBuilder::with_capacity(bool_arr.len());
    for row in 0..bool_arr.len() {
        if bool_arr.is_null(row) {
            if preserve_nulls {
                builder.append_null();
            } else {
                builder.append_value(absent_val);
            }
        } else if bool_arr.value(row) {
            builder.append_value(true_val);
        } else {
            builder.append_value(false_val);
        }
    }
    Arc::new(builder.finish())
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

    if pct <= 0.0 || pct >= 100.0 {
        return Ok(fill_constant_boolean(
            bool_arr,
            pct >= 100.0,
            preserve_nulls,
        ));
    }

    let Some(k) = key else {
        let mut builder = BooleanBuilder::with_capacity(bool_arr.len());
        for row in 0..bool_arr.len() {
            if preserve_nulls && bool_arr.is_null(row) {
                builder.append_null();
            } else {
                let bits = rng.next_u64(column, OP_RANDOM_BOOLEAN)?;
                builder.append_value(sample_bool_from_u64(bits, pct));
            }
        }
        return Ok(Arc::new(builder.finish()));
    };

    let mut owned_prefixes: Option<CompiledRandomBooleanPrefixes> = None;
    if let Some(rk) = ref_keys {
        let prefixes =
            if let Some(p @ CompiledRandomBooleanPrefixes::CrossColumn { .. }) = precompiled {
                p
            } else {
                owned_prefixes.insert(CompiledRandomBooleanPrefixes::compile(
                    column,
                    entity_type,
                    k,
                    true,
                ))
            };
        let CompiledRandomBooleanPrefixes::CrossColumn {
            present_prefix,
            absent_bits,
        } = prefixes
        else {
            unreachable!()
        };
        let absent_val = sample_bool_from_u64(*absent_bits, pct);
        let mut builder = BooleanBuilder::with_capacity(bool_arr.len());
        for row in 0..bool_arr.len() {
            if preserve_nulls && bool_arr.is_null(row) {
                builder.append_null();
                continue;
            }
            let row_idx = row_indices.map_or(row, |idxs| idxs[row]);
            let value = match rk.get(row_idx) {
                Some(ref_val) => {
                    let digest =
                        Zeroizing::new(present_prefix.finalize_with(&[ref_val.as_bytes()]));
                    sample_bool_from_u64(digest_to_u64(&digest), pct)
                }
                None => absent_val,
            };
            builder.append_value(value);
        }
        return Ok(Arc::new(builder.finish()));
    }

    let prefixes =
        if let Some(p @ CompiledRandomBooleanPrefixes::SelfConsistent { .. }) = precompiled {
            p
        } else {
            owned_prefixes.insert(CompiledRandomBooleanPrefixes::compile(
                column,
                entity_type,
                k,
                false,
            ))
        };
    let CompiledRandomBooleanPrefixes::SelfConsistent {
        absent_bits,
        false_bits,
        true_bits,
    } = *prefixes
    else {
        unreachable!()
    };
    Ok(fill_self_consistent_boolean(
        bool_arr,
        absent_bits,
        false_bits,
        true_bits,
        pct,
        preserve_nulls,
    ))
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
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_RANDOM_BOOLEAN)
            .with_part(EntityType::Patient.domain_tag().as_bytes())
            .with_part(b"is_vip");
        let mut rng = CsprngStream::default();
        let v1 = random_boolean_scalar("is_vip", b"true", 50.0, Some(&prefix), &mut rng).unwrap();
        let v2 = random_boolean_scalar("is_vip", b"true", 50.0, Some(&prefix), &mut rng).unwrap();
        assert_eq!(v1, v2);
        assert!(!random_boolean_scalar("is_vip", b"true", 0.0, None, &mut rng).unwrap());
        assert!(random_boolean_scalar("is_vip", b"false", 100.0, None, &mut rng).unwrap());
        assert!(random_boolean_scalar("is_vip", b"true", -1.0, None, &mut rng).is_err());
        assert!(random_boolean_scalar("is_vip", b"true", f64::NAN, None, &mut rng).is_err());
    }

    #[test]
    fn self_consistent_null_and_false_do_not_collide_in_hmac() {
        let key = test_key();
        let input = BooleanArray::from(vec![None, Some(false), Some(true)]);
        // Search across a few column names to confirm NULL and false are independent outputs.
        let mut saw_difference = false;
        for col_idx in 0..32 {
            let col = format!("flag_{col_idx}");
            let out = random_boolean_array(
                &col,
                &input,
                FiniteF64::new(50.0).unwrap(),
                false,
                &EntityType::Patient,
                Some(&key),
                None,
            )
            .expect("random_boolean_array");
            let bools = out.as_any().downcast_ref::<BooleanArray>().unwrap();
            if bools.value(0) != bools.value(1) {
                saw_difference = true;
                break;
            }
        }
        assert!(
            saw_difference,
            "NULL and false collided across all columns in SelfConsistent mode"
        );
    }

    #[expect(clippy::cast_precision_loss)]
    fn reference_u128_sample(digest: &[u8; 32], percent_true: f64) -> bool {
        let mut raw = [0_u8; 16];
        raw.copy_from_slice(&digest[..16]);
        let bits = u128::from_be_bytes(raw);
        let top53 = (bits >> 75) as u64;
        let unit = (top53 as f64) / ((1_u64 << 53) as f64);
        unit < (percent_true / 100.0)
    }

    #[test]
    fn random_boolean_keyed_u64_matches_reference_u128_digests() {
        use crate::entity::hmac_sha256_framed;

        let key = test_key();
        let entity = EntityType::Patient;
        let entity_tag = entity.domain_tag().as_bytes();
        let input = BooleanArray::from(vec![None, Some(false), Some(true), Some(false)]);
        let ref_keys = vec![
            Some(Sensitive::new("p1".to_owned())),
            None,
            Some(Sensitive::new("p2".to_owned())),
            Some(Sensitive::new("p1".to_owned())),
        ];
        let ek_col = EntityKeyColumn::from_slice(&ref_keys);

        for pct in [1.0, 25.0, 50.0, 75.0, 99.0] {
            let finite_pct = FiniteF64::new(pct).unwrap();
            let compiled_self =
                CompiledRandomBooleanPrefixes::compile("is_vip", &entity, &key, false);
            let mut rng = CsprngStream::default();
            let out_self = random_boolean_array_with_ref(
                "is_vip",
                &input,
                finite_pct,
                false,
                &entity,
                Some(&key),
                None,
                None,
                Some(&compiled_self),
                &mut rng,
            )
            .unwrap();
            let self_arr = out_self.as_any().downcast_ref::<BooleanArray>().unwrap();
            let expected_self = [
                ENTITY_KEY_ABSENT_TAG,
                CANONICAL_FALSE,
                CANONICAL_TRUE,
                CANONICAL_FALSE,
            ]
            .map(|payload| {
                let digest = hmac_sha256_framed(
                    &key,
                    DOMAIN_RANDOM_BOOLEAN,
                    &[entity_tag, b"is_vip", payload],
                );
                reference_u128_sample(&digest, pct)
            });
            for (row, expected) in expected_self.iter().enumerate() {
                assert_eq!(self_arr.value(row), *expected);
            }

            let compiled_ref =
                CompiledRandomBooleanPrefixes::compile("is_vip", &entity, &key, true);
            let out_ref = random_boolean_array_with_ref(
                "is_vip",
                &input,
                finite_pct,
                false,
                &entity,
                Some(&key),
                Some(&ek_col),
                None,
                Some(&compiled_ref),
                &mut rng,
            )
            .unwrap();
            let ref_arr = out_ref.as_any().downcast_ref::<BooleanArray>().unwrap();
            for row in 0..ref_keys.len() {
                let digest = match ek_col.get(row) {
                    Some(v) => hmac_sha256_framed(
                        &key,
                        DOMAIN_RANDOM_BOOLEAN_REF,
                        &[entity_tag, b"is_vip", ENTITY_KEY_PRESENT_TAG, v.as_bytes()],
                    ),
                    None => hmac_sha256_framed(
                        &key,
                        DOMAIN_RANDOM_BOOLEAN_REF,
                        &[entity_tag, b"is_vip", ENTITY_KEY_ABSENT_TAG],
                    ),
                };
                assert_eq!(ref_arr.value(row), reference_u128_sample(&digest, pct));
            }

            let scalar_prefix = FramedHmacPrefix::new(&key, DOMAIN_RANDOM_BOOLEAN)
                .with_part(entity_tag)
                .with_part(b"is_vip");
            let scalar_val =
                random_boolean_scalar("is_vip", b"true", pct, Some(&scalar_prefix), &mut rng)
                    .unwrap();
            let scalar_digest = hmac_sha256_framed(
                &key,
                DOMAIN_RANDOM_BOOLEAN,
                &[entity_tag, b"is_vip", b"true"],
            );
            assert_eq!(scalar_val, reference_u128_sample(&scalar_digest, pct));
            assert_eq!(rng.counter(), 0);
        }
    }

    #[test]
    fn random_boolean_boundary_skips_rng_and_preserves_validation() {
        let input = BooleanArray::from(vec![Some(true), None, Some(false), Some(true)]);
        let mut rng = CsprngStream::default();

        for (pct, expected) in [(0.0, false), (100.0, true)] {
            assert_eq!(
                random_boolean_scalar("flag", b"true", pct, None, &mut rng).unwrap(),
                expected
            );
            assert_eq!(rng.counter(), 0);
            assert!(!rng.is_seeded());

            for preserve_nulls in [true, false] {
                let out = random_boolean_array_with_ref(
                    "flag",
                    &input,
                    FiniteF64::new(pct).unwrap(),
                    preserve_nulls,
                    &EntityType::Patient,
                    None,
                    None,
                    None,
                    None,
                    &mut rng,
                )
                .unwrap();
                let arr = out.as_any().downcast_ref::<BooleanArray>().unwrap();
                assert_eq!(arr.len(), 4);
                assert_eq!(arr.is_null(1), preserve_nulls);
                for row in [0, 2, 3] {
                    assert_eq!(arr.value(row), expected);
                }
                if !preserve_nulls {
                    assert_eq!(arr.value(1), expected);
                }
                assert_eq!(rng.counter(), 0);
                assert!(!rng.is_seeded());
            }

            // Non-boolean array and mismatched ref_keys length must still error at boundaries.
            let str_arr = StringArray::from(vec![Some("true")]);
            assert!(
                random_boolean_array_with_ref(
                    "flag",
                    &str_arr,
                    FiniteF64::new(pct).unwrap(),
                    true,
                    &EntityType::Patient,
                    None,
                    None,
                    None,
                    None,
                    &mut rng,
                )
                .is_err()
            );
            let short_keys = vec![Some(Sensitive::new("p1".to_owned()))];
            let short_ek = EntityKeyColumn::from_slice(&short_keys);
            assert!(matches!(
                random_boolean_array_with_ref(
                    "flag",
                    &input,
                    FiniteF64::new(pct).unwrap(),
                    true,
                    &EntityType::Patient,
                    None,
                    Some(&short_ek),
                    None,
                    None,
                    &mut rng,
                ),
                Err(DeidError::LengthMismatch {
                    expected: 4,
                    actual: 1,
                    ..
                })
            ));
        }
    }

    #[test]
    fn random_boolean_unkeyed_draws_one_u64_per_non_preserved_row() {
        // 8 non-null rows => 8 u64 draws => exactly 2 32-byte HMAC-SHA256 refills (4 u64s/block).
        let all_present = BooleanArray::from(vec![Some(false); 8]);
        let mut rng = CsprngStream::default();
        let _ = random_boolean_array_with_ref(
            "flag",
            &all_present,
            FiniteF64::new(50.0).unwrap(),
            true,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut rng,
        )
        .unwrap();
        assert_eq!(rng.counter(), 2);

        // 4 non-null + 4 null rows with preserve_nulls == true => 4 u64 draws => 1 refill.
        let half_null = BooleanArray::from(vec![
            Some(true),
            None,
            Some(false),
            None,
            Some(true),
            None,
            Some(false),
            None,
        ]);
        let mut rng_preserved = CsprngStream::default();
        let _ = random_boolean_array_with_ref(
            "flag",
            &half_null,
            FiniteF64::new(50.0).unwrap(),
            true,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut rng_preserved,
        )
        .unwrap();
        assert_eq!(rng_preserved.counter(), 1);

        // Same 8 rows with preserve_nulls == false => 8 u64 draws => 2 refills.
        let mut rng_filled = CsprngStream::default();
        let _ = random_boolean_array_with_ref(
            "flag",
            &half_null,
            FiniteF64::new(50.0).unwrap(),
            false,
            &EntityType::Patient,
            None,
            None,
            None,
            None,
            &mut rng_filled,
        )
        .unwrap();
        assert_eq!(rng_filled.counter(), 2);

        // Debug formatting of CompiledRandomBooleanPrefixes must stay redacted.
        let key = test_key();
        let self_p =
            CompiledRandomBooleanPrefixes::compile("flag", &EntityType::Patient, &key, false);
        let ref_p =
            CompiledRandomBooleanPrefixes::compile("flag", &EntityType::Patient, &key, true);
        assert_eq!(
            format!("{self_p:?}"),
            "CompiledRandomBooleanPrefixes::SelfConsistent(<redacted>)"
        );
        assert_eq!(
            format!("{ref_p:?}"),
            "CompiledRandomBooleanPrefixes::CrossColumn(<redacted>)"
        );
    }
}
