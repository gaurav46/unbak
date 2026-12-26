//! Entity key extraction, `patient ↔ member` link inheritance, and length-prefixed
//! domain-separated HMAC-SHA256.

use std::borrow::Borrow;
use std::collections::HashMap;
use std::fmt::{self, Write as _};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

use arrow_array::{
    Array, FixedSizeBinaryArray, GenericStringArray, Int8Array, Int16Array, Int32Array, Int64Array,
    LargeStringArray, OffsetSizeTrait, RecordBatch, StringArray, UInt8Array,
};
use arrow_schema::DataType;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use unbak_core::{BudgetPermit, ByteBudget, SecretBytes, Sensitive};
use unbak_policy::EntityType;
use zeroize::Zeroizing;

use crate::downcast;
use crate::error::{DeidError, Result};

type HmacSha256 = Hmac<Sha256>;

/// Domain-separation tag for standard deterministic HMAC tokenization.
pub const DOMAIN_TOKENIZE: &[u8] = b"unbak:tokenize:v1";

/// Domain-separation tag for format-preserving Feistel encryption (FPE).
pub const DOMAIN_FPE: &[u8] = b"unbak:fpe:v1";

/// Domain-separation tag for deterministic entity-consistent fake generation.
pub const DOMAIN_FAKE: &[u8] = b"unbak:fake:v1";

/// Domain-separation tag for linked-column deterministic entity-consistent fake generation.
pub const DOMAIN_FAKE_LINKED: &[u8] = b"unbak:fake-linked:v1";

/// Domain-separation tag for per-entity date shifting.
pub const DOMAIN_DATE_SHIFT: &[u8] = b"unbak:date-shift:v1";

/// Domain-separation tag for keyed deterministic character scrambling.
pub const DOMAIN_CHAR_SCRAMBLE: &[u8] = b"unbak:char-scramble:v1";

/// Domain-separation tag for cross-column keyed deterministic character scrambling (`consistent_with`).
pub const DOMAIN_CHAR_SCRAMBLE_REF: &[u8] = b"unbak:char-scramble-ref:v1";

/// Domain-separation tag for keyed deterministic numeric noise perturbation.
pub const DOMAIN_NOISE: &[u8] = b"unbak:noise:v1";

/// Domain-separation tag for cross-column keyed deterministic numeric noise (`consistent_with`).
pub const DOMAIN_NOISE_REF: &[u8] = b"unbak:noise-ref:v1";

/// Domain-separation tag for keyed deterministic categorical frequency resampling.
pub const DOMAIN_CATEGORICAL: &[u8] = b"unbak:categorical:v1";

/// Domain-separation tag for cross-column keyed deterministic categorical resampling (`consistent_with`).
pub const DOMAIN_CATEGORICAL_REF: &[u8] = b"unbak:categorical-ref:v1";

/// Domain-separation tag for keyed deterministic custom categorical weighted sampling.
pub const DOMAIN_CUSTOM_CATEGORICAL: &[u8] = b"unbak:custom-categorical:v1";

/// Domain-separation tag for cross-column keyed deterministic custom categorical sampling (`consistent_with`).
pub const DOMAIN_CUSTOM_CATEGORICAL_REF: &[u8] = b"unbak:custom-categorical-ref:v1";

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

impl Hash for ZeroizingKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.as_str().hash(state);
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
    member_to_patient: HashMap<ZeroizingKey, Zeroizing<String>>,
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

/// Conservative per-entry `HashMap` bucket overhead on 64-bit targets: each slot holds
/// `(ZeroizingKey, Zeroizing<String>)` (48 B) plus a 1 B control byte, which right after a
/// power-of-2 growth (~0.5 load factor) costs ~98–112 B/entry.
const ENTITY_LINK_ENTRY_OVERHEAD_BYTES: usize = 112;

/// Fixed `HashMap` header overhead (`RandomState` + table metadata).
const ENTITY_LINK_MAP_BASE_BYTES: usize =
    std::mem::size_of::<HashMap<ZeroizingKey, Zeroizing<String>>>();

/// Upper bound on speculative pre-allocation from an iterator's `size_hint().0` before entries
/// are actually yielded and budgeted.
const MAX_INITIAL_LINK_CAPACITY: usize = 4_096;

