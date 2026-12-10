//! Entity key extraction, `patient ↔ member` link inheritance, and length-prefixed
//! domain-separated HMAC-SHA256.

use std::borrow::Borrow;
use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use arrow_array::{
    Array, FixedSizeBinaryArray, Int8Array, Int16Array, Int32Array, Int64Array, LargeStringArray,
    RecordBatch, StringArray, UInt8Array,
};
use arrow_schema::DataType;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use unbak_core::{BudgetPermit, ByteBudget, SecretBytes, Sensitive};
use unbak_policy::EntityType;
use zeroize::Zeroizing;

use crate::error::{DeidError, Result};

type HmacSha256 = Hmac<Sha256>;

/// Domain-separation tag for standard deterministic HMAC tokenization.
pub const DOMAIN_TOKENIZE: &[u8] = b"unbak:tokenize:v1";

/// Domain-separation tag for format-preserving Feistel encryption (FPE).
pub const DOMAIN_FPE: &[u8] = b"unbak:fpe:v1";

/// Domain-separation tag for deterministic entity-consistent fake generation.
pub const DOMAIN_FAKE: &[u8] = b"unbak:fake:v1";

/// Domain-separation tag for per-entity date shifting.
pub const DOMAIN_DATE_SHIFT: &[u8] = b"unbak:date-shift:v1";

/// 1-byte presence tag marking a `NULL` entity key (cannot collide with any non-null key string).
pub const ENTITY_KEY_ABSENT_TAG: &[u8] = &[0x00];

/// 1-byte presence tag marking a present (non-null) entity key.
pub const ENTITY_KEY_PRESENT_TAG: &[u8] = &[0x01];

#[derive(Clone)]
struct ZeroizingKey(Zeroizing<String>);

impl PartialEq for ZeroizingKey {
    fn eq(&self, other: &Self) -> bool {
        self.0.as_str() == other.0.as_str()
    }
}

impl Eq for ZeroizingKey {}

impl PartialOrd for ZeroizingKey {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for ZeroizingKey {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.as_str().cmp(other.0.as_str())
    }
}

impl Borrow<str> for ZeroizingKey {
    fn borrow(&self) -> &str {
        self.0.as_str()
    }
}

/// Optional `patient ↔ member` entity link map allowing a `member` entity to inherit its linked
/// `patient`'s date-shift offset (plan §3.4).
///
/// Stores all entity keys inside [`Zeroizing<String>`] buffers, optionally tracks its heap
/// footprint against a [`ByteBudget`] via an internal [`BudgetPermit`], and never prints raw
/// member or patient keys in `Debug`.
#[derive(Clone, Default)]
pub struct EntityLinkMap {
    member_to_patient: BTreeMap<ZeroizingKey, Zeroizing<String>>,
    budget_permit: Option<Arc<BudgetPermit>>,
}

impl fmt::Debug for EntityLinkMap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EntityLinkMap")
            .field("link_count", &self.member_to_patient.len())
            .field("budget_tracked", &self.budget_permit.is_some())
            .finish_non_exhaustive()
    }
}

impl EntityLinkMap {
    /// Create an empty link map.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Build an [`EntityLinkMap`] while accounting for its heap footprint against `budget`
    /// (plan §3.4, ADR 0008).
    ///
    /// # Errors
    /// Returns [`DeidError::Core`] if the byte budget is exceeded or closed.
    pub async fn from_pairs_with_budget<I>(pairs: I, budget: &ByteBudget) -> Result<Self>
    where
        I: IntoIterator<Item = (String, String)>,
    {
        let mut map = BTreeMap::new();
        let mut total_bytes: usize = 0;

        for (member_key, patient_key) in pairs {
            // Account for string bytes plus per-entry BTreeMap node overhead.
            let entry_bytes = member_key
                .len()
                .saturating_add(patient_key.len())
                .saturating_add(64);
            total_bytes = total_bytes.saturating_add(entry_bytes);
            map.insert(
                ZeroizingKey(Zeroizing::new(member_key)),
                Zeroizing::new(patient_key),
            );
        }

        let permit = budget.acquire(total_bytes).await?;
        Ok(Self {
            member_to_patient: map,
            budget_permit: Some(Arc::new(permit)),
        })
    }

    /// Record a link from a `member` key to a `patient` key.
    pub fn insert_member_to_patient(
        &mut self,
        member_key: impl Into<String>,
        patient_key: impl Into<String>,
    ) {
        self.member_to_patient.insert(
            ZeroizingKey(Zeroizing::new(member_key.into())),
            Zeroizing::new(patient_key.into()),
        );
    }

