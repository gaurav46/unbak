//! Shared crate-private deterministic/unkeyed 128-bit sampling helpers for data-free random
//! transforms (`random_number` and `random_timestamp`).

use std::fmt;

use unbak_core::SecretBytes;
use unbak_policy::{EntityType, PolicyError};
use zeroize::Zeroizing;

use crate::csprng::CsprngStream;
use crate::entity::{
    ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn, FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

/// Domain-separation tags and operation label for a random transform.
#[derive(Clone, Copy)]
pub(crate) struct RandomSamplerDomain {
    pub(crate) self_domain: &'static [u8],
    pub(crate) ref_domain: &'static [u8],
    pub(crate) operation: &'static str,
}

/// Precompiled HMAC-SHA256 prefix state for a keyed random column rule.
pub(crate) enum CompiledRandomPrefixes {
    SelfConsistent(FramedHmacPrefix),
    CrossColumn {
        present_prefix: FramedHmacPrefix,
        absent_bits: u128,
    },
}

impl fmt::Debug for CompiledRandomPrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SelfConsistent(_) => {
                f.write_str("CompiledRandomPrefixes::SelfConsistent(<redacted>)")
            }
            Self::CrossColumn { .. } => {
                f.write_str("CompiledRandomPrefixes::CrossColumn(<redacted>)")
            }
        }
    }
}

fn digest_to_u128(digest: &[u8; 32]) -> u128 {
    let mut raw = Zeroizing::new([0_u8; 16]);
    raw.copy_from_slice(&digest[..16]);
    u128::from_be_bytes(*raw)
}

impl CompiledRandomPrefixes {
    #[must_use]
    pub(crate) fn compile(
        column: &str,
        entity_type: &EntityType,
        key: &SecretBytes,
        cross_column: bool,
        domain: RandomSamplerDomain,
    ) -> Self {
        if cross_column {
            let ref_base = FramedHmacPrefix::new(key, domain.ref_domain)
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
                FramedHmacPrefix::new(key, domain.self_domain)
                    .with_part(entity_type.domain_tag().as_bytes())
                    .with_part(column.as_bytes()),
            )
        }
    }
}

pub(crate) enum RandomSampler<'a> {
    Unkeyed(&'static str),
    SelfConsistent(&'a FramedHmacPrefix),
    CrossColumn {
        present_prefix: &'a FramedHmacPrefix,
        absent_bits: u128,
        ref_keys: &'a EntityKeyColumn<'a>,
        row_indices: Option<&'a [usize]>,
    },
}

impl RandomSampler<'_> {
    pub(crate) fn sample_u128(
        &self,
        column: &str,
        row: usize,
        canonical_value_bytes: &[u8],
        rng: &mut CsprngStream,
    ) -> Result<u128> {
        match self {
            Self::Unkeyed(operation) => {
                let hi = rng.next_u64(column, operation)?;
                let lo = rng.next_u64(column, operation)?;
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
pub(crate) fn map_u128_to_span(bits: u128, span: u128) -> u128 {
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

pub(crate) fn invalid_bounds_err(column: &str, reason: String) -> DeidError {
    DeidError::Policy(PolicyError::InvalidRule {
        table: "<runtime>".to_owned(),
        column: column.to_owned(),
        reason,
    })
}

pub(crate) fn validate_ref_keys_len(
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

#[expect(clippy::too_many_arguments)]
pub(crate) fn resolve_sampler<'a>(
    column: &str,
    entity_type: &EntityType,
    key: Option<&SecretBytes>,
    ref_keys: Option<&'a EntityKeyColumn<'a>>,
    row_indices: Option<&'a [usize]>,
    precompiled: Option<&'a CompiledRandomPrefixes>,
    owned_prefixes: &'a mut Option<CompiledRandomPrefixes>,
    domain: RandomSamplerDomain,
) -> RandomSampler<'a> {
    let Some(secret_key) = key else {
        return RandomSampler::Unkeyed(domain.operation);
    };
    let prefixes = match (precompiled, ref_keys.is_some()) {
        (Some(p @ CompiledRandomPrefixes::CrossColumn { .. }), true)
        | (Some(p @ CompiledRandomPrefixes::SelfConsistent(_)), false) => p,
        _ => owned_prefixes.insert(CompiledRandomPrefixes::compile(
            column,
            entity_type,
            secret_key,
            ref_keys.is_some(),
            domain,
        )),
    };
    match (prefixes, ref_keys) {
        (
            CompiledRandomPrefixes::CrossColumn {
                present_prefix,
                absent_bits,
            },
            Some(rk),
        ) => RandomSampler::CrossColumn {
            present_prefix,
            absent_bits: *absent_bits,
            ref_keys: rk,
            row_indices,
        },
        (CompiledRandomPrefixes::SelfConsistent(prefix), None) => {
            RandomSampler::SelfConsistent(prefix)
        }
        _ => unreachable!("compiled prefix variant matches ref_keys presence"),
    }
}