/// Maximum unbudgeted bytes accumulated before acquiring an incremental [`BudgetPermit`].
const ENTITY_LINK_BUDGET_CHUNK_BYTES: usize = 64 * 1024;

async fn acquire_or_grow_permit(
    permit: Option<BudgetPermit>,
    delta_bytes: usize,
    budget: &ByteBudget,
) -> Result<BudgetPermit> {
    match permit {
        None => Ok(budget.acquire(delta_bytes).await?),
        Some(mut existing) => {
            if delta_bytes == 0 {
                return Ok(existing);
            }
            if let Some(extra) = budget.try_acquire(delta_bytes)? {
                existing.merge(extra)?;
                Ok(existing)
            } else {
                // Release the partial permit before awaiting the combined total so concurrent
                // builders cannot deadlock on ByteBudget's FIFO semaphore.
                let combined = existing.bytes().saturating_add(delta_bytes);
                drop(existing);
                Ok(budget.acquire(combined).await?)
            }
        }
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
    /// Caps speculative `HashMap` pre-allocation from `size_hint().0` and enforces `budget`
    /// incrementally before inserting entries so untrusted or oversized iterators cannot trigger
    /// pre-budget OOM.
    ///
    /// # Errors
    /// Returns [`DeidError::Core`] if the byte budget is exceeded or closed.
    pub async fn from_pairs_with_budget<I>(pairs: I, budget: &ByteBudget) -> Result<Self>
    where
        I: IntoIterator<Item = (String, String)>,
    {
        let pairs_iter = pairs.into_iter();
        let max_entries_in_budget = budget.capacity().saturating_sub(ENTITY_LINK_MAP_BASE_BYTES)
            / ENTITY_LINK_ENTRY_OVERHEAD_BYTES;
        let initial_cap = pairs_iter
            .size_hint()
            .0
            .min(max_entries_in_budget)
            .min(MAX_INITIAL_LINK_CAPACITY);
        let mut map = HashMap::with_capacity(initial_cap);
        let mut permit: Option<BudgetPermit> = None;
        let mut pending_bytes: usize = 0;

        for (member_key, patient_key) in pairs_iter {
            let accounted_bytes = permit.as_ref().map_or(0, BudgetPermit::bytes);
            let base_bytes = if accounted_bytes == 0 && pending_bytes == 0 {
                ENTITY_LINK_MAP_BASE_BYTES
            } else {
                0
            };
            // Account for string bytes plus conservative post-growth HashMap slot overhead.
            let entry_bytes = base_bytes
                .saturating_add(member_key.len())
                .saturating_add(patient_key.len())
                .saturating_add(ENTITY_LINK_ENTRY_OVERHEAD_BYTES);
            let next_pending = pending_bytes.saturating_add(entry_bytes);
            let next_total = accounted_bytes.saturating_add(next_pending);

            if next_total > budget.capacity() {
                return Err(DeidError::Core(unbak_core::Error::BudgetExceeded {
                    requested: next_total,
                    capacity: budget.capacity(),
                }));
            }

            pending_bytes = next_pending;
            if pending_bytes >= ENTITY_LINK_BUDGET_CHUNK_BYTES {
                permit = Some(acquire_or_grow_permit(permit.take(), pending_bytes, budget).await?);
                pending_bytes = 0;
            }

            map.insert(
                ZeroizingKey(Zeroizing::new(member_key)),
                Zeroizing::new(patient_key),
            );
        }

        let final_permit = acquire_or_grow_permit(permit, pending_bytes, budget).await?;
        Ok(Self {
            member_to_patient: map,
            budget_permit: Some(Arc::new(final_permit)),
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
    #[expect(clippy::expect_used)]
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
        #[expect(clippy::expect_used)]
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

/// Sentinel `(start, len)` span marking a `NULL` entity-key cell in [`RedactedKeyArena`].
const NULL_SPAN: (u32, u32) = (u32::MAX, u32::MAX);

/// Contiguous, redacted, automatically zeroized arena storing normalized entity-key UTF-8 strings
/// with a `(start, len)` span table for non-string Arrow key columns.
pub(crate) struct RedactedKeyArena {
    buf: Zeroizing<String>,
    spans: Vec<(u32, u32)>,
}

impl fmt::Debug for RedactedKeyArena {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RedactedKeyArena")
            .field("rows", &self.spans.len())
            .finish_non_exhaustive()
    }
}

impl RedactedKeyArena {
    fn with_capacity(rows: usize, byte_cap: usize) -> Self {
        Self {
            buf: Zeroizing::new(String::with_capacity(byte_cap)),
            spans: Vec::with_capacity(rows),
        }
    }

    fn push_null(&mut self) {
        self.spans.push(NULL_SPAN);
    }

    fn record_span(&mut self, start: usize) -> Result<()> {
        let len = self.buf.len().saturating_sub(start);
        let start_u32 = u32::try_from(start).map_err(|_| DeidError::Arrow {
            context: "entity_key_arena_overflow",
            kind: "overflow",
        })?;
        let len_u32 = u32::try_from(len).map_err(|_| DeidError::Arrow {
            context: "entity_key_arena_overflow",
            kind: "overflow",
        })?;
        if start_u32 == u32::MAX || len_u32 == u32::MAX {
            return Err(DeidError::Arrow {
                context: "entity_key_arena_overflow",
                kind: "overflow",
            });
        }
        self.spans.push((start_u32, len_u32));
        Ok(())
    }

    fn len(&self) -> usize {
        self.spans.len()
    }

    fn get(&self, row: usize) -> Option<&str> {
        let &(start, len) = self.spans.get(row)?;
        if (start, len) == NULL_SPAN {
            return None;
        }
        let start_usize = usize::try_from(start).ok()?;
        let len_usize = usize::try_from(len).ok()?;
        let end_usize = start_usize.checked_add(len_usize)?;
        self.buf.get(start_usize..end_usize)
    }
}

/// Zero-copy / single-arena borrowed view over an entity-key column in a [`RecordBatch`].
///
/// - `Utf8` and `LargeUtf8` columns are borrowed directly from the Arrow array without cloning.
/// - Integer (`Int8`, `Int16`, `Int32`, `Int64`, `UInt8`) and `FixedSizeBinary` columns are
///   normalized once into a contiguous [`RedactedKeyArena`] with zero per-row heap allocations.
/// - `BorrowedSlice` adapts public `&[Option<Sensitive<String>>]` callers without copying.
pub(crate) enum EntityKeyColumn<'a> {
    Utf8(&'a StringArray),
    LargeUtf8(&'a LargeStringArray),
    Arena(RedactedKeyArena),
    BorrowedSlice(&'a [Option<Sensitive<String>>]),
}

impl fmt::Debug for EntityKeyColumn<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EntityKeyColumn")
            .field("len", &self.len())
            .finish_non_exhaustive()
    }
}

impl<'a> EntityKeyColumn<'a> {
    /// Wrap a caller-supplied slice of `Option<Sensitive<String>>` without copying.
    #[must_use]
    pub(crate) const fn from_slice(keys: &'a [Option<Sensitive<String>>]) -> Self {
        Self::BorrowedSlice(keys)
    }

    fn extract_display_arena<T: fmt::Display>(
        n: usize,
        per_row_cap: usize,
        mut value_at: impl FnMut(usize) -> Option<T>,
    ) -> Result<Self> {
        let mut arena = RedactedKeyArena::with_capacity(n, n.saturating_mul(per_row_cap));
        for i in 0..n {
            if let Some(val) = value_at(i) {
                let start = arena.buf.len();
                let _ = write!(&mut *arena.buf, "{val}");
                arena.record_span(start)?;
            } else {
                arena.push_null();
            }
        }
        Ok(Self::Arena(arena))
    }

    /// Extract a borrowed or single-arena entity-key view from `batch` for `key_column`.
    ///
    /// # Errors
    /// Returns [`DeidError::MissingColumn`] or [`DeidError::UnsupportedType`].
    pub(crate) fn extract(batch: &'a RecordBatch, key_column: &str) -> Result<Self> {
        let idx = batch
            .schema()
            .index_of(key_column)
            .map_err(|_| DeidError::MissingColumn {
                column: key_column.to_owned(),
            })?;
        let arr = batch.column(idx).as_ref();
        let n = arr.len();

        match arr.data_type() {
            DataType::Utf8 => {
                let typed = downcast::<StringArray>(arr, key_column, "entity_key")?;
                Ok(Self::Utf8(typed))
            }
            DataType::LargeUtf8 => {
                let typed = downcast::<LargeStringArray>(arr, key_column, "entity_key")?;
                Ok(Self::LargeUtf8(typed))
            }
            DataType::Int8 => {
                let typed = downcast::<Int8Array>(arr, key_column, "entity_key")?;
                Self::extract_display_arena(n, 4, |i| (!typed.is_null(i)).then(|| typed.value(i)))
            }
            DataType::Int16 => {
                let typed = downcast::<Int16Array>(arr, key_column, "entity_key")?;
                Self::extract_display_arena(n, 6, |i| (!typed.is_null(i)).then(|| typed.value(i)))
            }
            DataType::Int32 => {
                let typed = downcast::<Int32Array>(arr, key_column, "entity_key")?;
                Self::extract_display_arena(n, 11, |i| (!typed.is_null(i)).then(|| typed.value(i)))
            }
            DataType::Int64 => {
                let typed = downcast::<Int64Array>(arr, key_column, "entity_key")?;
                Self::extract_display_arena(n, 20, |i| (!typed.is_null(i)).then(|| typed.value(i)))
            }
            DataType::UInt8 => {
                let typed = downcast::<UInt8Array>(arr, key_column, "entity_key")?;
                Self::extract_display_arena(n, 3, |i| (!typed.is_null(i)).then(|| typed.value(i)))
            }
            DataType::FixedSizeBinary(size) => {
                let typed = downcast::<FixedSizeBinaryArray>(arr, key_column, "entity_key")?;
                let per_row = usize::try_from(*size).unwrap_or(0).saturating_mul(2);
                let mut arena = RedactedKeyArena::with_capacity(n, n.saturating_mul(per_row));
                for i in 0..n {
                    if typed.is_null(i) {
                        arena.push_null();
                    } else {
                        let start = arena.buf.len();
                        write_hex_lower(typed.value(i), &mut arena.buf);
                        arena.record_span(start)?;
                    }
                }
                Ok(Self::Arena(arena))
            }
            other => Err(DeidError::UnsupportedType {
                column: key_column.to_owned(),
                operation: "entity_key",
                data_type: format!("{other:?}"),
            }),
        }
    }

    /// Number of rows represented by this entity-key view.
    #[must_use]
    pub(crate) fn len(&self) -> usize {
        match self {
            Self::Utf8(arr) => arr.len(),
            Self::LargeUtf8(arr) => arr.len(),
            Self::Arena(arena) => arena.len(),
            Self::BorrowedSlice(slice) => slice.len(),
        }
    }

    /// Validate that the effective key count matches `expected_rows`.
    ///
    /// When `row_indices` is `Some`, its length is compared against `expected_rows`; otherwise
    /// `self.len()` is compared.
    ///
    /// # Errors
    /// Returns [`DeidError::LengthMismatch`] if the effective key count differs from
    /// `expected_rows`.
    pub(crate) fn validate_len(
        &self,
        column: &str,
        expected_rows: usize,
        row_indices: Option<&[usize]>,
    ) -> Result<()> {
        let actual = row_indices.map_or_else(|| self.len(), <[usize]>::len);
        if actual != expected_rows {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: expected_rows,
                actual,
            });
        }
        Ok(())
    }

    /// Borrow the canonical entity-key string for `row`, or `None` if the cell is `NULL` or out
    /// of bounds.
    #[must_use]
    pub(crate) fn get(&self, row: usize) -> Option<&str> {
        match self {
            Self::Utf8(arr) => get_utf8_value(arr, row),
            Self::LargeUtf8(arr) => get_utf8_value(arr, row),
            Self::Arena(arena) => arena.get(row),
            Self::BorrowedSlice(slice) => slice
                .get(row)
                .and_then(|opt| opt.as_ref().map(|s| s.expose_secret().as_str())),
        }
    }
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
        DataType::Utf8 => extract_utf8_keys::<i32>(arr, key_column, &mut out)?,
        DataType::LargeUtf8 => extract_utf8_keys::<i64>(arr, key_column, &mut out)?,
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

fn get_utf8_value<O: OffsetSizeTrait>(arr: &GenericStringArray<O>, row: usize) -> Option<&str> {
    if row >= arr.len() || arr.is_null(row) {
        None
    } else {
        Some(arr.value(row))
    }
}

fn extract_utf8_keys<O: OffsetSizeTrait>(
    arr: &dyn Array,
    key_column: &str,
    out: &mut Vec<Option<Sensitive<String>>>,
) -> Result<()> {
    let typed = downcast::<GenericStringArray<O>>(arr, key_column, "entity_key")?;
    for i in 0..arr.len() {
        out.push((!typed.is_null(i)).then(|| Sensitive::new(typed.value(i).to_owned())));
    }
    Ok(())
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
    out.reserve(bytes.len().saturating_mul(2));
    for &b in bytes {
        if let Some(&hi) = HEX.get(usize::from(b >> 4)) {
            out.push(char::from(hi));
        }
        if let Some(&lo) = HEX.get(usize::from(b & 0x0f)) {
            out.push(char::from(lo));
        }
    }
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

    #[test]
    fn entity_key_column_matches_extract_entity_keys_all_types_and_redacts_debug() {
        use arrow_schema::{Field, Schema};

        let schema = Arc::new(Schema::new(vec![
            Field::new("k_i8", DataType::Int8, true),
            Field::new("k_i16", DataType::Int16, true),
            Field::new("k_i32", DataType::Int32, true),
            Field::new("k_i64", DataType::Int64, true),
            Field::new("k_u8", DataType::UInt8, true),
            Field::new("k_str", DataType::Utf8, true),
            Field::new("k_lstr", DataType::LargeUtf8, true),
            Field::new("k_fbin", DataType::FixedSizeBinary(3), true),
        ]));

        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int8Array::from(vec![Some(i8::MIN), None, Some(i8::MAX)])),
                Arc::new(Int16Array::from(vec![Some(i16::MIN), None, Some(i16::MAX)])),
                Arc::new(Int32Array::from(vec![Some(i32::MIN), None, Some(i32::MAX)])),
                Arc::new(Int64Array::from(vec![Some(i64::MIN), None, Some(i64::MAX)])),
                Arc::new(UInt8Array::from(vec![Some(0), None, Some(u8::MAX)])),
                Arc::new(StringArray::from(vec![Some(""), None, Some("pat-café-42")])),
                Arc::new(LargeStringArray::from(vec![
                    Some("large-secret-key"),
                    None,
                    Some("日本語"),
                ])),
                Arc::new(
                    FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                        vec![
                            Some([0x00_u8, 0xAB, 0xFF].as_slice()),
                            None,
                            Some([0x10_u8, 0x20, 0x30].as_slice()),
                        ]
                        .into_iter(),
                        3,
                    )
                    .expect("fbin"),
                ),
            ],
        )
        .expect("batch");

        for col_name in [
            "k_i8", "k_i16", "k_i32", "k_i64", "k_u8", "k_str", "k_lstr", "k_fbin",
        ] {
            let expected = extract_entity_keys(&batch, col_name).expect("extract_entity_keys");
            let view = EntityKeyColumn::extract(&batch, col_name).expect("EntityKeyColumn");
            assert_eq!(view.len(), expected.len());
            for (row, exp) in expected.iter().enumerate() {
                assert_eq!(
                    view.get(row),
                    exp.as_ref().map(|s| s.expose_secret().as_str()),
                    "mismatch for column {col_name} row {row}"
                );
            }
            assert_eq!(view.get(view.len()), None);
            let dbg = format!("{view:?}");
            assert!(!dbg.contains("pat-café-42"));
            assert!(!dbg.contains("large-secret-key"));
            assert!(!dbg.contains("00abff"));
        }
    }

    #[test]
    fn validate_len_checks_dense_keys_and_sparse_row_indices() {
        let keys = vec![
            Some(Sensitive::new("k1".to_owned())),
            None,
            Some(Sensitive::new("k3".to_owned())),
        ];
        let col = EntityKeyColumn::from_slice(&keys);

        // Dense matching length.
        assert!(col.validate_len("email", 3, None).is_ok());

        // Dense shorter than expected.
        let err_short = col.validate_len("email", 5, None);
        assert!(matches!(
            err_short,
            Err(DeidError::LengthMismatch {
                ref column,
                expected: 5,
                actual: 3,
            }) if column == "email"
        ));

        // Dense longer than expected.
        let err_long = col.validate_len("dob", 1, None);
        assert!(matches!(
            err_long,
            Err(DeidError::LengthMismatch {
                ref column,
                expected: 1,
                actual: 3,
            }) if column == "dob"
        ));

        // Sparse row_indices matching expected_rows (even though col.len() == 3).
        let indices = [0_usize, 2];
        assert!(col.validate_len("email", 2, Some(&indices)).is_ok());

        // Sparse row_indices mismatched against expected_rows.
        let err_sparse = col.validate_len("ssn", 3, Some(&indices));
        assert!(matches!(
            err_sparse,
            Err(DeidError::LengthMismatch {
                ref column,
                expected: 3,
                actual: 2,
            }) if column == "ssn"
        ));
    }

    #[test]
    fn entity_link_map_overwrite_resolution_and_debug_redaction() {
        let mut links = EntityLinkMap::new();
        assert!(links.is_empty());
        assert_eq!(links.len(), 0);

        links.insert_member_to_patient("MEM-ALPHA-100", "PAT-ORIG-100");
        links.insert_member_to_patient("MEM-BETA-200", "PAT-ORIG-200");
        assert_eq!(links.len(), 2);

        // Duplicate member key overwrites prior patient link without increasing map length.
        links.insert_member_to_patient("MEM-ALPHA-100", "PAT-UPDATED-101");
        assert_eq!(links.len(), 2);
        assert_eq!(
            links.resolve_for_date_shift(&EntityType::Member, "MEM-ALPHA-100"),
            (&EntityType::Patient, "PAT-UPDATED-101")
        );
        assert_eq!(
            links.resolve_for_date_shift(&EntityType::Member, "MEM-BETA-200"),
            (&EntityType::Patient, "PAT-ORIG-200")
        );

        // Unlinked member and non-member entity types pass through unchanged.
        assert_eq!(
            links.resolve_for_date_shift(&EntityType::Member, "MEM-UNLINKED"),
            (&EntityType::Member, "MEM-UNLINKED")
        );
        assert_eq!(
            links.resolve_for_date_shift(&EntityType::Patient, "MEM-ALPHA-100"),
            (&EntityType::Patient, "MEM-ALPHA-100")
        );

        // Debug output must never leak raw member or patient keys.
        let dbg = format!("{links:?}");
        assert!(dbg.contains("EntityLinkMap"));
        assert!(dbg.contains("link_count: 2"));
        assert!(!dbg.contains("MEM-ALPHA-100"));
        assert!(!dbg.contains("PAT-UPDATED-101"));
        assert!(!dbg.contains("PAT-ORIG-200"));
    }

    #[test]
    fn redacted_key_arena_empty_null_spans_and_debug_redaction() {
        let mut arena = RedactedKeyArena::with_capacity(4, 32);

        // Row 0: empty span ("").
        let start_empty = arena.buf.len();
        arena.record_span(start_empty).expect("record empty span");

        // Row 1: NULL span.
        arena.push_null();

        // Row 2: non-empty ASCII span.
        let start_val = arena.buf.len();
        arena.buf.push_str("CANARY-KEY-98765");
        arena.record_span(start_val).expect("record non-empty span");

        // Row 3: another empty span after non-empty data.
        let start_trailing_empty = arena.buf.len();
        arena
            .record_span(start_trailing_empty)
            .expect("record trailing empty span");

        assert_eq!(arena.len(), 4);
        assert_eq!(arena.get(0), Some(""));
        assert_eq!(arena.get(1), None);
        assert_eq!(arena.get(2), Some("CANARY-KEY-98765"));
        assert_eq!(arena.get(3), Some(""));
        assert_eq!(arena.get(4), None);

        // Debug output must redact stored keys.
        let dbg = format!("{arena:?}");
        assert!(dbg.contains("RedactedKeyArena"));
        assert!(dbg.contains("rows: 4"));
        assert!(!dbg.contains("CANARY-KEY-98765"));
    }

    #[tokio::test]
    async fn entity_link_map_budget_caps_inflated_size_hint_and_enforces_incrementally() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct InflatedHintIter {
            remaining: usize,
            pulled: Arc<AtomicUsize>,
        }

        impl Iterator for InflatedHintIter {
            type Item = (String, String);

            fn next(&mut self) -> Option<Self::Item> {
                if self.remaining == 0 {
                    return None;
                }
                self.remaining -= 1;
                let idx = self.pulled.fetch_add(1, Ordering::Relaxed);
                Some((format!("M-{idx:06}"), format!("P-{idx:06}")))
            }

            fn size_hint(&self) -> (usize, Option<usize>) {
                (usize::MAX, None)
            }
        }

        // 1. Inflated size_hint().0 must not cause pre-budget OOM.
        let budget = ByteBudget::new(4 * 1024).expect("budget");
        let pulled = Arc::new(AtomicUsize::new(0));
        let map = EntityLinkMap::from_pairs_with_budget(
            InflatedHintIter {
                remaining: 2,
                pulled: Arc::clone(&pulled),
            },
            &budget,
        )
        .await
        .expect("build with inflated size_hint");
        assert_eq!(map.len(), 2);
        assert_eq!(pulled.load(Ordering::Relaxed), 2);
        let expected_two =
            ENTITY_LINK_MAP_BASE_BYTES + 2 * (8 + 8 + ENTITY_LINK_ENTRY_OVERHEAD_BYTES);
        assert_eq!(budget.stats().in_use, expected_two);
        drop(map);
        assert_eq!(budget.stats().in_use, 0);

        // 2. Oversized iterator fails closed early without consuming unbounded items.
        let small_budget = ByteBudget::new(1024).expect("small budget");
        let pulled_small = Arc::new(AtomicUsize::new(0));
        let err = EntityLinkMap::from_pairs_with_budget(
            InflatedHintIter {
                remaining: 10_000,
                pulled: Arc::clone(&pulled_small),
            },
            &small_budget,
        )
        .await;
        assert!(matches!(
            err,
            Err(DeidError::Core(unbak_core::Error::BudgetExceeded { .. }))
        ));
        assert!(pulled_small.load(Ordering::Relaxed) < 16);
        assert_eq!(small_budget.stats().in_use, 0);

        // 3. Multi-chunk (> 64 KiB) build acquires incrementally and releases cleanly on drop.
        let chunk_budget = ByteBudget::new(256 * 1024).expect("chunk budget");
        let pulled_multi = Arc::new(AtomicUsize::new(0));
        let multi = EntityLinkMap::from_pairs_with_budget(
            InflatedHintIter {
                remaining: 1_000,
                pulled: Arc::clone(&pulled_multi),
            },
            &chunk_budget,
        )
        .await
        .expect("multi-chunk build");
        assert_eq!(multi.len(), 1_000);
        assert_eq!(
            multi.resolve_for_date_shift(&EntityType::Member, "M-000999"),
            (&EntityType::Patient, "P-000999")
        );
        let expected_multi =
            ENTITY_LINK_MAP_BASE_BYTES + 1_000 * (8 + 8 + ENTITY_LINK_ENTRY_OVERHEAD_BYTES);
        assert_eq!(chunk_budget.stats().in_use, expected_multi);
        drop(multi);
        assert_eq!(chunk_budget.stats().in_use, 0);

        // 4. Empty iterator succeeds even under a zero-capacity budget.
        let zero_budget = ByteBudget::new(0).expect("zero budget");
        let empty = EntityLinkMap::from_pairs_with_budget(std::iter::empty(), &zero_budget)
            .await
            .expect("empty map under zero budget");
        assert!(empty.is_empty());
        assert_eq!(zero_budget.stats().in_use, 0);
    }
}