    /// Resolve `(entity_type, entity_key)` through the optional `member → patient` link table.
    ///
    /// If `entity_type == EntityType::Member` and `member_key` is linked to a `patient_key`,
    /// returns `(&EntityType::Patient, linked_patient_key)`. Otherwise returns the original pair.
    #[must_use]
    pub fn resolve_for_date_shift<'a>(
        &'a self,
        entity_type: &'a EntityType,
        entity_key: &'a str,
    ) -> (&'a EntityType, &'a str) {
        if *entity_type == EntityType::Member
            && let Some(patient_key) = self.member_to_patient.get(entity_key)
        {
            return (&EntityType::Patient, patient_key.as_str());
        }
        (entity_type, entity_key)
    }

    /// Number of stored `member → patient` links.
    #[must_use]
    pub fn len(&self) -> usize {
        self.member_to_patient.len()
    }

    /// Returns `true` if no links are registered.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.member_to_patient.is_empty()
    }
}

/// Compute `HMAC-SHA256(key, len_prefixed(domain) || len_prefixed(parts[0]) || ...)` using
/// canonical `u32` big-endian length-prefixed framing for every field.
///
/// Distinct `domain` tags (such as [`DOMAIN_TOKENIZE`], [`DOMAIN_FPE`], [`DOMAIN_FAKE`], and
/// [`DOMAIN_DATE_SHIFT`]) guarantee cryptographic independence across de-identification techniques
/// even if a key is ever shared, and length prefixing eliminates delimiter-ambiguity collisions.
///
/// Key bytes are read directly from [`SecretBytes`] without copying into an unzeroized `Vec`.
///
/// # Panics
/// Never panics: RFC 2104 HMAC-SHA256 accepts keys of any length.
#[must_use]
pub fn hmac_sha256_framed(key: &SecretBytes, domain: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    // HMAC-SHA256 accepts keys of any length (RFC 2104); `new_from_slice` is infallible for HMAC.
    #[allow(clippy::expect_used)]
    let mut mac =
        HmacSha256::new_from_slice(key.expose_secret()).expect("HMAC-SHA256 accepts any key size");
    update_len_prefixed(&mut mac, domain);
    for part in parts {
        update_len_prefixed(&mut mac, part);
    }
    let result = mac.finalize().into_bytes();
    let mut out = [0_u8; 32];
    out.copy_from_slice(&result);
    out
}

/// Compute length-prefixed `HMAC-SHA256` over a sequence of byte slices using canonical `u32`
/// big-endian length prefixes (no raw delimiter characters).
///
/// Prefer [`hmac_sha256_framed`] with an explicit technique domain tag at all call sites.
///
/// # Panics
/// Never panics: RFC 2104 HMAC-SHA256 accepts keys of any length.
#[must_use]
pub fn hmac_sha256_delimited(key: &SecretBytes, parts: &[&[u8]]) -> [u8; 32] {
    #[allow(clippy::expect_used)]
    let mut mac =
        HmacSha256::new_from_slice(key.expose_secret()).expect("HMAC-SHA256 accepts any key size");
    for part in parts {
        update_len_prefixed(&mut mac, part);
    }
    let result = mac.finalize().into_bytes();
    let mut out = [0_u8; 32];
    out.copy_from_slice(&result);
    out
}

/// Pre-keyed, domain-separated `HMAC-SHA256` prefix state with canonical `u32` big-endian
/// length-prefixed framing.
///
/// Cloning `FramedHmacPrefix` copies the midstate after hashing the key and invariant prefix
/// parts, avoiding repeated `HmacSha256::new_from_slice` key-schedule setup and prefix hashing
/// across rows. The underlying `Hmac<Sha256>` state zeroizes on drop via the `hmac/zeroize`
/// feature, and `Debug` is redacted.
#[derive(Clone)]
pub(crate) struct FramedHmacPrefix {
    mac: HmacSha256,
}

impl fmt::Debug for FramedHmacPrefix {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("FramedHmacPrefix(<redacted>)")
    }
}

impl FramedHmacPrefix {
    /// Initialize a length-prefixed HMAC-SHA256 state keyed by `key` with `domain` already hashed.
    #[must_use]
    pub(crate) fn new(key: &SecretBytes, domain: &[u8]) -> Self {
        // HMAC-SHA256 accepts keys of any length (RFC 2104); `new_from_slice` is infallible for HMAC.
        #[allow(clippy::expect_used)]
        let mut mac = HmacSha256::new_from_slice(key.expose_secret())
            .expect("HMAC-SHA256 accepts any key size");
        update_len_prefixed(&mut mac, domain);
        Self { mac }
    }

    /// Clone this prefix state and append one additional length-prefixed `part`.
    #[must_use]
    pub(crate) fn with_part(&self, part: &[u8]) -> Self {
        let mut mac = self.mac.clone();
        update_len_prefixed(&mut mac, part);
        Self { mac }
    }

    /// Clone this prefix state, append all length-prefixed `parts`, and finalize to a 32-byte MAC.
    #[must_use]
    pub(crate) fn finalize_with(&self, parts: &[&[u8]]) -> [u8; 32] {
        let mut mac = self.mac.clone();
        for part in parts {
            update_len_prefixed(&mut mac, part);
        }
        let result = mac.finalize().into_bytes();
        let mut out = [0_u8; 32];
        out.copy_from_slice(&result);
        out
    }
}

fn update_len_prefixed(mac: &mut HmacSha256, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    mac.update(&len.to_be_bytes());
    mac.update(bytes);
}

/// Extract canonical entity-key strings (wrapped in [`Sensitive`]) for every row in `batch`.
///
/// Returns `None` at row `i` if the entity-key cell is `NULL`.
///
/// # Errors
/// Returns [`DeidError::MissingColumn`] or [`DeidError::UnsupportedType`].
pub fn extract_entity_keys(
    batch: &RecordBatch,
    key_column: &str,
) -> Result<Vec<Option<Sensitive<String>>>> {
    let idx = batch
        .schema()
        .index_of(key_column)
        .map_err(|_| DeidError::MissingColumn {
            column: key_column.to_owned(),
        })?;
    let arr = batch.column(idx).as_ref();
    let n = arr.len();
    let mut out = Vec::with_capacity(n);

    match arr.data_type() {
        DataType::Int8 => {
            let typed = downcast::<Int8Array>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_string())));
            }
        }
        DataType::Int16 => {
            let typed = downcast::<Int16Array>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_string())));
            }
        }
        DataType::Int32 => {
            let typed = downcast::<Int32Array>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_string())));
            }
        }
        DataType::Int64 => {
            let typed = downcast::<Int64Array>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_string())));
            }
        }
        DataType::UInt8 => {
            let typed = downcast::<UInt8Array>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_string())));
            }
        }
        DataType::Utf8 => {
            let typed = downcast::<StringArray>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_owned())));
            }
        }
        DataType::LargeUtf8 => {
            let typed = downcast::<LargeStringArray>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_owned())));
            }
        }
        DataType::FixedSizeBinary(_) => {
            let typed = downcast::<FixedSizeBinaryArray>(arr, key_column, "entity_key")?;
            for i in 0..n {
                out.push(
                    (!typed.is_null(i)).then(|| Sensitive::new(encode_hex_lower(typed.value(i)))),
                );
            }
        }
        other => {
            return Err(DeidError::UnsupportedType {
                column: key_column.to_owned(),
                operation: "entity_key",
                data_type: format!("{other:?}"),
            });
        }
    }

    Ok(out)
}

/// Encode bytes as lowercase hexadecimal.
#[must_use]
pub fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    write_hex_lower(bytes, &mut s);
    s
}

/// Append lowercase hexadecimal encoding of `bytes` directly into an existing `String` buffer.
pub(crate) fn write_hex_lower(bytes: &[u8], out: &mut String) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.reserve(bytes.len() * 2);
    for &b in bytes {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
}

fn downcast<'a, T: 'static>(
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn framed_hmac_prefix_matches_hmac_sha256_framed_all_domains() {
        let key = SecretBytes::new(
            (0_u8..32)
                .map(|i| i.wrapping_mul(29).wrapping_add(7))
                .collect::<Vec<_>>(),
        );

        for domain in [DOMAIN_TOKENIZE, DOMAIN_FPE, DOMAIN_FAKE, DOMAIN_DATE_SHIFT] {
            let base = FramedHmacPrefix::new(&key, domain);
            assert_eq!(
                base.finalize_with(&[]),
                hmac_sha256_framed(&key, domain, &[])
            );
            assert_eq!(
                base.finalize_with(&[b"patient", b"row-42"]),
                hmac_sha256_framed(&key, domain, &[b"patient", b"row-42"])
            );

            let chained = base.with_part(b"patient").with_part(ENTITY_KEY_PRESENT_TAG);
            assert_eq!(
                chained.finalize_with(&[b"pat-123", b"email"]),
                hmac_sha256_framed(
                    &key,
                    domain,
                    &[b"patient", ENTITY_KEY_PRESENT_TAG, b"pat-123", b"email"]
                )
            );
        }
    }

    #[test]
    fn framed_hmac_prefix_debug_is_redacted() {
        let key = SecretBytes::new(b"super-secret-key-material-123456".to_vec());
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_TOKENIZE);
        let dbg = format!("{prefix:?}");
        assert_eq!(dbg, "FramedHmacPrefix(<redacted>)");
        assert!(!dbg.contains("super-secret"));
    }

    #[test]
    fn write_hex_lower_matches_encode_hex_lower() {
        let input = [0x00_u8, 0x0f, 0x10, 0xab, 0xcd, 0xef, 0xff];
        let mut buf = String::from("tok_");
        write_hex_lower(&input, &mut buf);
        assert_eq!(buf, format!("tok_{}", encode_hex_lower(&input)));
    }
}
